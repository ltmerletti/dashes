import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createZstdCompress, createZstdDecompress } from 'node:zlib'
import { z } from 'zod'
import { pairing, readPrivate, settings } from './config.js'
import { nextRun, type Schedule } from './schedule.js'
import { Store } from './store.js'

const DATABASE = 'state.sqlite'
const WORKSPACE = /^workspaces\/job-[0-9]+\.tar$/
const WORKSPACE_FILE = /^job-[0-9]+\.tar$/
const HASHED = /^[0-9a-f]{64}$/

/** Only these state files are ever put in a backup. Tokens, sign-ins and caches are left out. */
const allowed = (name: string) => name === DATABASE || name === 'config.json' || name === 'pair.json' || WORKSPACE.test(name)

const entrySchema = z.strictObject({
  name: z.string().refine(allowed, 'Unexpected file in backup'),
  size: z.int().nonnegative(),
  mtime: z.int().nonnegative(),
  sha256: z.string().regex(HASHED),
})

const manifestSchema = z.strictObject({
  version: z.literal(1),
  kind: z.enum(['manual', 'auto']),
  createdAt: z.iso.datetime(),
  entries: z.array(entrySchema),
})

export type BackupEntry = z.infer<typeof entrySchema>
export type BackupManifest = z.infer<typeof manifestSchema>

export interface BackupOptions {
  folder?: string
  kind?: 'manual' | 'auto'
  now?: number
}

export interface BackupResult {
  file: string
  manifest: BackupManifest
  message: string
}

export interface RestoreResult {
  file: string
  aside: string
  restored: string[]
  message: string
}

export function defaultBackupFolder(home: string) {
  return join(home, 'backups')
}

function parseManifest(value: unknown): BackupManifest {
  const manifest = manifestSchema.parse(value)
  const names = manifest.entries.map((entry) => entry.name)
  if (new Set(names).size !== names.length) throw new Error('Backup lists a file twice.')
  if (!names.includes(DATABASE)) throw new Error('Backup has no database.')
  return manifest
}

async function privateFolder(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory()) throw new Error(`Backup folder is not a folder: ${path}`)
  if ((info.mode & 0o777) !== 0o700) await chmod(path, 0o700)
}

async function regularFile(path: string) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!info) return undefined
  if (!info.isFile()) throw new Error(`State file is not a regular file: ${path}`)
  return info
}

async function listManifests(folder: string) {
  const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const found: Array<{ file: string; manifest: BackupManifest }> = []
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    const file = join(folder, name)
    const info = await lstat(file)
    if (!info.isFile()) continue
    found.push({ file, manifest: parseManifest(JSON.parse(await readFile(file, 'utf8'))) })
  }
  return found.sort(
    (a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt) || a.file.localeCompare(b.file),
  )
}

/** Compresses `source` to its content hash under `filesDir`, streaming all the way. */
async function storeFile(source: string, filesDir: string) {
  const temp = join(filesDir, `.tmp-${randomUUID()}`)
  const hash = createHash('sha256')
  let size = 0
  try {
    await pipeline(
      createReadStream(source),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk)
          size += chunk.length
          callback(null, chunk)
        },
      }),
      createZstdCompress(),
      createWriteStream(temp, { flags: 'wx', mode: 0o600 }),
    )
    const sha256 = hash.digest('hex')
    const target = join(filesDir, sha256 + '.zst')
    if (existsSync(target)) await unlink(temp)
    else {
      await chmod(temp, 0o600)
      await rename(temp, target)
    }
    return { sha256, size }
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

/** SQLite's own online backup keeps a consistent snapshot while Dashes keeps writing. */
async function snapshotDatabase(home: string, work: string) {
  const source = join(home, DATABASE)
  const info = await regularFile(source).catch((error) => {
    throw new Error('There is no Dashes state to back up yet. Run `dashes setup` first.', { cause: error })
  })
  if (!info) throw new Error('There is no Dashes state to back up yet. Run `dashes setup` first.')
  const snapshot = join(work, DATABASE)
  const db = new DatabaseSync(source)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`)
  } finally {
    db.close()
  }
  await chmod(snapshot, 0o600)
  return snapshot
}

/** Keeps only the pairing fields, so nothing else in the file can leak into a backup. */
async function stagedPairing(home: string, work: string) {
  const owner = pairing.parse(JSON.parse(readPrivate(home, 'pair.json')))
  const path = join(work, 'pair.json')
  await writeFile(path, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
  await chmod(path, 0o600)
  return path
}

export async function backup(home: string, options: BackupOptions = {}): Promise<BackupResult> {
  const now = options.now ?? Date.now()
  const kind = options.kind ?? 'manual'
  const folder = resolve(options.folder ?? defaultBackupFolder(home))
  await privateFolder(folder)
  const filesDir = join(folder, 'files')
  await privateFolder(filesDir)
  const existing = await listManifests(folder)
  const previous = existing.at(-1)?.manifest
  const work = await mkdtemp(join(folder, '.tmp-'))
  try {
    await chmod(work, 0o700)
    const sources: Array<{ name: string; path: string; workspace?: boolean }> = [
      { name: DATABASE, path: await snapshotDatabase(home, work) },
    ]
    if (await regularFile(join(home, 'config.json'))) sources.push({ name: 'config.json', path: join(home, 'config.json') })
    if (await regularFile(join(home, 'pair.json')))
      sources.push({ name: 'pair.json', path: await stagedPairing(home, work) })
    const workspaceDir = join(home, 'workspaces')
    for (const name of await readdir(workspaceDir).catch(() => [] as string[])) {
      if (!WORKSPACE_FILE.test(name)) continue
      const path = join(workspaceDir, name)
      const info = await lstat(path)
      if (!info.isFile()) continue
      sources.push({ name: `workspaces/${name}`, path, workspace: true })
    }
    const entries: BackupEntry[] = []
    for (const source of sources) {
      const info = await stat(source.path)
      const mtime = Math.round(info.mtimeMs)
      if (source.workspace) {
        const last = previous?.entries.find((entry) => entry.name === source.name)
        if (
          last &&
          last.size === info.size &&
          last.mtime === mtime &&
          existsSync(join(filesDir, last.sha256 + '.zst'))
        ) {
          entries.push(last)
          continue
        }
      }
      const { sha256, size } = await storeFile(source.path, filesDir)
      entries.push({ name: source.name, size, mtime, sha256 })
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    const manifest: BackupManifest = {
      version: 1,
      kind,
      createdAt: new Date(now).toISOString(),
      entries,
    }
    const base = manifest.createdAt.replace(/[:.]/g, '-')
    let file = join(folder, base + '.json')
    for (let n = 2; existsSync(file); n++) file = join(folder, `${base}-${n}.json`)
    const temp = join(folder, `.${base}.${process.pid}.${randomUUID()}.tmp`)
    await writeFile(temp, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await chmod(temp, 0o600)
    await rename(temp, file)
    return { file, manifest, message: `Saved backup to ${file}.` }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

function weekOf(iso: string) {
  const date = new Date(iso)
  const monday = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() - ((date.getUTCDay() + 6) % 7),
  )
  return new Date(monday).toISOString().slice(0, 10)
}

/** Keeps the last 7 automatic daily backups and one from each of the last 4 weeks. */
export async function pruneBackups(folder: string) {
  const listed = await listManifests(folder)
  const auto = listed.filter(({ manifest }) => manifest.kind === 'auto')
  const keep = new Set<string>()
  for (const item of auto.slice(-7)) keep.add(item.file)
  const weeks = new Set<string>()
  for (let i = auto.length - 1; i >= 0 && weeks.size < 4; i--) {
    const week = weekOf(auto[i]!.manifest.createdAt)
    if (weeks.has(week)) continue
    weeks.add(week)
    keep.add(auto[i]!.file)
  }
  for (const item of auto) {
    if (keep.has(item.file)) continue
    await unlink(item.file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
  const used = new Set<string>()
  for (const { manifest } of await listManifests(folder))
    for (const entry of manifest.entries) used.add(entry.sha256)
  const filesDir = join(folder, 'files')
  const files = await readdir(filesDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const name of files) {
    if (!name.endsWith('.zst') || used.has(name.slice(0, -4))) continue
    await unlink(join(filesDir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}

export async function autoBackup(
  home: string,
  options: { folder?: string; now?: number } = {},
): Promise<string | undefined> {
  const now = options.now ?? Date.now()
  const folder = resolve(options.folder ?? defaultBackupFolder(home))
  const day = new Date(now).toISOString().slice(0, 10)
  const existing = await listManifests(folder)
  if (existing.some(({ manifest }) => manifest.kind === 'auto' && manifest.createdAt.slice(0, 10) === day))
    return undefined
  const made = await backup(home, { folder, kind: 'auto', now })
  await pruneBackups(folder)
  return made.file
}

export interface BackupLoop {
  stop(): void
}

export function startBackups(
  home: string,
  notify: (text: string) => void,
  options: { intervalMs?: number; now?: () => number } = {},
): BackupLoop {
  const intervalMs = options.intervalMs ?? 60_000
  const now = options.now ?? Date.now
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  let failedDay: string | undefined
  const check = async () => {
    const at = now()
    const day = new Date(at).toISOString().slice(0, 10)
    if (failedDay === day) return
    try {
      await autoBackup(home, { now: at })
      failedDay = undefined
    } catch {
      if (failedDay === day) return
      failedDay = day
      try {
        notify("Today's backup failed, so I will try again tomorrow.")
      } catch {
        // A notice that cannot be queued must not stop the service either.
      }
    }
  }
  const schedule = () => {
    if (stopped) return
    void check()
      .catch(() => undefined)
      .finally(() => {
        if (stopped) return
        timer = setTimeout(schedule, intervalMs)
        timer.unref()
      })
  }
  schedule()
  return {
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
    },
  }
}

async function resolveBackup(home: string, source: string) {
  const candidates = [
    isAbsolute(source) ? source : resolve(source),
    join(home, source),
    join(defaultBackupFolder(home), source),
    join(defaultBackupFolder(home), source + '.json'),
  ]
  for (const file of candidates) {
    const info = await lstat(file).catch(() => undefined)
    if (info?.isFile()) return file
  }
  throw new Error('That backup was not found.')
}

/** Restore refuses while another Dashes holds the service lock. */
async function assertNotRunning(home: string) {
  const lock = join(home, 'service.lock')
  const text = await readFile(lock, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (text === undefined) return
  const pid = Number(text.trim())
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return
  let alive = true
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false
  }
  if (alive) throw new Error(`Dashes is running here (process ${pid}). Stop it before restoring.`)
}

/** Checks the compressed file decompresses to exactly the recorded size and hash. */
async function verifyEntry(filesDir: string, entry: BackupEntry) {
  const file = join(filesDir, entry.sha256 + '.zst')
  const info = await lstat(file).catch(() => undefined)
  if (!info?.isFile()) throw new Error(`Backup is damaged: ${entry.name} is missing.`)
  const hash = createHash('sha256')
  let size = 0
  try {
    await pipeline(
      createReadStream(file),
      createZstdDecompress(),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk)
          size += chunk.length
          callback()
        },
      }),
    )
  } catch (error) {
    throw new Error(`Backup is damaged: ${entry.name} could not be read.`, { cause: error })
  }
  if (size !== entry.size || hash.digest('hex') !== entry.sha256)
    throw new Error(`Backup is damaged: ${entry.name} does not match its hash.`)
}

async function extractEntry(filesDir: string, entry: BackupEntry, staging: string) {
  const dest = join(staging, entry.name)
  if (entry.name.includes('/')) {
    const dir = dirname(dest)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
  }
  await pipeline(
    createReadStream(join(filesDir, entry.sha256 + '.zst')),
    createZstdDecompress(),
    createWriteStream(dest, { flags: 'wx', mode: 0o600 }),
  )
  await chmod(dest, 0o600)
  // The modification time lets the next backup reuse an unchanged workspace without reading it.
  if (WORKSPACE.test(entry.name)) await utimes(dest, entry.mtime / 1000, entry.mtime / 1000)
}

async function stagedTimezone(staging: string) {
  const text = await readFile(join(staging, 'config.json'), 'utf8').catch(() => undefined)
  if (text === undefined) return 'UTC'
  const parsed = settings.safeParse(JSON.parse(text))
  return parsed.success ? parsed.data.timezone : 'UTC'
}

/**
 * Restored texts from the snapshot are dropped instead of being sent late, and repeating Jobs wait
 * for their next time instead of running for every slot missed since the backup.
 */
async function sanitizeDatabase(file: string, now: number, timezone: string) {
  const store = new Store(file)
  try {
    const jobs = store.rows<{ id: number; schedule: string; due: number; retry_at: number | null }>(
      "SELECT id,schedule,due,retry_at FROM jobs WHERE schedule IS NOT NULL AND state='active'",
    )
    store.atomic(() => {
      // The conversation went on after the backup, or is in another T3. The next message starts a new one.
      store.set('mainThread', '')
      store.exec("UPDATE outbox SET status='stale',hold=0 WHERE status IN ('queued','sending','uncertain')")
      for (const job of jobs) {
        const schedule = JSON.parse(job.schedule) as Schedule
        let due = job.due
        let retry = job.retry_at
        if (due <= now) due = nextRun(schedule, due, now, timezone)
        if (retry !== null && retry <= now) retry = null
        if (due !== job.due || retry !== job.retry_at)
          store.exec('UPDATE jobs SET due=?,retry_at=? WHERE id=?', due, retry, job.id)
      }
    })
    store.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    store.close()
  }
  await rm(file + '-wal', { force: true })
  await rm(file + '-shm', { force: true })
}

/** What a backup can put back. Sign-ins, tokens and T3's folders are not in it and stay where they are. */
const REPLACED = [DATABASE, DATABASE + '-wal', DATABASE + '-shm', 'config.json', 'pair.json', 'workspaces']

async function moveCurrentAside(home: string, now: number) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  let aside = join(home, `before-restore-${stamp}`)
  for (let n = 2; existsSync(aside); n++) aside = join(home, `before-restore-${stamp}-${n}`)
  await mkdir(aside, { recursive: true, mode: 0o700 })
  await chmod(aside, 0o700)
  for (const name of REPLACED)
    if (existsSync(join(home, name))) await rename(join(home, name), join(aside, name))
  return aside
}

export async function restore(
  home: string,
  source: string,
  options: { now?: number } = {},
): Promise<RestoreResult> {
  const now = options.now ?? Date.now()
  await assertNotRunning(home)
  const file = await resolveBackup(home, source)
  const folder = dirname(file)
  const filesDir = join(folder, 'files')
  let manifest: BackupManifest
  try {
    manifest = parseManifest(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    throw new Error('That is not a Dashes backup.', { cause: error })
  }
  for (const entry of manifest.entries) await verifyEntry(filesDir, entry)

  const staging = join(home, `.restore-${randomUUID()}`)
  await mkdir(staging, { mode: 0o700 })
  await chmod(staging, 0o700)
  try {
    for (const entry of manifest.entries) await extractEntry(filesDir, entry, staging)
    if (manifest.entries.some((entry) => entry.name === DATABASE))
      await sanitizeDatabase(join(staging, DATABASE), now, await stagedTimezone(staging))

    const aside = await moveCurrentAside(home, now)

    for (const entry of manifest.entries) {
      const to = join(home, entry.name)
      if (entry.name.includes('/')) {
        const dir = dirname(to)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await chmod(dir, 0o700)
      }
      await rename(join(staging, entry.name), to)
    }
    const restored = manifest.entries.map((entry) => entry.name)
    return {
      file,
      aside,
      restored,
      message: [
        `Restored ${restored.length} files from ${file}.`,
        `Previous state was moved to ${aside}.`,
        !existsSync(join(home, 't3.json')) && 'Run `dashes login` to sign in to T3.',
        !existsSync(join(home, 'telegram.token')) && 'Run `dashes pair` to connect the Telegram bot.',
      ]
        .filter(Boolean)
        .join('\n'),
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
