import { once } from 'node:events'
import { readFileSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { replacePrivate, type Settings } from './config.js'

type Limits = Settings['requestLimits']
type Limit = Limits[string]

export interface GateOptions {
  /** What a minute is, and how long to wait before the second attempt. Only tests change these. */
  minuteMs?: number
  retryMs?: number
}

const ATTEMPTS = 5
/** An agent is better off hearing about a longer wait than sitting through it. */
const LONGEST_WAIT_MS = 5 * 60_000
/** These belong to one connection, not to the request. */
const HOP = new Set(['connection', 'host', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect'])

const fileFor = (home: string) => join(home, 'gate.json')
interface Open {
  port: number
  providers: string[]
}

/** Where agents reach the gate and which providers go through it, written while Dashes has any limits. */
function readGate(home: string): Open | undefined {
  try {
    return JSON.parse(readFileSync(fileFor(home), 'utf8')) as Open
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Dashes could not read gate.json, so it cannot keep to the request limits')
  }
}

const address = (port: number, provider: string, main: boolean) =>
  `http://127.0.0.1:${port}/${encodeURIComponent(provider)}/${main ? 'main' : 'worker'}`

/** What an agent uses in place of the provider's own address. Undefined for a provider without a limit. */
export function gateAddress(home: string, provider: string, main: boolean): string | undefined {
  const gate = readGate(home)
  return gate?.providers.includes(provider) ? address(gate.port, provider, main) : undefined
}

export function gateAddresses(home: string, main: boolean): { provider: string; baseUrl: string }[] {
  const gate = readGate(home)
  return gate?.providers.map((provider) => ({ provider, baseUrl: address(gate.port, provider, main) })) ?? []
}

/** Hands out places for the requests to one provider. */
class Line {
  private readonly starts: number[] = []
  private readonly waiting: { main: boolean; go: () => void }[] = []
  private open = 0
  private closedUntil = 0
  private timer?: NodeJS.Timeout
  private readonly perMinute: number
  private readonly atOnce: number

  constructor(
    { perMinute = Infinity, atOnce = Infinity }: Limit,
    private readonly minuteMs: number,
  ) {
    this.perMinute = perMinute
    this.atOnce = atOnce
  }

  async enter(main: boolean, signal: AbortSignal) {
    signal.throwIfAborted()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const entry = { main, go: resolve }
    const leave = () => {
      const at = this.waiting.indexOf(entry)
      if (at < 0) return
      this.waiting.splice(at, 1)
      reject(signal.reason)
    }
    signal.addEventListener('abort', leave, { once: true })
    this.waiting.push(entry)
    this.move()
    await promise.finally(() => signal.removeEventListener('abort', leave))
  }

  leave() {
    this.open--
    this.move()
  }

  /** The provider asked for a pause, which holds for every request to it. */
  pause(ms: number) {
    this.closedUntil = Math.max(this.closedUntil, Date.now() + ms)
  }

  stop() {
    clearTimeout(this.timer)
  }

  private move() {
    clearTimeout(this.timer)
    const now = Date.now()
    while (this.starts.length && now - this.starts[0] >= this.minuteMs) this.starts.shift()
    while (now >= this.closedUntil) {
      const entry = this.waiting.find(({ main }) => main) ?? this.waiting[0]
      if (!entry || !this.free(entry.main)) break
      this.waiting.splice(this.waiting.indexOf(entry), 1)
      this.starts.push(now)
      this.open++
      entry.go()
    }
    if (!this.waiting.length) return
    const wait = now < this.closedUntil ? this.closedUntil - now : this.starts.length ? this.starts[0] + this.minuteMs - now : 0
    if (wait > 0) this.timer = setTimeout(() => this.move(), wait + 5)
  }

  /** Workers leave a place or two for the main agent, so that chat stays quick. */
  private free(main: boolean) {
    const room = (limit: number) => limit - (main || limit < 2 ? 0 : limit < 4 ? 1 : 2)
    return this.starts.length < room(this.perMinute) && this.open < room(this.atOnce)
  }
}

function retryAfter(value: string | undefined): number | undefined {
  if (!value) return undefined
  const ms = /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isNaN(ms) ? undefined : Math.max(0, ms)
}

/** Reads only as much as it takes to know that the answer is not just `null`, which some servers send when busy. */
async function start(chunks: AsyncIterator<Buffer>): Promise<{ head: Buffer; empty: boolean }> {
  let head = Buffer.alloc(0)
  for (;;) {
    const { done, value } = await chunks.next()
    if (done) return { head, empty: head.toString().trim() === 'null' }
    head = Buffer.concat([head, value])
    if (!/^\s*(n|nu|nul|null\s*)?$/.test(head.toString())) return { head, empty: false }
  }
}

function send(url: URL, req: IncomingMessage, body: Buffer, signal: AbortSignal): Promise<IncomingMessage> {
  const headers: OutgoingHttpHeaders = { 'accept-encoding': 'identity', 'content-length': body.length }
  for (const [name, value] of Object.entries(req.headers)) if (!HOP.has(name) && !(name in headers)) headers[name] = value
  if (!body.length) delete headers['content-length']
  return new Promise((resolve, reject) => {
    const call = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: req.method, headers, signal })
    call.once('response', (reply) => {
      // Whoever reads it hears of an error. Nobody reads an answer that is dropped.
      reply.on('error', () => undefined)
      resolve(reply)
    })
    call.on('error', reject)
    call.end(body)
  })
}

function refuse(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message } }))
}

/** The address behind `rest`, or undefined if it would leave the provider's own. */
function target(base: string, rest: string): URL | undefined {
  const root = base.replace(/\/+$/, '')
  const url = new URL(root + rest)
  return url.href.startsWith(new URL(root).href.replace(/\/+$/, '') + '/') ? url : undefined
}

async function forward(req: IncomingMessage, res: ServerResponse, url: URL, line: Line, main: boolean, retryMs: number) {
  const gone = new AbortController()
  res.once('close', () => gone.abort())
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const body = Buffer.concat(chunks)
  for (let attempt = 1; ; attempt++) {
    let wait = retryMs * 2 ** (attempt - 1)
    await line.enter(main, gone.signal)
    try {
      const reply = await send(url, req, body, gone.signal)
      const status = reply.statusCode ?? 502
      const rest: AsyncIterator<Buffer> = reply[Symbol.asyncIterator]()
      const busy = status === 429 || status >= 500
      const { head, empty } = busy ? { head: Buffer.alloc(0), empty: false } : await start(rest)
      const asked = busy || empty ? retryAfter(reply.headers['retry-after']) : undefined
      if (asked !== undefined) line.pause(Math.min(asked, LONGEST_WAIT_MS))
      if ((!busy && !empty) || attempt === ATTEMPTS || (asked ?? 0) > LONGEST_WAIT_MS) {
        if (empty) return refuse(res, 429, 'The model provider is busy')
        const headers = Object.fromEntries(Object.entries(reply.headers).filter(([name]) => !HOP.has(name)))
        res.writeHead(status, headers)
        // From here on nothing is sent again. If it breaks, the agent sees it break.
        for (let chunk: Buffer | undefined = head; chunk; ) {
          if (chunk.length && !res.write(chunk)) await once(res, 'drain', { signal: gone.signal })
          chunk = (await rest.next()).value
        }
        return void res.end()
      }
      reply.resume()
      wait = Math.max(wait, asked ?? 0)
    } finally {
      line.leave()
    }
    await sleep(wait, undefined, { signal: gone.signal })
  }
}

/**
 * Keeps all requests to a provider within its limits. The agents send theirs here instead of to the provider, with
 * their own key, which is passed on and never kept. Returns a function that closes the gate.
 */
export async function startGate(home: string, limits: Limits, options: GateOptions = {}): Promise<() => Promise<void>> {
  const { minuteMs = 60_000, retryMs = 5_000 } = options
  const before = (() => {
    try {
      return readGate(home)?.port
    } catch {
      return undefined
    }
  })()
  const providers = Object.keys(limits)
  if (!providers.length) {
    rmSync(fileFor(home), { force: true })
    return async () => undefined
  }
  const lines = new Map(providers.map((name) => [name, new Line(limits[name], minuteMs)]))
  const server = createServer({ requestTimeout: 0 }, (req, res) => {
    const [, name = '', role, rest] = /^\/([^/?]+)\/(main|worker)(\/.*)$/.exec(req.url ?? '') ?? []
    let provider = ''
    let url: URL | undefined
    try {
      provider = decodeURIComponent(name)
      if (lines.has(provider)) url = target(limits[provider].url, rest)
    } catch {
      // Not an address of ours.
    }
    if (!url) return refuse(res, 404, 'Dashes has no request limit for that')
    forward(req, res, url, lines.get(provider)!, role === 'main', retryMs).catch(() => {
      if (res.headersSent) res.destroy()
      else if (!res.destroyed) refuse(res, 502, 'The model provider could not be reached')
    })
  })
  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
  // An agent can outlive a restart of Dashes and still use the old port.
  await listen(before ?? 0).catch(() => listen(0))
  server.unref()
  const { port } = server.address() as AddressInfo
  replacePrivate(home, 'gate.json', JSON.stringify({ port, providers } satisfies Open))
  return async () => {
    for (const line of lines.values()) line.stop()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}
