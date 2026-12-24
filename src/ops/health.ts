import { existsSync, readFileSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { settings, type Settings } from '../config.js'
import { Store } from '../store.js'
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
    let store: Store | undefined
    try {
      store = new Store(database)
      const saved = Number(store.get(HEARTBEAT_KEY))
      if (Number.isFinite(saved) && saved > 0) heartbeat = saved
      waiting = store.one<{ n: number }>("SELECT count(*) AS n FROM outbox WHERE status='queued'")?.n ?? 0
    } catch {
      fail('Database: could not be read')
    } finally {
      store?.close()
    }
  }

  if (existsSync(join(home, 'service.lock'))) {
    const pid = readFileSync(join(home, 'service.lock'), 'utf8').trim()
    lines.push(/^\d+$/.test(pid) ? `Dashes: running (process ${pid})` : 'Dashes: running')
  } else {
    fail('Dashes: not running')
  }
  if (heartbeat === undefined) fail('Last worked: never')
  else if (now - heartbeat > STALE_MS) fail(`Last worked: ${ago(now - heartbeat)}, which is too long`)
  else lines.push(`Last worked: ${ago(now - heartbeat)}`)

  const docker = config.sandbox.dockerBinary
  const answer = await runCommand(docker, ['version', '--format', '{{.Server.Version}}'])
  if (answer.status === 0) lines.push('Docker: ok')
  else fail('Docker: not answering')
  const images = await runCommand(docker, ['image', 'inspect', config.sandbox.image, config.sandbox.browserImage])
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
