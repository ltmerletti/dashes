import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createZstdDecompress } from 'node:zlib'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { autoBackup, backup, defaultBackupFolder, restore, startBackups, type BackupManifest } from '../src/backup.js'
import { nextRun, type Schedule } from '../src/schedule.js'
import { Store } from '../src/store.js'

const roots: string[] = []
let savedHome: string | undefined
const BYTE = 1024 ** 2

beforeEach(() => {
  savedHome = process.env.DASHES_HOME
})
afterEach(async () => {
  if (savedHome === undefined) delete process.env.DASHES_HOME
  else process.env.DASHES_HOME = savedHome
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const config = {
  t3: { endpoint: 'http://127.0.0.1:3773/mcp', environmentId: 'env-1' },
  mainProject: { projectId: 'p-main', folder: '/tmp/dashes-main' },
  workerProjects: [{ projectId: 'p-worker', folder: '/tmp/dashes-worker' }],
  spareProject: { projectId: 'p-spare', folder: '/tmp/dashes-spare' },
  helperProjects: [],
  agent: 'pi',
  agentBinary: '/usr/bin/pi',
  provider: 'provider-1',
  model: 'model-1',
  timezone: 'UTC',
  quietHours: { start: '00:00', end: '08:00' },
  sandbox: {
    image: 'dashes-worker:dev',
    browserImage: 'dashes-browser:dev',
    dockerBinary: '/usr/bin/docker',
    dockerSocket: '/var/run/docker.sock',
    minutes: 60,
    memoryMb: 4096,
    browserMemoryMb: 2048,
  },
}

async function makeHome() {
  const root = await mkdtemp(join(tmpdir(), 'dashes-backup-test-'))
  roots.push(root)
  const home = join(root, 'home')
  await mkdir(home, { mode: 0o700 })
  await chmod(home, 0o700)
  process.env.DASHES_HOME = home
  return home
}

async function put(home: string, name: string, data: string | Uint8Array) {
  const path = join(home, name)
  const parent = join(path, '..')
  const dirs: string[] = []
  for (let probe = parent; probe.startsWith(home) && probe !== home; probe = join(probe, '..')) dirs.push(probe)
  for (const dir of dirs.reverse()) {
    await mkdir(dir, { recursive: true, mode: 0o600 | 0o100 })
    await chmod(dir, 0o700)
  }
  await writeFile(path, data, { mode: 0o600 })
  await chmod(path, 0o600)
  return path
}

async function putState(home: string, dbData?: (store: Store) => void) {
  const store = new Store(join(home, 'state.sqlite'))
  try {
    dbData?.(store)
  } finally {
    store.close()
  }
  await chmod(join(home, 'state.sqlite'), 0o600)
}

function manifestOf(text: string): BackupManifest {
  return JSON.parse(text) as BackupManifest
}

async function readManifest(file: string): Promise<BackupManifest> {
  return manifestOf(await readFile(file, 'utf8'))
}

async function decompress(file: string): Promise<Buffer> {
  const chunks: Buffer[] = []
  await pipeline(
    Readable.from([await readFile(file)]),
    createZstdDecompress(),
    async function* (source) {
      for await (const chunk of source) chunks.push(Buffer.from(chunk))
    },
  )
  return Buffer.concat(chunks)
}

function modeOf(info: { mode: number }) {
  return info.mode & 0o777
}

describe('backup and restore', () => {
  it('round trips state, settings, pairing and saved workspaces', async () => {
    const home = await makeHome()
    const configText = JSON.stringify(config, null, 2) + '\n'
    await put(home, 'config.json', configText)
    await put(home, 'pair.json', JSON.stringify({ userId: '10', chatId: '20', offset: 5 }))
    await put(home, 't3.json', JSON.stringify({ token: 'T3-SECRET', expiresAt: '2027-01-01T00:00:00Z' }))
    await put(home, 'telegram.token', 'TELEGRAM-SECRET')
    await put(home, 'workspaces/job-1.tar', 'first saved files')
    await putState(home, (store) => store.set('remembered', 'old'))

    const made = await backup(home, { now: Date.parse('2026-12-24T10:00:00Z') })
    expect(made.file).toBe(join(defaultBackupFolder(home), '2026-12-24T10-00-00-000Z.json'))
    expect(modeOf(await stat(defaultBackupFolder(home)))).toBe(0o700)
    expect(modeOf(await stat(join(defaultBackupFolder(home), 'files')))).toBe(0o700)
    expect(modeOf(await stat(made.file))).toBe(0o600)
    for (const file of await readdir(join(defaultBackupFolder(home), 'files')))
      expect(modeOf(await stat(join(defaultBackupFolder(home), 'files', file)))).toBe(0o600)

    // Everything changes after the backup.
    await put(home, 'config.json', JSON.stringify({ ...config, model: 'model-2' }))
    await put(home, 'workspaces/job-1.tar', 'second saved files')
    await put(home, 'workspaces/job-2.tar', 'new job files')
    {
      const store = new Store(join(home, 'state.sqlite'))
      store.set('remembered', 'new')
      store.close()
    }

    const restored = await restore(home, basename(made.file))
    expect(restored.message).toContain('dashes login')
    expect(restored.message).toContain('dashes pair')
    expect(restored.message).not.toContain('—')

    expect(await readFile(join(home, 'config.json'), 'utf8')).toBe(configText)
    expect(await readFile(join(home, 'workspaces/job-1.tar'), 'utf8')).toBe('first saved files')
    expect(existsSync(join(home, 'workspaces/job-2.tar'))).toBe(false)
    expect(modeOf(await stat(join(home, 'config.json')))).toBe(0o600)
    expect(modeOf(await stat(join(home, 'workspaces')))).toBe(0o700)
    expect(modeOf(await stat(join(home, 'workspaces/job-1.tar')))).toBe(0o600)

    const old = new Store(join(home, 'state.sqlite'))
    expect(old.get('remembered')).toBe('old')
    old.close()
    await chmod(join(home, 'state.sqlite'), 0o600)

    // The previous state, secrets included, is set aside rather than deleted.
    expect(existsSync(join(home, 't3.json'))).toBe(false)
    expect(existsSync(join(home, 'telegram.token'))).toBe(false)
    expect(await readFile(join(restored.aside, 't3.json'), 'utf8')).toContain('T3-SECRET')
    expect(await readFile(join(restored.aside, 'telegram.token'), 'utf8')).toBe('TELEGRAM-SECRET')
    expect(existsSync(join(restored.aside, 'workspaces/job-2.tar'))).toBe(true)
    expect(existsSync(defaultBackupFolder(home))).toBe(true)

    // The restored modification time lets the next backup skip the unchanged workspace.
    const workspace = join(home, 'workspaces/job-1.tar')
    const savedWorkspace = made.manifest.entries.find(({ name }) => name === 'workspaces/job-1.tar')!
    await chmod(workspace, 0o000)
    const again = await backup(home, { now: Date.parse('2026-12-25T10:00:00Z') })
    await chmod(workspace, 0o600)
    expect(again.manifest.entries.find(({ name }) => name === 'workspaces/job-1.tar')).toEqual(savedWorkspace)
  })

  it('takes an online database backup while Dashes is still writing', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    const live = new Store(join(home, 'state.sqlite'))
    live.set('live', 'yes')
    const made = await backup(home, { now: Date.parse('2026-12-24T10:00:00Z') })
    live.set('live', 'later')
    live.close()
    await restore(home, made.file, { now: Date.parse('2026-12-24T11:00:00Z') })
    const restored = new Store(join(home, 'state.sqlite'))
    try {
      expect(restored.get('live')).toBe('yes')
    } finally {
      restored.close()
    }
  })

  it('stores an unchanged workspace once and does not read it again', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    await putState(home)
    const workspace = await put(home, 'workspaces/job-1.tar', 'same files every time')

    const first = await backup(home, { now: Date.parse('2026-12-20T10:00:00Z') })
    const firstWorkspace = first.manifest.entries.find(({ name }) => name === 'workspaces/job-1.tar')!
    const filesDir = join(defaultBackupFolder(home), 'files')

    // If the second backup hashed or compressed this file it would fail.
    await chmod(workspace, 0o000)
    const second = await backup(home, { now: Date.parse('2026-12-21T10:00:00Z') })
    await chmod(workspace, 0o600)
    const secondWorkspace = second.manifest.entries.find(({ name }) => name === 'workspaces/job-1.tar')!
    expect(secondWorkspace).toEqual(firstWorkspace)
    expect((await readdir(filesDir)).filter((name) => name === firstWorkspace.sha256 + '.zst')).toHaveLength(1)

    // A changed size and time is hashed and stored under its new hash.
    await writeFile(workspace, 'changed files, longer than before', { mode: 0o600 })
    const third = await backup(home, { now: Date.parse('2026-12-22T10:00:00Z') })
    const thirdWorkspace = third.manifest.entries.find(({ name }) => name === 'workspaces/job-1.tar')!
    expect(thirdWorkspace.sha256).not.toBe(firstWorkspace.sha256)
    expect(existsSync(join(filesDir, firstWorkspace.sha256 + '.zst'))).toBe(true)
    expect(existsSync(join(filesDir, thirdWorkspace.sha256 + '.zst'))).toBe(true)
  })

  it('refuses a corrupted backup before changing any state', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    await putState(home)
    await put(home, 'workspaces/job-1.tar', 'backed up files')
    const made = await backup(home, { now: Date.parse('2026-12-24T10:00:00Z') })
    const entry = made.manifest.entries.find(({ name }) => name === 'workspaces/job-1.tar')!

    const currentConfig = JSON.stringify({ ...config, model: 'current-model' })
    await put(home, 'config.json', currentConfig)
    await put(home, 'workspaces/job-1.tar', 'current files')
    const before = (await readdir(home)).sort()

    const damaged = join(defaultBackupFolder(home), 'files', entry.sha256 + '.zst')
    await writeFile(damaged, 'not zstd at all')
    await expect(restore(home, made.file)).rejects.toThrow(/damaged|corrupt|backup/i)

    expect(await readFile(join(home, 'config.json'), 'utf8')).toBe(currentConfig)
    expect(await readFile(join(home, 'workspaces/job-1.tar'), 'utf8')).toBe('current files')
    expect((await readdir(home)).sort()).toEqual(before)
    expect((await readdir(home)).some((name) => name.startsWith('before-restore'))).toBe(false)
  })

  it('includes only allowed state files and never secrets', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    await put(home, 'pair.json', JSON.stringify({ userId: '10', chatId: '20', offset: 5 }))
    await put(home, 't3.json', JSON.stringify({ token: 'SECRET-T3', expiresAt: '2027-01-01T00:00:00Z' }))
    await put(home, 'telegram.token', 'SECRET-TELEGRAM')
    await put(home, 'service.lock', '12345')
    await put(home, 'workspaces/job-1.tar', 'saved job files')
    await put(home, 'workspaces/job-1.lock', 'dashes-worker-SECRET-LOCK')
    await put(home, 'workspaces/job-1.tar.abc.pending', 'SECRET-PENDING')
    await put(home, 'workspaces/other.tar', 'SECRET-OTHER')
    await put(home, 'workspaces/job-1.tar.bak', 'SECRET-BACKUP')
    await put(home, 'workspaces/docker-client/config.json', 'SECRET-DOCKER')
    await put(home, 'bindings/secret.json', 'SECRET-BINDING')
    await put(home, 'pi-sessions/secret.jsonl', 'SECRET-SESSION')
    await put(home, 'opencode-costs/secret.json', 'SECRET-COST')
    await put(home, 'dashes-pi', 'SECRET-LAUNCHER')
    await putState(home)

    const made = await backup(home, { now: Date.parse('2026-12-24T10:00:00Z') })
    expect(made.manifest.entries.map(({ name }) => name).sort()).toEqual([
      'config.json',
      'pair.json',
      'state.sqlite',
      'workspaces/job-1.tar',
    ])
    const raw = await readFile(made.file, 'utf8')
    expect(raw).not.toContain('SECRET')
    for (const name of await readdir(join(defaultBackupFolder(home), 'files'))) {
      const body = (await decompress(join(defaultBackupFolder(home), 'files', name))).toString('utf8')
      expect(body).not.toContain('SECRET')
    }

    // Telegram pairing is restored without the token, which was never in the backup.
    await restore(home, made.file, { now: Date.parse('2026-12-24T11:00:00Z') })
    expect(JSON.parse(await readFile(join(home, 'pair.json'), 'utf8'))).toEqual({
      userId: '10',
      chatId: '20',
      offset: 5,
    })
    expect(existsSync(join(home, 'telegram.token'))).toBe(false)
  })

  it('keeps the last 7 daily and 4 weekly automatic backups and removes unused files', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    await putState(home)
    const workspace = join(home, 'workspaces/job-1.tar')
    const start = Date.parse('2026-01-05T12:00:00Z') // Monday
    const DAY = 86_400_000
    const hashes: string[] = []
    for (let day = 0; day < 15; day++) {
      await put(home, 'workspaces/job-1.tar', `files from day ${day}`)
      const at = start + day * DAY
      await utimes(workspace, at / 1000, at / 1000)
      const file = await autoBackup(home, { now: at })
      expect(file).toBeTruthy()
      hashes.push(manifestOf(await readFile(file!, 'utf8')).entries.find(({ name }) => name === 'workspaces/job-1.tar')!.sha256)
    }
    expect(await autoBackup(home, { now: start + 14 * DAY })).toBeUndefined()

    const folder = defaultBackupFolder(home)
    const names = (await readdir(folder)).filter((name) => name.endsWith('.json')).sort()
    const keptDays = [6, 8, 9, 10, 11, 12, 13, 14]
    expect(names).toEqual(
      keptDays.map((day) => new Date(start + day * DAY).toISOString().replace(/[:.]/g, '-') + '.json').sort(),
    )

    const referenced = new Set<string>()
    for (const name of names)
      for (const entry of (await readManifest(join(folder, name))).entries) referenced.add(entry.sha256)
    const stored = await readdir(join(folder, 'files'))
    expect(stored.filter((name) => name.endsWith('.zst')).sort()).toEqual(
      [...referenced].map((hash) => hash + '.zst').sort(),
    )
    const removed = hashes.filter((hash) => !referenced.has(hash))
    expect(removed.length).toBeGreaterThan(0)
    for (const hash of removed) expect(existsSync(join(folder, 'files', hash + '.zst'))).toBe(false)
  })

  it('keeps manual backups when automatic ones are pruned', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    await putState(home)
    const start = Date.parse('2026-01-05T12:00:00Z')
    const manual = await backup(home, { now: start - 40 * 86_400_000 })
    for (let day = 0; day < 15; day++) await autoBackup(home, { now: start + day * 86_400_000 })
    expect(existsSync(manual.file)).toBe(true)
    expect(
      (await readdir(defaultBackupFolder(home))).some((name) => name.startsWith('2025-')),
    ).toBe(true)
  })

  it('does not resend old texts or run missed repeats after a restore', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    const backedUpAt = Date.parse('2026-01-10T12:00:00Z')
    const oldDue = backedUpAt - 3 * 60 * 60_000
    const schedule: Schedule = { every: 3600 }
    await putState(home, (store) => {
      store.exec(
        "INSERT INTO jobs(name,objective,state,schedule,due) VALUES ('Hourly','Check the rows','active',?,?)",
        JSON.stringify(schedule),
        oldDue,
      )
      for (const [body, status] of [
        ['old queued text', 'queued'],
        ['old uncertain text', 'uncertain'],
        ['old sending text', 'sending'],
        ['already sent text', 'sent'],
      ])
        store.exec(
          'INSERT INTO outbox(body,job,revision,status,at) VALUES (?,1,1,?,?)',
          body,
          status,
          backedUpAt,
        )
    })
    const made = await backup(home, { now: backedUpAt })

    const restoredAt = backedUpAt + 10 * 60 * 60_000
    await restore(home, made.file, { now: restoredAt })
    const store = new Store(join(home, 'state.sqlite'))
    try {
      const outbox = store.rows<{ body: string; status: string }>('SELECT body,status FROM outbox ORDER BY id')
      expect(outbox).toEqual([
        { body: 'old queued text', status: 'stale' },
        { body: 'old uncertain text', status: 'stale' },
        { body: 'old sending text', status: 'stale' },
        { body: 'already sent text', status: 'sent' },
      ])
      expect(store.rows("SELECT id FROM outbox WHERE status IN ('queued','sending','uncertain')")).toEqual([])
      const job = store.job(1)!
      expect(job.due).toBe(nextRun(schedule, oldDue, restoredAt, 'UTC'))
      expect(job.due).toBeGreaterThan(restoredAt)
    } finally {
      store.close()
    }
  })

  it('refuses to restore while Dashes is running', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    await putState(home)
    const made = await backup(home, { now: Date.parse('2026-12-24T10:00:00Z') })
    const currentConfig = JSON.stringify({ ...config, model: 'still-here' })
    await put(home, 'config.json', currentConfig)
    await put(home, 'service.lock', String(process.ppid))

    await expect(restore(home, made.file)).rejects.toThrow(/running/i)
    expect(await readFile(join(home, 'config.json'), 'utf8')).toBe(currentConfig)
    expect((await readdir(home)).some((name) => name.startsWith('before-restore'))).toBe(false)
  })

  it('backs up and restores a 200 MB workspace with little memory', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    await putState(home)
    const workspace = join(home, 'workspaces/job-1.tar')
    await mkdir(join(home, 'workspaces'), { recursive: true, mode: 0o700 })
    await chmod(join(home, 'workspaces'), 0o700)
    const big = 200 * BYTE
    const handle = await open(workspace, 'w', 0o600)
    await handle.truncate(big)
    await handle.close()
    await chmod(workspace, 0o600)

    const used = () => {
      const memory = process.memoryUsage()
      return memory.heapUsed + memory.arrayBuffers + memory.external
    }
    const sample = (baseline: number) => {
      let peak = baseline
      const timer = setInterval(() => {
        peak = Math.max(peak, used())
      }, 5)
      return {
        stop: () => {
          clearInterval(timer)
          return peak
        },
        hit: () => {
          peak = Math.max(peak, used())
        },
      }
    }

    const backupBase = used()
    const backupPeak = sample(backupBase)
    const made = await backup(home, { now: Date.parse('2026-12-24T10:00:00Z') })
    backupPeak.hit()
    const backupGrowth = backupPeak.stop() - backupBase
    const entry = made.manifest.entries.find(({ name }) => name === 'workspaces/job-1.tar')!
    expect(entry.size).toBe(big)
    expect(backupGrowth).toBeLessThan(80 * BYTE)

    await writeFile(workspace, 'small now', { mode: 0o600 })
    const restoreBase = used()
    const restorePeak = sample(restoreBase)
    await restore(home, made.file, { now: Date.parse('2026-12-25T10:00:00Z') })
    restorePeak.hit()
    const restoreGrowth = restorePeak.stop() - restoreBase
    expect(restoreGrowth).toBeLessThan(80 * BYTE)
    expect((await stat(workspace)).size).toBe(big)

    const hash = createHash('sha256')
    await pipeline(
      (await import('node:fs')).createReadStream(workspace),
      async function* (source) {
        for await (const chunk of source) {
          hash.update(chunk)
          yield chunk
        }
      },
      async function* (source) {
        for await (const _chunk of source) {
          // Drain without keeping data.
        }
      },
    )
    expect(hash.digest('hex')).toBe(entry.sha256)
  }, 60_000)

  it('tells the owner once when an automatic backup fails', async () => {
    const home = await makeHome() // No database yet, so the backup cannot work.
    const notify = vi.fn()
    const day = Date.parse('2026-12-24T10:00:00Z')
    const backups = startBackups(home, notify, { intervalMs: 10, now: () => day })
    try {
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(notify).toHaveBeenCalledTimes(1)
      const text = notify.mock.calls[0]![0] as string
      expect(text).toBe("Today's backup failed, so I will try again tomorrow.")
      expect(text).not.toContain('\n')
      expect(text).not.toContain('—')
    } finally {
      backups.stop()
    }
  })

  it('writes to a chosen folder and restores by full path', async () => {
    const home = await makeHome()
    await put(home, 'config.json', JSON.stringify(config))
    await putState(home)
    await put(home, 'workspaces/job-1.tar', 'saved')
    const folder = join(home, 'elsewhere')
    const made = await backup(home, { folder, now: Date.parse('2026-12-24T10:00:00Z') })
    expect(made.file.startsWith(folder)).toBe(true)
    expect(modeOf(await stat(folder))).toBe(0o700)
    await unlink(join(home, 'workspaces/job-1.tar'))
    await restore(home, made.file, { now: Date.parse('2026-12-24T11:00:00Z') })
    expect(await readFile(join(home, 'workspaces/job-1.tar'), 'utf8')).toBe('saved')
  })
})
