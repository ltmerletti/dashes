import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { workspaceOperation, type WorkspaceRun } from '../src/workspace/docker-workspace.js'
import { bindPiWorkspace, callPiWorkspace } from '../src/workspace/pi-binding.js'
import workspaceExtension, { piWorkspaceArgs } from '../src/workspace/pi-extension.js'

const socketTests = process.env.DASHES_PI_SOCKET_SMOKE === '1' || Boolean(process.env.DASHES_PI_BINARY)

function fixture(stdout: string) {
  const aborter = new AbortController()
  const run = {
    signal: aborter.signal,
    execute: vi.fn<WorkspaceRun['execute']>(async () => ({ exitCode: 0, stdout, stderr: '' })),
    checkpoint: async () => undefined,
    cancel: async () => {
      aborter.abort()
    },
  } satisfies WorkspaceRun
  return run
}

test.runIf(socketTests)(
  'two private Pi sockets stay bound to their original runs and revoke on close',
  async () => {
    const a = fixture('job-a')
    const b = fixture('job-b')
    const [left, right] = await Promise.all([bindPiWorkspace(a), bindPiWorkspace(b)])
    try {
      const op = { op: 'read', path: 'same-name' } as const
      const replies = await Promise.all([
        callPiWorkspace(left.socketPath, op),
        callPiWorkspace(right.socketPath, op),
      ])
      expect(replies.map(({ stdout }) => stdout)).toEqual(['job-a', 'job-b'])
      const rejected = await new Promise<string>((resolve, reject) => {
        const socket = connect(left.socketPath)
        const chunks: Buffer[] = []
        socket.on('data', (chunk: Buffer) => chunks.push(chunk))
        socket.once('error', reject)
        socket.once('end', () => resolve(Buffer.concat(chunks).toString()))
        socket.end(JSON.stringify({ ...op, workspaceId: 'job-b' }))
      })
      expect(JSON.parse(rejected)).toHaveProperty('error')
      expect(a.execute).toHaveBeenCalledTimes(1)
      expect(b.execute).toHaveBeenCalledTimes(1)

      await a.cancel()
      await left.close()
      await expect(callPiWorkspace(left.socketPath, op)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await callPiWorkspace(right.socketPath, op)).stdout).toBe('job-b')
    } finally {
      await Promise.all([left.close(), right.close()])
    }
  },
)

test('the Pi extension fails closed without a bound socket', () => {
  const old = process.env.DASHES_PI_WORKSPACE_SOCKET
  try {
    delete process.env.DASHES_PI_WORKSPACE_SOCKET
    const registerTool = vi.fn()
    expect(() => workspaceExtension({ registerTool })).toThrow(/connection is missing/)
    expect(registerTool).not.toHaveBeenCalled()
    expect(piWorkspaceArgs('/empty/pi-agent')).toEqual(
      expect.arrayContaining([
        '--no-builtin-tools',
        '--no-extensions',
        '--no-mcp',
        '--no-approve',
        '--no-context-files',
        'workspace_shell,workspace_read,workspace_write,workspace_look,workspace_list',
      ]),
    )
  } finally {
    if (old !== undefined) process.env.DASHES_PI_WORKSPACE_SOCKET = old
  }
})

test.runIf(socketTests)(
  'the Pi extension registers only workspace tools and captures its socket at load',
  async () => {
    const run = fixture('file content')
    const binding = await bindPiWorkspace(run)
    const old = process.env.DASHES_PI_WORKSPACE_SOCKET
    try {
      const registerTool = vi.fn<Parameters<typeof workspaceExtension>[0]['registerTool']>()
      process.env.DASHES_PI_WORKSPACE_SOCKET = binding.socketPath
      workspaceExtension({ registerTool })
      delete process.env.DASHES_PI_WORKSPACE_SOCKET
      const tools = registerTool.mock.calls.map(([tool]) => tool)
      expect(tools.map(({ name }) => name)).toEqual([
        'workspace_shell',
        'workspace_read',
        'workspace_write',
        'workspace_look',
        'workspace_list',
      ])
      const read = tools.find(({ name }) => name === 'workspace_read')!
      await expect(read.execute('read-1', { path: 'example' })).resolves.toMatchObject({ isError: false })
      expect(run.execute).toHaveBeenCalledWith({ op: 'read', path: 'example' }, expect.any(AbortSignal))
      await expect(read.execute('read-2', { path: 'example', hostPath: '/etc' })).rejects.toThrow()
      expect(run.execute).toHaveBeenCalledTimes(1)
    } finally {
      if (old === undefined) delete process.env.DASHES_PI_WORKSPACE_SOCKET
      else process.env.DASHES_PI_WORKSPACE_SOCKET = old
      await binding.close()
    }
  },
)

test.runIf(Boolean(process.env.DASHES_PI_BINARY))(
  'the installed Pi CLI loads only the restricted model tools offline',
  async () => {
    const run = fixture('offline')
    const binding = await bindPiWorkspace(run)
    const directory = await mkdtemp(join(tmpdir(), 'dashes-pi-probe-'))
    try {
      const agent = join(directory, 'agent')
      const probe = join(directory, 'probe.mjs')
      await writeFile(
        probe,
        `
      export default function (pi) {
        pi.on('session_start', () => {
          process.stderr.write('DASHES_ACTIVE_TOOLS ' + JSON.stringify(pi.getActiveTools()) + '\\n')
        })
      }
    `,
      )
      const args = piWorkspaceArgs(agent).map((arg) =>
        arg.endsWith('/pi-extension.ts') ? arg.replace('/src/', '/dist/').replace(/\.ts$/, '.js') : arg,
      )
      const child = spawn(process.env.DASHES_PI_BINARY!, [...args, '--extension', probe, '--mode', 'rpc'], {
        cwd: directory,
        env: {
          PATH: process.env.PATH,
          HOME: directory,
          PI_CODING_AGENT_DIR: agent,
          DASHES_PI_WORKSPACE_SOCKET: binding.socketPath,
        },
      })
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
      let stderr = ''
      let stdout = ''
      try {
        const evidence = await new Promise<string>((resolve, reject) => {
          child.once('error', reject)
          child.stdin.once('error', reject)
          child.stderr.on('data', (data: Buffer) => {
            stderr += data.toString()
          })
          child.stdout.on('data', (data: Buffer) => {
            stdout += data.toString()
            if (stdout.includes('"id":"probe"') && stdout.includes('\n')) child.stdin.end()
          })
          child.once('close', (code) => {
            if (code === 0) resolve(stderr)
            else reject(new Error(`Pi stopped with ${code}: ${stderr}\n${stdout}`))
          })
          child.stdin.write('{"id":"probe","type":"get_state"}\n')
        })
        expect(stdout).toContain('"success":true')
        const match = /^DASHES_ACTIVE_TOOLS (.+)$/m.exec(evidence)
        expect(match, evidence).not.toBeNull()
        expect(JSON.parse(match![1]).sort()).toEqual([
          'workspace_list',
          'workspace_look',
          'workspace_read',
          'workspace_shell',
          'workspace_write',
        ])
      } finally {
        clearTimeout(timer)
      }
    } finally {
      await binding.close()
      await rm(directory, { recursive: true, force: true })
    }
  },
  15_000,
)

test('a path may start with /workspace, but not lead out of it', () => {
  const path = (value: string) => {
    const read = workspaceOperation.safeParse({ op: 'read', path: value })
    return read.success && 'path' in read.data ? read.data.path : undefined
  }
  expect(path('/workspace/notes/a.md')).toBe('notes/a.md')
  expect(path('./a.md')).toBe('a.md')
  for (const outside of ['/etc/passwd', '/workspace/../etc/passwd', '../a', '/workspaces/a', '/workspace//etc'])
    expect(path(outside)).toBeUndefined()
  expect(workspaceOperation.parse({ op: 'list', path: '/workspace' })).toEqual({ op: 'list', path: '.' })
})
