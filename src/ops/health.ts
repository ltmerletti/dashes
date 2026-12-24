import { existsSync, readFileSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { settings, type Settings } from '../config.js'
import type { Store } from '../store.js'
import { runCommand } from './commands.js'
import type { Report } from './service.js'

export const HEARTBEAT_KEY = 'heartbeat'
/** A missed beat or two is normal while a turn or a write is busy. */
const STALE_MS = 3 * 60_000
const LOW_DISK_BYTES = 5 * 1024 ** 3

export type ProbeT3 = (config: Settings, token: string, signal: AbortSignal) => Promise<unknown>

export interface HealthOptions {
  now?: number
  probeT3?: ProbeT3
  freeBytes?: () => number
}

export function startHeartbeat(store: Store, intervalMs = 60_000) {
  const beat = () => store.set(HEARTBEAT_KEY, String(Date.now()))
  beat()
  const timer = setInterval(beat, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}

/** Opens the database for reading only. A Store would update an older one while Dashes may be using it. */
function read<T>(home: string, sql: string, ...args: string[]) {
  const db = new DatabaseSync(join(home, 'state.sqlite'), { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 3000')
    return db.prepare(sql).get(...args) as T | undefined
  } finally {
    db.close()
  }
}

/** When Dashes last showed that it is up. */
export function lastBeat(home: string) {
  const at = Number(read<{ value: string }>(home, 'SELECT value FROM settings WHERE key=?', HEARTBEAT_KEY)?.value)
  return at > 0 ? at : undefined
}

/** Waits until Dashes shows that it is up, for at most `patience` ms. */
export async function comesUp(home: string, since: number, patience = 60_000) {
  for (const end = Date.now() + patience; ; await sleep(500)) {
    try {
      if ((lastBeat(home) ?? 0) >= since) return true
    } catch {
      // The database is not there yet, or busy.
    }
    if (Date.now() >= end) return false
  }
}

function isAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function ago(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'} ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`
  const days = Math.floor(hours / 24)
  return `${days} ${days === 1 ? 'day' : 'days'} ago`
}

function diskFree(home: string, options: HealthOptions) {
  if (options.freeBytes) return options.freeBytes()
  const stats = statfsSync(home)
  return stats.bavail * stats.bsize
}

function diskText(bytes: number) {
  const gb = bytes / 1024 ** 3
  return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`
}

function probeT3(config: Settings, token: string, signal: AbortSignal) {
  return import('../service.js').then(({ t3Runtime }) => t3Runtime(config, token).probe(signal))
}

/** Checks Dashes, Docker, T3 and the disk without changing anything. */
export async function health(home: string, options: HealthOptions = {}): Promise<Report> {
  const now = options.now ?? Date.now()
  const lines: string[] = []
  let ok = true
  const fail = (line: string) => {
    ok = false
    lines.push(line)
  }

  let config: Settings
  try {
    config = settings.parse(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')))
  } catch {
    return { ok: false, lines: ['Dashes has not been set up. Run `dashes setup` first.'] }
  }

  let heartbeat: number | undefined
  let waiting = 0
  const database = join(home, 'state.sqlite')
  if (existsSync(database)) {
    try {
      heartbeat = lastBeat(home)
      waiting = read<{ n: number }>(home, "SELECT count(*) AS n FROM outbox WHERE status='queued'")?.n ?? 0
    } catch {
      fail('Database: could not be read')
    }
  }

  if (existsSync(join(home, 'service.lock'))) {
    const pid = Number(readFileSync(join(home, 'service.lock'), 'utf8'))
    if (isAlive(pid)) lines.push(`Dashes: running (process ${pid})`)
    else fail('Dashes: not running, and it did not stop cleanly')
  } else {
    fail('Dashes: not running')
  }
  if (heartbeat === undefined) fail('Last sign of life: never')
  else if (now - heartbeat > STALE_MS) fail(`Last sign of life: ${ago(now - heartbeat)}, which is too long`)
  else lines.push(`Last sign of life: ${ago(now - heartbeat)}`)

  const docker = config.sandbox.dockerBinary
  const answer = await runCommand(docker, ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 20_000 })
  if (answer.status === 0) lines.push('Docker: ok')
  else fail('Docker: not answering')
  const images = await runCommand(docker, ['image', 'inspect', config.sandbox.image, config.sandbox.browserImage], { timeoutMs: 20_000 })
  if (images.status === 0) lines.push('Docker images: ok')
  else fail(`Docker images: missing ${config.sandbox.image} or ${config.sandbox.browserImage}`)

  let token: string | undefined
  try {
    const signedIn = JSON.parse(readFileSync(join(home, 't3.json'), 'utf8'))
    if (typeof signedIn.token !== 'string' || signedIn.token === '') throw new Error('missing token')
    token = signedIn.token
    const expires = Date.parse(signedIn.expiresAt)
    if (!Number.isFinite(expires)) throw new Error('missing expiry')
    const left = expires - now
    if (left <= 0) fail('T3 sign-in: expired')
    else {
      const days = Math.floor(left / 86_400_000)
      lines.push(`T3 sign-in: ${days} ${days === 1 ? 'day' : 'days'} left`)
    }
  } catch {
    fail('T3 sign-in: missing. Run `dashes login` first.')
  }

  if (token !== undefined) {
    try {
      await (options.probeT3 ?? probeT3)(config, token, AbortSignal.timeout(20_000))
      lines.push('T3: ok')
    } catch (error) {
      const message = error instanceof Error ? error.message : 'no answer'
      fail(`T3: not answering (${message})`)
    }
  } else {
    fail('T3: not checked without a sign-in')
  }

  lines.push(`Texts waiting to send: ${waiting}`)
  const free = diskFree(home, options)
  if (free < LOW_DISK_BYTES) fail(`Disk: ${diskText(free)} free, low on space`)
  else lines.push(`Disk: ${diskText(free)} free`)
  return { ok, lines }
}
