import { afterEach, vi } from 'vitest'
import type { AgentRuntime, ChangeHandler, ToolHandler, TurnInput, TurnResult } from '../src/contracts.js'
import { Coordinator, type CoordinatorOptions } from '../src/coordinator.js'
import type { Picture } from '../src/picture.js'
import { Store } from '../src/store.js'

export const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const observed = { commands: 1, failedCommands: 0 }
export const result = { outcome: 'result', summary: 'Row 11 changed', evidence: '24 to 30', handoff: 'see rows.csv' }
export const quiet = { outcome: 'quiet', summary: 'No change', evidence: 'Same 3 rows', closest: 'Any changed row. None did' }

export type Context = Record<string, any>
export type Reply = string | Partial<TurnResult> | void
export type Turn = (turn: {
  /** The tools these tests call all answer in words. */
  call: (name: string, args: unknown) => Promise<string>
  /** What `mcp SERVER TOOL` does with a tool that changes something. */
  change: ChangeHandler
  input: TurnInput
  signal: AbortSignal
  context: Context
}) => Reply | Promise<Reply>
export interface Agents {
  /** Gets the owner's message. */
  owner?: (message: string, turn: Parameters<Turn>[0]) => Reply | Promise<Reply>
  worker?: Turn
  review?: Turn
}

export function setup(agents: Agents = {}, options: CoordinatorOptions & { at?: string } = {}, db = new Store()) {
  let now = Date.parse(options.at ?? '2026-01-05T15:00Z') // Monday, 10 AM in New York
  const turns: Array<{ kind: string; input: TurnInput; context: Context }> = []
  const sent: string[] = []
  const forgotten: string[] = []
  const runtime: AgentRuntime = {
    async run(input, signal, onTool, onChange) {
      const call = onTool as Parameters<Turn>[0]['call']
      const last = input.prompt.split('\n').at(-1)!
      const context = last.startsWith('{') ? JSON.parse(last) : {}
      const kind =
        input.role === 'worker'
          ? 'worker'
          : context.ownerMessage !== undefined
            ? 'owner'
            : context.report
              ? 'review'
              : 'summary'
      const threadId = input.threadId ?? kind + '-' + (turns.length + 1)
      turns.push({ kind, input, context })
      const turn = { call, change: onChange!, input, signal, context }
      const reply =
        kind === 'worker'
          ? await (agents.worker ?? (({ call }) => finish(call, result)))(turn)
          : kind === 'owner'
            ? await (agents.owner ?? (() => 'Still here'))(context.ownerMessage, turn)
            : kind === 'review'
              ? await (agents.review ?? review)(turn)
              : 'The owner likes tea'
      return {
        threadId,
        runId: input.requestId,
        text: '',
        ...(kind === 'worker' && { activity: observed }),
        ...(typeof reply === 'string' ? { text: reply } : reply),
      }
    },
    forget: async (job) => void forgotten.push(job),
    async check() {
      throw new Error('These tests leave no checks')
    },
  }
  const channel = {
    send: vi.fn(async (text: string, _signal?: AbortSignal, _picture?: Picture) => ({
      messageId: 'out-' + sent.push(text),
    })),
    receive: async () => {},
  }
  const app = new Coordinator(db, runtime, channel, {
    now: () => now,
    timezone: 'America/New_York',
    minIntervalSeconds: 60,
    ...options,
  })
  cleanup.push(async () => {
    await app.stop().catch(() => undefined)
    db.close()
  })
  let n = Number(db.get('offset') ?? 0)
  const say = (text: string, replyTo?: string) => {
    app.accept({ updateId: n, messageId: 'in-' + n++, text, replyTo })
  }
  const ask = async (text: string, replyTo?: string) => {
    say(text, replyTo)
    await app.drain()
  }
  const advance = async (ms: number) => {
    now += ms
    app.tick()
    await app.drain()
  }
  const count = (kind: string) => turns.filter((turn) => turn.kind === kind).length
  return { db, app, say, ask, advance, turns, sent, forgotten, channel, count, time: () => now }
}

export const review: Turn = async ({ call, context }) => {
  if (context.report.outcome !== 'quiet' || context.waiting) return `Found: ${context.report.summary}`
  await call('stay_quiet', {})
}

export async function finish(call: Parameters<Turn>[0]['call'], report: unknown): Promise<string> {
  await call('finish', report)
  return 'Done.'
}

export const start: Agents['owner'] = async (_, { call }) => {
  await call('start_task', { name: 'Rows', task: 'Make a test file' })
  return 'On it'
}
export const every =
  (every: string, more = {}): Agents['owner'] =>
  async (_, { call }) => {
    await call('schedule_job', { name: 'Rows', task: 'Check the rows', every, ...more })
  }

export function gate() {
  const { promise, resolve } = Promise.withResolvers<void>()
  return { wait: promise, release: () => resolve() }
}
export const ended = { code: 'run_failed', submission: 'submitted' }
export const lost = { code: 'timeout', submission: 'submitted' }
