import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Connections, reads } from '../src/connections/index.js'
import { known } from '../src/connections/known.js'
import { findServers } from '../src/connections/registry.js'
import { isSafe, signInTo, type Client } from '../src/connections/sign-in.js'
import { McpClient } from '../src/mcp.js'
import { fakeMcp } from './fake-mcp.js'

const never = new AbortController().signal
const mail = [
  { name: 'search', readOnlyHint: true, run: ({ query }: Record<string, unknown>) => `found ${query}` },
  { name: 'send', readOnlyHint: false, run: () => 'sent' },
]
let home: string
let server: Awaited<ReturnType<typeof fakeMcp>>
beforeEach(() => void (home = mkdtempSync(join(tmpdir(), 'dashes-connections-'))))
afterEach(() => {
  server?.close()
  rmSync(home, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

async function connect(options: Parameters<typeof fakeMcp>[1] = {}, more: { scope?: string; client?: Client } = {}) {
  server = await fakeMcp(mail, options)
  const access = await signInTo({
    url: server.url,
    name: 'mail',
    signal: never,
    scope: more.scope,
    askClient: async () => more.client ?? { id: 'none' },
    onUrl: async (url) => void (await fetch(url)),
  })
  const token = access?.token
  const tools = await new McpClient(server.url, async () => token, 'mail').listTools({ timeoutMs: 5000 })
  const connections = new Connections(home)
  connections.save('mail', { url: server.url, about: 'Email', tools: tools.filter(reads).map(({ name }) => name), access: access ?? null })
  const ask = async (question: object, names = ['mail'], closed = true) =>
    JSON.parse(await connections.answer(names, JSON.stringify({ id: 1, server: 'mail', ...question }), closed))
  return { connections, ask, access }
}

describe('connections', () => {
  it('sign in through the browser, and let a Job use only the tools that read', async () => {
    const { ask, connections, access } = await connect()
    expect(connections.list()).toEqual({ mail: 'Email' })
    expect(await ask({})).toEqual({ id: 1, text: 'search: Does search' })
    expect((await ask({ tool: 'search' })).text).toContain('"query"')
    expect(await ask({ tool: 'search', args: { query: 'rent' } })).toEqual({ id: 1, text: 'found rent', failed: false })
    expect(await ask({ tool: 'send', args: {} })).toMatchObject({ failed: true, text: expect.stringContaining('You may use search') })
    expect(await ask({ tool: 'search', args: {} }, ['other'])).toMatchObject({ failed: true, text: expect.stringContaining('no connection called mail') })
    expect(server.seen.calls).toEqual(['search'])
    // The token is in a file that only Dashes can read, and in no answer.
    expect(statSync(join(home, 'connections.json')).mode & 0o777).toBe(0o600)
    expect(JSON.stringify([await ask({}), await ask({ tool: 'nope', args: {} })])).not.toContain(access!.token)
  })

  it('keep commands that a Job wrote, for every Job that cannot reach the web', async () => {
    const { ask, connections } = await connect()
    const save = { about: 'finds things', language: 'sh', script: 'echo hi' }
    expect(await ask({ tool: 'search', save })).toMatchObject({ failed: true })
    expect(await ask({ tool: 'find', save }, ['mail'], false)).toMatchObject({ failed: true, text: expect.stringContaining('browser') })
    expect(connections.commands('mail')).toEqual({})
    expect((await ask({ tool: 'find', save })).text).toContain('mcp mail find')
    expect((await ask({})).text).toContain('find: finds things')
    expect(await ask({ tool: 'find' })).toMatchObject({ command: save })
    // A script could have been written by an agent that was fooled, so it never runs where it could send something out.
    expect((await ask({}, ['mail'], false)).text).not.toContain('find: ')
    expect(await ask({ tool: 'find' }, ['mail'], false)).toMatchObject({ failed: true })
    // Signing in again keeps them. Another server under the same name does not get them.
    const again = { url: server.url, about: 'Email', tools: ['search'], access: null }
    connections.save('mail', again)
    expect(connections.commands('mail')).toEqual({ find: 'finds things' })
    for (let n = 1; n < 8; n++) await ask({ tool: `c${n}`, save })
    expect(await ask({ tool: 'c8', save })).toMatchObject({ failed: true, text: expect.stringContaining('already 8') })
    expect((await ask({ tool: 'find', save })).text).toContain('Saved')
    expect(await ask({ tool: 'c1', drop: true }, ['mail'], false)).toMatchObject({ failed: true })
    expect((await ask({ tool: 'c1', drop: true })).text).toBe('Removed c1.')
    expect(Object.keys(connections.commands('mail'))).not.toContain('c1')
    expect(await ask({ tool: 'c1', save: { ...save, script: 'x'.repeat(9000) } })).toMatchObject({ id: 1, failed: true, text: expect.stringContaining('Make it do less') })
    connections.save('mail', { ...again, url: 'https://elsewhere.test/mcp' })
    expect(connections.commands('mail')).toEqual({})
  })

  it('ask for an ID when the server gives out none, and only for reading when the list says so', async () => {
    // Google lists its tools to anyone, so the scope is what shows that a sign-in is needed.
    const { access } = await connect({ register: false, openList: true }, { scope: 'mail.readonly', client: { id: 'mine', secret: 'shh' } })
    expect(access).toMatchObject({ clientId: 'mine', clientSecret: 'shh' })
    expect(Object.fromEntries(server.seen.authorized[0])).toMatchObject({ client_id: 'mine', scope: 'mail.readonly', resource: server.url })
  })

  it('renew a token that ran out once, also for two questions at the same time', async () => {
    const { ask, access, connections } = await connect()
    const expired = { ...access!, expiresAt: Date.now() }
    connections.save('mail', { url: server.url, about: 'Email', tools: ['search'], access: expired })
    const search = { tool: 'search', args: { query: 'x' } }
    const answers = await Promise.all([ask(search), ask(search)])
    expect(answers.map(({ text }) => text)).toEqual(['found x', 'found x'])
    expect(server.seen.refreshes).toBe(1)
    const stored = JSON.parse(readFileSync(join(home, 'connections.json'), 'utf8')).mail.access
    expect(stored.refreshToken).not.toBe(access!.refreshToken)
    server.seen.refuse = true
    connections.save('mail', { url: server.url, about: 'Email', tools: ['search'], access: expired })
    expect(await ask(search)).toMatchObject({ failed: true, text: expect.stringContaining('dashes connections add mail') })
  })

  it('says so when a server drops the sign-in', async () => {
    const { ask } = await connect()
    server.live.clear()
    expect(await ask({ tool: 'search', args: {} })).toMatchObject({ failed: true, text: expect.stringContaining('has ended') })
  })
})

describe('the list of servers', () => {
  it('has only safe addresses, and a reading scope wherever Google wants one', () => {
    for (const { url } of known) expect(isSafe(url) && url.startsWith('https://')).toBe(true)
    for (const { by, scope } of known) if (by === 'Google') expect(scope).toMatch(/\.readonly$/)
    expect(new Set(known.map(({ name }) => name)).size).toBe(known.length)
  })

  it('comes before the public registry, where only servers on the domain of their publisher count', async () => {
    const fetched = vi.fn(async () =>
      Response.json({
        servers: [
          { server: { name: 'ai.smithery/acme', description: 'Acme', remotes: [{ type: 'streamable-http', url: 'https://server.smithery.ai/acme/mcp' }] } },
          { server: { name: 'io.github.someone/acme', remotes: [{ type: 'streamable-http', url: 'https://acme-mcp.example.net/mcp' }] } },
          { server: { name: 'com.packages/acme', description: 'Runs on your machine', packages: [{ registryType: 'npm' }] } },
          { server: { name: 'com.acme/mcp', description: 'Acme itself', remotes: [{ type: 'streamable-http', url: 'https://mcp.acme.com/mcp' }] } },
          { server: { name: 'com.acm/mcp', remotes: [{ type: 'streamable-http', url: 'https://notacm.com/mcp' }] } },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetched)
    expect((await findServers(['Gmail'], never)).checked).toEqual([
      { name: 'gmail', runBy: 'Google', about: 'Gmail: search and read email', connect: 'dashes connections add gmail' },
    ])
    expect((await findServers(['email'], never)).checked?.map(({ name }) => name)).toEqual(['gmail', 'fastmail'])
    expect(fetched).not.toHaveBeenCalled()
    expect((await findServers(['acme'], never)).notChecked?.map(({ runBy }) => runBy)).toEqual(['smithery.ai', 'acme.com'])
  })
})
