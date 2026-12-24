import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Connections } from '../src/connections/index.js'
import { DockerWorkspace } from '../src/workspace/docker-workspace.js'
import { fakeMcp } from './fake-mcp.js'

const image = process.env.DASHES_WORKSPACE_IMAGE
const enabled = process.env.DASHES_DOCKER_SMOKE === '1' && !!image

test.runIf(enabled)('a run reads a connected account through Dashes, from a machine with no way out', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dashes-connected-'))
  const long = 'x'.repeat(300_000)
  const server = await fakeMcp([
    { name: 'search', readOnlyHint: true, run: ({ query }) => `found ${query}` },
    { name: 'long', readOnlyHint: true, run: () => long },
    { name: 'send', run: () => 'sent' },
  ])
  server.live.add('top-secret-token')
  const connections = new Connections(home)
  connections.save('mail', { url: server.url, about: 'Email', tools: ['search', 'long'], access: 'top-secret-token' })
  const workspace = new DockerWorkspace({
    stateDir: join(home, 'workspaces'),
    image: image!,
    binary: process.env.DASHES_DOCKER_BINARY ?? '/usr/local/bin/docker',
    socket: process.env.DASHES_DOCKER_SOCKET ?? '/var/run/docker.sock',
  })
  const run = await workspace.open('mail')
  const shell = async (command: string) => {
    const { exitCode, stdout, stderr } = await run.execute({ op: 'shell', command })
    return { exitCode, said: (stdout + stderr).trim() }
  }
  try {
    run.serveConnections!((line) => connections.answer(['mail'], line, true))
    expect(await shell('mcp mail')).toEqual({ exitCode: 0, said: 'search: Does search\nlong: Does long' })
    expect(await shell(`mcp mail search '{"query":"the \\"rent\\" is due\\nnow"}'`)).toEqual({ exitCode: 0, said: 'found the "rent" is due\nnow' })
    // A script gets all of it.
    expect((await shell("mcp mail long '{}' > long.txt; wc -c < long.txt")).said).toBe('300001')
    expect((await shell("for i in 1 2 3 4; do mcp mail search \"{\\\"query\\\":\\\"$i\\\"}\" & done; wait")).said.split('\n').sort()).toEqual(
      ['found 1', 'found 2', 'found 3', 'found 4'],
    )
    expect(await shell("mcp mail send '{}'")).toMatchObject({ exitCode: 1, said: expect.stringContaining('You may use search, long') })
    expect(await shell('mcp other')).toMatchObject({ exitCode: 1, said: expect.stringContaining('no connection called other') })
    expect(server.seen.calls).not.toContain('send')
    // A command that one run saved, with words that a shell would trip over.
    expect((await shell('mcp mail --save')).said).toContain('--save NAME FILE ABOUT')
    const script = `import json, subprocess, sys
for word in sys.argv[1:]:
    print(subprocess.run(["mcp", "mail", "search", json.dumps({"query": word})], capture_output=True, text=True).stdout.strip())
sys.exit(3)`
    await run.execute({ op: 'write', path: 'find.py', content: script })
    expect((await shell('mcp mail --save find find.py searches for each word')).said).toContain('Saved')
    expect((await shell('mcp mail')).said).toContain('find: searches for each word')
    expect(await shell(`rm find.py; mcp mail find "it's" '{"b"} $HOME'`)).toEqual({ exitCode: 3, said: `found it's\nfound {"b"} $HOME` })
    expect((await shell('mcp mail --drop find; mcp mail')).said).not.toContain('find: ')
    expect((await shell('ls /tmp')).said).not.toContain('command-')
    expect(await shell('mcp mail search words')).toMatchObject({ exitCode: 1, said: expect.stringContaining('give it JSON') })
    expect((await shell('curl -sS --max-time 5 https://example.com')).exitCode).not.toBe(0)
    expect((await shell("grep -rs top-secret-toke[n] /workspace /tmp /proc/*/environ /proc/*/cmdline; true")).said).toBe('')
  } finally {
    await run.cancel()
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 60_000)
