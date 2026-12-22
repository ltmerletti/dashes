import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'
import { endpoint as endpointSchema } from './config.js'
import { abortable } from './mcp.js'

const CALLBACK_PATH = '/callback'
/** What T3 grants with Full access. T3 0.1.17 ignores the request and lets the approver choose. */
const FULL_ACCESS_SCOPES = [
  'orchestration:read',
  'orchestration:operate',
  'settings:write',
  'source-control:write',
]
/** OAuth error codes that are safe to repeat. Any other text could carry a secret back to us. */
const OAUTH_ERRORS = [
  'access_denied',
  'invalid_client',
  'invalid_client_metadata',
  'invalid_grant',
  'invalid_redirect_uri',
  'invalid_request',
  'invalid_scope',
  'invalid_target',
  'server_error',
  'temporarily_unavailable',
  'unauthorized_client',
  'unsupported_grant_type',
  'unsupported_response_type',
]

export type T3LoginErrorCode =
  | 'invalid_endpoint'
  | 'unavailable'
  | 'unsupported'
  | 'denied'
  | 'rejected'
  | 'state_mismatch'
  | 'timeout'
  | 'aborted'

/** Never holds the token, code or verifier, including in `cause`. */
export class T3LoginError extends Error {
  readonly code: T3LoginErrorCode

  constructor(code: T3LoginErrorCode, message: string) {
    super(message)
    this.name = 'T3LoginError'
    this.code = code
  }
}

/**
 * - `limited`: supervised, auto-accept edits or auto. T3's reply does not say which.
 *   `T3Runtime.probe()` reports the exact limit.
 * - `unknown`: T3 did not name its scopes.
 */
export type T3Access = 'full-access' | 'limited' | 'read-only' | 'unknown'

export interface T3Login {
  token: string
  expiresAt: Date
  access: T3Access
  scopes: string[]
}

export interface T3LoginOptions {
  /** T3's MCP address, such as `http://127.0.0.1:3773/mcp`. */
  endpoint: string
  /**
   * Shows the sign-in link. The person must choose Full access on the page it opens, because a
   * T3 client cannot request a level. The link holds no secret that completes the sign-in.
   *
   * The browser ends on a 127.0.0.1 address, which only reaches Dashes on the same machine. From any
   * other one that page fails to load. Return its full address to finish the sign-in anyway.
   */
  onUrl: (url: string) => void | string | undefined | Promise<void | string | undefined>
  signal?: AbortSignal
  /** For the whole sign-in, including the wait for approval. */
  timeoutMs?: number
  requestTimeoutMs?: number
}

const resourceMetadata = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()).min(1),
})
const serverMetadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string(),
  code_challenge_methods_supported: z.array(z.string()),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
})
const registration = z.object({ client_id: z.string().min(1) })
const tokenReply = z.object({
  access_token: z.string().regex(/^[\x21-\x7e]+$/),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
})

/** Signs in to T3's MCP endpoint through the browser. It neither opens the browser nor stores the token. */
export async function loginToT3(options: T3LoginOptions): Promise<T3Login> {
  if (!endpointSchema.safeParse(options.endpoint).success) {
    throw new T3LoginError(
      'invalid_endpoint',
      'Use https://<host>/mcp, or http:// on loopback, without credentials or a query',
    )
  }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 5 * 60_000)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const { href: resource, origin } = new URL(options.endpoint)
  const http = new OAuthHttp(signal, options.requestTimeoutMs ?? 30_000)
  let callback: Callback | undefined
  try {
    signal.throwIfAborted()
    const server = await discover(http, resource, origin)
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    callback = await listen(state, server)

    const { client_id: clientId } = await http.json(registration, server.registration_endpoint, {
      body: JSON.stringify({
        client_name: 'Dashes',
        redirect_uris: [callback.redirectUri],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
      type: 'application/json',
    })

    const url = new URL(server.authorization_endpoint)
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: callback.redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      scope: FULL_ACCESS_SCOPES.join(' '),
      resource,
    }).toString()

    const { code } = callback
    // `onUrl` may outlast the approval, for example while it holds a prompt open.
    const shown = Promise.resolve(options.onUrl(url.toString())).then((address) =>
      address ? readAddress(address, state, server) : code,
    )
    const authorizationCode = await abortable(Promise.race([code, shown]), signal)

    const reply = await http.json(tokenReply, server.token_endpoint, {
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authorizationCode,
        redirect_uri: callback.redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource,
      }).toString(),
      type: 'application/x-www-form-urlencoded',
    })
    const scopes = reply.scope?.split(' ').filter((scope) => scope !== '') ?? []
    return {
      token: reply.access_token,
      expiresAt: new Date(Date.now() + reply.expires_in * 1000),
      access: accessFrom(scopes),
      scopes,
    }
  } catch (error) {
    if (options.signal?.aborted) throw new T3LoginError('aborted', 'The T3 sign-in was cancelled')
    if (timeout.aborted) throw new T3LoginError('timeout', 'Nobody approved the T3 sign-in in time')
    throw error
  } finally {
    callback?.close()
  }
}

function accessFrom(scopes: string[]): T3Access {
  if (FULL_ACCESS_SCOPES.every((scope) => scopes.includes(scope))) return 'full-access'
  if (scopes.includes('orchestration:operate')) return 'limited'
  return scopes.includes('orchestration:read') ? 'read-only' : 'unknown'
}

type ServerMetadata = z.infer<typeof serverMetadata>

async function discover(http: OAuthHttp, resource: string, origin: string): Promise<ServerMetadata> {
  const described = await http.json(resourceMetadata, `${origin}/.well-known/oauth-protected-resource/mcp`)
  // T3 signs in its own clients, so anything on another origin is a misconfigured proxy or worse.
  if (described.resource !== resource || described.authorization_servers[0] !== origin) {
    throw new T3LoginError('unsupported', 'T3 describes a different address than the configured endpoint')
  }
  const server = await http.json(serverMetadata, `${origin}/.well-known/oauth-authorization-server`)
  const addresses = [server.authorization_endpoint, server.token_endpoint, server.registration_endpoint]
  if (server.issuer !== origin || addresses.some((address) => URL.parse(address)?.origin !== origin)) {
    throw new T3LoginError('unsupported', 'T3 names a sign-in server on another address')
  }
  if (!server.code_challenge_methods_supported.includes('S256')) {
    throw new T3LoginError('unsupported', 'T3 does not support PKCE with S256')
  }
  return server
}

/** Failures name the path only, never what was sent or received. */
class OAuthHttp {
  readonly #signal: AbortSignal
  readonly #timeoutMs: number

  constructor(signal: AbortSignal, timeoutMs: number) {
    this.#signal = signal
    this.#timeoutMs = timeoutMs
  }

  async json<T>(schema: z.ZodType<T>, address: string, post?: { body: string; type: string }): Promise<T> {
    const { pathname } = new URL(address)
    let status: number
    let text: string
    try {
      const response = await fetch(address, {
        // A redirect could carry the code and verifier to another host.
        redirect: 'error',
        headers: { accept: 'application/json', ...(post && { 'content-type': post.type }) },
        ...(post && { method: 'POST', body: post.body }),
        signal: AbortSignal.any([this.#signal, AbortSignal.timeout(this.#timeoutMs)]),
      })
      status = response.status
      text = await response.text()
    } catch {
      throw new T3LoginError('unavailable', `T3 did not answer ${pathname}`)
    }
    const body = parseJson(text)
    if (status < 200 || status > 299) {
      const reason = z.object({ error: z.enum(OAUTH_ERRORS) }).safeParse(body)
      const detail = reason.success ? `: ${reason.data.error}` : ''
      throw new T3LoginError('rejected', `T3 answered ${pathname} with HTTP ${status}${detail}`)
    }
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      throw new T3LoginError('unsupported', `T3 sent an unexpected answer to ${pathname}`)
    }
    return parsed.data
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

interface Callback {
  redirectUri: string
  code: Promise<string>
  close: () => void
}

/** Takes the first redirect to a random loopback port. */
async function listen(state: string, server: ServerMetadata): Promise<Callback> {
  const { promise: code, resolve, reject } = Promise.withResolvers<string>()
  // It can reject before the caller starts waiting.
  code.catch(() => undefined)

  const http = createServer((request, response) => {
    const url = URL.parse(request.url ?? '', 'http://127.0.0.1')
    if (request.method !== 'GET' || url?.pathname !== CALLBACK_PATH) return page(response, 404, 'Not found.')
    const result = readCallback(url.searchParams, state, server)
    // The listener closes once this settles, so let the browser have its page first.
    response.once('close', () => (typeof result === 'string' ? resolve(result) : reject(result)))
    if (typeof result === 'string') page(response, 200, 'Signed in. You can close this page.')
    else page(response, 400, 'The sign-in did not complete. Return to Dashes for the reason.')
  })
  await new Promise<void>((ready, failed) => {
    http.once('error', () =>
      failed(new T3LoginError('unavailable', 'Could not open a local port for the sign-in')),
    )
    http.listen(0, '127.0.0.1', ready)
  })
  const { port } = http.address() as AddressInfo
  return { redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, code, close: () => close(http) }
}

/** Reads the address the person copied from a browser on another machine. */
function readAddress(address: string, state: string, server: ServerMetadata): string {
  const url = URL.parse(address.trim())
  if (url?.pathname !== CALLBACK_PATH)
    throw new T3LoginError('rejected', 'That is not the address the browser ended on')
  const result = readCallback(url.searchParams, state, server)
  if (typeof result !== 'string') throw result
  return result
}

function readCallback(params: URLSearchParams, state: string, server: ServerMetadata): string | T3LoginError {
  const returned = params.getAll('state')
  if (returned.length !== 1 || !sameText(returned[0], state)) {
    return new T3LoginError('state_mismatch', 'The browser returned from a different sign-in')
  }
  const issuer = params.get('iss')
  if (issuer === null ? server.authorization_response_iss_parameter_supported : issuer !== server.issuer) {
    return new T3LoginError('state_mismatch', 'The browser returned from a different server')
  }
  const error = params.get('error')
  if (error === 'access_denied') return new T3LoginError('denied', 'The T3 sign-in was declined')
  if (error !== null) {
    const detail = OAUTH_ERRORS.includes(error) ? `: ${error}` : ''
    return new T3LoginError('rejected', `T3 refused the sign-in${detail}`)
  }
  const codes = params.getAll('code')
  return codes.length === 1 && codes[0] !== ''
    ? codes[0]
    : new T3LoginError('rejected', 'T3 returned no sign-in code')
}

function sameText(left: string, right: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(left), digest(right))
}

function page(response: ServerResponse, status: number, text: string): void {
  response
    .writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      connection: 'close',
    })
    .end(text)
}

function close(http: Server): void {
  http.close()
  // Browsers hold spare connections open, which would keep the process alive.
  http.closeAllConnections()
}
