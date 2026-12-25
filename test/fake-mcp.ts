import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

interface Tool {
  name: string
  readOnlyHint?: boolean
  /** Has the server ask the user first, as Google does. Needs `modern`. */
  asks?: boolean | 'something else'
  run(args: Record<string, unknown>): string
}

const approval = {
  resultType: 'input_required',
  requestState: 'state-1',
  inputRequests: {
    approval: {
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: 'Send **this**?',
        requestedSchema: {
          type: 'object',
          properties: { choice: { type: 'string', title: 'Allow it?', enum: ['ALLOW_ONCE', 'DENY'], enumNames: ['Allow once', 'Deny'] } },
          required: ['choice'],
        },
      },
    },
  },
}

/** An MCP server with a sign-in of its own, which behaves like the ones that companies run. */
export async function fakeMcp(tools: Tool[], { register = true, openList = false, modern = false } = {}) {
  const codes = new Map<string, URLSearchParams>()
  const live = new Set<string>()
  const seen = { calls: [] as string[], answers: [] as unknown[], refreshes: 0, authorized: [] as URLSearchParams[], refuse: false }
  let refreshToken = ''
  const issue = () => {
    const token = randomUUID()
    live.add(token)
    refreshToken = randomUUID()
    return { access_token: token, token_type: 'Bearer', expires_in: 3600, refresh_token: refreshToken }
  }
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks).toString()
    const url = new URL(request.url!, origin)
    const json = (value: unknown, status = 200, headers = {}) =>
      response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value))
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp')
      return json({ resource: `${origin}/mcp`, authorization_servers: [`${origin}/`] })
    if (url.pathname === '/.well-known/openid-configuration')
      return json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        ...(register && { registration_endpoint: `${origin}/register` }),
        code_challenge_methods_supported: ['S256'],
      })
    if (url.pathname === '/register' && register) return json({ client_id: 'registered' }, 201)
    if (url.pathname === '/authorize') {
      const code = randomUUID()
      codes.set(code, url.searchParams)
      seen.authorized.push(url.searchParams)
      const back = new URL(url.searchParams.get('redirect_uri')!)
      back.search = new URLSearchParams({ code, state: url.searchParams.get('state')! }).toString()
      return response.writeHead(302, { location: back.toString() }).end()
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body)
      if (form.get('grant_type') === 'refresh_token') {
        // Like the strict ones, a refresh token works once.
        if (seen.refuse || form.get('refresh_token') !== refreshToken) return json({ error: 'invalid_grant' }, 400)
        seen.refreshes++
        return json(issue())
      }
      const asked = codes.get(form.get('code')!)
      const proof = createHash('sha256').update(form.get('code_verifier')!).digest('base64url')
      if (asked?.get('code_challenge') !== proof) return json({ error: 'invalid_grant' }, 400)
      return json(issue())
    }
    if (url.pathname !== '/mcp') return json({}, 404)
    const message = JSON.parse(body) as { id?: number; method: string; params: { name: string; arguments: Record<string, unknown>; requestState?: string; inputResponses?: unknown } }
    const known = live.has(request.headers.authorization?.replace('Bearer ', '') ?? '')
    if (!known && !(openList && message.method !== 'tools/call'))
      return json({}, 401, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` })
    if (message.id === undefined) return response.writeHead(202).end()
    const result = () => {
      if (message.method === 'initialize') return { protocolVersion: '2025-06-18' }
      if (message.method === 'tools/list')
        return {
          tools: tools.map(({ name, readOnlyHint }) => ({
            name,
            description: `Does ${name}`,
            inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
            annotations: { readOnlyHint },
          })),
        }
      if (message.method === 'server/discover') return { supportedVersions: ['2026-07-28', '2025-06-18'] }
      const { asks } = tools.find(({ name }) => name === message.params.name)!
      if (asks && !message.params.inputResponses) return asks === true ? approval : { resultType: 'input_required', requestState: 's' }
      seen.calls.push(message.params.name)
      seen.answers.push([message.params.requestState, message.params.inputResponses])
      return { content: [{ type: 'text', text: tools.find(({ name }) => name === message.params.name)!.run(message.params.arguments) }] }
    }
    if (message.method === 'server/discover' && !modern) return json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
    json({ jsonrpc: '2.0', id: message.id, result: result() })
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url: `${origin}/mcp`, seen, live, close: () => (server.closeAllConnections(), server.close()) }
}
