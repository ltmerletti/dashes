import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { runCommand } from './commands.js'
import { comesUp } from './health.js'

const LABEL = 'com.dashes.service'
const UNIT = 'dashes.service'
const LATE = 'Installed the Dashes service, but it has not come up yet. The logs say why.'

export interface ServiceOptions {
  platform?: NodeJS.Platform
  nodePath?: string
  cliPath?: string
  userHome?: string
  username?: string
  uid?: number
  env?: NodeJS.ProcessEnv
  /** How long a started service gets to come up. */
  startMs?: number
}
export interface Report {
  ok: boolean
  lines: string[]
}

interface Context {
  platform: NodeJS.Platform
  nodePath: string
  cliPath: string
  supervisorPath: string
  userHome: string
  username: string
  uid: number
  env: NodeJS.ProcessEnv
  path: string
}

function context(home: string, options: ServiceOptions): Context {
  const env = options.env ?? process.env
  const nodePath = options.nodePath ?? process.execPath
  const givenCli = resolve(options.cliPath ?? process.argv[1] ?? join(process.cwd(), 'dist', 'cli.js'))
  const cliPath = existsSync(givenCli) ? realpathSync(givenCli) : givenCli
  let path = env.PATH ?? ''
  try {
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
    const docker = config?.sandbox?.dockerBinary
    if (typeof docker === 'string') {
      const folder = dirname(docker)
      const parts = path.split(delimiter).filter(Boolean)
      if (!parts.includes(folder)) path = [folder, ...parts].join(delimiter)
    }
  } catch {
    // Setup has not been done yet. Install refuses before using the PATH.
  }
  return {
    platform: options.platform ?? process.platform,
    nodePath,
    cliPath,
    supervisorPath: join(dirname(cliPath), 'ops', 'supervisor.js'),
    userHome: options.userHome ?? homedir(),
    username: options.username ?? userInfo().username,
    uid: options.uid ?? process.getuid?.() ?? 0,
    env,
    path,
  }
}

const unitPath = (ctx: Context) => join(ctx.userHome, '.config', 'systemd', 'user', UNIT)
const plistPath = (ctx: Context) => join(ctx.userHome, 'Library', 'LaunchAgents', `${LABEL}.plist`)
const logPath = (home: string) => join(home, 'service.log')

/** systemd expands % specifiers and $ variables in ExecStart. */
function systemdExec(value: string) {
  if (/[\r\n]/.test(value)) throw new Error('A service path cannot contain a newline.')
  const escaped = value
    .replaceAll('\\', () => '\\\\')
    .replaceAll('"', () => '\\"')
    .replaceAll('%', () => '%%')
    .replaceAll('$', () => '$$')
  return `"${escaped}"`
}

function systemdEnv(key: string, value: string) {
  if (/[\r\n]/.test(value)) throw new Error('A service setting cannot contain a newline.')
  const escaped = `${key}=${value}`
    .replaceAll('\\', () => '\\\\')
    .replaceAll('"', () => '\\"')
    .replaceAll('%', () => '%%')
  return `"${escaped}"`
}

export function systemdUnit(home: string, options: ServiceOptions = {}) {
  const ctx = context(home, options)
  const exec = [ctx.nodePath, ctx.cliPath, 'run'].map(systemdExec).join(' ')
  const environment = [`Environment=${systemdEnv('PATH', ctx.path)}`]
  if (ctx.env.DASHES_HOME) environment.push(`Environment=${systemdEnv('DASHES_HOME', ctx.env.DASHES_HOME)}`)
  return `[Unit]
Description=Dashes assistant
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${exec}
${environment.join('\n')}
Restart=on-failure
RestartSec=5s
RestartSteps=5
RestartMaxDelaySec=60s
KillSignal=SIGTERM
TimeoutStopSec=90s

[Install]
WantedBy=default.target
`
}

function xml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function launchdPlist(home: string, options: ServiceOptions = {}) {
  const ctx = context(home, options)
  const args = [ctx.nodePath, ctx.supervisorPath, ctx.nodePath, ctx.cliPath, logPath(home)]
  const environment = [`    <key>PATH</key>\n    <string>${xml(ctx.path)}</string>`]
  if (ctx.env.DASHES_HOME)
    environment.push(`    <key>DASHES_HOME</key>\n    <string>${xml(ctx.env.DASHES_HOME)}</string>`)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(dirname(ctx.cliPath))}</string>
  <key>EnvironmentVariables</key>
  <dict>
${environment.join('\n')}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>90</integer>
</dict>
</plist>
`
}

const firstLine = (text: string) => text.trim().split('\n')[0] ?? ''

export async function serviceCommand(
  home: string,
  action: string,
  options: ServiceOptions = {},
): Promise<Report> {
  if (action === 'install') return install(home, options)
  if (action === 'remove') return remove(home, options)
  if (action === 'status') return status(home, options)
  return { ok: false, lines: ['Use `dashes service install`, `remove` or `status`.'] }
}

async function install(home: string, options: ServiceOptions): Promise<Report> {
  if (!existsSync(join(home, 'config.json')))
    return { ok: false, lines: ['Setup has not been done yet. Run `dashes setup` first.'] }
  if (!existsSync(join(home, 'pair.json')))
    return { ok: false, lines: ['Pairing has not been done yet. Run `dashes pair` first.'] }
  const ctx = context(home, options)
  const lines: string[] = []
  if (ctx.platform === 'darwin') {
    const plist = plistPath(ctx)
    mkdirSync(dirname(plist), { recursive: true })
    writeFileSync(plist, launchdPlist(home, options), { mode: 0o600 })
    const before = Date.now()
    const start = await reload(ctx, plist)
    if (start.status !== 0) {
      const detail = firstLine(start.stderr || start.stdout)
      return { ok: false, lines: [`Could not start the service with launchd.${detail ? ` ${detail}` : ''}`] }
    }
    const up = await comesUp(home, before, options.startMs)
    lines.push(up ? 'Installed and started the Dashes service.' : LATE, `Plist: ${plist}`, `Logs: ${logPath(home)}`)
    // Such a program just waits until somebody answers.
    if (!up && ['Documents', 'Desktop', 'Downloads'].some((name) => ctx.cliPath.startsWith(join(ctx.userHome, name) + '/')))
      lines.push('macOS asks before a background program may open that folder. Look for a window that asks about "node" and allow it, or move Dashes to another folder.')
    return { ok: up, lines }
  }
  const unit = unitPath(ctx)
  mkdirSync(dirname(unit), { recursive: true })
  writeFileSync(unit, systemdUnit(home, options), { mode: 0o600 })
  const before = Date.now()
  const commands: [string, string[]][] = [
    ['systemctl', ['--user', 'daemon-reload']],
    ['systemctl', ['--user', 'enable', UNIT]],
    ['systemctl', ['--user', 'restart', UNIT]],
  ]
  for (const [file, args] of commands) {
    const result = await runCommand(file, args)
    if (result.status !== 0) {
      const detail = firstLine(result.stderr || result.stdout)
      return { ok: false, lines: [`systemd did not accept the service.${detail ? ` ${detail}` : ''}`] }
    }
  }
  const up = await comesUp(home, before, options.startMs)
  lines.push(up ? 'Installed and started the Dashes service.' : LATE, `Unit: ${unit}`, `Logs: journalctl --user -u ${UNIT}`)
  const linger = await runCommand('loginctl', ['show-user', ctx.username, '-p', 'Linger', '--value'])
  if (linger.status !== 0 || !linger.stdout.trim().endsWith('yes'))
    lines.push(`Dashes stops when you log out until lingering is on. Run: sudo loginctl enable-linger ${ctx.username}`)
  return { ok: up, lines }
}

/** launchd refuses to load a service while the old one is still stopping, which can take a while. */
async function reload(ctx: Context, plist: string) {
  await runCommand('launchctl', ['bootout', `gui/${ctx.uid}/${LABEL}`])
  for (let attempt = 1; ; attempt++) {
    const start = await runCommand('launchctl', ['bootstrap', `gui/${ctx.uid}`, plist])
    if (start.status === 0 || attempt === 45) return start
    const old = await runCommand('launchctl', ['print', `gui/${ctx.uid}/${LABEL}`])
    if (old.status !== 0 && attempt > 3) return start
    await sleep(2000)
  }
}

async function remove(home: string, options: ServiceOptions): Promise<Report> {
  const ctx = context(home, options)
  if (ctx.platform === 'darwin') {
    const plist = plistPath(ctx)
    if (!existsSync(plist)) return { ok: true, lines: ['Dashes is not installed as a service.'] }
    await runCommand('launchctl', ['bootout', `gui/${ctx.uid}/${LABEL}`])
    rmSync(plist, { force: true })
    return { ok: true, lines: ['Removed the Dashes service.'] }
  }
  const unit = unitPath(ctx)
  if (!existsSync(unit)) return { ok: true, lines: ['Dashes is not installed as a service.'] }
  const stop = await runCommand('systemctl', ['--user', 'disable', '--now', UNIT])
  rmSync(unit, { force: true })
  const reload = await runCommand('systemctl', ['--user', 'daemon-reload'])
  if (stop.status !== 0 || reload.status !== 0) {
    const detail = firstLine(stop.stderr || reload.stderr || stop.stdout || reload.stdout)
    return { ok: false, lines: [`Removed the unit, but systemd reported a problem.${detail ? ` ${detail}` : ''}`] }
  }
  return { ok: true, lines: ['Removed the Dashes service.'] }
}

async function status(home: string, options: ServiceOptions): Promise<Report> {
  const ctx = context(home, options)
  if (ctx.platform === 'darwin') {
    const plist = plistPath(ctx)
    if (!existsSync(plist))
      return { ok: false, lines: ['Dashes is not installed as a service. Run `dashes service install` first.'] }
    const loaded = await runCommand('launchctl', ['print', `gui/${ctx.uid}/${LABEL}`])
    return {
      ok: true,
      lines: [
        `Service: ${loaded.status === 0 ? 'loaded' : 'not loaded'}`,
        `Plist: ${plist}`,
        `Logs: ${logPath(home)}`,
      ],
    }
  }
  const unit = unitPath(ctx)
  if (!existsSync(unit))
    return { ok: false, lines: ['Dashes is not installed as a service. Run `dashes service install` first.'] }
  const active = await runCommand('systemctl', ['--user', 'is-active', UNIT])
  return {
    ok: true,
    lines: [
      `Service: ${active.stdout.trim() || 'unknown'}`,
      `Unit: ${unit}`,
      `Logs: journalctl --user -u ${UNIT}`,
    ],
  }
}

export interface RestartResult {
  installed: boolean
  ok: boolean
  detail?: string
}

export async function restartService(home: string, options: ServiceOptions = {}): Promise<RestartResult> {
  const ctx = context(home, options)
  if (ctx.platform === 'darwin') {
    if (!existsSync(plistPath(ctx))) return { installed: false, ok: true }
    const result = await reload(ctx, plistPath(ctx))
    return {
      installed: true,
      ok: result.status === 0,
      detail: firstLine(result.stderr || result.stdout),
    }
  }
  if (!existsSync(unitPath(ctx))) return { installed: false, ok: true }
  const result = await runCommand('systemctl', ['--user', 'restart', UNIT])
  return {
    installed: true,
    ok: result.status === 0,
    detail: firstLine(result.stderr || result.stdout),
  }
}
