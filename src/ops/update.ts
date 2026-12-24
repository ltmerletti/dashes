import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { health, lastBeat, type HealthOptions } from './health.js'
import { runCommand } from './commands.js'
import { restartService, type Report, type ServiceOptions } from './service.js'

const PNPM = ['--yes', 'pnpm@10.34.9', 'install', '--frozen-lockfile']
const DEFAULT_WORKER = 'dashes-worker:dev'
const DEFAULT_BROWSER = 'dashes-browser:dev'

export interface UpdateOptions extends HealthOptions, ServiceOptions {
  root?: string
  /** How long a restarted service gets to come up. */
  startMs?: number
}

function lastLine(text: string) {
  const lines = text.trim().split('\n').map((line) => line.trim()).filter(Boolean)
  return lines.at(-1) ?? ''
}

function images(home: string) {
  let image = DEFAULT_WORKER
  let browserImage = DEFAULT_BROWSER
  let docker = 'docker'
  try {
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
    if (typeof config?.sandbox?.image === 'string') image = config.sandbox.image
    if (typeof config?.sandbox?.browserImage === 'string') browserImage = config.sandbox.browserImage
    if (typeof config?.sandbox?.dockerBinary === 'string') docker = config.sandbox.dockerBinary
  } catch {
    // Before setup the default image names match the README.
  }
  return { image, browserImage, docker }
}

async function build(root: string, nodePath: string) {
  const staging = join(root, `.dist-next-${process.pid}`)
  const backup = join(root, `.dist-old-${process.pid}`)
  const dist = join(root, 'dist')
  rmSync(staging, { recursive: true, force: true })
  rmSync(backup, { recursive: true, force: true })
  const result = await runCommand(
    nodePath,
    [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json', '--outDir', staging],
    { cwd: root },
  )
  if (result.status !== 0) {
    rmSync(staging, { recursive: true, force: true })
    return false
  }
  const hadDist = existsSync(dist)
  try {
    if (hadDist) renameSync(dist, backup)
    renameSync(staging, dist)
  } catch {
    if (hadDist && existsSync(backup) && !existsSync(dist)) renameSync(backup, dist)
    rmSync(staging, { recursive: true, force: true })
    rmSync(backup, { recursive: true, force: true })
    return false
  }
  if (hadDist) rmSync(backup, { recursive: true, force: true })
  return true
}

async function started(home: string, since: number, patience: number) {
  for (const end = Date.now() + patience; ; await sleep(500)) {
    try {
      if ((lastBeat(home) ?? 0) >= since) return true
    } catch {
      // The database is not there yet, or busy.
    }
    if (Date.now() >= end) return false
  }
}

/** Pulls, installs, builds and restarts Dashes, or puts the old commit back. */
export async function update(home: string, options: UpdateOptions = {}): Promise<Report> {
  const root = resolve(options.root ?? fileURLToPath(new URL('../..', import.meta.url)))
  const nodePath = options.nodePath ?? process.execPath
  const lines: string[] = []
  const git = (...args: string[]) => runCommand('git', ['-C', root, ...args])

  const inside = await git('rev-parse', '--is-inside-work-tree')
  if (inside.status !== 0 || inside.stdout.trim() !== 'true')
    return { ok: false, lines: ['This folder is not a git checkout, so it cannot update itself.'] }
  const status = await git('status', '--porcelain')
  if (status.status !== 0)
    return { ok: false, lines: [`Could not check this folder for local changes.${status.stderr ? ` ${lastLine(status.stderr)}` : ''}`] }
  if (status.stdout.trim() !== '')
    return { ok: false, lines: ['There are local changes in this folder. Commit or undo them first.'] }
  const oldCommit = (await git('rev-parse', 'HEAD')).stdout.trim()
  if (!oldCommit) return { ok: false, lines: ['Could not read the current commit.'] }
  const short = (commit: string) => commit.slice(0, 7)

  const pull = await git('pull', '--ff-only')
  if (pull.status !== 0) {
    const detail = lastLine(pull.stderr || pull.stdout)
    return { ok: false, lines: [`git pull failed.${detail ? ` ${detail}` : ''}`] }
  }
  const newCommit = (await git('rev-parse', 'HEAD')).stdout.trim()
  if (!newCommit || newCommit === oldCommit) {
    lines.push(`Already up to date (${short(oldCommit)}).`)
    const checked = await health(home, options)
    return { ok: checked.ok, lines: [...lines, ...checked.lines] }
  }

  const changed = await git('diff', '--name-only', oldCommit, newCommit, '--', 'sandbox')
  const sandboxChanged = changed.status === 0 && changed.stdout.trim() !== ''
  const dockerImages = images(home)
  let dockerTouched = false

  const install = async () => runCommand('npx', PNPM, { cwd: root })
  const buildImages = async () => {
    dockerTouched = true
    const worker = await runCommand(
      dockerImages.docker,
      ['build', '-t', dockerImages.image, '-f', 'sandbox/worker.Dockerfile', 'sandbox'],
      { cwd: root },
    )
    if (worker.status !== 0) return worker
    return runCommand(
      dockerImages.docker,
      ['build', '-t', dockerImages.browserImage, '-f', 'sandbox/browser.Dockerfile', 'sandbox'],
      { cwd: root },
    )
  }

  const installed = await install()
  if (installed.status !== 0) return rollback(`Install failed.${installed.stderr ? ` ${lastLine(installed.stderr)}` : ''}`)
  if (!(await build(root, nodePath))) return rollback('Build failed.')
  if (sandboxChanged) {
    const built = await buildImages()
    if (built.status !== 0)
      return rollback(`Docker image build failed.${built.stderr ? ` ${lastLine(built.stderr)}` : ''}`)
  }

  lines.push(`Updated from ${short(oldCommit)} to ${short(newCommit)}.`)
  if (sandboxChanged) lines.push('Rebuilt the Docker images.')
  const before = Date.now()
  const restarted = await restartService(home, options)
  let ok = true
  if (restarted.installed) {
    if (restarted.ok) {
      const up = await started(home, before, options.startMs ?? 90_000)
      ok = up
      lines.push(up ? 'Restarted the Dashes service.' : 'Restarted the Dashes service, but it has not come up yet.')
    } else {
      ok = false
      lines.push(`Could not restart the service.${restarted.detail ? ` ${restarted.detail}` : ''}`)
    }
  } else {
    lines.push('The service is not installed, so it was not restarted.')
  }
  // This process still runs the old code, so the new one does the checking.
  const checked = await runCommand(nodePath, [join(root, 'dist', 'cli.js'), 'health'], { cwd: root, timeoutMs: 120_000 })
  lines.push(...(checked.stdout.trim() || lastLine(checked.stderr)).split('\n').filter(Boolean))
  return { ok: ok && checked.status === 0, lines }

  async function rollback(reason: string): Promise<Report> {
    lines.push(`${reason} Going back to ${short(oldCommit)}.`)
    const reset = await git('reset', '--hard', oldCommit)
    if (reset.status !== 0) {
      lines.push('Could not go back to the old commit. Check the folder by hand.')
      return { ok: false, lines }
    }
    await install()
    if (sandboxChanged && dockerTouched) await buildImages()
    if (await build(root, nodePath)) lines.push(`Built ${short(oldCommit)} again.`)
    else lines.push(`Could not build ${short(oldCommit)} again. Check the folder by hand.`)
    return { ok: false, lines }
  }
}
