import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { readPrivate, replacePrivate } from '../config.js'
import { McpClient, McpError, type McpTool } from '../mcp.js'
import { SignInError } from '../oauth.js'
import { grant, refresh, type Grant } from './sign-in.js'

const FILE = 'connections.json'
const CALL_MS = 60_000
const saved = z.record(
  z.string(),
  z.strictObject({
    url: z.string(),
    about: z.string(),
    /** The tools a worker may use. */
    tools: z.array(z.string()),
    /** Null for a server that lets anyone in. A string is a key the owner pasted. */
    access: z.union([z.null(), z.string(), grant]),
  }),
)
export type Connection = z.infer<typeof saved>[string]

/** What `mcp` in a sandbox asks. See sandbox/mcp/mcp.js. */
const question = z.strictObject({
  id: z.number(),
  server: z.string(),
  tool: z.string().optional(),
  args: z.record(z.string(), z.unknown()).optional(),
})

export const connectionName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'Use small letters, digits and dashes, like work-mail')
export const reads = ({ annotations }: McpTool) => annotations?.readOnlyHint === true
const short = (text = '') => text.replace(/\s+/g, ' ').trim().slice(0, 200)

/** The owner's accounts on MCP servers. Tokens stay in this process. A worker only gets what a tool answers. */
export class Connections {
  private readonly clients = new Map<string, { access: string; client: McpClient }>()
  private readonly renewing = new Map<string, Promise<string>>()

  constructor(private readonly home: string) {}

  private all() {
    return existsSync(join(this.home, FILE)) ? saved.parse(JSON.parse(readPrivate(this.home, FILE))) : {}
  }

  /** What each one is for, by name. */
  list(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.all()).map(([name, { about }]) => [name, about]))
  }

  save(name: string, connection: Connection) {
    replacePrivate(this.home, FILE, JSON.stringify({ ...this.all(), [name]: connection }))
  }

  remove(name: string): boolean {
    const { [name]: connection, ...rest } = this.all()
    if (connection) replacePrivate(this.home, FILE, JSON.stringify(rest))
    return !!connection
  }

  /** Answers the sandbox of a run that was given `names`, one line of JSON for one line of JSON. */
  async answer(names: string[], line: string): Promise<string> {
    const asked = question.safeParse(JSON.parse(line))
    if (!asked.success) return JSON.stringify({ failed: true, text: 'That is not a question Dashes understands.' })
    const { id, ...rest } = asked.data
    const reply = await this.ask(names, rest).catch((error: unknown) => ({ failed: true, text: problem(rest.server, error) }))
    return JSON.stringify({ id, ...reply })
  }

  private async ask(names: string[], { server, tool, args }: Omit<z.infer<typeof question>, 'id'>) {
    const connection = names.includes(server) ? this.all()[server] : undefined
    if (!connection)
      return { failed: true, text: `This Job has no connection called ${server}. ${names.length ? `It has ${names.join(', ')}.` : ''}` }
    const allowed = (name: string) => connection.tools.includes(name)
    if (tool && !allowed(tool))
      return { failed: true, text: `${server} has no tool ${tool} that you may use. You may use ${connection.tools.join(', ')}.` }
    const client = this.client(server, connection)
    const options = { timeoutMs: CALL_MS }
    if (tool && args) return client.callForText(tool, args, options)
    const tools = (await client.listTools(options)).filter(({ name }) => allowed(name))
    if (!tool) return { text: tools.map(({ name, description }) => `${name}: ${short(description)}`).join('\n') }
    const found = tools.find(({ name }) => name === tool)
    return found
      ? { text: `${found.description ?? ''}\n${JSON.stringify(found.inputSchema)}` }
      : { failed: true, text: `${server} no longer has a tool called ${tool}.` }
  }

  private client(name: string, { url, access }: Connection) {
    // The same one for as long as the sign-in is the same, whatever its token is.
    const key = JSON.stringify([url, typeof access === 'object' ? access?.clientId : access])
    const kept = this.clients.get(name)
    if (kept?.access === key) return kept.client
    const client = new McpClient(url, () => this.token(name), name)
    this.clients.set(name, { access: key, client })
    return client
  }

  private async token(name: string): Promise<string | undefined> {
    const access = this.all()[name]?.access
    if (!access || typeof access === 'string') return access ?? undefined
    if (!access.expiresAt || access.expiresAt > Date.now() + 60_000) return access.token
    // Two at once would use the same refresh token twice, and some servers end the sign-in then.
    let renewal = this.renewing.get(name)
    if (!renewal) {
      renewal = this.renew(name, access).finally(() => this.renewing.delete(name))
      this.renewing.set(name, renewal)
    }
    return renewal
  }

  private async renew(name: string, old: Grant): Promise<string> {
    const access = await refresh(name, old, AbortSignal.timeout(CALL_MS))
    const connection = this.all()[name]
    if (connection) this.save(name, { ...connection, access })
    return access.token
  }
}

function problem(name: string, error: unknown): string {
  const cause = error instanceof McpError && error.cause instanceof SignInError ? error.cause : error
  const ended =
    (cause instanceof McpError && cause.kind === 'unauthorized') || (cause instanceof SignInError && cause.code === 'rejected')
  if (ended) return `The sign-in to ${name} has ended. Say in your report that the owner has to run "dashes connections add ${name}" on the server again.`
  return cause instanceof Error ? cause.message.slice(0, 1000) : 'It did not work.'
}
