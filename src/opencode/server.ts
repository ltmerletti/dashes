import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolSpec } from '../contracts.js'
import { leadTools, mainTools, workerTools } from '../protocol.js'
import { claimBinding } from '../sandbox/bindings.js'
import { costsFolder } from '../sandbox/cost.js'
import type { Picture } from '../picture.js'
import { callTool } from '../sandbox/tool-socket.js'
import { callWorkspaceTool, workspaceSpecs, workspaceTools } from '../workspace/pi-extension.js'

/** The parts of OpenCode 2's plugin API used here. The file is called `server` because OpenCode looks for that name. */
interface Host {
  options: { home?: unknown }
  location: { directory: string }
  session: {
    get(input: { sessionID: string }): Promise<{ permissions?: { action: string; effect: string }[] }>
    hook(
      name: 'context',
      callback: (event: {
        sessionID: string
        system: { type: 'text'; text: string }[]
        tools: Record<string, unknown>
      }) => Promise<void>,
    ): Promise<unknown>
  }
  event: {
    subscribe(options: {
      types: ['session.usage.updated']
      signal: AbortSignal
    }): AsyncIterable<{ data: { sessionID: string; cost: number } }>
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

/**
 * Gives each T3 thread its Dashes tools and nothing else. The launcher's policy already stops OpenCode's
 * own tools. This also keeps them, and T3's, out of what the model sees.
 */
export default {
  id: 'dashes',
  async setup({ options, location, session, event: events, tool }: Host) {
    const { home } = options
    if (typeof home !== 'string') throw new Error('The Dashes plugin needs its home folder')

    const mine = new Set<string>()
    const profile = async (sessionID: string) => {
      const { permissions = [] } = await session.get({ sessionID })
      // Titles and other small texts run in sessions without this rule, and get no tools.
      const own = permissions.findLast(
        ({ action, effect }) => effect === 'allow' && /^t3-code-[0-9a-f]{16}_\*$/.test(action),
      )
      if (!own) throw new Error('This session is not a T3 thread')
      const thread = own.action.slice(0, -2)
      const bound = claimBinding(home, location.directory, thread)
      mine.add(sessionID)
      const names = bound.tools.map(({ name }) => name)
      return { thread, bound, names: new Set(bound.role === 'worker' ? [...names, ...workspaceTools] : names) }
    }

    await tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id)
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
    await tool.hook('execute.before', async (event) => {
      if (!specs.has(event.tool)) throw new Error(`${event.tool} is not available here.`)
    })
    await session.hook('context', async (event) => {
      const names = await profile(event.sessionID).then(
        (found) => found.names,
        () => undefined,
      )
      for (const name of Object.keys(event.tools)) if (!names?.has(name)) delete event.tools[name]
      if (names) event.system = [{ type: 'text', text: SYSTEM }]
    })

    // Only the server knows what a session has cost, so note it down for Dashes.
    const over = new AbortController()
    mkdirSync(costsFolder(home), { recursive: true, mode: 0o700 })
    void (async () => {
      for await (const { data } of events.subscribe({ types: ['session.usage.updated'], signal: over.signal })) {
        if (!mine.has(data.sessionID)) continue
        const record = JSON.stringify({ folder: location.directory, cost: data.cost })
        writeFileSync(join(costsFolder(home), `${data.sessionID}.json`), record, { mode: 0o600 })
      }
    })().catch(() => undefined)
    return () => over.abort()
  },
}
