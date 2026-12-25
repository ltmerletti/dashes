import { mkdtemp, open, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { dockerCli, DockerInterrupted, type DockerRequest } from '../src/workspace/docker-cli.js'
import { DockerWorkspace, type DockerWorkspaceOptions } from '../src/workspace/docker-workspace.js'
import { SOCKET_TIMEOUT_MS } from '../src/workspace/pi-binding.js'

const IMAGE_ID = 'sha256:' + '3'.repeat(64)
const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const ok = (stdout = '', stderr = '') => ({
  code: 0,
  stdout: Buffer.from(stdout),
  stderr: Buffer.from(stderr),
})

function networkReply(args: readonly string[]) {
  if (args[0] === 'network' && args[1] === 'inspect') {
    const netName = args.at(-1)!
    if (netName === 'bridge') {
      return ok(JSON.stringify({ IPAM: { Config: [{ Subnet: '172.17.0.0/16', Gateway: '172.17.0.1' }] } }))
    }
    const proxyName = netName.replace('dashes-net-', 'dashes-proxy-')
    return ok(
      JSON.stringify({
        IPAM: { Config: [{ Subnet: '172.30.0.0/24', Gateway: '172.30.0.1' }] },
        Containers: {
          p1: { Name: proxyName, IPv4Address: '172.30.0.2/24' },
        },
      }),
    )
  }
  return undefined
}

async function harness(
  handle: DockerRequest = async () => ok(),
  extra: Partial<DockerWorkspaceOptions> = {},
) {
  const stateDir = await mkdtemp(join(tmpdir(), 'dashes-workspace-unit-'))
  dirs.push(stateDir)
  const docker = vi.fn<DockerRequest>(async (args, limits) => {
    if (args[0] === 'image') return ok(IMAGE_ID + ' linux 0\n')
    const result = await handle(args, limits)
    if (!limits.outputFile) return result
    await limits.outputFile.writeFile(result.stdout)
    return { ...result, stdout: Buffer.alloc(0) }
  })
  const workspace = new DockerWorkspace({ stateDir, requestLimit: 2, ...extra }, docker)
  return { workspace, docker, stateDir }
}

test('validates scope before Docker dispatch and passes only container commands to Docker', async () => {
  const { workspace, docker } = await harness()
  await expect(workspace.open('../test')).rejects.toThrow()
  expect(docker).not.toHaveBeenCalled()

  const run = await workspace.open('job-1')
  try {
    const create = docker.mock.calls.find(([args]) => args[0] === 'create')?.[0]
    expect(create).toEqual(
      expect.arrayContaining([
        '--pull=never',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges=true',
        '--pids-limit=256',
        '--memory=512m',
        '--memory-swap=512m',
        '--cpus=1',
        IMAGE_ID,
        '900',
      ]),
    )
    expect(create?.some((flag) => flag.startsWith('--tmpfs=/workspace:') && flag.includes('size=128m'))).toBe(
      true,
    )
    expect(create?.some((flag) => flag.startsWith('--tmpfs=/tmp:') && flag.includes('size=64m'))).toBe(true)
    expect(create?.some((flag) => /^--(volume|mount|privileged|device)/.test(flag))).toBe(false)
    const before = docker.mock.calls.length
    await expect(run.execute({ op: 'read', path: '../../test' })).rejects.toThrow()
    await expect(run.execute({ op: 'write', path: '/tmp/probe', content: '' })).rejects.toThrow()
    await expect(run.execute({ op: 'write', path: 'big', content: 'é'.repeat(32_769) })).rejects.toThrow()
    expect(docker.mock.calls).toHaveLength(before)
    await run.execute({ op: 'shell', command: 'printf "%s" "$HOME"' })
    const [exec] = docker.mock.lastCall!
    expect(exec.slice(0, 5)).toEqual(['exec', '--user', '1000:1000', '--workdir', '/workspace'])
    expect(exec.slice(5, 7)).toEqual(['--env', expect.stringMatching(/^DASHES_OP=[0-9a-f-]{36}$/)])
    expect(exec.slice(-3)).toEqual(['/bin/sh', '-c', 'umask 077\nprintf "%s" "$HOME"'])
    await run.execute({ op: 'list', path: '.' })
    await expect(run.execute({ op: 'list', path: '.' })).rejects.toThrow(/operation limit/)
  } finally {
    await run.cancel()
  }
})

test('validates configurable limits and pi socket timeout covers max command timeout', async () => {
  const { stateDir, workspace, docker } = await harness(async () => ok(), {
    runSeconds: 1800,
    commandTimeoutMs: 300_000,
    requestLimit: 500,
    memoryMb: 1024,
    cpus: 2,
    pidsLimit: 512,
    workspaceSizeMb: 256,
    tmpSizeMb: 128,
  })
  expect(SOCKET_TIMEOUT_MS).toBeGreaterThan(300_000)
  const run = await workspace.open('custom')
  try {
    const create = docker.mock.calls.find(([args]) => args[0] === 'create')?.[0]
    expect(create).toEqual(
      expect.arrayContaining([
        '--pids-limit=512',
        '--memory=1024m',
        '--memory-swap=1024m',
        '--cpus=2',
        '1800',
      ]),
    )
    expect(create?.some((flag) => flag.startsWith('--tmpfs=/workspace:') && flag.includes('size=256m'))).toBe(
      true,
    )
    expect(create?.some((flag) => flag.startsWith('--tmpfs=/tmp:') && flag.includes('size=128m'))).toBe(true)
  } finally {
    await run.cancel()
  }
  expect(() => new DockerWorkspace({ stateDir, runSeconds: 32_401 })).toThrow()
  expect(() => new DockerWorkspace({ stateDir, commandTimeoutMs: 300_001 })).toThrow()
  expect(() => new DockerWorkspace({ stateDir, memoryMb: 32 })).toThrow()
  expect(() => new DockerWorkspace({ stateDir, cpus: 0 })).toThrow()
  expect(() => new DockerWorkspace({ stateDir, pidsLimit: 8 })).toThrow()
  expect(() => new DockerWorkspace({ stateDir, workspaceSizeMb: 2 })).toThrow()
  expect(() => new DockerWorkspace({ stateDir, tmpSizeMb: 2 })).toThrow()
  expect(() => new DockerWorkspace({ stateDir, requestLimit: 0 })).toThrow()
  expect(() => new DockerWorkspace({ stateDir, egress: { maxConnections: 0 } })).toThrow()
})

test('egress mode creates internal network, locked-down proxy, and cleans up everything', async () => {
  const { workspace, docker } = await harness(
    async (args) => networkReply(args) ?? ok(),
    { egress: { maxConnections: 16, maxTotalBytes: 1_048_576 } },
  )
  const run = await workspace.open('egress-job')
  const netCreate = docker.mock.calls.find(([args]) => args[0] === 'network' && args[1] === 'create')?.[0]
  expect(netCreate).toEqual(
    expect.arrayContaining(['network', 'create', '--internal', '--opt=com.docker.network.bridge.gateway_mode_ipv4=isolated']),
  )
  const networkName = netCreate!.at(-1)!
  const creates = docker.mock.calls.filter(([args]) => args[0] === 'create').map(([args]) => args)
  expect(creates).toHaveLength(2)
  const [proxyCreate, workerCreate] = creates
  expect(proxyCreate).toEqual(
    expect.arrayContaining([
      '--label',
      'dashes.workspace=true',
      `--network=${networkName}`,
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges=true',
      '--user=1000:1000',
      '--allowed-client-subnet',
      '172.30.0.0/24',
      '--max-connections',
      '16',
      '--max-total-bytes',
      '1048576',
    ]),
  )
  expect(proxyCreate).toContain('172.17.0.1,172.30.0.1')
  const proxyName = proxyCreate[proxyCreate.indexOf('--name') + 1]
  expect(workerCreate).toEqual(
    expect.arrayContaining([
      `--network=${networkName}`,
      '--env=HTTP_PROXY=http://172.30.0.2:3128',
      '--env=HTTPS_PROXY=http://172.30.0.2:3128',
      '--env=http_proxy=http://172.30.0.2:3128',
      '--env=https_proxy=http://172.30.0.2:3128',
    ]),
  )
  const workerName = workerCreate[workerCreate.indexOf('--name') + 1]
  expect(docker.mock.calls.some(([args]) => args[0] === 'network' && args[1] === 'connect' && args[2] === 'bridge' && args[3] === proxyName)).toBe(true)

  await run.cancel()
  const removals = docker.mock.calls.slice(-3).map(([args]) => args)
  expect(removals).toEqual([
    ['rm', '--force', workerName],
    ['rm', '--force', proxyName],
    ['network', 'rm', networkName],
  ])
})

test('egress provisioning failure cleans up proxy and network', async () => {
  const { workspace, docker, stateDir } = await harness(
    async (args) => {
      if (args[0] === 'create' && String(args[args.indexOf('--name') + 1]).startsWith('dashes-worker-')) {
        return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('create boom') }
      }
      return networkReply(args) ?? ok()
    },
    { egress: true },
  )
  await expect(workspace.open('fail-egress')).rejects.toThrow(/create boom/)
  const rmCalls = docker.mock.calls.filter(([args]) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm'))
  expect(rmCalls.length).toBe(3)
  await expect(readFile(join(stateDir, 'fail-egress.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('does not run a host command when Docker is missing', async () => {
  const { stateDir } = await harness()
  const workspace = new DockerWorkspace({ stateDir, binary: join(stateDir, 'absent-docker') })
  await expect(workspace.open('job')).rejects.toMatchObject({ code: 'ENOENT' })
})

test('command timeout and output overflow return recoverable errors and kill command processes', async () => {
  let execCount = 0
  const { workspace, docker } = await harness(
    async (args) => {
      if (args[0] === 'exec' && args.at(-2) === 'kill') return ok()
      if (args[0] === 'exec') {
        execCount++
        if (execCount === 1) throw new DockerInterrupted('timed out', 'timeout')
        if (execCount === 2) throw new DockerInterrupted('too much output', 'output')
        return ok('recovered')
      }
      return ok()
    },
    { requestLimit: 5, commandTimeoutMs: 500 },
  )
  const run = await workspace.open('recover')
  try {
    const timedOut = await run.execute({ op: 'shell', command: 'sleep 99' })
    expect(timedOut.exitCode).toBe(124)
    expect(timedOut.stderr).toMatch(/timed out/)
    const overflow = await run.execute({ op: 'shell', command: 'yes' })
    expect(overflow.exitCode).toBe(125)
    expect(overflow.stderr).toMatch(/output limit/)
    expect(docker.mock.calls.filter(([args]) => args[0] === 'rm')).toHaveLength(0)
    const kills = docker.mock.calls.filter(([args]) => args[0] === 'exec' && args.at(-2) === 'kill')
    expect(kills).toHaveLength(2)
    const after = await run.execute({ op: 'shell', command: 'echo recovered' })
    expect(after.exitCode).toBe(0)
    expect(after.stdout).toBe('recovered')
  } finally {
    await run.cancel()
  }
})

test('interrupting a command with non-recoverable error forces removal before reopening', async () => {
  const { workspace, docker } = await harness(async (args) => {
    if (args[0] === 'exec') throw new DockerInterrupted('output limit')
    return ok()
  })
  const run = await workspace.open('job')
  const name = docker.mock.calls.find(([args]) => args[0] === 'start')?.[0][1]
  await expect(run.execute({ op: 'shell', command: 'lots of output' })).rejects.toThrow(/output limit/)
  expect(docker.mock.lastCall?.[0]).toEqual(['rm', '--force', name])
  await expect(run.execute({ op: 'list', path: '.' })).rejects.toThrow(/closed/)
  const next = await workspace.open('job')
  await next.cancel()
})

test('an ambiguous Docker create keeps its lock, and the next run cleans up first', async () => {
  let stuck = true
  const { workspace, stateDir, docker } = await harness(async (args) => {
    if (args[0] === 'create' && stuck) throw new DockerInterrupted('create timeout')
    if (args[0] === 'rm' && stuck)
      return {
        code: 1,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from('Error response from daemon: No such container: ' + args[2]),
      }
    return ok()
  })
  await expect(workspace.open('job')).rejects.toThrow(/create timeout/)
  const lock = await readFile(join(stateDir, 'job.lock'), 'utf8')
  stuck = false
  docker.mockClear()
  const run = await workspace.open('job')
  expect(docker.mock.calls.some(([args]) => args[0] === 'rm' && lock.startsWith(args[2]))).toBe(true)
  await expect(workspace.open('job')).rejects.toThrow(/already has a run/)
  await run.cancel()
})

test('restores only the checkpoint explicitly promoted by the controller and logs warnings', async () => {
  let restored: string | undefined
  let snapshots = 0
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const { workspace, stateDir } = await harness(async (args, limits) => {
    if (args.at(-1) === 'restore') restored = await readFile(limits.inputFile!, 'utf8')
    if (args.at(-1) === 'snapshot') return ok('snapshot ' + ++snapshots, "warning: skipped symlink 'link'\n")
    return ok()
  })

  const first = await workspace.open('job')
  await first.checkpoint()
  expect(warn).toHaveBeenCalledWith("warning: skipped symlink 'link'")
  expect(await readFile(join(stateDir, 'job.tar'), 'utf8')).toBe('snapshot 1')
  const second = await workspace.open('job')
  expect(restored).toBe('snapshot 1')
  await second.cancel()
  expect(await readFile(join(stateDir, 'job.tar'), 'utf8')).toBe('snapshot 1')
  expect(snapshots).toBe(1)
})

test('deletes the saved files of a Job, but not while a run has them open', async () => {
  const { workspace, stateDir } = await harness(async (args) => (args.at(-1) === 'snapshot' ? ok('mail') : ok()))
  const run = await workspace.open('job')
  await expect(workspace.forget('job')).rejects.toThrow(/still open/)
  await run.checkpoint()
  await workspace.forget('job')
  await expect(readFile(join(stateDir, 'job.tar'))).rejects.toMatchObject({ code: 'ENOENT' })
  await workspace.forget('job')
  await expect(workspace.forget('../job')).rejects.toThrow()
})

test('does not publish a staged checkpoint if container removal fails', async () => {
  let down = true
  const { workspace, stateDir } = await harness(async (args) => {
    if (args[0] === 'rm' && down) return { ...ok(), code: 1, stderr: Buffer.from('daemon unavailable') }
    if (args.at(-1) === 'snapshot') return ok('new archive')
    return ok()
  })
  const run = await workspace.open('job')
  await expect(run.checkpoint()).rejects.toThrow(/daemon unavailable/)
  await expect(readFile(join(stateDir, 'job.tar'))).rejects.toMatchObject({ code: 'ENOENT' })
  down = false
  const next = await workspace.open('job')
  await next.cancel()
})

test('keeps a finished snapshot when the turn runs out of time while the sandbox is removed', async () => {
  const turn = new AbortController()
  const { workspace, stateDir } = await harness(async (args) => {
    if (args.at(-1) === 'snapshot') return ok('done')
    if (args[0] === 'rm') turn.abort()
    return ok()
  })
  const run = await workspace.open('job', turn.signal)
  await run.checkpoint()
  expect(await readFile(join(stateDir, 'job.tar'), 'utf8')).toBe('done')
})

describe('files too big for memory', () => {
  /** Stands in for the Docker CLI. It copies its input to its output. */
  async function copier() {
    const dir = await mkdtemp(join(tmpdir(), 'dashes-cli-unit-'))
    dirs.push(dir)
    const binary = join(dir, 'docker')
    await writeFile(binary, '#!/bin/sh\ncat\n', { mode: 0o700 })
    return { dir, docker: dockerCli(binary, join(dir, 'docker.sock'), dir) }
  }
  const MB = 1024 ** 2

  test('go to and from Docker without being loaded', async () => {
    const { dir, docker } = await copier()
    const from = join(dir, 'from')
    await writeFile(from, 'start')
    await truncate(from, 600 * MB)
    const to = await open(join(dir, 'to'), 'wx+')
    let most = 0
    const before = process.memoryUsage().rss
    const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss - before)), 5)
    try {
      const limits = { timeoutMs: 60_000, outputBytes: 700 * MB, inputFile: from, outputFile: to }
      expect(await docker([], limits)).toMatchObject({ code: 0, stdout: Buffer.alloc(0) })
      expect((await to.stat()).size).toBe(600 * MB)
      expect((await to.read(Buffer.alloc(5), 0, 5, 0)).buffer.toString()).toBe('start')
    } finally {
      clearInterval(watch)
      await to.close()
    }
    expect(most).toBeLessThan(200 * MB)
  }, 60_000)

  test('are cut off at the limit', async () => {
    const { dir, docker } = await copier()
    const from = join(dir, 'from')
    await writeFile(from, '')
    await truncate(from, 8 * MB)
    const to = await open(join(dir, 'to'), 'wx+')
    try {
      await expect(
        docker([], { timeoutMs: 10_000, outputBytes: MB, inputFile: from, outputFile: to }),
      ).rejects.toMatchObject({ reason: 'output' })
      expect((await to.stat()).size).toBeLessThanOrEqual(MB)
    } finally {
      await to.close()
    }
  })

  test('fail clearly when the file cannot be read', async () => {
    const { dir, docker } = await copier()
    await expect(
      docker([], { timeoutMs: 10_000, outputBytes: MB, inputFile: join(dir, 'gone') }),
    ).rejects.toThrow('Could not read Docker input')
  })
})

test('the browser that signs in is another user with a folder of its own, and starts without secrets', async () => {
  const { workspace, docker } = await harness(undefined, { loginSizeMb: 64 })
  const run = await workspace.open('job')
  const create = docker.mock.calls.find(([args]) => args[0] === 'create')![0]
  expect(create.find((flag) => flag.startsWith('--tmpfs=/login:'))).toMatch(/size=64m,uid=1001,gid=1001,mode=0711$/)
  expect(create.find((flag) => flag.startsWith('--tmpfs=/tmp:'))).toMatch(/uid=0,gid=0,mode=1777$/)
  const answer = async () => 'x'
  run.serveLogins!(answer)
  const [args, limits] = docker.mock.calls.at(-1)!
  expect(args).toEqual(expect.arrayContaining(['--user', '1001:1001', 'HOME=/login', '/opt/browser/login-server.js']))
  expect(limits.answer).toBe(answer)
  // It runs beside the worker's commands and does not count as one.
  expect((await run.execute({ op: 'shell', command: 'true' })).exitCode).toBe(0)
  await run.cancel()
})

test('answers a program line by line', async () => {
  const asked: string[] = []
  const script = join(await mkdtemp(join(tmpdir(), 'dashes-answer-')), 'docker')
  dirs.push(join(script, '..'))
  await writeFile(script, '#!/bin/sh\necho one; read a; echo "$a two"; read b; test "$b" = 2\n', { mode: 0o755 })
  const result = await dockerCli(script, '/unused', '/unused')([], {
    timeoutMs: 5000,
    outputBytes: 1000,
    answer: async (line) => String(asked.push(line)),
  })
  expect(asked).toEqual(['one', '1 two'])
  expect(result.code).toBe(0)
})
