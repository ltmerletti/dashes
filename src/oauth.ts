import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'

export const CALLBACK_PATH = '/callback'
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

export type SignInErrorCode =
  | 'invalid_endpoint'
  | 'unavailable'
  | 'unsupported'
  | 'denied'
  | 'rejected'
  | 'state_mismatch'
  | 'timeout'
  | 'aborted'

/** Never holds the token, code or verifier, including in `cause`. */
export class SignInError extends Error {
  readonly code: SignInErrorCode

  constructor(code: SignInErrorCode, message: string) {
    super(message)
    this.name = 'SignInError'
    this.code = code
  }
}

/** What a redirect is checked against. */
export interface Issuer {
  issuer: string
  authorization_response_iss_parameter_supported?: boolean
}

/** Failures name the path only, never what was sent or received. */
export class OAuthHttp {
  readonly #name: string
  readonly #signal: AbortSignal
  readonly #timeoutMs: number

  /** `name` is what errors call the server. */
  constructor(name: string, signal: AbortSignal, timeoutMs: number) {
    this.#name = name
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
      throw new SignInError('unavailable', `${this.#name} did not answer ${pathname}`)
    }
    const body = parseJson(text)
    if (status < 200 || status > 299) {
      const reason = z.object({ error: z.enum(OAUTH_ERRORS) }).safeParse(body)
      const detail = reason.success ? `: ${reason.data.error}` : ''
      throw new SignInError('rejected', `${this.#name} answered ${pathname} with HTTP ${status}${detail}`)
    }
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      throw new SignInError('unsupported', `${this.#name} sent an unexpected answer to ${pathname}`)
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

export interface Callback {
  redirectUri: string
  code: Promise<string>
  close: () => void
}

/** Takes the first redirect to a random loopback port. */
export async function listen(name: string, state: string, server: Issuer): Promise<Callback> {
  const { promise: code, resolve, reject } = Promise.withResolvers<string>()
  // It can reject before the caller starts waiting.
  code.catch(() => undefined)

  const http = createServer((request, response) => {
    const url = URL.parse(request.url ?? '', 'http://127.0.0.1')
    if (request.method !== 'GET' || url?.pathname !== CALLBACK_PATH) return page(response, 404, 'Not found.')
    const result = readCallback(name, url.searchParams, state, server)
    // The listener closes once this settles, so let the browser have its page first.
    response.once('close', () => (typeof result === 'string' ? resolve(result) : reject(result)))
    if (typeof result === 'string') page(response, 200, 'Signed in. You can close this page.')
    else page(response, 400, 'The sign-in did not complete. Return to Dashes for the reason.')
  })
  await new Promise<void>((ready, failed) => {
    http.once('error', () =>
      failed(new SignInError('unavailable', 'Could not open a local port for the sign-in')),
    )
    http.listen(0, '127.0.0.1', ready)
  })
  const { port } = http.address() as AddressInfo
  return { redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, code, close: () => close(http) }
}

/** Reads the address the person copied from a browser on another machine. */
export function readAddress(name: string, address: string, state: string, server: Issuer): string {
  const url = URL.parse(address.trim())
  if (url?.pathname !== CALLBACK_PATH)
    throw new SignInError('rejected', 'That is not the address the browser ended on')
  const result = readCallback(name, url.searchParams, state, server)
  if (typeof result !== 'string') throw result
  return result
}

export function readCallback(name: string, params: URLSearchParams, state: string, server: Issuer): string | SignInError {
  const returned = params.getAll('state')
  if (returned.length !== 1 || !sameText(returned[0], state)) {
    return new SignInError('state_mismatch', 'The browser returned from a different sign-in')
  }
  const issuer = params.get('iss')
  if (issuer === null ? server.authorization_response_iss_parameter_supported : issuer !== server.issuer) {
    return new SignInError('state_mismatch', 'The browser returned from a different server')
  }
  const error = params.get('error')
  if (error === 'access_denied') return new SignInError('denied', `The ${name} sign-in was declined`)
  if (error !== null) {
    const detail = OAUTH_ERRORS.includes(error) ? `: ${error}` : ''
    return new SignInError('rejected', `${name} refused the sign-in${detail}`)
  }
  const codes = params.getAll('code')
  return codes.length === 1 && codes[0] !== ''
    ? codes[0]
    : new SignInError('rejected', `${name} returned no sign-in code`)
}

function sameText(left: string, right: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(left), digest(right))
}

export function page(response: ServerResponse, status: number, text: string): void {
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

export function close(http: Server): void {
  http.close()
  // Browsers hold spare connections open, which would keep the process alive.
  http.closeAllConnections()
}
