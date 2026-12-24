import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { endpoint as endpointSchema } from './config.js'
import { abortable } from '../mcp.js'
import { listen, OAuthHttp, readAddress, SignInError as T3LoginError, type Callback } from '../oauth.js'

export { SignInError as T3LoginError, type SignInErrorCode as T3LoginErrorCode } from '../oauth.js'

/** What T3 grants with Full access. T3 0.1.17 ignores the request and lets the approver choose. */
const FULL_ACCESS_SCOPES = [
  'orchestration:read',
  'orchestration:operate',
  'settings:write',
  'source-control:write',
]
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
  const http = new OAuthHttp('T3', signal, options.requestTimeoutMs ?? 30_000)
  let callback: Callback | undefined
  try {
    signal.throwIfAborted()
    const server = await discover(http, resource, origin)
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    callback = await listen('T3', state, server)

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
      address ? readAddress('T3', address, state, server) : code,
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
