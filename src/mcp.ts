import { z } from 'zod'

const PROTOCOL = '2025-06-18'
/** Newer and older versions that work the same for listing and calling tools. */
const PROTOCOLS = [PROTOCOL, '2025-11-25', '2025-03-26']
/** From this version on there is no session, and a tool can answer with a question for the user. */
const MODERN = '2026-07-28'
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/**
 * - `unauthorized`: the server refused the token, so the call did not run.
 * - `transport`: no usable reply. The call may have run.
 * - `tool`: the server answered with a failure.
 */
export type McpErrorKind = 'unauthorized' | 'transport' | 'tool'

export class McpError extends Error {
  readonly kind: McpErrorKind
  /** Where the server says how to sign in, if it does. */
  readonly signIn: string | undefined
  /** The HTTP status, if that was the problem. */
  readonly status: number | undefined

  constructor(kind: McpErrorKind, message: string, options?: { cause?: unknown; signIn?: string; status?: number }) {
    super(message, options)
    this.name = 'McpError'
    this.kind = kind
    this.signIn = options?.signIn
    this.status = options?.status
  }
}

const CLIENT = { name: 'Dashes', version: '0.0.1' }

const envelope = z.object({
  id: z.union([z.number(), z.string()]).nullish(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
})
type Envelope = z.infer<typeof envelope>

const initializeResult = z.object({ protocolVersion: z.string() })
const toolPage = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: z.looseObject({ properties: z.record(z.string(), z.unknown()).optional() }),
      annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
    }),
  ),
  nextCursor: z.string().optional(),
})
const callResult = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]),
})

const choice = z.object({
  type: z.string().optional(),
  title: z.string().optional(),
  enum: z.array(z.string()).optional(),
  enumNames: z.array(z.string()).optional(),
  oneOf: z.array(z.object({ const: z.string(), title: z.string().optional() })).optional(),
})
const inputRequired = z.object({
  resultType: z.literal('input_required'),
  requestState: z.string().optional(),
  inputRequests: z.record(
    z.string(),
    z.object({
      method: z.string(),
      params: z.object({ message: z.string().default(''), requestedSchema: z.object({ properties: z.record(z.string(), choice) }).optional() }),
    }),
  ),
})

/** What a server wants the user to choose before it makes a call. */
export interface McpQuestion {
  text: string
  choices: { value: string; label: string }[]
  /** Where the answer goes, and what the server wants back unchanged. */
  request: string
  field: string
  state?: string
}

/** Only a form with one choice to make can be asked in a chat. */
function readQuestion({ inputRequests, requestState }: z.infer<typeof inputRequired>): McpQuestion | undefined {
  const [[request, asked] = [], ...others] = Object.entries(inputRequests)
  const [[field, form] = [], ...more] = Object.entries(asked?.params.requestedSchema?.properties ?? {})
  if (!request || !asked || !field || !form || others.length || more.length || asked.method !== 'elicitation/create') return undefined
  const choices = form.oneOf?.map((one) => ({ value: one.const, label: one.title ?? one.const })) ?? form.enum?.map((value, i) => ({ value, label: form.enumNames?.[i] ?? value }))
  if (!choices?.length) return undefined
  return { text: [asked.params.message, form.title].filter(Boolean).join('\n\n'), choices, request, field, state: requestState }
}

export type McpTool = z.infer<typeof toolPage>['tools'][number]

export interface CallOptions {
  timeoutMs: number
  signal?: AbortSignal
}

/** The part of MCP over Streamable HTTP that listing and calling tools needs. */
export class McpClient {
  readonly #endpoint: string
  readonly #token: () => string | undefined | Promise<string | undefined>
  readonly #name: string
  #connected = false
  /** Not every server gives one. */
  #sessionId: string | undefined
  #protocol = PROTOCOL
  #connecting: Promise<void> | undefined
  #nextId = 1
  #generation = 0
  /** Whether the server speaks the newer version. Asked once, before the first change. */
  #era: boolean | undefined

  /** `name` is what errors call the server. */
  constructor(endpoint: string, token: string | (() => Promise<string | undefined>), name = 'T3') {
    this.#endpoint = endpoint
    this.#token = typeof token === 'string' ? () => token : token
    this.#name = name
  }

  /** Changes whenever a new MCP session starts, for example after T3 restarts. */
  get generation(): number {
    return this.#generation
  }

  async listTools(options: CallOptions): Promise<McpTool[]> {
    const tools: McpTool[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = this.#parse(
        toolPage,
        await this.#request('tools/list', cursor === undefined ? {} : { cursor }, options),
      )
      tools.push(...page.tools)
      cursor = page.nextCursor
      if (cursor !== undefined && seen.has(cursor))
        throw new McpError('transport', `${this.#name} repeated a tool list cursor`)
      if (cursor !== undefined) seen.add(cursor)
    } while (cursor !== undefined)
    return tools
  }

  /** What the tool answered, as text. A failure is only text to the caller. */
  async callForText(name: string, args: Record<string, unknown>, options: CallOptions) {
    return this.#asText(await this.#request('tools/call', { name, arguments: args }, options))
  }

  #asText(reply: unknown) {
    const result = this.#parse(callResult, reply)
    const text = result.content.map((part) => part.text ?? `[${part.type}]`).join('\n')
    return { text: text || JSON.stringify(result.structuredContent ?? {}), failed: result.isError === true }
  }

  /**
   * Makes a call that the user has agreed to. A newer server may first want to ask them something itself. Then
   * nothing has happened, and the same call with `answer` goes on from there.
   */
  async callAsUser(
    tool: McpTool,
    args: Record<string, unknown>,
    options: CallOptions,
    answer?: McpQuestion & { value: string },
  ): Promise<{ text: string; failed: boolean } | { question: McpQuestion }> {
    // Some want arguments repeated in headers then. The older way has no such rule.
    const plain = !JSON.stringify(tool.inputSchema).includes('"x-mcp-header"')
    if (!plain || !(await this.#isModern(options))) return this.callForText(tool.name, args, options)
    const params = {
      name: tool.name,
      arguments: args,
      ...(answer && {
        requestState: answer.state,
        inputResponses: { [answer.request]: { action: 'accept', content: { [answer.field]: answer.value } } },
      }),
    }
    const reply = await this.#modern('tools/call', params, options, tool.name)
    if ((reply as { resultType?: string } | null)?.resultType !== 'input_required') return this.#asText(reply)
    const asked = inputRequired.safeParse(reply)
    const question = asked.success ? readQuestion(asked.data) : undefined
    if (!question) throw new McpError('tool', `${this.#name} asks for something that Dashes cannot answer`)
    return { question }
  }

  async #isModern({ signal }: CallOptions): Promise<boolean> {
    if (this.#era === undefined) {
      try {
        const { supportedVersions } = z
          .object({ supportedVersions: z.array(z.string()) })
          .parse(await this.#modern('server/discover', {}, { timeoutMs: 10_000, signal }))
        this.#era = supportedVersions.includes(MODERN)
      } catch (error) {
        if (signal?.aborted) throw error
        if (error instanceof McpError && error.kind === 'unauthorized') throw error
        this.#era = false
      }
    }
    return this.#era
  }

  #modern(method: string, params: object, options: CallOptions, name?: string): Promise<unknown> {
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientInfo': CLIENT,
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    }
    return this.#post({ jsonrpc: '2.0', id: this.#nextId++, method, params: { ...params, _meta } }, options, false, {
      'mcp-protocol-version': MODERN,
      'mcp-method': method,
      ...(name && { 'mcp-name': name }),
    })
  }

  async callTool(name: string, args: Record<string, unknown>, options: CallOptions): Promise<unknown> {
    const result = this.#parse(callResult, await this.#request('tools/call', { name, arguments: args }, options))
    const text = result.content.map((part) => part.text ?? '').join('\n')
    if (result.isError === true) throw new McpError('tool', `${name}: ${failureText(text)}`)
    if (result.structuredContent !== undefined) return result.structuredContent
    try {
      return JSON.parse(text) as unknown
    } catch (cause) {
      throw new McpError('transport', `${name} returned no structured result`, { cause })
    }
  }

  /** `callTool`, with the result checked against the fields Dashes reads. */
  async call<T>(
    schema: z.ZodType<T>,
    name: string,
    args: Record<string, unknown>,
    options: CallOptions,
  ): Promise<T> {
    const parsed = schema.safeParse(await this.callTool(name, args, options))
    if (!parsed.success)
      throw new McpError('tool', `${name} returned an unexpected result`, { cause: parsed.error })
    return parsed.data
  }

  async #request(method: string, params: unknown, options: CallOptions): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      await this.#connect(options)
      const generation = this.#generation
      const response = await this.#post({ jsonrpc: '2.0', id: this.#nextId++, method, params }, options)
      // A server answers 404 for an unknown session before it runs anything, so one resend is safe.
      if (response === 'session_lost') {
        if (this.#generation === generation) this.#connected = false
        if (attempt === 0) continue
        throw new McpError('transport', `${this.#name} dropped the MCP session twice`)
      }
      return response
    }
  }

  async #connect(options: CallOptions): Promise<void> {
    while (!this.#connected) {
      if (this.#connecting === undefined) {
        // Shared by concurrent calls, so one caller's abort must not cancel it.
        this.#connecting = this.#initialize(options.timeoutMs).finally(() => {
          this.#connecting = undefined
        })
      }
      await abortable(this.#connecting, options.signal)
    }
  }

  async #initialize(timeoutMs: number): Promise<void> {
    const result = await this.#post(
      {
        jsonrpc: '2.0',
        id: this.#nextId++,
        method: 'initialize',
        params: {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: CLIENT,
        },
      },
      { timeoutMs },
      true,
    )
    if (result === 'session_lost') throw new McpError('transport', `${this.#name} has no MCP endpoint at this address`)
    const { protocolVersion } = this.#parse(initializeResult, result)
    if (!PROTOCOLS.includes(protocolVersion))
      throw new McpError('transport', `${this.#name} chose unsupported MCP version ${protocolVersion}`)
    this.#protocol = protocolVersion
    this.#generation += 1
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { timeoutMs })
    this.#connected = true
  }

  async #post(
    message: { jsonrpc: '2.0'; id?: number; method: string; params?: unknown },
    { timeoutMs, signal }: CallOptions,
    takeSession = false,
    modern?: Record<string, string>,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs)
    try {
      const token = await this.#token()
      const response = await fetch(this.#endpoint, {
        method: 'POST',
        // A redirect could carry the bearer token to another host.
        redirect: 'error',
        headers: {
          accept: 'application/json, text/event-stream',
          ...(token !== undefined && { authorization: `Bearer ${token}` }),
          'content-type': 'application/json',
          'mcp-protocol-version': takeSession ? PROTOCOL : this.#protocol,
          ...(this.#sessionId === undefined || takeSession || modern ? {} : { 'mcp-session-id': this.#sessionId }),
          ...modern,
        },
        body: JSON.stringify(message),
        signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
      })
      if (!response.ok) {
        await response.body?.cancel()
        if (response.status === 401) throw this.#refused(response)
        if (response.status === 404 && !modern) return 'session_lost'
        throw new McpError('transport', `${this.#name} answered ${message.method} with HTTP ${response.status}`, { status: response.status })
      }
      if (message.id === undefined) {
        await response.body?.cancel()
        return undefined
      }
      const reply = await this.#read(response, message.id)
      if (reply.error !== undefined) {
        throw new McpError('tool', `${message.method}: ${reply.error.message.slice(0, 500)}`)
      }
      if (takeSession) this.#sessionId = response.headers.get('mcp-session-id') ?? undefined
      return reply.result
    } catch (cause) {
      if (signal?.aborted) throw signal.reason
      if (cause instanceof McpError) throw cause
      const problem = timeout.aborted ? `timed out after ${timeoutMs} ms` : 'failed'
      throw new McpError('transport', `${this.#name} request ${message.method} ${problem}`, { cause })
    }
  }

  #refused({ headers }: Response) {
    const signIn = /resource_metadata="?([^", ]+)/.exec(headers.get('www-authenticate') ?? '')?.[1]
    return new McpError('unauthorized', `${this.#name} refused the ${this.#name === 'T3' ? 'MCP token' : 'sign-in'}`, { signIn })
  }

  async #read(response: Response, id: number): Promise<Envelope> {
    const stream = response.headers.get('content-type')?.startsWith('text/event-stream') === true
    const decoder = new TextDecoder()
    let buffer = ''
    let bytes = 0
    for await (const chunk of response.body ?? []) {
      bytes += chunk.byteLength
      if (bytes > MAX_RESPONSE_BYTES) throw new McpError('transport', `${this.#name} sent an oversized reply`)
      buffer += decoder.decode(chunk, { stream: true })
      if (!stream) continue
      // The server may hold the stream open after the reply, so stop at the matching event.
      const events = buffer.split(/\r?\n\r?\n/)
      buffer = events.pop() ?? ''
      for (const event of events) {
        const reply = this.#event(event, id)
        if (reply !== undefined) return reply
      }
    }
    buffer += decoder.decode()
    const reply = stream ? this.#event(buffer, id) : this.#message(buffer, id)
    if (reply === undefined) throw new McpError('transport', `${this.#name} closed the reply without an answer`)
    return reply
  }

  #event(event: string, id: number): Envelope | undefined {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    return data === '' ? undefined : this.#message(data, id)
  }

  #message(text: string, id: number): Envelope | undefined {
    const message = this.#parse(envelope, JSON.parse(text))
    return message.id === id ? message : undefined
  }

  #parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value)
    if (!parsed.success)
      throw new McpError('transport', `${this.#name} sent an unexpected MCP message`, { cause: parsed.error })
    return parsed.data
  }
}

/** T3 0.1.17 sends its own failures as JSON with a code and message, and others as plain text. */
function failureText(text: string): string {
  const failure = z.object({ message: z.string().min(1) })
  try {
    const parsed = failure.safeParse(JSON.parse(text))
    if (parsed.success) return parsed.data.message.slice(0, 500)
  } catch {
    // Plain text.
  }
  return text.slice(0, 500) || 'failed'
}

/** Stops waiting on abort without cancelling the work itself. */
export function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return work
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
