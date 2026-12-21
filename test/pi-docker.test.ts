import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { DockerWorkspace, type WorkspaceRun } from '../src/workspace/docker-workspace.js'
import { bindPiWorkspace } from '../src/workspace/pi-binding.js'
import { piWorkspaceArgs } from '../src/workspace/pi-extension.js'

// Execute the registered tool callback from a trusted test hook inside Pi. This
// exercises the process boundary without selecting a provider or spending tokens.
async function runProbe(run: WorkspaceRun, command: string) {
  const binding = await bindPiWorkspace(run)
  const dir = await mkdtemp(join(tmpdir(), 'dashes-worker-probe-'))
  try {
    const source = pathToFileURL(resolve('dist/workspace/pi-extension.js')).href
    const hook = join(dir, 'probe.mjs')
    await writeFile(
      hook,
      `
      import extension from ${JSON.stringify(source)}
      export default function (pi) {
        let shell
        extension({registerTool(tool) {
          pi.registerTool(tool)
          if (tool.name === 'workspace_shell') shell = tool
        }})
        pi.on('session_start', async () => {
          const reply = await shell.execute('test', {command: ${JSON.stringify(command)}})
          process.stderr.write('DASHES_REPLY ' + reply.content[0].text + '\\n')
        })
      }
    `,
    )
    const args = piWorkspaceArgs(join(dir, 'agent'))
    args[args.indexOf('--extension') + 1] = hook
    const child = spawn(process.env.DASHES_PI_BINARY!, [...args, '--mode', 'rpc'], {
      cwd: dir,
      timeout: 15_000,
      killSignal: 'SIGKILL',
      env: { HOME: dir, PATH: process.env.PATH, DASHES_PI_WORKSPACE_SOCKET: binding.socketPath },
    })
    const data = await new Promise<string>((done, fail) => {
      let stderr = '',
        stdout = ''
      child.once('error', fail)
      child.stdin.once('error', fail)
      child.stderr.on('data', (chunk) => {
        stderr += chunk
      })
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        if (stdout.includes('"id":"ready"')) child.stdin.end()
      })
      child.once('close', (code) =>
        code === 0 ? done(stderr) : fail(new Error('Pi probe failed: ' + stderr)),
      )
      child.stdin.write('{"id":"ready","type":"get_state"}\n')
    })
    const match = /^DASHES_REPLY (.+)$/m.exec(data)
    if (!match) throw new Error('Tool returned no data: ' + data)
    const response = JSON.parse(match[1])
    expect(response.exitCode, response.stderr).toEqual(0)
    return response.stdout.trim()
  } finally {
    await binding.close()
    await rm(dir, { recursive: true, force: true })
  }
}

it.runIf(process.env.DASHES_DOCKER_SMOKE === '1' && !!process.env.DASHES_PI_BINARY)(
  'two Pi CLI processes execute through independent Docker bindings and reopen one checkpoint',
  async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-two-pi-'))
    const workspace = new DockerWorkspace({
      stateDir,
      image: process.env.DASHES_WORKSPACE_IMAGE,
      socket: process.env.DASHES_DOCKER_SOCKET,
      binary: process.env.DASHES_DOCKER_BINARY,
    })
    const runs: WorkspaceRun[] = []
    async function open(id: string) {
      const run = await workspace.open(id)
      runs.push(run)
      return run
    }
    try {
      const a = await open('a')
      const b = await open('b')
      const markers = await Promise.all([
        runProbe(a, 'test -z "$DASHES_PI_WORKSPACE_SOCKET" && echo left > marker && cat marker'),
        runProbe(b, 'test -z "$DASHES_PI_WORKSPACE_SOCKET" && echo right > marker && cat marker'),
      ])
      expect(markers).toEqual(['left', 'right'])
      await a.checkpoint()
      await b.cancel()
      expect(await runProbe(await open('a'), 'cat marker')).toBe('left')
    } finally {
      await Promise.all(runs.map((run) => run.cancel()))
      await rm(stateDir, { recursive: true, force: true })
    }
  },
  60_000,
)
