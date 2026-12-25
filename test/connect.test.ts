import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { addressIn, Connector } from '../src/connections/connect.js'
import { Connections } from '../src/connections/index.js'
import { known } from '../src/connections/known.js'
import { fakeMcp } from './fake-mcp.js'

const tools = [
  { name: 'search', readOnlyHint: true, run: () => 'found' },
  { name: 'send', readOnlyHint: false, run: () => 'sent' },
]
let home: string
let server: Awaited<ReturnType<typeof fakeMcp>>
let port: number
const open: Connector[] = []
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'dashes-connect-'))
  const taken = createServer().listen(0, '127.0.0.1')
  await new Promise((ready) => taken.once('listening', ready))
  port = (taken.address() as AddressInfo).port
  await new Promise((closed) => taken.close(closed))
})
afterEach(() => {
  for (const connector of open.splice(0)) connector.stop()
  server?.close()
  known.splice(0, known.length, ...original)
  rmSync(home, { recursive: true, force: true })
})
const original = [...known]

async function setup(address = true, options = {}) {
  server = await fakeMcp(tools, options)
  const connections = new Connections(home)
  const connector = new Connector(home, connections, port, async () => (address ? `http://127.0.0.1:${port}` : undefined))
  open.push(connector)
  const done = vi.fn()
  const start = (more = {}) => connector.start('mail', { url: server.url, ...more }, done)
  return { connections, connector, done, start }
}

it('signs in with one tap on a link, and keeps apart what reads and what changes something', async () => {
  const { connections, start, done } = await setup()
  const started = await start()
  if (!('link' in started)) throw new Error('No link')
  expect(started).toMatchObject({ link: expect.stringMatching(/\/go\/[\w-]{22}$/), returns: true })
  const page = await fetch(started.link)
  expect(await page.text()).toContain('go back to the chat')
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith())
  expect(connections.list()).toEqual({ mail: 'mail, at 127.0.0.1' })
  const saved = JSON.parse(readFileSync(join(home, 'connections.json'), 'utf8')).mail
  expect(saved).toMatchObject({ tools: ['search'], changes: ['send'] })
  // The link and the address it led back to work once.
  expect((await fetch(started.link)).status).toBe(410)
  expect((await fetch(page.url)).status).toBe(410)
})

it('takes the address from the chat when the browser cannot come back', async () => {
  const { connector, start, done } = await setup(false)
  const started = await start()
  if (!('link' in started)) throw new Error('No link')
  expect(started.returns).toBe(false)
  const back = (await fetch(started.link, { redirect: 'manual' })).headers.get('location')!
  expect(connector.paste('look at https://example.com/callback?code=1')).toBe(false)
  expect(connector.paste(back.replace(/state=[^&]*/, 'state=other'))).toBe(false)
  expect(connector.paste(` ${back}\n`)).toBe(true)
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith())
  expect(connector.paste(back)).toBe(false)
})

it('says why when it is declined, and only the newest link for an account counts', async () => {
  const { start, done } = await setup()
  const first = await start()
  const second = await start()
  if (!('link' in first && 'link' in second)) throw new Error('No link')
  await vi.waitFor(async () => expect((await fetch(first.link, { redirect: 'manual' })).status).toBe(410))
  const state = new URL((await fetch(second.link, { redirect: 'manual' })).headers.get('location')!).searchParams.get('state')
  expect((await fetch(`http://127.0.0.1:${port}/callback?state=${state}&error=access_denied`)).status).toBe(400)
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith('The mail sign-in was declined'))
})

it('asks once for an ID that a company wants, for all of its services', async () => {
  const { connector, start, done } = await setup(true, { register: false })
  const google = known.find(({ name }) => name === 'gmail')!
  known.splice(0, known.length, { ...google, name: 'mail', url: server.url }, { ...google, name: 'calendar', url: server.url })
  const first = await start()
  expect(first).toEqual({ steps: expect.stringContaining(`add http://127.0.0.1:${port}/callback`) })
  expect(first).toEqual({ steps: expect.stringContaining('clientType=web') })
  const second = await start({ id: 'mine', secret: 'shh' })
  if (!('link' in second)) throw new Error('No link')
  await fetch(second.link)
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith())
  expect(await connector.start('calendar', {}, done)).toHaveProperty('link')
  expect(statSync(join(home, 'sign-in-ids.json')).mode & 0o777).toBe(0o600)
  // An ID is made for one address, so another one needs another ID.
  const elsewhere = new Connector(home, new Connections(home), port, async () => 'https://box.example.ts.net')
  expect(await elsewhere.start('calendar', {}, done)).toEqual({ steps: expect.stringContaining('add https://box.example.ts.net/callback') })
})

it('asks to change things only once the owner wants that, and then keeps it', async () => {
  const { connections, connector, done } = await setup()
  known.splice(0, known.length, { name: 'mail', by: 'Mail', url: server.url, about: 'Mail', scope: 'read', change: 'read write' })
  const sign = async (more = {}) => {
    const started = await connector.start('mail', more, done)
    if (!('link' in started)) throw new Error('No link')
    done.mockClear()
    await fetch(started.link)
    await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith())
    return [server.seen.authorized.at(-1)!.get('scope'), connections.changes('mail')]
  }
  expect(await sign()).toEqual(['read', []])
  expect(await sign({ change: true })).toEqual(['read write', ['send']])
  expect(await sign()).toEqual(['read write', ['send']])
  delete known[0].change
  await expect(connector.start('mail', { change: true }, done)).rejects.toThrow('can only read in mail')
})

it('refuses what it cannot start', async () => {
  const { connector, done } = await setup()
  await expect(connector.start('nope', {}, done)).rejects.toThrow('not on the list')
  server.close()
  await expect(connector.start('mail', { url: server.url }, done)).rejects.toThrow()
  expect(done).not.toHaveBeenCalled()
})

it('finds its own address in what Tailscale serves', () => {
  const status = JSON.stringify({
    TCP: { 443: { HTTPS: true }, 3773: { HTTP: true } },
    Web: {
      'box.example.ts.net:3773': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3773' } } },
      'box.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' }, '/dashes': { Proxy: 'http://127.0.0.1:3774' } } },
    },
  })
  expect(addressIn(status, 3774)).toBe('https://box.example.ts.net/dashes')
  expect(addressIn(status, 8080)).toBe('https://box.example.ts.net')
  // Not over https, or not at all.
  expect(addressIn(status, 3773)).toBeUndefined()
  expect(addressIn('{}', 3774)).toBeUndefined()
})
