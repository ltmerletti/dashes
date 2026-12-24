import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_LOG_BYTES = 5 * 1024 * 1024

const [node, cli, log] = process.argv.slice(2)
if (!node || !cli) {
  console.error('Usage: supervisor.js <node> <cli> [log]')
  process.exit(2)
}

let stopping = false
let child: ChildProcess | undefined
let delay = 2000
let logFd: number | undefined
let logSize = 0

function rotateLog() {
  if (!log) return
  if (logFd !== undefined) closeSync(logFd)
  const old = `${log}.old`
  rmSync(old, { force: true })
  if (existsSync(log)) renameSync(log, old)
  logFd = openSync(log, 'a', 0o600)
  logSize = 0
}

function writeLog(chunk: Buffer) {
  if (!log || logFd === undefined) return
  if (chunk.length > MAX_LOG_BYTES) chunk = chunk.subarray(chunk.length - MAX_LOG_BYTES)
  if (logSize + chunk.length > MAX_LOG_BYTES && logSize > 0) rotateLog()
  writeSync(logFd, chunk)
  logSize += chunk.length
}

function stop(signal: NodeJS.Signals) {
  if (stopping) return
  stopping = true
  if (child && child.exitCode === null && child.signalCode === null) child.kill(signal)
}
process.on('SIGTERM', () => stop('SIGTERM'))
process.on('SIGINT', () => stop('SIGINT'))

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      process.off('SIGTERM', done)
      process.off('SIGINT', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    process.once('SIGTERM', done)
    process.once('SIGINT', done)
  })
}

async function main() {
  if (log) {
    mkdirSync(dirname(log), { recursive: true, mode: 0o700 })
    if (existsSync(log) && statSync(log).size >= MAX_LOG_BYTES) {
      logSize = statSync(log).size
      rotateLog()
    } else {
      logFd = openSync(log, 'a', 0o600)
      logSize = existsSync(log) ? statSync(log).size : 0
    }
  }
  while (!stopping) {
    const started = Date.now()
    const running = spawn(node, [cli, 'run'], {
      stdio: log ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    })
    child = running
    if (log) {
      running.stdout?.on('data', (chunk: Buffer) => writeLog(chunk))
      running.stderr?.on('data', (chunk: Buffer) => writeLog(chunk))
    }
    const code = await new Promise<number | null>((resolve) => {
      running.once('exit', (status) => resolve(status))
      running.once('error', () => resolve(1))
    })
    child = undefined
    if (stopping || code === 0) break
    if (Date.now() - started > 60_000) delay = 2000
    await wait(delay)
    delay = Math.min(delay * 2, 60_000)
  }
  if (logFd !== undefined) closeSync(logFd)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
