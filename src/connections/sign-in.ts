import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { abortable, McpClient, McpError } from '../mcp.js'
import { listen, OAuthHttp, readAddress, SignInError, type Callback } from '../oauth.js'

/** Everything needed to use an account, and to keep doing so. */
export const grant = z.strictObject({
  tokenEndpoint: z.string(),
  clientId: z.string(),
  clientSecret: z.string().optional(),
  resource: z.string(),
  token: z.string(),
  /** Missing if the server did not say. */
  expiresAt: z.number().optional(),
  refreshToken: z.string().optional(),
})
export type Grant = z.infer<typeof grant>

export interface Client {
  id: string
  secret?: string
}
interface SignInOptions {
  url: string
  /** What errors call the server. */
  name: string
  scope?: string
  params?: Record<string, string>
  /** Asked for an ID when the server does not hand them out. */
  askClient(): Promise<Client>
  /** Shows the address. A browser on another machine ends on a page that does not load: return its address. */
  onUrl(url: string): Promise<string | undefined>
  /** Where the browser comes back to. Left out, that is a port of this machine. */
  listen?: typeof listen
  signal: AbortSignal
}

const resourceMetadata = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()).min(1),
})
const serverMetadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string().optional(),
  scopes_supported: z.array(z.string()).optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
})
const registration = z.object({ client_id: z.string().min(1), client_secret: z.string().optional() })
const tokenReply = z.object({
  access_token: z.string().regex(/^[\x21-\x7e]+$/),
  expires_in: z.number().positive().optional(),
  refresh_token: z.string().optional(),
})

/** https, or this machine. */
export const isSafe = (address: string) => {
  const url = URL.parse(address)
  return url?.protocol === 'https:' || (url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
}
const bare = (address: string) => address.replace(/\/$/, '')
/** Where a well-known file about `address` is: between its host and its path. */
const wellKnown = (address: string, file: string) => {
  const { origin, pathname } = new URL(address)
  return `${origin}/.well-known/${file}${bare(pathname)}`
}

/** Where the server says to sign in. Undefined if it lets anyone in. */
async function challenge(url: string, name: string, signal: AbortSignal) {
  try {
    await new McpClient(url, async () => undefined, name).listTools({ timeoutMs: 30_000, signal })
    return undefined
  } catch (error) {
    if (error instanceof McpError && error.kind === 'unauthorized') return error.signIn ?? wellKnown(url, 'oauth-protected-resource')
    throw error
  }
}

async function firstOf<T>(tries: (() => Promise<T>)[]): Promise<T> {
  let failure: unknown
  for (const attempt of tries) {
    try {
      return await attempt()
    } catch (error) {
      failure ??= error
    }
  }
  throw failure
}

/** Signs in to an MCP server through the browser of the owner. Resolves to nothing if it needs no sign-in. */
export async function signInTo(options: SignInOptions): Promise<Grant | undefined> {
  const { url, name, signal } = options
  // Some list their tools to anyone and only want a sign-in once one is used.
  const described = options.scope ? wellKnown(url, 'oauth-protected-resource') : await challenge(url, name, signal)
  if (!described) return undefined
  const http = new OAuthHttp(name, signal, 30_000)
  const { resource, authorization_servers } = await http.json(resourceMetadata, described)
  if (new URL(resource).origin !== new URL(url).origin)
    throw new SignInError('unsupported', `${name} describes a different address than ${url}`)
  const issuer = authorization_servers[0]
  const server = await firstOf(
    [
      wellKnown(issuer, 'oauth-authorization-server'),
      wellKnown(issuer, 'openid-configuration'),
      `${bare(issuer)}/.well-known/openid-configuration`,
    ].map((at) => () => http.json(serverMetadata, at)),
  )
  const addresses = [server.authorization_endpoint, server.token_endpoint, server.registration_endpoint ?? issuer]
  if (bare(server.issuer) !== bare(issuer) || !addresses.every(isSafe))
    throw new SignInError('unsupported', `${name} names a sign-in server that does not match`)
  if (server.code_challenge_methods_supported && !server.code_challenge_methods_supported.includes('S256'))
    throw new SignInError('unsupported', `${name} does not support PKCE with S256`)

  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  let callback: Callback | undefined
  try {
    const { redirectUri, code } = (callback = await (options.listen ?? listen)(name, state, server))
    const client = server.registration_endpoint
      ? await http
          .json(registration, server.registration_endpoint, {
            body: JSON.stringify({
              client_name: 'Dashes',
              redirect_uris: [redirectUri],
              grant_types: ['authorization_code', 'refresh_token'],
              response_types: ['code'],
              token_endpoint_auth_method: 'none',
            }),
            type: 'application/json',
          })
          .then(({ client_id, client_secret }) => ({ id: client_id, secret: client_secret }))
      : await options.askClient()
    const scopes = [options.scope, server.scopes_supported?.includes('offline_access') && 'offline_access'].filter(Boolean)
    const address = new URL(server.authorization_endpoint)
    for (const [key, value] of Object.entries({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      resource,
      ...(scopes.length && { scope: scopes.join(' ') }),
      ...options.params,
    }))
      address.searchParams.set(key, value)
    const pasted = options.onUrl(address.toString()).then((at) => (at ? readAddress(name, at, state, server) : code))
    const given = await abortable(Promise.race([code, pasted]), signal)
    const base = { tokenEndpoint: server.token_endpoint, clientId: client.id, clientSecret: client.secret, resource }
    return await ask(http, base, { grant_type: 'authorization_code', code: given, redirect_uri: redirectUri, code_verifier: verifier })
  } finally {
    callback?.close()
  }
}

/** A new token for a sign-in whose token ran out. */
export function refresh(name: string, old: Grant, signal: AbortSignal): Promise<Grant> {
  if (!old.refreshToken) throw new SignInError('rejected', `The ${name} sign-in ran out`)
  return ask(new OAuthHttp(name, signal, 30_000), old, { grant_type: 'refresh_token', refresh_token: old.refreshToken })
}

async function ask(
  http: OAuthHttp,
  base: Pick<Grant, 'tokenEndpoint' | 'clientId' | 'clientSecret' | 'resource' | 'refreshToken'>,
  fields: Record<string, string>,
): Promise<Grant> {
  const { tokenEndpoint, clientId, clientSecret, resource } = base
  const reply = await http.json(tokenReply, tokenEndpoint, {
    body: new URLSearchParams({
      ...fields,
      client_id: clientId,
      ...(clientSecret && { client_secret: clientSecret }),
      resource,
    }).toString(),
    type: 'application/x-www-form-urlencoded',
  })
  const refreshToken = reply.refresh_token ?? base.refreshToken
  return {
    tokenEndpoint,
    clientId,
    ...(clientSecret && { clientSecret }),
    resource,
    token: reply.access_token,
    ...(reply.expires_in && { expiresAt: Date.now() + reply.expires_in * 1000 }),
    ...(refreshToken && { refreshToken }),
  }
}
