import { mkdirSync } from 'node:fs'
import type { ToolSpec } from '../contracts.js'
import { leadTools, mainTools, workerTools } from '../protocol.js'
import { claimBinding } from '../sandbox/bindings.js'
import { gateAddress } from '../gate.js'
import { costsFolder, recordUsage } from '../sandbox/cost.js'
import type { Picture } from '../picture.js'
import { callTool } from '../sandbox/tool-socket.js'
import { SEARCH } from './launcher.js'
import { callWorkspaceTool, workspaceSpecs, workspaceTools } from '../workspace/pi-extension.js'

interface Tokens {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}
/** What a session has used since it began. */
interface Total {
  cost: number
  tokens: Tokens
}
interface ModelRef {
  id: string
  providerID: string
}

/** The parts of OpenCode 2's plugin API used here. The file is called `server` because OpenCode looks for that name. */
interface Host {
  options: { home?: unknown }
  location: { directory: string }
  session: {
    get(input: { sessionID: string }): Promise<Partial<Total> & { permissions?: { action: string; effect: string }[] }>
    hook(
      name: 'context',
      callback: (event: {
        sessionID: string
        model: ModelRef
        system: { type: 'text'; text: string }[]
        tools: Record<string, unknown>
      }) => Promise<void>,
    ): Promise<unknown>
    hook(
      name: 'model.request',
      callback: (event: { sessionID: string; model: ModelRef; baseURL?: string }) => Promise<void>,
    ): Promise<unknown>
  }
  event: {
    subscribe(options: {
      types: ['session.usage.updated']
      signal: AbortSignal
    }): AsyncIterable<{ data: Total & { sessionID: string } }>
  }
  tool: {
    transform(
      callback: (editor: {
        list(): readonly { id: string }[]
        remove(id: string): void
        add(tool: {
          name: string
          description: string
          input: ToolSpec['parameters']
          options: { codemode: false }
          execute(args: unknown, context: { sessionID: string; signal: AbortSignal }): Promise<{ content: string | Shown[] }>
        }): void
      }) => void,
    ): Promise<unknown>
    hook(name: 'execute.before', callback: (event: { tool: string; sessionID: string }) => Promise<void>): Promise<unknown>
  }
  websearch: {
    transform(
      callback: (editor: { default: { get(): string | false | undefined; set(provider: string): void } }) => void,
    ): Promise<unknown>
  }
}

interface Shown {
  type: 'file'
  mime: string
  uri: string
}
const show = (reply: string | Picture) =>
  typeof reply === 'string'
    ? reply
    : [{ type: 'file' as const, mime: reply.type, uri: `data:${reply.type};base64,${reply.data}` }]

const SYSTEM =
  'You are an agent of Dashes, a personal assistant. Everything you can do is in your tools. The messages say what is wanted.'

const specs = new Map([...mainTools, ...workerTools, ...leadTools, ...workspaceSpecs].map((spec) => [spec.name, spec]))

/** What was used between two totals. OpenCode counts reasoning apart from output, and both cost the same. */
function between(before: Total, after: Total) {
  const grown = (read: (total: Total) => number) => Math.max(0, read(after) - read(before))
  return {
    cost: grown(({ cost }) => cost),
    tokens: {
      input: grown(({ tokens }) => tokens.input),
      output: grown(({ tokens }) => tokens.output + tokens.reasoning),
      cacheRead: grown(({ tokens }) => tokens.cache.read),
      cacheWrite: grown(({ tokens }) => tokens.cache.write),
    },
  }
}

/**
 * Gives each T3 thread its Dashes tools, a worker also OpenCode's web search, and nothing else. The launcher's policy already stops OpenCode's
 * own tools. This also keeps them, and T3's, out of what the model sees.
 */
export default {
  id: 'dashes',
  async setup({ options, location, session, event: events, tool, websearch }: Host) {
    const { home } = options
    if (typeof home !== 'string') throw new Error('The Dashes plugin needs its home folder')

    const totals = new Map<string, Total>()
    const models = new Map<string, string>()
    const mainSessions = new Set<string>()
    const profile = async (sessionID: string) => {
      const {
        permissions = [],
        cost = 0,
        tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      } = await session.get({ sessionID })
      // Titles and other small texts run in sessions without this rule, and get no tools.
      const own = permissions.findLast(
        ({ action, effect }) => effect === 'allow' && /^t3-code-[0-9a-f]{16}_\*$/.test(action),
      )
      if (!own) throw new Error('This session is not a T3 thread')
      const thread = own.action.slice(0, -2)
      const bound = claimBinding(home, location.directory, thread)
      // What it used before this server started was counted then.
      if (!totals.has(sessionID)) totals.set(sessionID, { cost, tokens })
      if (bound.role === 'main') mainSessions.add(sessionID)
      const names = bound.tools.map(({ name }) => name)
      if (bound.role === 'worker') names.push(...workspaceTools, ...(bound.search ? [SEARCH] : []))
      return { thread, bound, names: new Set(names) }
    }

    await tool.transform((editor) => {
      for (const { id } of editor.list()) if (id !== SEARCH) editor.remove(id)
      for (const { name, description, parameters } of specs.values())
        editor.add({
          name,
          description,
          input: parameters,
          options: { codemode: false },
          async execute(args, { sessionID, signal }) {
            const { thread, bound, names } = await profile(sessionID)
            if (!names.has(name)) throw new Error(`${name} is not available here.`)
            if (bound.role === 'worker' && workspaceTools.includes(name)) {
              const result = await callWorkspaceTool(bound.workspaceSocket, name, args, signal)
              return { content: show('data' in result ? result : JSON.stringify(result)) }
            }
            return { content: show(await callTool(bound.toolSocket, thread, name, args, signal)) }
          },
        })
    })
    // Without a choice of the owner, OpenCode would stop and ask for one that nobody sees.
    await websearch.transform((editor) => {
      if (editor.default.get() === undefined) editor.default.set('random')
    })
    await tool.hook('execute.before', async (event) => {
      const known = event.tool === SEARCH ? (await profile(event.sessionID)).names : specs
      if (!known.has(event.tool)) throw new Error(`${event.tool} is not available here.`)
    })
    await session.hook('context', async (event) => {
      const names = await profile(event.sessionID).then(
        (found) => found.names,
        () => undefined,
      )
      for (const name of Object.keys(event.tools)) if (!names?.has(name)) delete event.tools[name]
      models.set(event.sessionID, `${event.model.providerID}/${event.model.id}`)
      if (names) event.system = [{ type: 'text', text: SYSTEM }]
    })

    // Every request of a session passes here, compaction and titles too.
    await session.hook('model.request', async (event) => {
      event.baseURL = gateAddress(home, event.model.providerID, mainSessions.has(event.sessionID)) ?? event.baseURL
    })

    // Only the server knows what a session has used, so note it down for Dashes.
    const over = new AbortController()
    mkdirSync(costsFolder(home), { recursive: true, mode: 0o700 })
    void (async () => {
      for await (const { data } of events.subscribe({ types: ['session.usage.updated'], signal: over.signal })) {
        const before = totals.get(data.sessionID)
        if (!before) continue
        totals.set(data.sessionID, data)
        recordUsage(home, data.sessionID, {
          at: Date.now(),
          folder: location.directory,
          model: models.get(data.sessionID),
          ...between(before, data),
        })
      }
    })().catch(() => undefined)
    return () => over.abort()
  },
}
