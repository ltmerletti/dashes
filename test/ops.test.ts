import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { setCommandRunner, type CommandOptions, type CommandResult } from '../src/ops/commands.js'
import { health, startHeartbeat, HEARTBEAT_KEY } from '../src/ops/health.js'
import { launchdPlist, serviceCommand, systemdUnit, type ServiceOptions } from '../src/ops/service.js'
import { update } from '../src/ops/update.js'
import { Store } from '../src/store.js'

interface Call {
  file: string
  args: string[]
  options: CommandOptions
}
type Answer = Partial<CommandResult> | void

/** A service manager that works, so Dashes shows that it is up. */
const starts = (home: string) => ({ file, args }: Call) => {
  if ((file === 'systemctl' && args.includes('restart')) || args[0] === 'bootstrap') startHeartbeat(new Store(join(home, 'state.sqlite')))()
}

function fake(handler: (call: Call) => Answer = () => undefined) {
  const calls: Call[] = []
  setCommandRunner(async (file, args, options) => {
    const call = { file, args, options: options ?? {} }
    calls.push(call)
    const result = handler(call) ?? {}
    return {
      status: result.status === undefined ? 0 : result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      ...(result.error ? { error: result.error } : {}),
    }
  })
  return calls
}

function xmlEscape(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function temporary(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix))
}

const config = {
  t3: { endpoint: 'http://127.0.0.1:3773/mcp', environmentId: 'env-1' },
  mainProject: { projectId: 'main', folder: '/tmp/dashes/main' },
  workerProjects: [{ projectId: 'worker-1', folder: '/tmp/dashes/worker-1' }],
  spareProject: { projectId: 'spare', folder: '/tmp/dashes/spare' },
  helperProjects: [],
  agent: 'pi',
  agentBinary: '/usr/bin/pi',
  provider: 'provider-1',
  model: 'model-1',
  timezone: 'America/New_York',
  quietHours: null,
  sandbox: {
    image: 'dashes-worker:dev',
    browserImage: 'dashes-browser:dev',
    dockerBinary: '/opt/docker-bin/docker',
    dockerSocket: '/var/run/docker.sock',
  },
}

function setupHome() {
  const home = temporary('dashes-home-')
  writeFileSync(join(home, 'config.json'), JSON.stringify(config))
  writeFileSync(join(home, 'pair.json'), JSON.stringify({ userId: '1', chatId: '2', offset: 0 }))
  writeFileSync(
    join(home, 't3.json'),
    JSON.stringify({ token: 'secret-token-value', expiresAt: new Date(Date.now() + 10.5 * 86_400_000).toISOString() }),
  )
  return home
}

function serviceOptions(overrides: ServiceOptions = {}): ServiceOptions {
  return {
    platform: 'linux',
    nodePath: '/opt/My Node/bin/node',
    cliPath: '/srv/Dashes App/dist/cli.js',
    userHome: temporary('dashes-user-'),
    username: 'owner',
    uid: 501,
    env: { PATH: '/usr/bin:/opt/docker bin', DASHES_HOME: '/home/owner/My State' },
    startMs: 0,
    ...overrides,
  }
}

afterEach(() => setCommandRunner())

describe('service install', () => {
  it('writes a systemd unit with quoted paths, PATH and DASHES_HOME, then enables and starts it', async () => {
    const home = setupHome()
    const options = serviceOptions()
    const calls = fake((call) =>
      call.file === 'loginctl' ? { status: 0, stdout: 'yes\n' } : starts(home)(call),
    )
    const report = await serviceCommand(home, 'install', options)
    expect(report.ok).toBe(true)
    expect(calls.filter((call) => call.file === 'systemctl').map((call) => call.args)).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', 'dashes.service'],
      ['--user', 'restart', 'dashes.service'],
    ])
    expect(calls.find((call) => call.file === 'loginctl')?.args).toEqual([
      'show-user',
      'owner',
      '-p',
      'Linger',
      '--value',
    ])
    const unit = join(options.userHome!, '.config', 'systemd', 'user', 'dashes.service')
    const text = readFileSync(unit, 'utf8')
    expect(text).toContain(
      'ExecStart="/opt/My Node/bin/node" "/srv/Dashes App/dist/cli.js" "run"',
    )
    expect(text).toContain('Environment="PATH=/opt/docker-bin:/usr/bin:/opt/docker bin"')
    expect(text).toContain('Environment="DASHES_HOME=/home/owner/My State"')
    expect(text).toContain('Restart=on-failure')
    expect(text).toContain('RestartSteps=5')
    expect(text).toContain('TimeoutStopSec=90s')
    expect(text).toContain('KillSignal=SIGTERM')
    expect(text).not.toContain('secret-token-value')
    expect(report.lines.join('\n')).toContain('journalctl --user -u dashes.service')
  })

  it('leaves out DASHES_HOME when it is not set and escapes special characters', () => {
    const home = setupHome()
    const unit = systemdUnit(home, {
      ...serviceOptions(),
      nodePath: '/opt/100% node$a"b\\c/node',
      env: { PATH: '/usr/bin' },
    })
    expect(unit).not.toContain('DASHES_HOME')
    expect(unit).toContain('"/opt/100%% node$$a\\"b\\\\c/node"')
  })

  it('prints the lingering command when loginctl lingering is off', async () => {
    const home = setupHome()
    fake(({ file }) => (file === 'loginctl' ? { status: 0, stdout: 'no\n' } : undefined))
    const report = await serviceCommand(home, 'install', serviceOptions())
    expect(report.lines.join('\n')).toContain('sudo loginctl enable-linger owner')
  })

  it('refuses before setup or pairing', async () => {
    const home = temporary('dashes-home-')
    const calls = fake()
    const setupMissing = await serviceCommand(home, 'install', serviceOptions())
    expect(setupMissing.ok).toBe(false)
    expect(setupMissing.lines.join('\n')).toContain('dashes setup')
    writeFileSync(join(home, 'config.json'), JSON.stringify(config))
    const pairMissing = await serviceCommand(home, 'install', serviceOptions())
    expect(pairMissing.ok).toBe(false)
    expect(pairMissing.lines.join('\n')).toContain('dashes pair')
    expect(calls).toEqual([])
  })

  it('writes and starts a launchd agent on macOS with escaped paths and a log in the state folder', async () => {
    const home = join(temporary('dashes-home-'), 'State Folder & Co')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'config.json'), JSON.stringify(config))
    writeFileSync(join(home, 'pair.json'), JSON.stringify({ userId: '1', chatId: '2', offset: 0 }))
    const options = serviceOptions({
      platform: 'darwin',
      nodePath: '/Applications/My Node & Co/node',
      cliPath: '/Applications/Dashes <dev>/dist/cli.js',
    })
    const calls = fake(starts(home))
    const report = await serviceCommand(home, 'install', options)
    expect(report.ok).toBe(true)
    const plist = join(options.userHome!, 'Library', 'LaunchAgents', 'com.dashes.service.plist')
    expect(calls.find((call) => call.args[0] === 'bootstrap')?.args).toEqual([
      'bootstrap',
      'gui/501',
      plist,
    ])
    const text = readFileSync(plist, 'utf8')
    expect(text).toContain('<string>/Applications/My Node &amp; Co/node</string>')
    expect(text).toContain('<string>/Applications/Dashes &lt;dev&gt;/dist/cli.js</string>')
    expect(text).toContain('<string>/home/owner/My State</string>')
    expect(text).toContain(`<string>${xmlEscape(join(home, 'service.log'))}</string>`)
    expect(text).toContain('<key>RunAtLoad</key>')
    expect(text).toContain('<key>SuccessfulExit</key>')
    expect(text).not.toContain('secret-token-value')
    if (process.platform === 'darwin') {
      const check = spawnSync('plutil', ['-lint', plist], { encoding: 'utf8' })
      expect(check.status).toBe(0)
    }
    expect(report.lines.join('\n')).toContain(join(home, 'service.log'))
  })

  it('says so when Dashes does not come up, and why that can be on a Mac', async () => {
    fake()
    const home = setupHome()
    const options = serviceOptions({ platform: 'darwin', startMs: 50 })
    const report = await serviceCommand(home, 'install', { ...options, cliPath: join(options.userHome!, 'Documents', 'dashes', 'cli.js') })
    expect(report.ok).toBe(false)
    expect(report.lines[0]).toContain('has not come up yet')
    expect(report.lines.at(-1)).toContain('allow it')
    const elsewhere = await serviceCommand(home, 'install', { ...options, platform: 'linux' })
    expect(elsewhere.lines.join()).not.toContain('allow it')
  })

  it('starts Dashes again after a crash and keeps what it says in the log', async () => {
    const home = temporary('dashes-supervised-')
    const cli = join(home, 'cli.mjs')
    // Crashes the first time and stops by itself the second.
    writeFileSync(
      cli,
      `import { existsSync, writeFileSync } from 'node:fs'
      const again = existsSync('${home}/ran')
      writeFileSync('${home}/ran', '')
      console.log((again ? 'second' : 'first') + ' ' + process.argv[2])
      process.exit(again ? 0 : 1)`,
    )
    const plist = launchdPlist(home, serviceOptions({ platform: 'darwin', nodePath: process.execPath, cliPath: cli }))
    const args = [...plist.split('ProgramArguments')[1]!.split('</array>')[0]!.matchAll(/<string>(.*)<\/string>/g)].map(([, arg]) => arg!)
    const ended = spawnSync(args[0]!, ['src/ops/supervisor.ts', ...args.slice(2)], { encoding: 'utf8' })
    expect(ended.status).toBe(0)
    expect(readFileSync(join(home, 'service.log'), 'utf8')).toBe('first run\nsecond run\n')
  }, 15_000)

  it('removes the unit and says where logs and status are', async () => {
    const home = setupHome()
    const options = serviceOptions()
    const calls = fake()
    await serviceCommand(home, 'install', options)
    const status = await serviceCommand(home, 'status', options)
    expect(status.ok).toBe(true)
    expect(status.lines.join('\n')).toContain('Logs: journalctl --user -u dashes.service')
    const before = calls.length
    const removed = await serviceCommand(home, 'remove', options)
    expect(removed.ok).toBe(true)
    expect(calls.slice(before).map((call) => call.args)).toEqual([
      ['--user', 'disable', '--now', 'dashes.service'],
      ['--user', 'daemon-reload'],
    ])
    expect(existsSync(join(options.userHome!, '.config', 'systemd', 'user', 'dashes.service'))).toBe(false)
  })

  it('reports launchd status and log location on macOS', async () => {
    const home = setupHome()
    const options = serviceOptions({ platform: 'darwin' })
    const calls = fake()
    await serviceCommand(home, 'install', options)
    calls.length = 0
    const status = await serviceCommand(home, 'status', options)
    expect(status.ok).toBe(true)
    expect(status.lines.join('\n')).toContain(`Logs: ${join(home, 'service.log')}`)
    expect(calls[0].args).toEqual(['print', 'gui/501/com.dashes.service'])
  })

  it('builds an escaped plist without needing to run it', () => {
    const home = setupHome()
    const plist = launchdPlist(home, {
      ...serviceOptions({ platform: 'darwin' }),
      cliPath: '/Users/me/My "Dashes"/dist/cli.js',
    })
    expect(plist).toContain('My &quot;Dashes&quot;')
  })
})

describe('health', () => {
  function healthSetup() {
    const home = setupHome()
    const store = new Store(join(home, 'state.sqlite'))
    store.set(HEARTBEAT_KEY, String(Date.now() - 30_000))
    store.exec("INSERT INTO outbox(body,status) VALUES ('one','queued')")
    store.exec("INSERT INTO outbox(body,status) VALUES ('two','queued')")
    store.exec("INSERT INTO outbox(body,status) VALUES ('three','sent')")
    store.close()
    writeFileSync(join(home, 'service.lock'), String(process.pid))
    return home
  }
  function healthyCalls(handler: (call: Call) => Answer = () => undefined) {
    return fake((call) => {
      const result = handler(call)
      if (result) return result
      return undefined
    })
  }

  it('reports each check with a passing exit code', async () => {
    const home = healthSetup()
    const calls = healthyCalls()
    const report = await health(home, {
      now: Date.now(),
      probeT3: async () => undefined,
      freeBytes: () => 100 * 1024 ** 3,
    })
    expect(report.ok).toBe(true)
    const text = report.lines.join('\n')
    expect(text).toContain(`Dashes: running (process ${process.pid})`)
    expect(text).toContain('Last sign of life: 30 seconds ago')
    expect(text).toContain('Docker: ok')
    expect(text).toContain('Docker images: ok')
    expect(text).toContain('T3: ok')
    expect(text).toContain('T3 sign-in: 10 days left')
    expect(text).toContain('Texts waiting to send: 2')
    expect(text).toContain('Disk: 100 GB free')
    expect(calls.map((call) => [call.file, ...call.args])).toContainEqual([
      '/opt/docker-bin/docker',
      'image',
      'inspect',
      'dashes-worker:dev',
      'dashes-browser:dev',
    ])
  })

  it('fails when Dashes is not running or has not worked recently', async () => {
    const home = healthSetup()
    fake()
    const check = {
      probeT3: async () => undefined,
      freeBytes: () => 100 * 1024 ** 3,
    }
    const now = Date.now()
    const noLock = temporary('dashes-empty-')
    writeFileSync(join(noLock, 'config.json'), JSON.stringify(config))
    const report = await health(noLock, { ...check, now })
    expect(report.ok).toBe(false)
    expect(report.lines.join('\n')).toContain('Dashes: not running')
    expect(report.lines.join('\n')).toContain('Last sign of life: never')
    const store = new Store(join(home, 'state.sqlite'))
    store.set(HEARTBEAT_KEY, String(now - 10 * 60_000))
    store.close()
    const stale = await health(home, { ...check, now })
    expect(stale.ok).toBe(false)
    expect(stale.lines.join('\n')).toContain('too long')

    writeFileSync(join(home, 'service.lock'), '999999')
    const crashed = await health(home, { ...check, now })
    expect(crashed.lines[0]).toBe('Dashes: not running, and it did not stop cleanly')
  })

  it('does not update the database it looks at', async () => {
    const home = healthSetup()
    healthyCalls()
    const db = new DatabaseSync(join(home, 'state.sqlite'))
    db.exec('PRAGMA user_version = 3')
    const report = await health(home, { probeT3: async () => undefined, freeBytes: () => 100 * 1024 ** 3 })
    expect(report.lines.join('\n')).toContain('Texts waiting to send: 2')
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 })
    db.close()
  })

  it('warns and fails under 5 GB free', async () => {
    const home = healthSetup()
    healthyCalls()
    const report = await health(home, {
      now: Date.now(),
      probeT3: async () => undefined,
      freeBytes: () => 2.5 * 1024 ** 3,
    })
    expect(report.ok).toBe(false)
    expect(report.lines.join('\n')).toContain('Disk: 2.5 GB free, low on space')
  })

  it('fails when Docker or an image is missing, or T3 does not answer', async () => {
    const home = healthSetup()
    fake(({ file, args }) => {
      if (file === '/opt/docker-bin/docker' && args[0] === 'version') return { status: 1, stderr: 'no docker' }
      if (file === '/opt/docker-bin/docker' && args[0] === 'image') return { status: 1 }
      return undefined
    })
    const report = await health(home, {
      now: Date.now(),
      probeT3: async () => {
        throw new Error('T3 down')
      },
      freeBytes: () => 100 * 1024 ** 3,
    })
    expect(report.ok).toBe(false)
    const text = report.lines.join('\n')
    expect(text).toContain('Docker: not answering')
    expect(text).toContain('Docker images: missing dashes-worker:dev or dashes-browser:dev')
    expect(text).toContain('T3: not answering (T3 down)')
  })

  it('reports a missing T3 sign-in and a missing database without crashing', async () => {
    const home = temporary('dashes-health-')
    writeFileSync(join(home, 'config.json'), JSON.stringify(config))
    fake()
    const report = await health(home, {
      now: Date.now(),
      probeT3: async () => undefined,
      freeBytes: () => 100 * 1024 ** 3,
    })
    expect(report.ok).toBe(false)
    const text = report.lines.join('\n')
    expect(text).toContain('T3 sign-in: missing')
    expect(text).toContain('T3: not checked without a sign-in')
    expect(text).toContain('Texts waiting to send: 0')
  })

  it('writes a sign of life about once a minute', async () => {
    const home = temporary('dashes-heartbeat-')
    const store = new Store(join(home, 'state.sqlite'))
    const stop = startHeartbeat(store, 10)
    expect(Number(store.get(HEARTBEAT_KEY))).toBeGreaterThan(0)
    const first = store.get(HEARTBEAT_KEY)
    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(Number(store.get(HEARTBEAT_KEY))).toBeGreaterThanOrEqual(Number(first))
    stop()
    store.close()
  })
})

describe('update', () => {
  const OLD = '1111111111111111111111111111111111111111'
  const NEW = '2222222222222222222222222222222222222222'

  interface Repo {
    root: string
    home: string
    head: string
  }
  function repoSetup() {
    const root = temporary('dashes-repo-')
    mkdirSync(join(root, 'dist'))
    writeFileSync(join(root, 'dist', 'cli.js'), 'old build')
    const home = setupHome()
    const store = new Store(join(home, 'state.sqlite'))
    store.set(HEARTBEAT_KEY, String(Date.now()))
    store.close()
    writeFileSync(join(home, 'service.lock'), String(process.pid))
    return { root, home, head: OLD }
  }

  function updateFake(
    repo: Repo,
    options: {
      sandboxChanged?: boolean
      status?: string
      failNewBuild?: boolean
      failDocker?: boolean
      noNewCommit?: boolean
      createPartialOnFail?: boolean
      neverUp?: boolean
    } = {},
  ) {
    const calls: Call[] = []
    let builds = 0
    setCommandRunner(async (file, args, commandOptions) => {
      const call = { file, args, options: commandOptions ?? {} }
      calls.push(call)
      const done = (status = 0, stdout = '', stderr = '') => ({ status, stdout, stderr })
      if (file === 'git') {
        const command = args[2]
        if (command === 'rev-parse' && args[3] === '--is-inside-work-tree') return done(0, 'true\n')
        if (command === 'rev-parse' && args[3] === 'HEAD') return done(0, `${repo.head}\n`)
        if (command === 'status') return done(0, options.status ?? '')
        if (command === 'pull') {
          if (!options.noNewCommit) repo.head = NEW
          return done(0)
        }
        if (command === 'diff') return done(0, options.sandboxChanged ? 'sandbox/worker.Dockerfile\n' : '')
        if (command === 'reset') {
          repo.head = OLD
          return done(0)
        }
        return done(0)
      }
      if (file === 'npx') return done(0)
      if (file === '/usr/bin/node' && args[1] === 'health') return done(0, 'Dashes: running\nDocker: ok\n')
      if (file === '/usr/bin/node') {
        const outDir = args[args.indexOf('--outDir') + 1]
        builds += 1
        const failing = options.failNewBuild && repo.head === NEW
        mkdirSync(outDir, { recursive: true })
        if (failing) {
          if (options.createPartialOnFail) writeFileSync(join(outDir, 'half.js'), 'half written')
          return done(2, '', 'type error')
        }
        writeFileSync(join(outDir, 'cli.js'), `build ${repo.head}`)
        return done(0)
      }
      if (file === '/opt/docker-bin/docker') {
        if (args[0] === 'build') {
          if (options.failDocker && args.includes('dashes-browser:dev')) return done(1, '', 'docker failed')
          return done(0)
        }
        return done(0)
      }
      if (file === 'systemctl' && !options.neverUp) startHeartbeat(new Store(join(repo.home, 'state.sqlite')))()
      return done(0)
    })
    return { calls, builds: () => builds }
  }

  function updateOptions(repo: Repo) {
    return {
      root: repo.root,
      nodePath: '/usr/bin/node',
      platform: 'linux' as const,
      userHome: temporary('dashes-user-'),
      probeT3: async () => undefined,
      freeBytes: () => 100 * 1024 ** 3,
    }
  }

  it('pulls, installs, builds into a swap folder, rebuilds images and restarts', async () => {
    const repo = repoSetup()
    const options = updateOptions(repo)
    const unit = join(options.userHome, '.config', 'systemd', 'user', 'dashes.service')
    mkdirSync(join(options.userHome, '.config', 'systemd', 'user'), { recursive: true })
    writeFileSync(unit, '')
    const faked = updateFake(repo, { sandboxChanged: true })
    const report = await update(repo.home, options)
    expect(report.ok).toBe(true)
    const text = report.lines.join('\n')
    expect(text).toContain('Updated from 1111111 to 2222222.')
    expect(text).toContain('Rebuilt the Docker images.')
    expect(text).toContain('Restarted the Dashes service.')
    expect(text).toContain('Docker: ok')
    expect(readFileSync(join(repo.root, 'dist', 'cli.js'), 'utf8')).toBe(`build ${NEW}`)
    expect(existsSync(join(repo.root, `.dist-next-${process.pid}`))).toBe(false)
    expect(faked.calls.map((call) => call.args)).toContainEqual([
      '--yes',
      'pnpm@10.34.9',
      'install',
      '--frozen-lockfile',
    ])
    expect(faked.calls.map((call) => call.args)).toContainEqual([
      'build',
      '-t',
      'dashes-worker:dev',
      '-f',
      'sandbox/worker.Dockerfile',
      'sandbox',
    ])
    expect(faked.calls.map((call) => call.args)).toContainEqual(['--user', 'restart', 'dashes.service'])
  })

  it('says so when the new version does not come up', async () => {
    const repo = repoSetup()
    const options = updateOptions(repo)
    mkdirSync(join(options.userHome, '.config', 'systemd', 'user'), { recursive: true })
    writeFileSync(join(options.userHome, '.config', 'systemd', 'user', 'dashes.service'), '')
    updateFake(repo, { neverUp: true })
    const report = await update(repo.home, { ...options, startMs: 100 })
    expect(report.ok).toBe(false)
    expect(report.lines.join('\n')).toContain('has not come up yet')
  })

  it('skips the Docker build when sandbox/ did not change', async () => {
    const repo = repoSetup()
    const faked = updateFake(repo, { sandboxChanged: false })
    const report = await update(repo.home, updateOptions(repo))
    expect(report.ok).toBe(true)
    expect(report.lines.join('\n')).not.toContain('Rebuilt the Docker images.')
    expect(faked.calls.some((call) => call.args[0] === 'build')).toBe(false)
  })

  it('refuses outside a git checkout or with local changes', async () => {
    const repo = repoSetup()
    fake(({ file }) => {
      if (file === 'git') return { status: 128, stderr: 'not a git repository' }
      return undefined
    })
    const notGit = await update(repo.home, updateOptions(repo))
    expect(notGit.ok).toBe(false)
    expect(notGit.lines.join('\n')).toContain('not a git checkout')
    const dirty = repoSetup()
    const { calls } = updateFake(dirty, { status: ' M README.md\n' })
    const report = await update(dirty.home, updateOptions(dirty))
    expect(report.ok).toBe(false)
    expect(report.lines.join('\n')).toContain('local changes')
    expect(calls.some((call) => call.file === 'git' && call.args[2] === 'pull')).toBe(false)
  })

  it('goes back to the old commit and builds it again when the new build fails', async () => {
    const repo = repoSetup()
    const options = updateOptions(repo)
    const faked = updateFake(repo, { failNewBuild: true, createPartialOnFail: true, sandboxChanged: true })
    const report = await update(repo.home, options)
    expect(report.ok).toBe(false)
    expect(repo.head).toBe(OLD)
    const text = report.lines.join('\n')
    expect(text).toContain('Build failed.')
    expect(text).toContain(`Built 1111111 again.`)
    expect(readFileSync(join(repo.root, 'dist', 'cli.js'), 'utf8')).toBe(`build ${OLD}`)
    expect(existsSync(join(repo.root, 'dist', 'half.js'))).toBe(false)
    expect(faked.calls.some((call) => call.file === 'systemctl' && call.args[1] === 'restart')).toBe(false)
    expect(faked.calls.some((call) => call.args[2] === 'reset' && call.args[3] === '--hard' && call.args[4] === OLD)).toBe(
      true,
    )
    expect(faked.builds()).toBe(2)
  })

  it('rolls back when the Docker image build fails', async () => {
    const repo = repoSetup()
    const faked = updateFake(repo, { failDocker: true, sandboxChanged: true })
    const report = await update(repo.home, updateOptions(repo))
    expect(report.ok).toBe(false)
    expect(repo.head).toBe(OLD)
    expect(report.lines.join('\n')).toContain('Docker image build failed.')
    expect(readFileSync(join(repo.root, 'dist', 'cli.js'), 'utf8')).toBe(`build ${OLD}`)
    expect(faked.calls.some((call) => call.file === 'systemctl' && call.args[1] === 'restart')).toBe(false)
    expect(faked.calls.filter((call) => call.file === '/opt/docker-bin/docker' && call.args[0] === 'build').length).toBe(4)
  })

  it('skips install and build when already up to date and still runs health', async () => {
    const repo = repoSetup()
    const faked = updateFake(repo, { noNewCommit: true })
    const report = await update(repo.home, updateOptions(repo))
    expect(report.ok).toBe(true)
    expect(report.lines.join('\n')).toContain('Already up to date (1111111).')
    expect(report.lines.join('\n')).toContain('Docker: ok')
    expect(faked.calls.some((call) => call.file === 'npx')).toBe(false)
    expect(faked.builds()).toBe(0)
  })
})
