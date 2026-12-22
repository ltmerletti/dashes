import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { inspect } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { loginToT3, T3LoginError, type T3LoginOptions } from '../src/t3/index.js'

const TOKEN = 'secret-token-value'
const CODE = 'secret-code-value'
const FULL = 'orchestration:read orchestration:operate settings:write source-control:write'

type Reply = { status?: number; body: unknown } | 'hang'

/** Follows T3 0.1.17: signed client IDs, one-use codes, and a decision made in the browser. */
class FakeOAuth {
  origin = ''
  requests: { path: string; body: string }[] = []
  replies: Record<string, (reply: { status?: number; body: unknown }) => Reply> = {}
  scope: string | undefined = FULL
  challenge = ''
  redirectUri = ''
  #server = createServer((request, response) => void this.#handle(request, response))

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve))
    this.origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
    return `${this.origin}/mcp`
  }

  stop() {
    this.#server.closeAllConnections()
    return new Promise((resolve) => this.#server.close(resolve))
  }

  async #handle(request: IncomingMessage, response: ServerResponse) {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    const path = request.url!
    this.requests.push({ path, body })
    const reply = this.replies[path]?.(this.#reply(path, body)) ?? this.#reply(path, body)
    if (reply === 'hang') return
    response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(reply.body))
  }

  #reply(path: string, body: string): { status?: number; body: unknown } {
    switch (path) {
      case '/.well-known/oauth-protected-resource/mcp':
        return { body: { resource: `${this.origin}/mcp`, authorization_servers: [this.origin] } }
      case '/.well-known/oauth-authorization-server':
        return {
          body: {
            issuer: this.origin,
            authorization_endpoint: `${this.origin}/oauth/mcp/authorize`,
            token_endpoint: `${this.origin}/oauth/mcp/token`,
            registration_endpoint: `${this.origin}/oauth/mcp/register`,
            code_challenge_methods_supported: ['S256'],
            authorization_response_iss_parameter_supported: true,
          },
        }
      case '/oauth/mcp/register': {
        this.redirectUri = (JSON.parse(body) as { redirect_uris: string[] }).redirect_uris[0]!
        return { status: 201, body: { client_id: 'signed.client' } }
      }
      case '/oauth/mcp/token': {
        const form = new URLSearchParams(body)
        const verified =
          createHash('sha256')
            .update(form.get('code_verifier') ?? '')
            .digest('base64url') === this.challenge
        const valid =
          form.get('grant_type') === 'authorization_code' &&
          form.get('code') === CODE &&
          form.get('client_id') === 'signed.client' &&
          form.get('redirect_uri') === this.redirectUri &&
          form.get('resource') === `${this.origin}/mcp`
        if (!verified || !valid)
          return { status: 400, body: { error: 'invalid_grant', error_description: `Bad ${CODE}` } }
        return {
          body: { access_token: TOKEN, token_type: 'Bearer', expires_in: 3600, scope: this.scope },
        }
      }
      default:
        return { status: 404, body: {} }
    }
  }

  /** The address T3 sends the browser to after a decision. `change` edits it. */
  decide(link: string, change: (params: URLSearchParams) => void = () => undefined) {
    const url = new URL(link)
    this.challenge = url.searchParams.get('code_challenge')!
    const back = new URL(url.searchParams.get('redirect_uri')!)
    back.search = new URLSearchParams({
      code: CODE,
      state: url.searchParams.get('state')!,
      iss: this.origin,
    }).toString()
    change(back.searchParams)
    return back
  }

  /** Acts as a browser on the same machine. */
  approve(change?: (params: URLSearchParams) => void) {
    return async (link: string) => {
      await fetch(this.decide(link, change))
    }
  }
}

const servers: FakeOAuth[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()))
})

async function setup() {
  const oauth = new FakeOAuth()
  servers.push(oauth)
  return { oauth, endpoint: await oauth.start() }
}

/** Also checks that neither the error nor its causes hold a secret. */
async function failure(oauth: FakeOAuth, options: T3LoginOptions): Promise<T3LoginError> {
  let link = ''
  const error = await loginToT3({
    ...options,
    onUrl: (url) => {
      link = url
      return options.onUrl(url)
    },
  }).then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(T3LoginError)
  const shown = inspect(error, { depth: 10, showHidden: true })
  const sent = oauth.requests.flatMap(({ body }) => new URLSearchParams(body).get('code_verifier') ?? [])
  const state = link === '' ? [] : [new URL(link).searchParams.get('state')!]
  for (const secret of [TOKEN, CODE, ...sent, ...state]) expect(shown).not.toContain(secret)
  return error as T3LoginError
}

describe('T3 sign-in', () => {
  it('registers, proves its key and returns the token with its expiry', async () => {
    const { oauth, endpoint } = await setup()
    let link = ''
    const before = Date.now()
    const login = await loginToT3({
      endpoint,
      onUrl: (url) => {
        link = url
        return oauth.approve()(url)
      },
    })
    expect(login).toMatchObject({ token: TOKEN, access: 'full-access', scopes: FULL.split(' ') })
    expect(login.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 3_600_000)
    expect(login.expiresAt.getTime()).toBeLessThan(before + 3_610_000)
    const params = new URL(link).searchParams
    expect(Object.fromEntries(params)).toMatchObject({
      response_type: 'code',
      code_challenge_method: 'S256',
      scope: FULL,
      resource: endpoint,
    })
    expect(params.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    // The listener is gone.
    await expect(fetch(params.get('redirect_uri')!)).rejects.toThrow()
  })

  it.each([
    ['orchestration:read orchestration:operate', 'limited'],
    ['orchestration:read', 'read-only'],
    [undefined, 'unknown'],
  ])('reports the access for scope %s', async (scope, access) => {
    const { oauth, endpoint } = await setup()
    oauth.scope = scope
    expect((await loginToT3({ endpoint, onUrl: oauth.approve() })).access).toBe(access)
  })

  it('finishes from an address copied out of a browser on another machine', async () => {
    const { oauth, endpoint } = await setup()
    expect((await loginToT3({ endpoint, onUrl: (url) => ` ${oauth.decide(url)}\n` })).token).toBe(TOKEN)
    const forged = await failure(oauth, {
      endpoint,
      onUrl: (url) => oauth.decide(url, (params) => params.set('state', 'other')).href,
    })
    expect(forged.code).toBe('state_mismatch')
    const junk = await failure(oauth, { endpoint, onUrl: () => 'not an address' })
    expect(junk.code).toBe('rejected')
  })

  it('does not wait for a prompt that stays open', async () => {
    const { oauth, endpoint } = await setup()
    const login = loginToT3({
      endpoint,
      onUrl: async (url) => {
        await oauth.approve()(url)
        await new Promise(() => undefined)
      },
    })
    expect((await login).token).toBe(TOKEN)
  })

  it.each<[string, string, (params: URLSearchParams) => void]>([
    ['a wrong state', 'state_mismatch', (params) => params.set('state', 'other')],
    ['a missing state', 'state_mismatch', (params) => params.delete('state')],
    ['another server', 'state_mismatch', (params) => params.set('iss', 'http://127.0.0.1:1')],
    ['no server name', 'state_mismatch', (params) => params.delete('iss')],
    ['no code', 'rejected', (params) => params.delete('code')],
    [
      'a refusal',
      'denied',
      (params) => {
        params.delete('code')
        params.set('error', 'access_denied')
      },
    ],
    [
      'an error that quotes a secret',
      'rejected',
      (params) => {
        params.set('error', CODE)
        params.set('error_description', CODE)
      },
    ],
  ])('stops on %s without asking for a token', async (_name, code, change) => {
    const { oauth, endpoint } = await setup()
    expect((await failure(oauth, { endpoint, onUrl: oauth.approve(change) })).code).toBe(code)
    expect(oauth.requests.some(({ path }) => path === '/oauth/mcp/token')).toBe(false)
  })

  it('reports a refused code by its OAuth error only', async () => {
    const { oauth, endpoint } = await setup()
    const onUrl = oauth.approve((params) => params.set('code', 'used'))
    const error = await failure(oauth, { endpoint, onUrl })
    expect(error).toMatchObject({
      code: 'rejected',
      message: 'T3 answered /oauth/mcp/token with HTTP 400: invalid_grant',
    })
  })

  it('does not show a malformed token reply', async () => {
    const { oauth, endpoint } = await setup()
    oauth.replies['/oauth/mcp/token'] = () => ({ body: { access_token: TOKEN, token_type: 'DPoP' } })
    expect((await failure(oauth, { endpoint, onUrl: oauth.approve() })).code).toBe('unsupported')
  })

  it.each([
    ['another token address', '/.well-known/oauth-authorization-server', 'token_endpoint'],
    ['another sign-in page', '/.well-known/oauth-authorization-server', 'authorization_endpoint'],
    ['another resource', '/.well-known/oauth-protected-resource/mcp', 'resource'],
  ])('refuses %s', async (_name, path, field) => {
    const { oauth, endpoint } = await setup()
    oauth.replies[path] = ({ body }) => ({
      body: { ...(body as object), [field]: 'https://attacker.example/x' },
    })
    let shown = false
    const onUrl = (url: string) => {
      shown = true
      return oauth.approve()(url)
    }
    expect((await failure(oauth, { endpoint, onUrl })).code).toBe('unsupported')
    expect(shown).toBe(false)
  })

  it('stops when cancelled while waiting for the browser', async () => {
    const { oauth, endpoint } = await setup()
    const stop = new AbortController()
    let redirect = ''
    const onUrl = (url: string) => {
      redirect = new URL(url).searchParams.get('redirect_uri')!
      stop.abort()
    }
    expect((await failure(oauth, { endpoint, onUrl, signal: stop.signal })).code).toBe('aborted')
    await expect(fetch(redirect)).rejects.toThrow()
  })

  it('stops when cancelled during the token exchange', async () => {
    const { oauth, endpoint } = await setup()
    const stop = new AbortController()
    oauth.replies['/oauth/mcp/token'] = () => {
      stop.abort()
      return 'hang'
    }
    const error = await failure(oauth, { endpoint, onUrl: oauth.approve(), signal: stop.signal })
    expect(error.code).toBe('aborted')
  })

  it('gives up when nobody approves', async () => {
    const { oauth, endpoint } = await setup()
    expect((await failure(oauth, { endpoint, onUrl: () => undefined, timeoutMs: 100 })).code).toBe('timeout')
  })

  it('refuses an address that would expose the token', async () => {
    const { oauth } = await setup()
    const error = await failure(oauth, { endpoint: 'http://t3.example/mcp', onUrl: () => undefined })
    expect(error.code).toBe('invalid_endpoint')
  })
})
