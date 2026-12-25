import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { readPrivate, replacePrivate } from '../config.js'
import type { ChangeHandler } from '../contracts.js'
import { McpClient, McpError, type McpQuestion, type McpTool } from '../mcp.js'
import { SignInError } from '../oauth.js'
import { grant, refresh, type Grant } from './sign-in.js'

const FILE = 'connections.json'
const CALL_MS = 60_000
const MAX_COMMANDS = 8
const MAX_SCRIPT = 8000

/** A script that an agent wrote for a connection, so that later Jobs need one call where it needed many. */
const command = z.strictObject({
  about: z.string().trim().min(1).max(500),
  language: z.enum(['py', 'js', 'sh']),
  script: z.string().trim().min(1).max(MAX_SCRIPT, `That is long for a command, which can have ${MAX_SCRIPT} characters. Make it do less.`),
})
const commandName = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/)
const saved = z.record(
  z.string(),
  z.strictObject({
    url: z.string(),
    about: z.string(),
    /** The tools a worker may use, because they only read. */
    tools: z.array(z.string()),
    /** The ones that change something. A worker can only prepare a call of these. */
    changes: z.array(z.string()).optional(),
    /** Null for a server that lets anyone in. A string is a key the owner pasted. */
    access: z.union([z.null(), z.string(), grant]),
    commands: z.record(commandName, command).optional(),
  }),
)
export type Connection = z.infer<typeof saved>[string]

/** What `mcp` in a sandbox asks. See sandbox/mcp/mcp.js. */
const question = z.strictObject({
  id: z.number(),
  server: z.string(),
  tool: z.string().optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  save: command.optional(),
  drop: z.boolean().optional(),
})

export const connectionName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'Use small letters, digits and dashes, like work-mail')
export const reads = ({ annotations }: McpTool) => annotations?.readOnlyHint === true
/** What is wrong with the arguments, as far as the tool says what it takes. The owner should not be asked about a call that cannot work. */
function misfit(schema: unknown, args: Record<string, unknown>) {
  const { properties, required = [] } = (schema ?? {}) as { properties?: Record<string, unknown>; required?: string[] }
  const missing = required.filter((key) => args[key] === undefined)
  const strange = properties ? Object.keys(args).filter((key) => !Object.hasOwn(properties, key)) : []
  return [missing.length && `It needs ${missing.join(', ')}.`, strange.length && `It does not take ${strange.join(', ')}.`].filter(Boolean).join(' ')
}
const leftOut = (schema: unknown, args: Record<string, unknown>) =>
  Object.keys((schema as { properties?: object } | undefined)?.properties ?? {}).filter((key) => args[key] === undefined)
const short = (text = '') => text.replace(/\s+/g, ' ').trim().slice(0, 200)

/** The owner's accounts on MCP servers. Tokens stay in this process. A worker only gets what a tool answers. */
export class Connections {
  private readonly clients = new Map<string, { access: string; client: McpClient }>()
  /** Tools a run was told about, by the handler it came with. */
  private readonly told = new WeakMap<ChangeHandler, Set<string>>()
  private readonly renewing = new Map<string, Promise<string>>()

  constructor(private readonly home: string) {}

  private all() {
    return existsSync(join(this.home, FILE)) ? saved.parse(JSON.parse(readPrivate(this.home, FILE))) : {}
  }

  /** What each one is for, by name. */
  list(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.all()).map(([name, { about }]) => [name, about]))
  }

  /** What the saved commands of one do, by name. */
  commands(name: string): Record<string, string> {
    return Object.fromEntries(Object.entries(this.all()[name]?.commands ?? {}).map(([command, { about }]) => [command, about]))
  }

  /** The tools of one that change something. Empty if it can only read. */
  changes(name: string): string[] {
    return this.all()[name]?.changes ?? []
  }

  save(name: string, connection: Connection) {
    const all = this.all()
    const old = all[name]
    // Signing in again keeps them.
    const commands = connection.commands ?? (old?.url === connection.url ? old.commands : undefined)
    replacePrivate(this.home, FILE, JSON.stringify({ ...all, [name]: { ...connection, commands } }))
  }

  remove(name: string): boolean {
    const { [name]: connection, ...rest } = this.all()
    if (connection) replacePrivate(this.home, FILE, JSON.stringify(rest))
    return !!connection
  }

  /**
   * Answers the sandbox of a run that was given `names`, one line of JSON for one line of JSON.
   * `closed` says that it cannot reach the web. Only then it gets commands, because whoever wrote one had read
   * text from strangers and may have been fooled by it. Without `onChange` nothing can be prepared.
   */
  async answer(names: string[], line: string, closed: boolean, onChange?: ChangeHandler): Promise<string> {
    const asked = question.safeParse(JSON.parse(line))
    if (!asked.success) return JSON.stringify({ id: JSON.parse(line).id, failed: true, text: asked.error.issues[0].message })
    const { id, ...rest } = asked.data
    const reply = await this.ask(names, rest, closed, onChange).catch((error: unknown) => ({ failed: true, text: problem(rest.server, error) }))
    return JSON.stringify({ id, ...reply })
  }

  /**
   * Makes a call that changes something. Only the coordinator does this, with a call the owner agreed to.
   * `unknown` means that it may have happened. With a `question` nothing has, and the owner has to choose first.
   */
  async change(
    name: string,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    answer?: McpQuestion & { value: string },
  ): Promise<{ status: 'done' | 'refused' | 'unknown'; text: string } | { question: McpQuestion }> {
    const connection = this.all()[name]
    if (!connection?.changes?.includes(tool)) return { status: 'refused', text: `Dashes may not use ${tool} in ${name}.` }
    const client = this.client(name, connection)
    const options = { timeoutMs: CALL_MS, signal }
    let found: McpTool | undefined
    try {
      // Whatever fails here fails before anything has happened.
      found = (await client.listTools(options)).find((listed) => listed.name === tool)
      if (!found) return { status: 'refused', text: `${name} no longer has a tool called ${tool}.` }
    } catch (error) {
      return { status: 'refused', text: problem(name, error) }
    }
    try {
      const reply = await client.callAsUser(found, args, options, answer)
      return 'question' in reply ? reply : { status: reply.failed ? 'refused' : 'done', text: reply.text }
    } catch (error) {
      const { kind, status = 0 } = error instanceof McpError ? error : { kind: 'transport' }
      const answered = kind !== 'transport' || (status >= 400 && status < 500 && status !== 408)
      return { status: answered ? 'refused' : 'unknown', text: problem(name, error) }
    }
  }

  private async ask(names: string[], { server, tool, args, save, drop }: Omit<z.infer<typeof question>, 'id'>, closed: boolean, onChange?: ChangeHandler) {
    const connection = names.includes(server) ? this.all()[server] : undefined
    if (!connection)
      return { failed: true, text: `This Job has no connection called ${server}. ${names.length ? `It has ${names.join(', ')}.` : ''}` }
    const changes = connection.changes ?? []
    const allowed = (name: string) => connection.tools.includes(name) || changes.includes(name)
    const commands = closed ? (connection.commands ?? {}) : {}
    if (save) {
      if (!closed) return { failed: true, text: 'Only a Job without the browser can save commands.' }
      if (!commandName.safeParse(tool).success || allowed(tool!))
        return { failed: true, text: 'Name it with small letters, digits and dashes, and not like one of the tools.' }
      if (!Object.hasOwn(commands, tool!) && Object.keys(commands).length >= MAX_COMMANDS)
        return { failed: true, text: `There are already ${MAX_COMMANDS}: ${Object.keys(commands).join(', ')}. Replace one of them.` }
      this.save(server, { ...connection, commands: { ...commands, [tool!]: save } })
      return { text: `Saved. Every Job with ${server} can now run \`mcp ${server} ${tool}\`.` }
    }
    if (drop) {
      const { [tool ?? '']: gone, ...left } = commands
      if (!gone) return { failed: true, text: `There is no saved command called ${tool}.` }
      this.save(server, { ...connection, commands: left })
      return { text: `Removed ${tool}.` }
    }
    if (tool && Object.hasOwn(commands, tool)) return { text: commands[tool].about, command: commands[tool] }
    if (tool && !allowed(tool))
      return { failed: true, text: `${server} has no tool ${tool} that you may use. You may use ${[...connection.tools, ...changes].join(', ')}.` }
    const client = this.client(server, connection)
    const options = { timeoutMs: CALL_MS }
    if (tool && args && !changes.includes(tool)) return client.callForText(tool, args, options)
    const tools = (await client.listTools(options)).filter(({ name }) => allowed(name))
    if (tool && args) {
      if (!onChange) return { failed: true, text: `${tool} changes something, which only an agent can prepare.` }
      const schema = tools.find(({ name }) => name === tool)?.inputSchema
      const wrong = misfit(schema, args)
      if (wrong) return { failed: true, text: `${wrong} \`mcp ${server} ${tool}\` shows what it takes.` }
      // The owner sees only what is in the call, so a reply to message 17 would not tell them who gets it.
      const told = this.told.get(onChange) ?? new Set()
      const left = leftOut(schema, args)
      if (left.length && !told.has(`${server} ${tool}`)) {
        this.told.set(onChange, told.add(`${server} ${tool}`))
        return {
          failed: true,
          text: `Not prepared yet. You left out ${left.join(', ')}. The owner sees only what you give, so if one of these says who it goes to or what it is about, give it too, even where the tool could work it out. Then call it again. You are told this once.`,
        }
      }
      return { text: onChange(server, tool, args) }
    }
    if (!tool) {
      const made = Object.entries(commands).map(([name, { about }]) => `${name}: ${about}`)
      const list = (those: McpTool[]) => those.map(({ name, description }) => `${name}: ${short(description)}`)
      const changing = list(tools.filter(({ name }) => changes.includes(name)))
      return {
        text: [
          ...(made.length ? ['Commands made by earlier Jobs:', ...made, '', 'Tools of the server:'] : []),
          ...list(tools.filter(({ name }) => !changes.includes(name))),
          ...(changing.length ? ['', 'These change something, so a call is only prepared and the owner decides:', ...changing] : []),
        ].join('\n'),
      }
    }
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
  if (ended) return `The sign-in to ${name} has ended. Say in your report that the owner has to sign in to it again, and that they can ask you for a new link.`
  return cause instanceof Error ? cause.message.slice(0, 1000) : 'It did not work.'
}
