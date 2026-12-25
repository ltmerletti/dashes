import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChangeHandler } from '../src/contracts.js'
import { Connections, reads } from '../src/connections/index.js'
import { known } from '../src/connections/known.js'
import { findServers } from '../src/connections/registry.js'
import { isSafe, signInTo, type Client } from '../src/connections/sign-in.js'
import { McpClient } from '../src/mcp.js'
import { fakeMcp } from './fake-mcp.js'

const never = new AbortController().signal
const mail: Parameters<typeof fakeMcp>[0] = [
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

  it('only prepare a call that changes something, and make it when the coordinator says so', async () => {
    const { connections, access } = await connect()
    connections.save('mail', { url: server.url, about: 'Email', tools: ['search'], changes: ['send'], access: access! })
    const prepared = vi.fn(() => 'Prepared as change 1.')
    const ask = async (question: object, onChange: ChangeHandler | undefined = prepared) =>
      JSON.parse(await connections.answer(['mail'], JSON.stringify({ id: 1, server: 'mail', ...question }), true, onChange))
    expect((await ask({})).text).toMatch(/search: Does search\n\nThese change something, .*:\nsend: Does send/)
    expect(await ask({ tool: 'send', args: { query: 'hi' } })).toEqual({ id: 1, text: 'Prepared as change 1.' })
    expect(prepared).toHaveBeenCalledExactlyOnceWith('mail', 'send', { query: 'hi' })
    expect(await ask({ tool: 'send', args: { nope: 1 } })).toMatchObject({ failed: true, text: expect.stringContaining('does not take nope') })
    // Once in a run it hears what the owner would not get to see.
    expect(await ask({ tool: 'send', args: {} })).toMatchObject({ failed: true, text: expect.stringContaining('You left out query') })
    expect((await ask({ tool: 'send', args: {} })).text).toBe('Prepared as change 1.')
    // A quick check has nobody who could prepare anything.
    expect(JSON.parse(await connections.answer(['mail'], JSON.stringify({ id: 1, server: 'mail', tool: 'send', args: {} }), true))).toMatchObject({ failed: true })
    expect(server.seen.calls).toEqual([])
    expect(await connections.change('mail', 'send', { query: 'hi' }, never)).toEqual({ status: 'done', text: 'sent' })
    expect(await connections.change('mail', 'search', {}, never)).toMatchObject({ status: 'refused' })
    expect(await connections.change('other', 'send', {}, never)).toMatchObject({ status: 'refused' })
    expect(server.seen.calls).toEqual(['send'])
  })

  it('tell a call that failed from one that nobody knows about', async () => {
    const { connections, access } = await connect()
    connections.save('mail', { url: server.url, about: 'Email', tools: ['search'], changes: ['send', 'gone'], access: access! })
    const real = fetch
    const answer = (reply: () => Promise<Response>) =>
      vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (String(init?.body).includes('tools/call') ? reply() : real(url, init)))
    const send = async (tool = 'send') => (await connections.change('mail', tool, {}, never)) as { status: string }
    expect(await send('gone')).toMatchObject({ status: 'refused', text: expect.stringContaining('no longer has') })
    answer(async () => new Response('', { status: 429 }))
    expect((await send()).status).toBe('refused')
    answer(async () => new Response('', { status: 502 }))
    expect((await send()).status).toBe('unknown')
    answer(async () => Promise.reject(new TypeError('fetch failed')))
    expect((await send()).status).toBe('unknown')
    vi.unstubAllGlobals()
    server.close()
    expect((await send()).status).toBe('refused')
  })

  it('hand back what a newer server asks the user, and go on with their answer', async () => {
    const { connections, access } = await connect({ modern: true })
    connections.save('mail', { url: server.url, about: 'Email', tools: ['search'], changes: ['send'], access: access! })
    mail[1].asks = true
    try {
      const reply = await connections.change('mail', 'send', { query: 'hi' }, never)
      if (!('question' in reply)) throw new Error('No question')
      expect(reply.question).toMatchObject({
        text: 'Send **this**?\n\nAllow it?',
        choices: [
          { value: 'ALLOW_ONCE', label: 'Allow once' },
          { value: 'DENY', label: 'Deny' },
        ],
      })
      expect(server.seen.calls).toEqual([])
      expect(await connections.change('mail', 'send', { query: 'hi' }, never, { ...reply.question, value: 'ALLOW_ONCE' })).toEqual({ status: 'done', text: 'sent' })
      expect(server.seen.answers).toEqual([['state-1', { approval: { action: 'accept', content: { choice: 'ALLOW_ONCE' } } }]])
      mail[1].asks = 'something else'
      expect(await connections.change('mail', 'send', {}, never)).toMatchObject({ status: 'refused', text: expect.stringContaining('cannot answer') })
    } finally {
      mail[1].asks = false
    }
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
    expect(await ask(search)).toMatchObject({ failed: true, text: expect.stringContaining('ask you for a new link') })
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
      { name: 'gmail', runBy: 'Google', about: 'Gmail: email' },
    ])
    expect((await findServers(['email'], never)).checked?.map(({ name }) => name)).toEqual(['gmail', 'fastmail'])
    expect(fetched).not.toHaveBeenCalled()
    expect((await findServers(['acme'], never)).notChecked?.map(({ runBy }) => runBy)).toEqual(['smithery.ai', 'acme.com'])
  })
})
