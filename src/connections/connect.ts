import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { readPrivate, replacePrivate } from '../config.js'
import { McpClient } from '../mcp.js'
import { CALLBACK_PATH, close, page, readCallback, SignInError, type Callback, type Issuer } from '../oauth.js'
import { Connections, reads } from './index.js'
import { known, type Known } from './known.js'
import { signInTo } from './sign-in.js'

/** The port that `tailscale serve` passes on. */
export const SIGN_IN_PORT = 3774
const LIFETIME_MS = 20 * 60_000
const IDS = 'sign-in-ids.json'
/** IDs the owner made for Dashes, by company, and the address each one may send people back to. */
const ids = z.record(z.string(), z.strictObject({ id: z.string(), secret: z.string().optional(), back: z.string() }))

const served = z.object({
  TCP: z.record(z.string(), z.object({ HTTPS: z.boolean().optional() })).default({}),
  Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() })).default({}) })).default({}),
})
/** The https address under which Tailscale shows a port of this machine to the owner's devices. */
export function addressIn(status: string, port: number): string | undefined {
  const { TCP, Web } = served.parse(JSON.parse(status || '{}'))
  for (const [host, { Handlers }] of Object.entries(Web)) {
    if (!TCP[host.split(':')[1]]?.HTTPS) continue
    const at = Object.entries(Handlers).find(([, { Proxy }]) => URL.parse(Proxy ?? '')?.port === String(port))
    if (at) return new URL(at[0], `https://${host}`).href.replace(/\/$/, '')
  }
  return undefined
}
const askTailscale = async (port: number) => {
  try {
    const { stdout } = await promisify(execFile)('tailscale', ['serve', 'status', '--json'], { timeout: 5000 })
    return addressIn(stdout, port)
  } catch {
    return undefined
  }
}

interface Waiting {
  name: string
  server: Issuer
  resolve(code: string): void
  reject(error: SignInError): void
}

export type Started =
  /** Whether the browser of the owner can come back by itself, or they have to send the address it ended on. */
  | { link: string; returns: boolean }
  /** What they have to do first, because this company wants an ID made for Dashes. */
  | { steps: string }

/** Connects accounts from the chat. The owner taps a link, and the page of the company sends them back here. */
export class Connector {
  private readonly waiting = new Map<string, Waiting>()
  private readonly links = new Map<string, string>()
  private readonly running = new Map<string, AbortController>()
  private http?: Server

  constructor(
    private readonly home: string,
    private readonly connections: Connections,
    private readonly port = SIGN_IN_PORT,
    private readonly findAddress = askTailscale,
  ) {}

  /** Rejects if the port is taken. */
  private async listen() {
    if (this.http) return
    const http = createServer((request, response) => {
      const url = URL.parse(request.url ?? '', 'http://127.0.0.1')
      const link = url?.pathname.startsWith('/go/') ? this.links.get(url.pathname.slice('/go/'.length)) : undefined
      if (request.method !== 'GET') return page(response, 404, 'Not found.')
      if (link) return void response.writeHead(302, { location: link, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end()
      if (url?.pathname.startsWith('/go/')) return page(response, 410, 'This link has run out. Ask Dashes for a new one.')
      if (url?.pathname !== CALLBACK_PATH) return page(response, 404, 'Not found.')
      const result = this.settle(url)
      if (result === undefined) page(response, 410, 'This sign-in has run out. Ask Dashes for a new link.')
      else if (result) page(response, 200, 'Signed in. You can go back to the chat.')
      else page(response, 400, 'That did not work. Dashes says why in the chat.')
    })
    await new Promise<void>((ready, failed) => {
      http.once('error', () => failed(new SignInError('unavailable', `Port ${this.port} on the server is in use by something else`)))
      http.listen(this.port, '127.0.0.1', ready)
    })
    this.http = http
  }

  stop() {
    for (const sign of this.running.values()) sign.abort()
    if (this.http) close(this.http)
    this.http = undefined
  }

  /** Whether a sign-in went on. Undefined if none was waiting for this address. */
  private settle({ searchParams }: URL): boolean | undefined {
    const state = searchParams.get('state') ?? ''
    const sign = this.waiting.get(state)
    if (!sign) return undefined
    this.waiting.delete(state)
    const result = readCallback(sign.name, searchParams, state, sign.server)
    if (typeof result === 'string') sign.resolve(result)
    else sign.reject(result)
    return typeof result === 'string'
  }

  /** Takes a message with the address that the browser of the owner ended on. False if it is about something else. */
  paste(text: string): boolean {
    const url = URL.parse(text.trim())
    return !!url && url.pathname === CALLBACK_PATH && this.settle(url) !== undefined
  }

  private ids() {
    return existsSync(join(this.home, IDS)) ? ids.parse(JSON.parse(readPrivate(this.home, IDS))) : {}
  }

  /**
   * Starts a sign-in and returns the link for it. `done` hears how it ended, unless the owner never finished it.
   * `url` is for a server that is not on the list. `change` asks for more than reading, where that is a choice.
   */
  async start(
    name: string,
    { url, id, secret, change }: { url?: string; id?: string; secret?: string; change?: boolean },
    done: (error?: string) => void,
  ): Promise<Started> {
    const listed = known.find((server) => server.name === name)
    const server: Known | undefined = listed ?? (url ? { name, by: new URL(url).hostname, url, about: `${name}, at ${new URL(url).hostname}` } : undefined)
    if (!server) throw new SignInError('invalid_endpoint', `${name} is not on the list`)
    // Signing in again does not take away what it could do.
    const more = change || !!this.connections.changes(name).length
    if (change && server.scope && !server.change) throw new SignInError('unsupported', `Dashes can only read in ${name}`)
    const address = await this.findAddress(this.port)
    const back = `${address ?? `http://127.0.0.1:${this.port}`}${CALLBACK_PATH}`
    const saved = this.ids()
    if (id) replacePrivate(this.home, IDS, JSON.stringify({ ...saved, [server.by]: { id, ...(secret && { secret }), back } }))
    const own = id ? { id, secret } : saved[server.by]?.back === back ? saved[server.by] : undefined
    if (server.client && !own) return { steps: server.client(address && back) }
    if (address) await this.listen()

    this.running.get(name)?.abort()
    const stopped = new AbortController()
    this.running.set(name, stopped)
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(LIFETIME_MS)])
    const shown = Promise.withResolvers<string>()
    let key: string | undefined
    const listen = async (_: string, state: string, issuer: Issuer): Promise<Callback> => {
      const { promise, resolve, reject } = Promise.withResolvers<string>()
      promise.catch(() => undefined)
      this.waiting.set(state, { name, server: issuer, resolve, reject })
      return { redirectUri: back, code: promise, close: () => this.waiting.delete(state) }
    }
    const work = async () => {
      const access = await signInTo({
        url: server.url,
        name,
        scope: (more && server.change) || server.scope,
        params: server.params,
        signal,
        listen,
        askClient: async () => {
          if (own) return own
          throw new SignInError('unsupported', `${name} wants an ID that is made in its developer settings`)
        },
        onUrl: async (at) => void shown.resolve(at),
      })
      const tools = await new McpClient(server.url, async () => access?.token, name).listTools({ timeoutMs: 30_000, signal })
      const allowed = tools.filter(reads).map((tool) => tool.name)
      if (!allowed.length) throw new SignInError('unsupported', `${name} does not say which of its tools only read`)
      // Where the sign-in has no such choice, it covers changes from the start, and the owner is asked about each one.
      const changes = more || !server.scope ? tools.filter((tool) => !reads(tool)).map((tool) => tool.name) : []
      this.connections.save(name, { url: server.url, about: server.about, tools: allowed, ...(changes.length && { changes }), access: access ?? null })
    }
    const ended = work().finally(() => {
      if (key) this.links.delete(key)
      if (this.running.get(name) === stopped) this.running.delete(name)
    })
    ended.then(
      () => done(),
      (error: unknown) => {
        // Before there is a link, the caller hears it.
        if (!key || signal.aborted) return
        done(error instanceof SignInError || error instanceof Error ? error.message.slice(0, 300) : 'something went wrong')
      },
    )
    // Ends first only if it failed, or if the server wants no sign-in.
    const link = await Promise.race([shown.promise, ended.then(() => '')])
    if (!link || !address) {
      key = link
      return { link, returns: true && !!address }
    }
    key = randomBytes(16).toString('base64url')
    this.links.set(key, link)
    return { link: `${address}/go/${key}`, returns: true }
  }
}
