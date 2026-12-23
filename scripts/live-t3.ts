/**
 * Runs a throwaway T3 server, signs Dashes in to it, and writes a ready DASHES_HOME.
 *
 *   node scripts/live-t3.ts --base DIR --home DIR (--pi | --opencode) FILE --model ID [options]
 *
 * It stays in the foreground until Ctrl-C or SIGTERM, then stops the server. See docs/t3.md.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'

// T3 starts the built launcher, so run the build for everything. `npm run build` comes first.
const { privateDir, replacePrivate } = (await import(
  new URL('../dist/config.js', import.meta.url).href
)) as typeof import('../src/config.js')
const { configure } = (await import(
  new URL('../dist/setup.js', import.meta.url).href
)) as typeof import('../src/setup.js')
const { installLauncher, sessionsFolder } = (await import(
  new URL('../dist/sandbox/launcher.js', import.meta.url).href
)) as typeof import('../src/sandbox/launcher.js')
const { t3Runtime } = (await import(
  new URL('../dist/service.js', import.meta.url).href
)) as typeof import('../src/service.js')
const { loginToT3, T3LoginError, T3RuntimeError } = (await import(
  new URL('../dist/t3/index.js', import.meta.url).href
)) as typeof import('../src/t3/index.js')

const VERSION = '0.1.17'
const INSTANCE = 'dashes-agent'
/** Everything T3 0.1.17 would otherwise start or probe with this Mac's own sign-ins. */
const OTHER_DRIVERS = [
  'antigravity',
  'acpRegistry',
  'claudeAgent',
  'codex',
  'cursor',
  'fx',
  'kiro',
  'muse',
  'opencode',
  'pi',
]
const FULL_ACCESS_SCOPES = [
  'orchestration:read',
  'orchestration:operate',
  'settings:write',
  'source-control:write',
]
const usage = `node scripts/live-t3.ts --base DIR --home DIR (--pi | --opencode) FILE --model ID [options]

  --base DIR        Private folder for the server, its downloads and its projects
  --home DIR        New DASHES_HOME to set up
  --pi FILE         Absolute path of the real Pi binary, which the Dashes launcher starts
  --opencode FILE   The same for OpenCode
  --model ID        Model that it lists
  --workers N       Worker projects (default 2)
  --env NAME[=V]    Environment for it. NAME alone copies it from this shell. Repeatable`

class Failure extends Error {}

const { values: flags } = parseArgs({
  options: {
    base: { type: 'string' },
    home: { type: 'string' },
    pi: { type: 'string' },
    opencode: { type: 'string' },
    model: { type: 'string' },
    workers: { type: 'string', default: '2' },
    env: { type: 'string', multiple: true, default: [] },
    help: { type: 'boolean', default: false },
  },
})

const log = (message: string) => console.error(`live-t3: ${message}`)
const stop = new AbortController()
process.on('SIGINT', () => stop.abort())
process.on('SIGTERM', () => stop.abort())
process.on('SIGHUP', () => stop.abort())
process.umask(0o077)

async function main(): Promise<void> {
  const { base: baseFlag, home, model } = flags
  const agent = flags.opencode ? 'opencode' : 'pi'
  const binary = flags[agent]
  const workers = Number(flags.workers)
  if (!baseFlag || !home || !binary || !model || !Number.isInteger(workers) || workers < 1) {
    throw new Failure(usage)
  }
  if (resolve(binary) !== binary || !existsSync(binary)) throw new Failure(`--${agent} needs the absolute path of a file`)
  const base = throwawayFolder(baseFlag)

  process.env.DASHES_HOME = home
  const dashesHome = privateDir()
  if (inside(realpathSync(dashesHome), base)) throw new Failure('--home must be outside --base')
  if (existsSync(join(dashesHome, 'config.json'))) {
    throw new Failure('--home already holds a configuration. Every run needs a fresh one')
  }

  // The download is shared between runs. Everything else is new each time.
  const cli = join(base, 'cli')
  const run = mkdtempSync(join(base, 'run-'))
  const data = join(run, 't3')
  const serverHome = join(run, 'home')
  mkdirSync(join(data, 'userdata'), { recursive: true })
  mkdirSync(serverHome)
  writeFileSync(join(data, 'userdata', 'settings.json'), JSON.stringify(serverSettings(agent, installLauncher(dashesHome, agent, binary), sessionsFolder(dashesHome), model), null, 2))

  const t3 = new T3Cli(cli, data, serverHome)
  t3.install()
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const logFile = join(run, 'server.log')
  const server = t3.serve(port, logFile)
  log(`T3 ${VERSION} starting on ${origin}, log in ${logFile}`)
  try {
    const { serverVersion } = await t3.ready(origin, server)
    if (serverVersion !== VERSION) throw new Failure(`Expected T3 ${VERSION}, got ${serverVersion}`)

    const endpoint = `${origin}/mcp`
    const login = await loginToT3({
      endpoint,
      signal: stop.signal,
      timeoutMs: 60_000,
      onUrl: (url) => approve(url, t3.pairingCode()),
    })
    const saved = { token: login.token, expiresAt: login.expiresAt.toISOString() }
    replacePrivate(dashesHome, 't3.json', JSON.stringify(saved))
    const config = await configure(
      dashesHome,
      {
        endpoint,
        token: login.token,
        agent,
        agentBinary: binary,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        workers,
        chooseProvider: async () => ({ provider: INSTANCE, model }),
      },
      stop.signal,
    )
    const probe = await probeWhenReady(() => t3Runtime(config, login.token).probe(stop.signal))
    console.log(JSON.stringify({ endpoint, ...probe, access: login.access, dashesHome, run }, null, 2))
    log('Ready. Ctrl-C stops the server')
    await Promise.race([once(stop.signal, 'abort'), once(server, 'exit')])
    if (!stop.signal.aborted) throw new Failure(`T3 exited. See ${logFile}`)
  } finally {
    await stopServer(server)
    log('T3 stopped')
  }
}

/** Refuses the user's own T3 folder, their home folder, and anything above either. */
function throwawayFolder(path: string): string {
  const wanted = resolve(path)
  mkdirSync(wanted, { recursive: true })
  const base = realpathSync(wanted)
  const home = realpathSync(homedir())
  const own = existsSync(join(home, '.t3')) ? realpathSync(join(home, '.t3')) : join(home, '.t3')
  if (inside(own, base) || inside(base, own)) throw new Failure('--base must be away from your own T3 folder')
  return base
}

function inside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep)
}

function serverSettings(driver: string, binaryPath: string, sessions: string, model: string) {
  const off = OTHER_DRIVERS.map((driver) => [driver, { driver, enabled: false, usageAccess: 'denied' }])
  // T3 itself runs with an empty home folder. The agent needs the real one for its own sign-in, and this
  // shell's PATH, because T3 rebuilds its own from the login shell of that empty home.
  const environment = new Map([
    ['HOME', homedir()],
    ['PATH', process.env.PATH ?? ''],
    ['PI_CODING_AGENT_SESSION_DIR', sessions],
    // Kept with the rest of the test, and away from the owner's own Dashes.
    ['OPENCODE_DB', join(dirname(sessions), 'opencode.db')],
  ])
  for (const entry of flags.env) {
    const [name, ...rest] = entry.split('=')
    const value = rest.length > 0 ? rest.join('=') : process.env[name]
    if (value === undefined) throw new Failure(`--env ${name} is not set in this shell`)
    environment.set(name, value)
  }
  return {
    providerInstances: {
      ...Object.fromEntries(off),
      [INSTANCE]: {
        driver,
        displayName: 'Dashes test agent',
        enabled: true,
        // OpenCode keeps one history for everything, and the owner's own use is none of this server's business.
        usageAccess: driver === 'pi' ? 'allowed' : 'denied',
        environment: [...environment].map(([name, value]) => ({ name, value })),
        config: { binaryPath },
      },
    },
    textGenerationModelSelection: { instanceId: INSTANCE, model },
  }
}

class T3Cli {
  readonly #launcher: string
  readonly #cli: string
  readonly #data: string
  readonly #env: NodeJS.ProcessEnv

  constructor(cli: string, data: string, home: string) {
    this.#cli = cli
    this.#launcher = join(cli, 'node_modules', 't3', 'bin', 't3.mjs')
    this.#data = data
    const kept = ['PATH', 'SHELL', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR']
    this.#env = {
      // Nothing else is passed on: this shell may itself belong to the user's own T3 or hold keys.
      ...Object.fromEntries(kept.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))),
      HOME: home,
      // Where the npm launcher downloads T3, and the fallback for any call without --base-dir.
      T3CODE_HOME: cli,
      T3CODE_TELEMETRY_ENABLED: 'false',
      T3CODE_NO_BROWSER: 'true',
    }
  }

  install(): void {
    if (!existsSync(this.#launcher)) {
      log(`installing t3@${VERSION}`)
      const args = ['install', '--prefix', this.#cli, '--ignore-scripts', '--no-audit', '--no-fund']
      const npm = spawnSync('npm', [...args, `t3@${VERSION}`], { stdio: ['ignore', 'ignore', 'inherit'] })
      if (npm.status !== 0) throw new Failure('npm could not install T3')
    }
    // The npm package is a launcher that downloads the server on first use.
    const version = this.#run(['--version'], 10 * 60_000)
    if (!version.includes(VERSION)) throw new Failure(`Expected T3 ${VERSION}, got ${version.trim()}`)
  }

  serve(port: number, logFile: string): ChildProcess {
    // Holds a pairing link, so it stays private with the rest of the run.
    const output = openSync(logFile, 'wx', 0o600)
    const args = ['serve', '--base-dir', this.#data, '--host', '127.0.0.1', '--port', String(port)]
    const server = spawn(process.execPath, [this.#launcher, ...args], {
      cwd: this.#env.HOME,
      env: this.#env,
      stdio: ['ignore', output, output],
      // Its own process group, so Ctrl-C reaches it once, through stopServer.
      detached: true,
    })
    closeSync(output)
    return server
  }

  async ready(origin: string, server: ChildProcess): Promise<{ environmentId: string; serverVersion: string }> {
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      if (server.exitCode !== null || server.signalCode !== null) throw new Failure('T3 exited while starting')
      const response = await fetch(`${origin}/.well-known/t3/environment`, { signal: stop.signal }).catch(
        () => undefined,
      )
      // T3 writes this file shortly after it first answers. It proves that the state is kept here.
      const state = join(this.#data, 'userdata', 'server-runtime.json')
      if (response?.ok && existsSync(state)) {
        if (!readFileSync(state, 'utf8').includes(origin)) throw new Failure('T3 is not using the throwaway folder')
        return (await response.json()) as { environmentId: string; serverVersion: string }
      }
      await sleep(250, undefined, { signal: stop.signal })
    }
    throw new Failure('T3 did not start in time')
  }

  pairingCode(): string {
    const scopes = FULL_ACCESS_SCOPES.flatMap((scope) => ['--scope', scope])
    const args = ['auth', 'pairing', 'create', '--base-dir', this.#data, '--ttl', '2m', '--json', ...scopes]
    return (JSON.parse(this.#run(args)) as { credential: string }).credential
  }

  #run(args: string[], timeout = 60_000): string {
    const result = spawnSync(process.execPath, [this.#launcher, ...args], {
      cwd: this.#env.HOME,
      env: this.#env,
      encoding: 'utf8',
      timeout,
    })
    if (result.status !== 0) {
      throw new Failure(`t3 ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim().slice(-500)}`)
    }
    return result.stdout
  }
}

/** Does what the approval page does when a person types a pairing code and picks Full access. */
async function approve(url: string, code: string): Promise<void> {
  const response = await fetch(url, { redirect: 'manual', signal: stop.signal })
  const page = new URL(response.headers.get('location') ?? '', url)
  if (page.pathname !== '/connect-agent') throw new Failure('T3 did not open its approval page')
  const decision = await fetch(new URL('/oauth/mcp/decision', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      authorization: Object.fromEntries(page.searchParams),
      decision: { _tag: 'pairing-code', access: 'full-access', code },
    }),
    signal: stop.signal,
  })
  if (!decision.ok) throw new Failure(`T3 refused the approval with HTTP ${decision.status}`)
  const { redirectTo } = (await decision.json()) as { redirectTo: string }
  await fetch(redirectTo, { signal: stop.signal })
}

/** T3 answers before it has asked Pi for its models. */
async function probeWhenReady<T>(probe: () => Promise<T>): Promise<T> {
  for (const deadline = Date.now() + 60_000; ; ) {
    try {
      return await probe()
    } catch (error) {
      const waiting = error instanceof T3RuntimeError && error.code === 'probe_failed'
      if (!waiting || Date.now() > deadline) throw error
      log(`waiting: ${error.message}`)
      await sleep(2_000, undefined, { signal: stop.signal })
    }
  }
}

async function freePort(): Promise<number> {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close()
  await once(probe, 'close')
  return port
}

async function stopServer(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null || server.pid === undefined) return
  const exited = once(server, 'exit')
  // T3 stops its own Pi processes. The launcher kills the whole tree if that takes over 5 seconds.
  server.kill('SIGTERM')
  const timeout = sleep(15_000, 'timeout', { ref: false })
  if ((await Promise.race([exited, timeout])) === 'timeout') {
    process.kill(-server.pid, 'SIGKILL')
    await exited
  }
}

// Last, so that the class above exists.
try {
  if (flags.help) console.log(usage)
  else await main()
} catch (error) {
  if (!stop.signal.aborted) {
    process.exitCode = 1
    // Other errors could quote a request, so only known ones are shown in full.
    const known = error instanceof Failure || error instanceof T3RuntimeError || error instanceof T3LoginError
    log(known ? (error as Error).message : `failed with ${(error as Error).name}`)
    if (!known) log(String((error as Error).stack?.split('\n    at ').slice(1, 4).join(' < ')))
  }
}
