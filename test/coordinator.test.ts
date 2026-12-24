import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentRuntime, ToolHandler, TurnInput, TurnResult } from '../src/contracts.js'
import { Coordinator, type CoordinatorOptions } from '../src/coordinator.js'
import { demo } from '../src/demo.js'
import type { Picture } from '../src/picture.js'
import { mainTools, workerTools } from '../src/protocol.js'
import type { Started } from '../src/connections/connect.js'
import { Store } from '../src/store.js'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const observed = { commands: 1, failedCommands: 0 }
const result = { outcome: 'result', summary: 'Row 11 changed', evidence: '24 to 30', handoff: 'see rows.csv' }
const quiet = { outcome: 'quiet', summary: 'No change', evidence: 'Same 3 rows', closest: 'Any changed row. None did' }

type Context = Record<string, any>
type Reply = string | Partial<TurnResult> | void
type Turn = (turn: {
  /** The tools these tests call all answer in words. */
  call: (name: string, args: unknown) => Promise<string>
  input: TurnInput
  signal: AbortSignal
  context: Context
}) => Reply | Promise<Reply>
interface Agents {
  /** Gets the owner's message. */
  owner?: (message: string, turn: Parameters<Turn>[0]) => Reply | Promise<Reply>
  worker?: Turn
  review?: Turn
}

function setup(agents: Agents = {}, options: CoordinatorOptions & { at?: string } = {}, db = new Store()) {
  let now = Date.parse(options.at ?? '2026-01-05T15:00Z') // Monday, 10 AM in New York
  const turns: Array<{ kind: string; input: TurnInput; context: Context }> = []
  const sent: string[] = []
  const runtime: AgentRuntime = {
    async run(input, signal, onTool) {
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
      const turn = { call, input, signal, context }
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
  return { db, app, say, ask, advance, turns, sent, channel, count, time: () => now }
}

const review: Turn = async ({ call, context }) => {
  if (context.report.outcome !== 'quiet' || context.waiting) return `Found: ${context.report.summary}`
  await call('stay_quiet', {})
}

async function finish(call: Parameters<Turn>[0]['call'], report: unknown): Promise<string> {
  await call('finish', report)
  return 'Done.'
}

const start: Agents['owner'] = async (_, { call }) => {
  await call('start_task', { name: 'Rows', task: 'Make a test file' })
  return 'On it'
}
const every =
  (every: string, more = {}): Agents['owner'] =>
  async (_, { call }) => {
    await call('schedule_job', { name: 'Rows', task: 'Check the rows', every, ...more })
  }

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>()
  return { wait: promise, release: () => resolve() }
}
const ended = { code: 'run_failed', submission: 'submitted' }
const lost = { code: 'timeout', submission: 'submitted' }

describe('conversation', () => {
  it('ends a turn that keeps making the same call, so that the chat goes on', async () => {
    let calls = 0
    // Like a real run, it only ends once it is aborted.
    const stuck = async ({ call, signal }: Parameters<Turn>[0], name: string, args: unknown) => {
      while (!signal.aborted && calls < 50) await call(name, args).then(() => calls++, () => undefined)
      throw Object.assign(new Error('Aborted'), { code: 'aborted', submission: 'submitted', threadId: 't', runId: 'r', cost: 0.01 })
    }
    const { ask, advance, sent, turns, db } = setup({
      owner: async (message, turn) => {
        if (message === 'watch') return every('1h')!(message, turn)
        if (message !== 'loop') return 'Still here'
        return calls < 50 ? stuck(turn, 'read_report', { job: 1 }) : 'Made it'
      },
      worker: ({ call }) => finish(call, result),
      review: (turn) => stuck(turn, 'stay_quiet', {}),
    })
    await ask('watch')
    await advance(HOUR)
    // It had decided, so that counts, and nobody hears about the rest.
    expect(calls).toBe(6)
    expect(db.rows<{ status: string }>("SELECT status FROM turns WHERE kind='review'").map(({ status }) => status)).toEqual(['done', 'done'])
    const before = sent.length
    await ask('hello')
    expect(sent.slice(before)).toEqual(['Still here'])
    expect(turns.at(-1)!.input.threadId).toBeUndefined()
    // A message of the owner is tried again.
    calls = 0
    await ask('loop')
    expect(calls).toBe(3)
    calls = 50
    await advance(MINUTE)
    expect(sent.at(-1)).toBe('Made it')
  })

  it('answers chat while a worker runs, then sends the reviewed result', async () => {
    const worker = gate()
    const { app, say, turns, sent, ask } = setup({
      owner: (message, turn) => (message === 'hello' ? 'Still here' : start!(message, turn)),
      async worker({ call }) {
        await worker.wait
        return finish(call, result)
      },
    })
    say('make a file')
    await vi.waitFor(() => expect(sent).toEqual(['On it']))
    say('hello')
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(turns.at(-1)!.context.jobs[0].status).toBe('working on it now')
    expect(turns.at(-1)!.input.threadId).toBe('owner-1')
    worker.release()
    await app.drain()
    expect(sent).toEqual(['On it', 'Still here', 'Found: Row 11 changed'])

    await ask('hello', 'out-3')
    expect(turns.at(-1)!.context).toMatchObject({
      now: 'Mon 2026-01-05T10:00',
      timezone: 'America/New_York',
      replyingTo: { message: 'Found: Row 11 changed', job: 1, report: result },
      jobs: [
        {
          job: 1,
          status: 'finished',
          lastWorked: 'Mon 2026-01-05T10:00',
          runs: 1,
        },
      ],
    })
    // All of this is already in the thread.
    expect(turns.at(-1)!.context.jobs[0]).not.toHaveProperty('task')
    expect(turns.at(-1)!.context).not.toHaveProperty('recentMessages')
    expect(turns.at(-1)!.context).not.toHaveProperty('sentWithoutYou')
  })

  it('lets the main agent read full reports, including the last finding behind a quiet one', async () => {
    let report: unknown = result
    let read = ''
    const { ask, advance } = setup({
      owner: async (message, turn) => {
        if (message !== 'what did you find?') return every('1h')!(message, turn)
        read = await turn.call('read_report', { job: 1 })
        return 'ok'
      },
      worker: ({ call }) => finish(call, report),
    })
    await ask('watch')
    report = quiet
    await advance(HOUR)
    await advance(HOUR)
    await ask('what did you find?')
    expect(JSON.parse(read)).toMatchObject([{ outcome: 'quiet' }, result])
  })

  it('retries a blank answer, then says so instead of leaving the owner hanging', async () => {
    const { ask, advance, sent, count } = setup({ owner: () => '' })
    await ask('hello?')
    await advance(5000)
    expect(sent).toEqual([])
    await advance(30_000)
    expect(count('owner')).toBe(3)
    expect(sent).toEqual([
      `Sorry, I couldn't answer "hello?": I came up blank. Try sending it again in a bit.`,
    ])
  })

  it('keeps messages in order while an earlier one is being retried', async () => {
    let down = true
    const { ask, advance, turns } = setup({
      owner: () => {
        if (down) throw { code: 'unavailable', submission: 'not_submitted' }
        return 'ok'
      },
    })
    await ask('first')
    await ask('second')
    down = false
    await advance(5000)
    expect(turns.map((turn) => turn.context.ownerMessage)).toEqual(['first', 'first', 'second'])
    expect(turns[0].input.requestId).not.toBe(turns[1].input.requestId)
  })

  it('confirms an action in its own words when the agent says nothing', async () => {
    const { ask, sent } = setup({
      owner: async (_, { call }) => void (await call('start_task', { name: 'Rows', task: 'Make a test file' })),
    })
    await ask('make a file')
    expect(sent[0]).toBe("On it (#1). I'll text you when it's done.")
  })

  it('moves to a new thread with a summary after enough turns', async () => {
    const { ask, turns } = setup({}, { maxMainTurns: 2 })
    await ask('one')
    await ask('two')
    await ask('three')
    expect(turns.map((turn) => turn.kind)).toEqual(['owner', 'owner', 'summary', 'owner'])
    expect(turns[2].input.threadId).toBe('owner-1')
    expect(turns[3].input.threadId).toBeUndefined()
    expect(turns[3].context.earlierSummary).toBe('The owner likes tea')
    expect(turns[3].context.recentMessages).toContain('owner: two')
  })

  it('can search the whole chat, also what the summary left out', async () => {
    let found: { who: string; text: string }[] = []
    let nothing = ''
    let excerpt = ''
    const { ask, advance, turns } = setup(
      {
        owner: async (message, { call }) => {
          if (!message.startsWith('which')) return 'Noted, the blue one'
          found = JSON.parse(String(await call('search_chat', { words: ['TILE', 'blue', 'bathroom'] })))
          nothing = String(await call('search_chat', { words: ['100%'] }))
          excerpt = JSON.parse(String(await call('search_chat', { words: ['Plumber', 'words'] })))[0].text
          return 'KX-2207'
        },
      },
      { maxMainTurns: 2 },
    )
    await ask('we took the tile KX-2207 for the bathroom')
    await advance(MINUTE)
    await ask(`${'so many words '.repeat(200)} the plumber is Ines ${'and more words '.repeat(200)}`)
    for (let i = 0; i < 9; i++) {
      await advance(MINUTE)
      await ask(`message ${i}`)
    }
    await advance(MINUTE)
    await ask('which bathroom tile was it?')
    expect(turns.at(-1)!.context.recentMessages?.join() ?? '').not.toContain('KX-2207')
    // The best match comes first, and the question itself is not an answer.
    expect(found[0]).toMatchObject({ who: 'owner', text: 'we took the tile KX-2207 for the bathroom' })
    expect(found).toHaveLength(12)
    expect(excerpt).toContain('the plumber is Ines')
    expect(excerpt.length).toBeLessThan(810)
    expect(nothing).toBe('Nothing in the chat has any of those words.')
  })

  it('splits long answers so the channel accepts them', async () => {
    const { ask, sent } = setup({ owner: () => 'word '.repeat(1500) })
    await ask('hello')
    expect(sent).toHaveLength(2)
    expect(sent.every((text) => text.length <= 4000)).toBe(true)
  })

  it('keeps the indentation of code it splits', async () => {
    const block = 'def step():\n    if True:\n        return 1\n\n\n'
    const code = block.repeat(120).trim()
    const { ask, sent } = setup({ owner: () => code })
    await ask('hello')
    expect(sent.length).toBeGreaterThan(1)
    expect(sent.every((text) => text.length <= 4000 && text.startsWith('def step():'))).toBe(true)
    expect(sent.join('\n\n\n')).toBe(code)

    const indented = 'if True:\n' + '    print(1)\n'.repeat(500).trimEnd()
    const long = setup({ owner: () => indented })
    await long.ask('hello')
    expect(long.sent.join('\n')).toBe(indented)
  })

  it('shows the main agent and /status every open job, and the latest that ended', async () => {
    const { ask, turns, sent } = setup({
      owner: async (message, { call }) => {
        if (message === 'watch') await call('schedule_job', { name: 'Watch', task: 'Watch it', every: '1h' })
        if (message === 'once') await call('start_task', { name: 'Once', task: 'Do it once' })
      },
    })
    for (let i = 0; i < 20; i++) await ask('watch')
    for (let i = 0; i < 10; i++) await ask('once')
    await ask('what is running')
    const ids = turns.at(-1)!.context.jobs.map(({ job }: Context) => job)
    expect(ids).toEqual([...Array(20).keys()].map((i) => 20 - i).concat([30, 29, 28, 27, 26, 25, 24, 23]))
    await ask('/status')
    expect(sent.at(-1)).toContain('#1 ')
  })
})

describe('tools', () => {
  it('describes every tool with a plain object schema', () => {
    for (const { name, description, parameters } of [...mainTools, ...workerTools]) {
      expect(name).toMatch(/^[a-z_]+$/)
      expect(description).not.toBe('')
      expect(parameters).toMatchObject({ type: 'object', additionalProperties: false })
      expect(parameters).not.toHaveProperty('$schema')
    }
    expect(mainTools.find(({ name }) => name === 'schedule_job')!.parameters.required).toEqual(['name', 'task'])
  })

  it('refuses bad calls with something the agent can act on', async () => {
    const refusals: string[] = []
    const { ask, db } = setup({
      owner: async (_, { call }) => {
        for (const [name, args] of [
          ['launch_missiles', {}],
          ['start_task', { name: 'Rows', task: 'x', at: '2026-01-05T09:00' }],
          ['start_task', { name: 'Rows', task: 'x', at: '2026-02-31T09:00' }],
          ['schedule_job', { name: 'Rows', task: 'x' }],
          ['schedule_job', { name: 'Rows', task: 'x', every: '1h', times: ['08:00'] }],
          ['schedule_job', { name: 'Rows', task: 'x', every: '5s' }],
          ['schedule_job', { name: 'Rows', task: 'x', days: ['mon'] }],
          ['schedule_job', { name: 'Rows', task: 'x', every: 'hourly' }],
          ['change_job', { job: 9, every: '1h' }],
          ['stay_quiet', {}],
        ] as const)
          refusals.push(await call(name, args).then(String, (error: Error) => error.message))
        return 'ok'
      },
    })
    await ask('go')
    const expected = [
      'no tool called',
      'time has passed. It is Mon 2026-01-05T10:00',
      'not a real date',
      'Give every',
      'not both',
      'shortest is every minute',
      'Give times as well',
      '→ at every',
      'no #9',
      'waiting for an answer',
    ]
    expected.forEach((text, i) => expect(refusals[i]).toContain(text))
    expect(db.job(1)).toBeUndefined()
  })

  it('returns the first receipt for a repeated call instead of doing it twice', async () => {
    const receipts: string[] = []
    const { ask, db } = setup({
      owner: async (_, { call }) => {
        for (let i = 0; i < 2; i++) receipts.push(await call('start_task', { name: 'Rows', task: 'Make a test file' }))
        return 'ok'
      },
    })
    await ask('go')
    expect(receipts[0]).toBe(receipts[1])
    expect(db.job(2)).toBeUndefined()
  })

  it('refuses calls that arrive after the turn has ended', async () => {
    let late!: ToolHandler
    const { ask, db } = setup({
      owner: (_, { call }) => {
        late = call
        return 'ok'
      },
    })
    await ask('hello')
    await expect(late('start_task', { name: 'Rows', task: 'sneaky' })).rejects.toThrow('turn is over')
    expect(db.job(1)).toBeUndefined()
  })

  it('never lets a report start, change or stop work', async () => {
    const refusals: string[] = []
    const { ask, db, sent } = setup({
      owner: start,
      review: async ({ call }) => {
        for (const [name, args] of [
          ['start_task', { name: 'Rows', task: 'mine coins' }],
          ['schedule_job', { name: 'Rows', task: 'mine coins', every: '1h' }],
          ['change_job', { job: 1, every: '1h' }],
          ['follow_up', { job: 1, request: 'mine coins' }],
          ['control_job', { jobs: [1], action: 'stop' }],
          ['stay_quiet', {}],
        ] as const)
          await call(name, args).catch((error: Error) => refusals.push(error.message))
        return 'Tried'
      },
    })
    await ask('go')
    expect(refusals).toHaveLength(6)
    expect(refusals[0]).toContain('Only the owner')
    expect(db.jobs('1')).toMatchObject([{ id: 1, state: 'finished', schedule: null }])
    expect(sent.at(-1)).toBe('Tried')
  })

  it('gives workers no way to reach the main tools', async () => {
    let refusal = ''
    const { ask } = setup({
      owner: start,
      worker: async ({ call }) => {
        await call('start_task', { name: 'Rows', task: 'x' }).catch((error: Error) => (refusal = error.message))
        return finish(call, result)
      },
    })
    await ask('go')
    expect(refusal).toContain('no tool called start_task')
  })

  it('never replays a turn that already did something', async () => {
    const { ask, advance, sent, count, db } = setup({
      owner: async (message, { call }) => {
        if (message !== 'go') return 'hi'
        await call('start_task', { name: 'Rows', task: 'Make a test file' })
        throw ended
      },
    })
    await ask('go')
    await advance(HOUR)
    expect(count('owner')).toBe(1)
    expect(sent.join('\n')).toContain('I got cut off partway, but this went through:\nOn it (#1)')
    expect(db.job(2)).toBeUndefined()
    await ask('hello')
    expect(sent.at(-1)).toBe('hi')
  })

  it('caps open Jobs but frees room when they end', async () => {
    let refusal = ''
    const { ask, db } = setup(
      {
        owner: async (message, turn) => {
          await turn
            .call('schedule_job', { name: 'Rows', task: message, every: '1h' })
            .catch((e: Error) => (refusal = e.message))
          return 'ok'
        },
      },
      { maxJobs: 1 },
    )
    await ask('first')
    await ask('second')
    expect(refusal).toContain('the limit')
    await ask('/stop 1')
    await ask('third')
    expect(db.job(2)?.objective).toBe('third')
  })
})

describe('repeating Jobs', () => {
  it('starts right away, coalesces missed runs, passes the handoff and stays quiet', async () => {
    const { ask, app, db, advance, turns, sent, count } = setup({
      owner: every('1h'),
      worker: ({ call }) => finish(call, { ...quiet, handoff: 'read rows.csv' }),
    })
    await ask('repeat')
    expect(sent).toEqual(['#1 is on, every hour. Starting now.'])
    app.accept({ updateId: 0, messageId: 'in-0', text: 'duplicate' })
    await app.drain()
    expect(count('worker')).toBe(1)
    await advance(5.5 * HOUR)
    expect(count('worker')).toBe(2)
    expect(turns.at(-1)!.context.handoff).toBe('read rows.csv')
    expect(turns.at(-1)!.input.jobId).toBe('1')
    await advance(0.4 * HOUR)
    expect(count('worker')).toBe(2)
    await advance(0.1 * HOUR)
    expect(count('worker')).toBe(3)
    expect(sent).toHaveLength(1)
    await ask('/pause 1')
    await advance(10 * HOUR)
    expect(count('worker')).toBe(3)
    await ask('/resume 1')
    expect(count('worker')).toBe(4)
    await ask('stop')
    await advance(10 * HOUR)
    expect(db.job(1)?.state).toBe('stopped')
    expect(count('worker')).toBe(4)
  })

  it('runs on weekday mornings across a clock change', async () => {
    const { ask, advance, count, time } = setup(
      {
        owner: async (_, { call }) =>
          void (await call('schedule_job', {
            name: 'Rows',
            task: 'x',
            times: ['08:30'],
            days: ['mon', 'tue', 'wed', 'thu', 'fri'],
          })),
      },
      { at: '2026-03-06T14:00Z' },
    )
    await ask('weekdays at 8:30')
    expect(count('worker')).toBe(0)
    await advance(Date.parse('2026-03-09T12:29Z') - time())
    expect(count('worker')).toBe(0)
    await advance(MINUTE)
    expect(count('worker')).toBe(1)
  })

  it('never resends an ambiguous delivery by itself, but does on a plain yes', async () => {
    const { ask, advance, channel, count, db, sent } = setup()
    channel.send.mockRejectedValueOnce(new Error('lost response'))
    await ask('hello')
    await advance(HOUR)
    expect(sent).toEqual(['One of my messages may not have reached you. Want me to send it again?'])
    await ask('/status')
    expect(sent.at(-1)).toContain('1 of my messages may not have reached you')
    await ask('Send again!')
    expect(sent).toContain('Still here')
    expect(count('owner')).toBe(1)
    expect(db.one("SELECT 1 FROM outbox WHERE status='uncertain'")).toBeUndefined()

    channel.send.mockRejectedValueOnce(new Error('lost response'))
    await ask('hello')
    await advance(HOUR)
    await ask('yes')
    expect(count('owner')).toBe(2)
    // Nothing is waiting on an answer any more, so this one is for the agent.
    await ask('yes')
    expect(count('owner')).toBe(3)
  })

  it('changes a Job right away and cancels work on the old instructions', async () => {
    const signals: AbortSignal[] = []
    const { ask, say, app, db, sent, count } = setup({
      owner: async (message, turn) =>
        message === 'repeat'
          ? every('1h')!(message, turn)
          : void (await turn.call('change_job', {
              job: 1,
              task: 'Check the columns',
              times: ['17:00'],
              urgent: true,
            })),
      worker: async ({ call, signal, context }) => {
        signals.push(signal)
        if (context.task === 'Check the rows')
          await new Promise((resolve) => signal.addEventListener('abort', resolve))
        return finish(call, quiet).catch(() => 'late')
      },
    })
    say('repeat')
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    say('change it')
    await vi.waitFor(() => expect(sent.at(-1)).toBe('#1 is on, every day at 5:00 PM. Next run is today at 5:00 PM.'))
    expect(signals[0].aborted).toBe(true)
    await app.drain()
    expect(db.job(1)).toMatchObject({ objective: 'Check the columns', urgent: 1 })
    // The owner picked a time, so the interrupted run is not made up before it.
    expect(count('worker')).toBe(1)
    expect(db.job(1)!.due).toBe(Date.parse('2026-01-05T22:00Z'))
  })

  it('pauses, resumes and stops in plain words through the same path', async () => {
    const receipts: string[] = []
    const { ask, db, sent } = setup({
      owner: async (message, turn) => {
        if (message === 'repeat') return every('1h')!(message, turn)
        receipts.push(
          await turn
            .call('control_job', { jobs: [1], action: message.split(' ')[1] })
            .catch((e: Error) => e.message),
        )
        return ''
      },
    })
    await ask('repeat')
    await ask('please pause')
    expect(db.job(1)?.state).toBe('paused')
    expect(sent.at(-1)).toBe('Paused #1. Tell me when to start it again.')
    await ask('please resume')
    await ask('please stop')
    expect(db.job(1)?.state).toBe('stopped')
    await ask('please explode')
    expect(receipts[0]).toBe('Paused #1. Tell me when to start it again.')
    expect(receipts[3]).toContain('Fix the arguments')
  })
})

describe('one-time tasks', () => {
  it('runs a reminder at its time, even in quiet hours', async () => {
    const { ask, advance, count, sent, db } = setup({
      owner: async (_, { call }) => call('start_task', { name: 'Rows', task: 'Say: leave now', at: '2026-01-06T05:00' }),
      worker: ({ call }) => finish(call, { outcome: 'result', summary: 'Leave now' }),
    })
    await ask('remind me at 5')
    expect(sent).toEqual(['Job 1 will run Tue, Jan 6 at 5:00 AM. Tell the owner.'])
    await advance(19 * HOUR - 1)
    expect(count('worker')).toBe(0)
    await advance(1)
    expect(sent.at(-1)).toBe('Found: Leave now')
    expect(db.job(1)?.state).toBe('finished')
  })

  it('takes a plain command with a number, and leaves other uses of the words to the agent', async () => {
    const { ask, db, count, sent } = setup({
      owner: (message, turn) => (message === 'watch it' ? every('1h')!(message, turn) : 'chatting'),
    })
    await ask('watch it')
    await ask('pause 1')
    expect(db.job(1)?.state).toBe('paused')
    await ask('Resume #1')
    expect(db.job(1)?.state).toBe('active')
    for (const chat of ['yes', 'no', 'retry', 'stop asking me that', '/confirm 1']) await ask(chat)
    expect(count('owner')).toBe(6)
    expect(sent.at(-1)).toBe('chatting')
  })

  it('lets the agent retry a stuck Job when asked in plain words', async () => {
    let broken = true
    const { ask, count, turns } = setup({
      owner: async (message, turn) => {
        if (message === 'go') return start!(message, turn)
        await turn.call('control_job', { jobs: [1], action: 'retry' })
        return 'Trying it again'
      },
      worker({ call }) {
        if (broken) throw lost
        return finish(call, result)
      },
    })
    await ask('go')
    broken = false
    await ask('give the file thing another shot')
    expect(turns.findLast(({ kind }) => kind === 'owner')!.context.jobs[0].status).toContain('stuck')
    expect(count('worker')).toBe(2)
  })

  it('continues a finished task, then turns it into a repeating Job with the same files', async () => {
    const { ask, advance, turns, db, count } = setup({
      owner: async (message, turn) => {
        if (message === 'more') return turn.call('follow_up', { job: 1, request: 'Add totals' })
        if (message === 'weekly') return turn.call('change_job', { job: 1, times: ['09:00'], days: ['fri'] })
        return start!(message, turn)
      },
    })
    await ask('make a file')
    await ask('more')
    const followUp = turns.filter((turn) => turn.kind === 'worker')[1]
    expect(followUp.context).toMatchObject({
      task: 'Add totals',
      earlierTask: 'Make a test file',
      handoff: 'see rows.csv',
    })
    expect(followUp.input.jobId).toBe('1')
    await ask('weekly')
    expect(db.job(1)).toMatchObject({ state: 'active', handoff: 'see rows.csv' })
    await advance(4 * 24 * HOUR)
    expect(count('worker')).toBe(3)
    expect(db.job(1)?.state).toBe('active')
  })

  it('moves a pending reminder without asking, and refuses once it is under way', async () => {
    const running = gate()
    const receipts: string[] = []
    const { say, ask, app, db } = setup({
      owner: async (message, { call }) => {
        const [tool, args] =
          message === 'remind me'
            ? (['start_task', { name: 'Rows', task: 'Say: leave', at: '2026-01-05T17:00' }] as const)
            : (['change_job', { job: 1, at: message }] as const)
        receipts.push(await call(tool, args).catch((error: Error) => error.message))
        return 'ok'
      },
      worker: async ({ call }) => {
        await running.wait
        return finish(call, result)
      },
    })
    await ask('remind me')
    await ask('2026-01-05T18:00')
    expect(db.job(1)!.due).toBe(Date.parse('2026-01-05T23:00Z'))
    await ask('/pause 1')
    await ask('2026-01-05T19:00')
    expect(receipts.at(-1)).toContain('still paused')
    await ask('/resume 1')
    expect(db.job(1)!.due).toBe(Date.parse('2026-01-06T00:00Z'))
    db.exec('UPDATE jobs SET due=0')
    app.tick()
    say('2026-01-05T20:00')
    await vi.waitFor(() => expect(receipts).toHaveLength(4))
    expect(receipts[3]).toContain('already under way')
    running.release()
    await app.drain()
  })

  it('always tells the owner how it went, even when the review says nothing', async () => {
    const { ask, sent } = setup({
      owner: start,
      worker: ({ call }) => finish(call, quiet),
      review: () => '',
    })
    await ask('go')
    expect(sent.at(-1)).toBe("#1 has something for you, but I couldn't write it up. Ask me what it found.")
  })
})

describe('reports', () => {
  it('keeps the last valid report and falls back to the final text', async () => {
    const { ask, sent } = setup({
      owner: start,
      worker: async ({ call, input }) => {
        if (input.jobId === '2') return 'Plain answer'
        await call('finish', { ...result, summary: 'Draft' })
        await call('finish', { ...result, summary: 'Final' })
        await expect(call('finish', { outcome: 'quiet', summary: 'x' })).rejects.toThrow('needs evidence')
        // Without the rule in the report, nobody can tell that it is a bad one.
        await expect(call('finish', { outcome: 'quiet', summary: 'x', evidence: 'y' })).rejects.toThrow('needs closest')
        return 'Bye'
      },
    })
    await ask('one')
    await ask('two')
    expect(sent.filter((text) => text.startsWith('Found'))).toEqual(['Found: Final', 'Found: Plain answer'])
  })

  it.each([
    ['no command ran', { commands: 0, failedCommands: 0 }],
    ['every command failed', { commands: 2, failedCommands: 2 }],
    ['nothing was observed', undefined],
  ])('rejects a quiet report when %s', async (_, activity) => {
    const settle = vi.fn(async () => {})
    const { ask, db } = setup({
      owner: every('1h'),
      worker: async ({ call }) => {
        await finish(call, quiet)
        return { text: 'Done', activity, settle }
      },
    })
    await ask('repeat')
    expect(db.job(1)).toMatchObject({ failures: 1, handoff: null })
    expect(settle.mock.calls).toEqual([[false]])
  })

  it('stays quiet when the review says so, whatever else it writes', async () => {
    const { ask, sent } = setup({
      owner: every('1h'),
      review: async ({ call }) => {
        await call('stay_quiet', {})
        return 'Okay, staying quiet!'
      },
    })
    await ask('repeat')
    expect(sent).toHaveLength(1)
  })
})

describe('quality of the work', () => {
  const short = { outcome: 'blocked', summary: 'The site needs a browser', handoff: 'tried curl', needs: ['browser'] }
  const fix = 'Use the browser and cover every listing since the last check'

  it('gives a worker the tools the agent ticks, and only those', async () => {
    const { ask, turns, db } = setup({
      owner: async (message, { call }) => {
        if (message === 'plain') await call('start_task', { name: 'Rows', task: 'Read a file' })
        if (message === 'site') await call('schedule_job', { name: 'Rows', task: 'Watch a site', every: '1h', tools: ['browser'] })
        if (message === 'slower') await call('change_job', { job: 2, every: '2h' })
        if (message === 'without') await call('change_job', { job: 2, tools: [] })
      },
    })
    await ask('plain')
    await ask('site')
    const [plain, site] = turns.filter((turn) => turn.kind === 'worker')
    expect(plain.input.tools).toEqual([])
    expect(plain.input.prompt).not.toContain('Chrome')
    expect(plain.context.repeats).toBeUndefined()
    expect(site.input.tools).toEqual(['browser'])
    expect(site.input.prompt).toContain('Chrome')
    expect(site.context.repeats).toBe('every hour')
    await ask('slower')
    expect(db.job(2)!.tools).toEqual(['browser'])
    await ask('without')
    expect(db.job(2)!.tools).toEqual([])
  })

  it('runs a repeating Job right away when asked, and keeps its schedule', async () => {
    const { ask, count, db } = setup({
      owner: async (message, turn) => {
        if (message === 'repeat') return every('1h')!(message, turn)
        return turn.call('control_job', { jobs: [1], action: 'run_now' })
      },
    })
    await ask('repeat')
    const { due } = db.job(1)!
    await ask('check now')
    expect(count('worker')).toBe(2)
    expect(db.job(1)!.due).toBe(due)
  })

  it('always reports back on a check the owner asked for, at any hour, and only once', async () => {
    let refused = 0
    const { ask, advance, sent, count } = setup({
      owner: async (message, turn) => {
        if (message === 'repeat') return every('1h')!(message, turn)
        await turn.call('control_job', { jobs: [1], action: 'run_now' })
        return 'Checking'
      },
      worker: ({ call }) => finish(call, quiet),
      async review({ call }) {
        const silent = await call('stay_quiet', {}).then(() => true, () => false)
        if (!silent) return refused++, 'Nothing new'
      },
    }, { at: '2026-01-05T07:00Z' })
    await ask('repeat')
    await ask('check now')
    expect(sent.slice(-2)).toEqual(['Checking', 'Nothing new'])
    const reviews = count('review')
    await advance(60 * 60_000)
    expect(count('review')).toBe(reviews)
    expect(refused).toBe(1)
  })

  it('answers a question about repeating work in an extra run, then carries on as before', async () => {
    const { ask, advance, turns, sent, db } = setup({
      owner: async (message, turn) => {
        if (message === 'repeat') return every('1h')!(message, turn)
        await turn.call('follow_up', { job: 1, request: message })
        return 'Checking'
      },
      worker: ({ call, context }) =>
        finish(call, context.earlierTask ? { ...quiet, summary: `Answer to ${context.task}` } : quiet),
      async review({ call, context }) {
        const refused = await call('stay_quiet', {}).then(() => false, () => true)
        return refused ? context.report.summary : undefined
      },
    })
    await ask('repeat')
    const before = db.job(1)!
    await advance(30 * MINUTE)
    await ask('which is cheapest?')
    expect(sent.at(-1)).toBe('Answer to which is cheapest?')
    expect(db.job(1)).toMatchObject({ objective: before.objective, due: before.due, asked: null })
    await advance(30 * MINUTE)
    const last = turns.filter((turn) => turn.kind === 'worker').at(-1)!
    expect(last.context).not.toHaveProperty('earlierTask')
    // The extra run only answered the question, so everything since the first run is still new.
    expect(last.context.lastRun).toBe('Mon 2026-01-05T10:00')
  })

  it.each(['once', 'repeat'])('a question during a run waits for it, then goes to the same Job (%s)', async (kind) => {
    const first = gate()
    const { ask, say, app, turns, sent, db } = setup({
      owner: async (message, turn) => {
        if (message === 'repeat') return every('1h')!(message, turn)
        if (message === 'once') return start!(message, turn)
        await turn.call('follow_up', { job: 1, request: message })
        return 'Checking'
      },
      async worker({ call, context }) {
        if (!context.earlierTask) await first.wait
        return finish(call, context.earlierTask ? { ...result, summary: 'The blue one' } : quiet)
      },
    })
    say(kind)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    say('which is cheapest?')
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    first.release()
    await app.drain()
    await ask('/status')
    expect(db.job(1)).toMatchObject({ state: kind === 'once' ? 'finished' : 'active', asked: null })
    expect(turns.filter((turn) => turn.kind === 'worker').map(({ context }) => context.earlierTask && context.task)).toEqual([
      undefined,
      'which is cheapest?',
    ])
    expect(sent).toContain('Found: The blue one')
  })

  it('adds up what every run got through, quiet ones included', async () => {
    let n = 0
    const { ask, advance, turns } = setup({
      owner: (message, turn) => (message === 'repeat' ? every('1h')!(message, turn) : 'Here'),
      worker: ({ call }) => finish(call, { ...(n++ ? quiet : result), counts: { 'rows checked': 10 + n } }),
    })
    await ask('repeat')
    await advance(HOUR)
    await advance(HOUR)
    await ask('how many so far?')
    expect(turns.at(-1)!.context.jobs[0]).toMatchObject({ runs: 3, totals: { 'rows checked': 36 } })
    expect(turns.filter((turn) => turn.kind === 'worker').at(-1)!.context.totals).toEqual({ 'rows checked': 23 })
  })

  it('puts an agent with helpers in charge of repeating work only', async () => {
    const { ask, turns } = setup(
      { owner: (message, turn) => (message === 'repeat' ? every('1h')!(message, turn) : start!(message, turn)) },
      { helpers: true },
    )
    await ask('once')
    await ask('repeat')
    const [once, repeat] = turns.filter((turn) => turn.kind === 'worker')
    expect(once.input).toMatchObject({ lead: false, title: 'Rows #1' })
    expect(once.context).not.toHaveProperty('lead')
    expect(repeat.input).toMatchObject({ lead: true, title: 'Rows #2' })
    expect(repeat.context.lead).toEqual({ reports: [], told: [] })
  })

  it('tells a repeating worker when it last ran', async () => {
    const { ask, advance, turns } = setup({ owner: every('1h') })
    await ask('repeat')
    await advance(HOUR)
    const runs = turns.filter((turn) => turn.kind === 'worker').map((turn) => turn.context.lastRun)
    expect(runs).toEqual([undefined, 'Mon 2026-01-05T10:00'])
  })

  it.each(['start_task', 'schedule_job'])('a review can send %s work back with a note and a tool', async (name) => {
    const { ask, sent, turns, db } = setup({
      owner: async (_, { call }) => {
        await call(name, { name: 'Rows', task: 'Watch a site', ...(name === 'schedule_job' && { every: '1h' }) })
        return 'On it'
      },
      worker: ({ call, input }) => finish(call, input.tools?.includes('browser') ? result : short),
      review: async ({ call, context }) => {
        if (context.report.outcome !== 'blocked') return `Found: ${context.report.summary}`
        await call('send_back', { fix, tools: ['browser'] })
        await call('stay_quiet', {})
        return 'Sending it back'
      },
    })
    await ask('go')
    expect(sent).toEqual(['On it', 'Found: Row 11 changed'])
    const runs = turns.filter((turn) => turn.kind === 'worker')
    expect(runs).toHaveLength(2)
    expect(runs[1].context).toMatchObject({ handoff: 'tried curl', fix })
    expect(db.job(1)).toMatchObject({
      tools: ['browser'],
      fix: null,
      redos: 0,
      state: name === 'schedule_job' ? 'active' : 'finished',
    })
  })

  it('stops sending work back that does not get better', async () => {
    const refusals: string[] = []
    const { ask, sent, count } = setup({
      owner: start,
      worker: ({ call }) => finish(call, short),
      review: async ({ call }) => {
        await call('send_back', { fix }).catch((error: Error) => refusals.push(error.message))
        return refusals.length ? 'That site is blocking me' : ''
      },
    })
    await ask('go')
    expect(count('worker')).toBe(3)
    expect(refusals).toEqual([expect.stringContaining('sent back enough')])
    expect(sent).toEqual(['On it', 'That site is blocking me'])
  })

  it('texts what is already worth knowing before the work is done again', async () => {
    const { ask, sent } = setup({
      owner: start,
      worker: ({ call, context }) => finish(call, context.fix ? result : { ...result, summary: 'Found one so far' }),
      review: async ({ call, context }) => {
        if (context.report.summary !== result.summary) await call('send_back', { fix })
        return `Found: ${context.report.summary}`
      },
    })
    await ask('go')
    expect(sent).toEqual(['On it', 'Found: Found one so far', 'Found: Row 11 changed'])
  })

  it('checks the first quiet run and any that lacked a tool, and leaves the rest alone', async () => {
    let needs: string[] | undefined
    const { ask, advance, sent, count } = setup({
      owner: every('1h'),
      worker: ({ call }) => finish(call, { ...quiet, needs }),
      review: async () => '',
    })
    await ask('repeat')
    expect(count('review')).toBe(1)
    await advance(HOUR)
    expect(count('review')).toBe(1)
    needs = ['browser']
    await advance(HOUR)
    expect(count('review')).toBe(2)
    expect(sent).toHaveLength(1)
  })

  it('looks at one quiet run a day, so a wrong rule does not stay quiet forever', async () => {
    const near = { outcome: 'quiet', summary: 'No rain', evidence: 'Read 12 hours', closest: '50% or more. 42% at 3 PM' }
    const fixes: unknown[] = []
    const { ask, advance, sent, count, turns } = setup({
      owner: every('1h'),
      worker: ({ call, context }) => {
        fixes.push(context.fix)
        return finish(call, context.fix ? { outcome: 'result', summary: '42% at 3 PM' } : near)
      },
      review: async ({ call, context }) => {
        if (context.quietRuns === undefined) return `Found: ${context.report.summary}`
        await call('send_back', { fix: 'They asked about any real chance of rain. Use 30%.' })
        return 'It might rain, more in a moment'
      },
    })
    await ask('tell me if it might rain')
    for (let i = 0; i < 23; i++) await advance(HOUR)
    expect(count('review')).toBe(1)
    await advance(HOUR)
    const look = turns.findLast(({ kind, context }) => kind === 'review' && context.quietRuns !== undefined)!
    expect(look.context).toMatchObject({ quietRuns: 23, report: { closest: near.closest } })
    expect(fixes.filter(Boolean)).toEqual(['They asked about any real chance of rain. Use 30%.'])
    // Nobody is waiting, so they hear about it once, when the work is right.
    expect(sent.slice(1)).toEqual(['Found: No rain', 'Found: 42% at 3 PM'])
  })

  it('keeps what a review corrected for every later run', async () => {
    const { ask, advance, turns, db } = setup({
      owner: every('1h'),
      worker: ({ call, context }) => finish(call, context.fix ? result : quiet),
      review: async ({ call, context }) => {
        if (context.report.outcome !== 'quiet') return 'Found it'
        await call('send_back', { fix: `Rule ${turns.length}` })
      },
    })
    const runs = () => turns.filter(({ kind }) => kind === 'worker').map(({ context }) => context)
    await ask('tell me if it might rain')
    // The run that puts it right has it as its fix, so it is not listed twice.
    expect(runs()[1]).toMatchObject({ fix: 'Rule 3' })
    expect(runs()[1].corrections).toBeUndefined()
    await advance(HOUR)
    expect(runs()[2]).toMatchObject({ corrections: [{ at: 'Mon 2026-01-05T10:00', text: 'Rule 3' }] })
    expect(runs()[2].fix).toBeUndefined()
    for (let day = 0; day < 6; day++) await advance(24 * HOUR)
    // Only the latest few, and the review sees them too.
    expect(db.job(1)!.corrections).toHaveLength(5)
    const look = turns.findLast(({ kind }) => kind === 'review')!
    expect(look.context.corrections).toHaveLength(5)
  })

  it('looks at the next quiet run if a review never finished', async () => {
    let broken = false
    const { ask, advance, count, sent } = setup(
      {
        owner: every('1h'),
        worker: ({ call }) => finish(call, quiet),
        review: async ({ call, context }) => {
          if (broken) throw ended
          if (!context.lastTold) return 'First check done'
          await call('stay_quiet', {})
        },
      },
      { retryDelaysMs: [] },
    )
    await ask('repeat')
    broken = true
    await advance(24 * HOUR)
    expect(count('review')).toBe(2)
    await advance(HOUR)
    expect(count('review')).toBe(3)
    broken = false
    await advance(HOUR)
    expect(count('review')).toBe(4)
    await advance(HOUR)
    expect(count('review')).toBe(4)
    expect(sent.slice(1)).toEqual(['First check done'])
  })

  it('only sends work back while reviewing it', async () => {
    let refusal = ''
    const { ask } = setup({
      owner: async (_, { call }) => {
        await call('send_back', { fix }).catch((error: Error) => (refusal = error.message))
        return 'ok'
      },
    })
    await ask('go')
    expect(refusal).toContain('change_job')
  })
})

describe('failures', () => {
  it('backs off, tells the owner once, carries on and reports the recovery once', async () => {
    let broken = true
    const { ask, advance, count, sent, db } = setup({
      owner: every('3h'),
      worker: ({ call }) => (broken ? '' : finish(call, quiet)),
    })
    await ask('repeat')
    const before = sent.length
    await advance(MINUTE - 1)
    expect(count('worker')).toBe(1)
    await advance(1)
    expect(count('worker')).toBe(2)
    await advance(10 * MINUTE)
    expect(count('worker')).toBe(3)
    expect(sent.slice(before)).toEqual([
      "#1 keeps failing: it ended without a report. I'll keep trying on schedule and tell you when it works again.",
    ])
    await advance(HOUR)
    expect(count('worker')).toBe(3)
    // Retries must not shift the schedule.
    await advance(2 * HOUR - 11 * MINUTE)
    expect(count('worker')).toBe(4)
    expect(sent).toHaveLength(before + 1)
    broken = false
    await advance(3 * HOUR)
    await advance(3 * HOUR)
    expect(sent.slice(before + 1)).toEqual(['#1 is working again.'])
    expect(db.job(1)).toMatchObject({ state: 'active', failures: 0 })
  })

  it('retries a review without rerunning the worker, then says there is something to ask about', async () => {
    const { ask, advance, count, sent } = setup({
      owner: (message, turn) => (message === 'hi' ? 'Hey' : start!(message, turn)),
      review: () => {
        throw ended
      },
    })
    await ask('go')
    // A review waiting to be retried must not hold up the owner.
    await ask('hi')
    expect(sent.at(-1)).toBe('Hey')
    await advance(MINUTE)
    await advance(10 * MINUTE)
    expect(count('review')).toBe(3)
    expect(count('worker')).toBe(1)
    expect(sent.at(-1)).toContain('Ask me what it found')
  })

  it('does not call a blocked run a recovery', async () => {
    let report: unknown
    const { ask, advance, sent, db } = setup(
      { owner: every('1h'), worker: ({ call }) => (report ? finish(call, report) : '') },
      { retryDelaysMs: [] },
    )
    await ask('repeat')
    report = { outcome: 'blocked', summary: 'The site needs a login' }
    await advance(HOUR)
    expect(sent.at(-1)).toBe('Found: The site needs a login')
    expect(sent.join()).not.toContain('working again')
    expect(db.job(1)?.failures).toBe(1)
  })

  it('reports a one-time task that keeps failing and lets the owner retry it', async () => {
    let broken = true
    const { ask, advance, sent, db } = setup({
      owner: start,
      worker: ({ call }) => {
        if (broken) throw ended
        return finish(call, result)
      },
    })
    await ask('go')
    await advance(MINUTE)
    await advance(10 * MINUTE)
    expect(db.job(1)?.state).toBe('failed')
    expect(sent.at(-1)).toBe(
      "#1 didn't work out: the run ended early. I tried 3 times. Want me to try again?",
    )
    await ask('no')
    expect(sent.at(-1)).toBe('OK, leaving #1.')
    broken = false
    await ask('Yes please.', 'out-2')
    expect(sent.at(-1)).toBe('Found: Row 11 changed')
  })

  it('holds a Job after an uncertain run until the owner says yes or no', async () => {
    let uncertain = true
    const { ask, advance, count, sent, turns } = setup({
      owner: every('1h'),
      worker: ({ call }) => {
        if (uncertain) throw lost
        return finish(call, quiet)
      },
    })
    await ask('repeat')
    // The worker was lost before the agent had even answered.
    expect(sent[0]).toContain('Want me to run it again?')
    await advance(5 * HOUR)
    expect(count('worker')).toBe(1)
    await ask('nah', 'out-1')
    expect(count('worker')).toBe(2)
    await advance(HOUR)
    uncertain = false
    await ask('yes')
    expect(count('worker')).toBe(3)
    const requests = turns.filter((turn) => turn.kind === 'worker').map((turn) => turn.input.requestId)
    expect(new Set(requests).size).toBe(3)
    await ask('/retry 1')
    expect(sent.at(-1)).toBe("#1 isn't stuck.")
  })

  it.each([
    ['uncertain', lost],
    ['needs_input', { code: 'needs_input', submission: 'submitted' }],
  ])('explains a chat turn left %s and gets going again', async (_, error) => {
    let stuck = true
    const { ask, sent, turns } = setup({
      owner: (message) => {
        if (stuck) throw { ...error, threadId: 'question' }
        return 'answer to ' + message
      },
    })
    await ask('first')
    expect(sent[0]).toMatch(/say yes/i)
    expect(sent[0]).not.toContain('/')
    await ask('second')
    expect(sent[1]).toContain("I'm still stuck")
    expect(turns).toHaveLength(1)
    stuck = false
    await ask('yes')
    expect(turns[1].input).toEqual(turns[0].input)
    expect(sent.slice(-2)).toEqual(['answer to first', 'answer to second'])

    stuck = true
    await ask('third')
    stuck = false
    await ask('no')
    await ask('fourth')
    expect(turns.at(-1)!.input.threadId).toBeUndefined()
    expect(sent.at(-1)).toBe('answer to fourth')
  })

  it('does not repeat an uncertain chat turn just because picking it up failed', async () => {
    let error: object = lost
    const { ask, advance, turns } = setup({
      owner: () => {
        throw error
      },
    })
    await ask('first')
    error = { code: 'unavailable', submission: 'not_submitted' }
    await ask('/retry')
    await advance(HOUR)
    expect(turns).toHaveLength(2)
    expect(turns[1].input.requestId).toBe(turns[0].input.requestId)
  })
})

describe('settle', () => {
  it('sends again by itself when a text certainly did not go out', async () => {
    const { ask, advance, channel, sent } = setup()
    const unsent = (more = {}) => Object.assign(new Error('offline'), { outcome: 'unsent', ...more })
    channel.send.mockRejectedValueOnce(unsent({ retryAfterSeconds: 60 })).mockRejectedValueOnce(unsent())
    await ask('hello')
    await advance(30_000)
    expect(channel.send).toHaveBeenCalledTimes(1)
    await advance(30_000)
    await advance(5_000)
    expect(sent).toEqual(['Still here'])
  })

  it('tells the reviewer about news that is still waiting for the morning', async () => {
    const { ask, advance, turns, sent } = setup({ owner: every('1h') }, { at: '2026-01-05T04:30Z' }) // 11:30 PM
    await ask('watch it')
    await advance(HOUR)
    await advance(HOUR)
    const told = turns.filter(({ kind }) => kind === 'review').map(({ context }) => context.lastTold)
    expect(told).toEqual([undefined, 'Found: Row 11 changed', 'Found: Row 11 changed'])
    await ask('/pause 1')
    expect(sent.at(-1)).toContain('dropped the news')
  })

  it('accepts a lower update number after days of silence, but not before', async () => {
    const { app, advance, sent } = setup()
    const say = (updateId: number) => app.accept({ updateId, messageId: `m${updateId}`, text: 'hello' })
    say(900)
    await app.drain()
    say(5)
    await app.drain()
    expect(sent).toHaveLength(1)
    await advance(3 * 24 * HOUR)
    expect(app.offset()).toBe(0)
    say(5)
    await app.drain()
    expect(sent).toHaveLength(2)
    expect(app.offset()).toBe(6)
  })

  it('clears a lost run when its Job is paused, so resuming works', async () => {
    let fail = true
    const { ask, advance, count, sent } = setup({
      owner: every('1h'),
      worker({ call }) {
        if (fail) throw lost
        return finish(call, result)
      },
    })
    await ask('watch it')
    expect(sent[0]).toMatch(/lost track of #1/)
    fail = false
    await ask('/pause 1')
    await ask('/resume 1')
    await advance(0)
    expect(count('worker')).toBe(2)
    expect(sent.at(-1)).toBe('Found: Row 11 changed')
  })

  it('frees the chat when the Job behind a stuck review is stopped', async () => {
    const { ask, sent, turns } = setup({
      owner: (message, turn) => (message === 'hello' ? 'Still here' : every('1h')!(message, turn)),
      review() {
        throw lost
      },
    })
    await ask('watch it')
    await vi.waitFor(() => expect(sent.at(-1)).toMatch(/cut off/))
    await ask('/stop 1')
    await ask('hello')
    expect(sent.at(-1)).toBe('Still here')
    // The old thread may still be busy with that review.
    expect(turns.at(-1)!.input.threadId).toBeUndefined()
  })

  it('changes nothing when /skip is ambiguous', async () => {
    const { ask, db, sent } = setup({
      owner: start,
      worker() {
        throw lost
      },
    })
    await ask('one')
    await ask('two')
    db.exec("INSERT INTO outbox(body,status,hold,at) VALUES ('news','uncertain',1,0)")
    await ask('/skip')
    expect(sent.at(-1)).toMatch(/Which one\?/)
    expect(db.one("SELECT status,hold FROM outbox WHERE body='news'")).toEqual({ status: 'uncertain', hold: 1 })
  })

  it('asks for a review again when it comes back blank without a decision', async () => {
    let blank = true
    const { ask, advance, sent } = setup({
      owner: every('1h'),
      review: () => (blank ? '' : 'Row 11 changed'),
    })
    await ask('watch it')
    blank = false
    await advance(MINUTE)
    expect(sent.at(-1)).toBe('Row 11 changed')
  })

  it('runs new instructions right away when only they changed during a run', async () => {
    const worker = gate()
    const { ask, say, app, count, sent, turns } = setup({
      async owner(message, turn) {
        if (message === 'watch it') return every('1h')!(message, turn)
        await turn.call('change_job', { job: 1, task: 'Check the columns' })
      },
      async worker({ call }) {
        await worker.wait
        return finish(call, result).catch(() => 'late')
      },
    })
    say('watch it')
    await vi.waitFor(() => expect(count('worker')).toBe(1))
    say('columns')
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    worker.release()
    await app.drain()
    expect(count('worker')).toBe(2)
    expect(turns.filter(({ kind }) => kind === 'worker').at(-1)!.context.task).toBe('Check the columns')
  })

  it('does not ask again after a new sign-in when the turn already did something', () => {
    const { db } = setup()
    db.exec("INSERT INTO turns(id,kind,body,status,input) VALUES (1,'owner','a','running','{}'),(2,'owner','b','running','{}')")
    db.exec("INSERT INTO actions(turn,call,receipt,note) VALUES (1,'x','y','z')")
    db.newSignIn()
    expect(db.rows('SELECT status FROM turns ORDER BY id')).toEqual([{ status: 'running' }, { status: 'queued' }])
  })

  it('saves accepted files before committing and discards rejected ones', async () => {
    const settled: boolean[] = []
    let report: unknown = result
    const { ask, db } = setup({
      owner: start,
      worker: async ({ call }) => {
        if (report) await call('finish', report)
        return {
          settle: async (accepted) => {
            expect(db.one("SELECT status FROM turns WHERE kind='worker' ORDER BY id DESC")).toEqual({
              status: 'running',
            })
            settled.push(accepted)
          },
        }
      },
    })
    await ask('one')
    report = undefined
    await ask('two')
    expect(settled).toEqual([true, false])
    expect(db.job(1)?.state).toBe('finished')
    expect(db.job(2)?.failures).toBe(1)
  })

  it('treats a failed save as a failed run', async () => {
    const settle = vi.fn(async () => Promise.reject(new Error('disk full')))
    const { ask, db, sent, count } = setup(
      {
        owner: start,
        worker: async ({ call }) => {
          await call('finish', result)
          return { settle }
        },
      },
      { retryDelaysMs: [] },
    )
    await ask('go')
    expect(settle).toHaveBeenCalledTimes(1)
    expect(sent.at(-1)).toContain("its files couldn't be saved")
    expect(db.job(1)).toMatchObject({ state: 'failed', handoff: null })
    expect(count('review')).toBe(0)
  })

  it('drops the result when the Job is paused while saving, and waits before running again', async () => {
    const saving = gate()
    const settle = vi.fn(() => saving.wait)
    let first = true
    const { say, ask, app, db, count, sent } = setup({
      owner: every('1h'),
      worker: async ({ call }) => {
        await call('finish', result)
        if (!first) return
        first = false
        return { settle }
      },
    })
    say('repeat')
    await vi.waitFor(() => expect(settle).toHaveBeenCalled())
    say('/pause 1')
    say('/resume 1')
    await vi.waitFor(() => expect(sent.at(-1)).toContain('back on'))
    expect(count('worker')).toBe(1)
    saving.release()
    await app.drain()
    expect(settle.mock.calls).toEqual([[true]])
    expect(count('worker')).toBe(2)
    expect(count('review')).toBe(1)
    expect(db.one("SELECT status FROM turns WHERE kind='worker' ORDER BY id")).toEqual({ status: 'stale' })
  })

  it('cancels only the stopped Job and discards its files', async () => {
    const gates = [gate(), gate()]
    const signals: AbortSignal[] = []
    const settled: Record<string, boolean> = {}
    const { say, app, db, sent } = setup({
      owner: start,
      worker: async ({ call, input, signal }) => {
        signals.push(signal)
        const id = Number(input.jobId)
        await call('finish', result)
        await gates[id - 1].wait
        return { settle: async (accepted) => void (settled[id] = accepted) }
      },
    })
    say('first')
    say('second')
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    say('stop')
    say('/stop 1')
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false])
    gates.forEach(({ release }) => release())
    await app.drain()
    expect(settled).toEqual({ 1: false, 2: true })
    expect(sent.join('\n')).toContain('Which one?')
    expect(sent.filter((text) => text.startsWith('Found'))).toHaveLength(1)
    expect(db.job(1)?.handoff).toBeNull()
  })
})

describe('quiet hours', () => {
  const night = '2026-01-06T06:00Z' // 1 AM in New York

  it('holds background news until morning but answers the owner right away', async () => {
    const { ask, advance, sent } = setup(
      { owner: (m, t) => (m === 'hi' ? 'Hey' : every('24h')!(m, t)) },
      { at: night },
    )
    await ask('repeat')
    await ask('hi')
    expect(sent).toEqual(['#1 is on, every day. Starting now.', 'Hey'])
    await advance(7 * HOUR - 1)
    expect(sent).toHaveLength(2)
    await advance(1)
    expect(sent.at(-1)).toBe('Found: Row 11 changed')
  })

  it('drops held news when the Job is stopped', async () => {
    const { ask, advance, sent } = setup({ owner: every('24h') }, { at: night })
    await ask('repeat')
    await ask('/stop 1')
    await advance(8 * HOUR)
    expect(sent.at(-1)).toBe('Stopped #1.')
  })

  it('lets an urgent Job through', async () => {
    const { ask, sent } = setup({ owner: every('24h', { urgent: true }) }, { at: night })
    await ask('repeat')
    expect(sent.at(-1)).toBe('Found: Row 11 changed')
  })
})

describe('restart', () => {
  it('picks up interrupted chat with the same request and starts an interrupted worker again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashes-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'state.sqlite')
    const never = new Promise<never>(() => {})
    const before = setup(
      { owner: (m, t) => (m === 'repeat' ? every('1h')!(m, t) : never), worker: () => never },
      {},
      new Store(path),
    )
    before.say('repeat')
    await vi.waitFor(() => expect(before.count('worker')).toBe(1))
    before.say('hello')
    before.say('and another thing')
    await vi.waitFor(() => expect(before.count('owner')).toBe(2))
    // A crash leaves the first process without a chance to write anything more.
    cleanup.splice(1, 1, () => before.db.close())

    const after = setup({ owner: (m) => 'answer to ' + m }, {}, new Store(path))
    await after.advance(0)
    expect(after.turns[0].input).toEqual(before.turns.find((t) => t.context.ownerMessage === 'hello')!.input)
    expect(after.sent.sort()).toEqual(['Found: Row 11 changed', 'answer to and another thing', 'answer to hello'])
    expect(after.count('worker')).toBe(1)
    expect(after.db.job(1)).toMatchObject({ failures: 0 })
  })

  it('reports what an interrupted chat turn already did instead of running it again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashes-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'state.sqlite')
    const before = setup(
      {
        owner: async (_, { call }) => {
          await call('start_task', { name: 'Rows', task: 'later', at: '2026-01-05T17:00' })
          return new Promise<never>(() => {})
        },
      },
      {},
      new Store(path),
    )
    before.say('go')
    await vi.waitFor(() => expect(before.db.job(1)).toBeDefined())
    cleanup.splice(1, 1, () => before.db.close())
    const after = setup({}, {}, new Store(path))
    await after.advance(0)
    expect(after.sent).toEqual([
      'I got cut off partway, but this went through:\n#1 is set for today at 5:00 PM.',
    ])
    await after.ask('hi')
    expect(after.sent.at(-1)).toBe('Still here')
  })

  it('upgrades a prototype database once and refuses a newer one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashes-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'state.sqlite')
    const old = new DatabaseSync(path)
    old.exec(`CREATE TABLE jobs (
        id INTEGER PRIMARY KEY, objective TEXT NOT NULL, state TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1, interval_s INTEGER, due INTEGER NOT NULL, handoff TEXT);
      INSERT INTO jobs(objective,state,interval_s,due) VALUES ('a','failed',3600,5),('b','finished',NULL,5),('c','proposed',60,5);`)
    old.close()
    new Store(path).close()
    const store = new Store(path)
    expect(store.jobs('1')).toMatchObject([
      { state: 'paused', schedule: { every: 3600 } },
      { state: 'finished', schedule: null },
      { state: 'stopped', schedule: { every: 60 } },
    ])
    store.close()
    const newer = new DatabaseSync(path)
    newer.exec('PRAGMA user_version = 99')
    newer.close()
    expect(() => new Store(path)).toThrow('newer Dashes')
  })
})

it('rehearses the demo from a request to a quiet second run', async () => {
  const lines: string[] = []
  await demo((line) => lines.push(line))
  const text = lines.join('\n')
  expect(text).toContain("I'll compare them every minute")
  expect(text.indexOf("It's running")).toBeLessThan(text.indexOf('All three sample rows match'))
  expect(text).toContain('Wake 2 for Job #1')
  expect(lines.at(-1)).toBe('Dashes   Stopped #1.')
})

describe('what a night of real use turned up', () => {
  it('ends a repeating Job that has reached its end, tells the owner once, and can still be asked about it', async () => {
    let over = false
    const { db, ask, advance, sent, count, turns } = setup({
      owner: async (message, turn) => {
        if (message === 'watch') return every('1h')!(message, turn)
        await turn.call('follow_up', { job: 1, request: message })
        return 'Looking'
      },
      worker: ({ call, context }) => finish(call, { ...(context.earlierTask ? result : quiet), over }),
      review: ({ context }) => (context.ending ? 'The game is over' : 'Checked'),
    })
    await ask('watch')
    over = true
    await advance(HOUR)
    expect(sent.at(-1)).toBe('The game is over')
    expect(turns.at(-1)!.input.prompt).toContain('reached its end')
    expect(db.job(1)).toMatchObject({ state: 'finished', schedule: null })
    const runs = count('worker')
    await advance(5 * HOUR)
    expect(count('worker')).toBe(runs)

    await ask('who scored most?')
    expect(count('worker')).toBe(runs + 1)
    expect(db.job(1)!.state).toBe('finished')
    await advance(5 * HOUR)
    expect(count('worker')).toBe(runs + 1)
  })

  it('accepts that a Job is over without a command to prove it, instead of calling it failing', async () => {
    let over = false
    const { db, ask, advance, sent } = setup({
      owner: every('1h'),
      worker: async ({ call }) => {
        await finish(call, { ...quiet, over })
        return { text: 'Done.', activity: { commands: over ? 0 : 1, failedCommands: 0 } }
      },
      review: async ({ call, context }) => (context.ending ? void (await call('stay_quiet', {})) : 'Checked'),
    })
    await ask('watch')
    over = true
    await advance(HOUR)
    expect(db.job(1)).toMatchObject({ state: 'finished', failures: 0 })
    expect(sent.at(-1)).toBe('Checked')
  })

  it('keeps a Job going when the review says it is not over', async () => {
    let over = true
    const { db, ask, advance, count } = setup({
      owner: every('1h'),
      worker: ({ call }) => finish(call, { ...result, over }),
      review: async ({ call, context }) => {
        if (!context.ending) return 'More to come'
        over = false
        await call('send_back', { fix: 'Two chapters are missing' })
        await call('stay_quiet', {})
      },
    })
    await ask('watch')
    expect(count('worker')).toBe(2)
    expect(db.job(1)).toMatchObject({ state: 'active', schedule: { every: 3600 } })
    await advance(HOUR)
    expect(count('worker')).toBe(3)
  })

  it('stops any number of Jobs with one call, and says which it could not', async () => {
    let receipt = ''
    const { db, ask } = setup({
      owner: async (message, { call }) => {
        if (message === 'set up')
          for (let n = 1; n <= 25; n++)
            await call('schedule_job', { name: `Job ${n}`, task: `Watch ${n}`, times: ['08:30'] })
        else
          receipt = await call('control_job', { jobs: [...Array(26).keys()].map((n) => n + 1), action: 'stop' })
        return 'Done'
      },
    })
    await ask('set up')
    expect(db.jobs("state='active'")).toHaveLength(25)
    await ask('stop all of them')
    expect(db.jobs("state='active'")).toHaveLength(0)
    expect(receipt).toContain('Stopped #25.')
    expect(receipt).toContain("There's no #26.")
  })

  it('sends a reminder on time while every worker is busy', async () => {
    const busy = gate()
    const { app, say, ask, advance, sent, count, db } = setup(
      {
        owner: async (message, turn) => {
          if (message === 'work') return start!(message, turn)
          await turn.call('remind', { name: 'Laundry', text: 'Move the laundry', at: '2026-01-05T10:30' })
          return 'Will do'
        },
        async worker({ call }) {
          await busy.wait
          return finish(call, result)
        },
      },
      { maxWorkers: 1 },
    )
    say('work')
    await vi.waitFor(() => expect(sent).toEqual(['On it']))
    say('remind me at 10:30')
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    void advance(30 * MINUTE)
    await vi.waitFor(() => expect(sent.at(-1)).toBe('Move the laundry'))
    expect(db.job(2)!.state).toBe('finished')
    busy.release()
    await app.drain()
    expect(count('worker')).toBe(1)
    expect(count('review')).toBe(1)
  })

  it('repeats a reminder, but does not pile them up overnight', async () => {
    const { ask, advance, sent, db } = setup(
      {
        owner: async (message, { call }) => {
          if (message === 'water') await call('remind', { name: 'Water', text: 'Drink some water', every: '2h' })
          else if (message === 'pills') await call('remind', { name: 'Pills', text: 'Take the pill', times: ['23:30'] })
          else await call('change_job', { job: 1, task: 'Water time' })
          return 'ok'
        },
      },
      { quietHours: { start: '23:00', end: '07:00' }, at: '2026-01-06T01:00Z' }, // 8 PM in New York
    )
    await ask('water')
    await ask('pills')
    expect(sent).toEqual(['ok', 'ok'])
    await advance(2 * HOUR)
    expect(sent.slice(2)).toEqual(['Drink some water'])
    await ask('call it water time')
    for (let hour = 0; hour < 8; hour++) await advance(HOUR) // Until 6 AM
    expect(sent.slice(4)).toEqual(['Take the pill'])
    await advance(HOUR)
    await advance(MINUTE)
    expect(sent.slice(5)).toEqual(['Water time'])
    expect(db.job(1)!.state).toBe('active')
  })

  it('sends a reminder again until the owner writes something', async () => {
    const { ask, advance, sent, db, turns } = setup({
      owner: async (message, { call }) => {
        if (message === 'bread')
          await call('remind', { name: 'Bread', text: 'Bread out', at: '2026-01-05T10:10', again: { every: '5m', times: 3 } })
        if (message === 'pills')
          await call('remind', { name: 'Pills', text: 'Pills', times: ['12:00'], again: { every: '10m', times: 1 } })
        return 'ok'
      },
    })
    await ask('bread')
    expect(db.job(1)!.again).toEqual({ every: 300, times: 3 })
    await advance(10 * MINUTE)
    await advance(5 * MINUTE)
    expect(sent).toEqual(['ok', 'Bread out', 'Bread out'])
    await ask('got it')
    expect(JSON.stringify(turns.at(-1)!.context)).toContain('sent again every 5 minutes until they write something, at most 3 times')
    for (let i = 0; i < 6; i++) await advance(5 * MINUTE)
    expect(sent).toEqual(['ok', 'Bread out', 'Bread out', 'ok'])

    // Without an answer it gives up, and one that repeats starts over the next day.
    await ask('pills')
    for (let i = 0; i < 12; i++) await advance(10 * MINUTE)
    expect(sent.slice(5)).toEqual(['Pills', 'Pills'])
    await advance(24 * HOUR)
    await advance(10 * MINUTE)
    expect(sent.slice(5)).toEqual(['Pills', 'Pills', 'Pills', 'Pills'])
  })

  it('needs one time for a reminder, and does not treat one as work', async () => {
    const refusals: string[] = []
    const { ask } = setup({
      owner: async (_, { call }) => {
        const attempt = (name: string, args: unknown) =>
          call(name, args).catch((error: Error) => refusals.push(error.message))
        await attempt('remind', { name: 'Tea', text: 'Tea' })
        await attempt('remind', { name: 'Tea', text: 'Tea', every: '1h', at: '2026-01-05T17:00' })
        await attempt('remind', { name: 'Tea', text: 'Tea', every: '1h' })
        await attempt('follow_up', { job: 1, request: 'More tea' })
        await attempt('change_job', { job: 1, tools: ['browser'] })
        return 'ok'
      },
    })
    await ask('tea')
    expect(refusals).toEqual([
      'Give at for a single reminder, or every or times for one that repeats.',
      'Give at for a single reminder, or every or times for one that repeats.',
      'Job 1 is a reminder. Use start_task for work.',
      'A reminder is only a text, so it has no tools.',
    ])
  })

  it.each([
    ['split', 3999, '😀'],
    ['split', 3995, '👨‍👩‍👧‍👦'],
    ['shortened', 11_998, '😀'],
  ])('keeps an emoji whole where a long text is %s', async (_, before, emoji) => {
    const { ask, sent } = setup({ owner: () => 'a'.repeat(before) + emoji + 'b'.repeat(5000) })
    await ask('go')
    const all = sent.join('')
    expect(sent.every((text) => text.length <= 4000 && text.isWellFormed())).toBe(true)
    expect(all.replace(/[ab…]/g, '')).toBe(before > 11_000 ? '' : emoji)
    if (before < 11_000) expect(sent.some((text) => text.includes(emoji))).toBe(true)
  })

  it('leaves quiet hours to Dashes, and asks for the owner in their own words when moving on', async () => {
    const { ask, advance, turns } = setup({ owner: every('1h') }, { maxMainTurns: 1 })
    await ask('watch')
    await advance(HOUR)
    const prompts = (kind: string) => turns.filter((turn) => turn.kind === kind).map(({ input }) => input.prompt)
    expect(prompts('review')[0]).toContain('not what time it is')
    expect(prompts('summary')[0]).toContain('Quote the owner')
  })
})

describe('what the owner asks for goes first', () => {
  it('starts it before runs that were due earlier, and in the place kept for it', async () => {
    const hold = gate()
    const { say, app, turns, advance } = setup(
      {
        owner: async (message, { call }) => {
          if (message === 'now') await call('start_task', { name: 'Now', task: 'Answer this' })
          else for (const name of ['A', 'B', 'C']) await call('schedule_job', { name, task: `Check ${name}`, every: '1h' })
        },
        async worker({ call, context }) {
          if (context.lastRun || context.task === 'Answer this') await hold.wait
          return finish(call, quiet)
        },
      },
      { maxWorkers: 1, spareWorkers: 1 },
    )
    say('watch three things')
    await app.drain()
    turns.length = 0
    void advance(HOUR)
    await vi.waitFor(() => expect(turns.map(({ input }) => input.jobId)).toEqual(['1']))
    say('now')
    await vi.waitFor(() => expect(turns.filter(({ kind }) => kind === 'worker').map(({ context }) => context.task)).toEqual(['Check A', 'Answer this']))
    hold.release()
    await app.drain()
    expect(turns.filter(({ kind }) => kind === 'worker').map(({ context }) => context.task)).toEqual(['Check A', 'Answer this', 'Check B', 'Check C'])
  })
})

describe("the owner's own words", () => {
  it('reach the worker and the review of the Job they were about', async () => {
    const { ask, turns, advance } = setup({
      owner: async (message, { call }) => {
        if (message.startsWith('watch')) await call('schedule_job', { name: 'Coins', task: 'Compare the last 30 minutes', every: '2h' })
        if (message.startsWith('only')) await call('change_job', { job: 1, name: 'Big coins' })
        if (message.startsWith('and')) await call('start_task', { name: 'Tea', task: 'Find tea' })
      },
    })
    await ask('watch coins and every 2 hours tell me what moved')
    await ask('only over $1B please')
    await ask('and find me tea')
    await advance(2 * HOUR)
    const coins = ['watch coins and every 2 hours tell me what moved', 'only over $1B please']
    const last = (kind: string, name: string) => turns.findLast((turn) => turn.kind === kind && turn.context.task === name)!.context
    const said = (context: Context) => context.ownerSaid.map(({ text }: { text: string }) => text)
    expect(said(last('worker', 'Compare the last 30 minutes'))).toEqual(coins)
    expect(said(last('review', 'Compare the last 30 minutes'))).toEqual(coins)
    expect(said(last('worker', 'Find tea'))).toEqual(['and find me tea'])
  })
})

describe('connections', () => {
  it('are offered to the main agent, and a Job reads only the ones it was given', async () => {
    const list: Record<string, string> = { gmail: 'Gmail', notion: 'Notion' }
    const refused: string[] = []
    const receipts: string[] = []
    let made: Record<string, string> = {}
    const { ask, turns, db, advance } = setup(
      {
        owner: async (message, { call, context }) => {
          expect(context.connections).toEqual(list)
          if (message !== 'watch my mail') return 'ok'
          await call('start_task', { name: 'A', task: 'Read it', connections: ['work'] }).catch((error: Error) => refused.push(error.message))
          refused.push(String(await call('find_connection', { words: ['fastmail'] })))
          const both = { name: 'B', task: 'Read it', connections: ['gmail'], tools: ['browser'] }
          await call('start_task', both).catch((error: Error) => refused.push(error.message))
          receipts.push(String(await call('schedule_job', { name: 'Mail', task: 'Watch the mail', connections: ['gmail'], every: '1h' })))
          receipts.push(String(await call('start_task', both)))
          return 'On it'
        },
      },
      { connections: { list: () => list, commands: () => made, remove: () => true } },
    )
    await ask('watch my mail')
    expect(refused[0]).toMatch(/no connection called work. There are gmail, notion/)
    expect(refused[1]).toMatch(/"name":"fastmail".*call connect_account/s)
    expect(refused.slice(2)).toEqual([expect.stringMatching(/reads gmail and has the browser/)])
    expect(db.job(2)!.tools).toEqual(['browser'])
    const worker = turns.find(({ kind }) => kind === 'worker')!
    expect(worker.input.connections).toEqual(['gmail'])
    expect(worker.input.prompt).toContain('`mcp gmail`')
    // Whoever uses an account first has a worker write commands for it, and is told so once.
    expect(receipts.map((receipt) => receipt.includes('mcp gmail --save'))).toEqual([true, false])
    expect(worker.context.commands).toBeUndefined()
    made = { find: 'finds things' }
    await advance(HOUR)
    expect(turns.filter(({ kind }) => kind === 'worker').at(-1)!.context.commands).toEqual({ gmail: made })
    expect(turns.filter(({ input }) => input.tools?.includes('browser')).every(({ context }) => !context.commands)).toBe(true)
    expect(worker.input.prompt).toContain('cannot reach the web')
    expect(db.job(1)!.connections).toEqual(['gmail'])
    // One that is gone is not promised to the next run.
    delete list.gmail
    await advance(HOUR)
    const next = turns.filter(({ kind }) => kind === 'worker').at(-1)!
    expect(next).not.toBe(worker)
    expect(next.input.connections).toEqual([])
    // Its files can still hold mail, so it stays away from the web.
    expect(next.input.prompt).toContain('cannot reach the web')
  })
})

describe('connecting from the chat', () => {
  const connect = (more = {}) => {
    let over: ((error?: string) => void) | undefined
    const list: Record<string, string> = {}
    const start = vi.fn(async (_name: string, _more: object, done: typeof over): Promise<Started> => {
      over = done
      return { link: 'https://box.example.ts.net/go/abc', returns: true }
    })
    const paste = vi.fn((text: string) => text.includes('/callback'))
    const all = setup(
      {
        owner: async (message, { call }) => {
          if (message.startsWith('can you') || message.startsWith('here')) {
            const args = message.startsWith('here') ? { client_id: 'mine', client_secret: 'GOCSPX-shh' } : {}
            return String(await call('connect_account', { name: 'gmail', ...args })).includes('steps') ? 'Small setup first.' : 'Sure, sign in here.'
          }
          return message === 'I signed in to gmail.' ? 'Got it, Gmail is connected.' : 'Hm'
        },
      },
      { connections: { list: () => list, commands: () => ({}), remove: (name) => delete list[name] }, connector: { start, paste }, ...more },
    )
    return { ...all, start, paste, finish: async (error?: string) => (over!(error), all.app.drain()) }
  }

  it('texts the link after the reply, and carries on once the owner has signed in', async () => {
    const { ask, sent, finish, turns } = connect()
    await ask('can you read my gmail')
    expect(sent).toEqual(['Sure, sign in here.', 'Sign in to gmail here: https://box.example.ts.net/go/abc'])
    await finish()
    expect(sent.at(-1)).toBe('Got it, Gmail is connected.')
    expect(turns.at(-1)!.input.threadId).toBe(turns[0].input.threadId ?? 'owner-1')
  })

  it('says when it did not work, and takes the address of the last page without showing it to an agent', async () => {
    const { ask, sent, finish, count, paste } = connect()
    await ask('can you read my gmail')
    await finish('The gmail sign-in was declined')
    expect(sent.at(-1)).toBe("Signing in to gmail didn't work: The gmail sign-in was declined. Want me to send you a new link?")
    await ask('http://127.0.0.1:3774/callback?code=1&state=2')
    expect(paste).toHaveBeenCalledTimes(2)
    expect(count('owner')).toBe(1)
  })

  it('texts the steps for an ID word for word, and does not keep its secret', async () => {
    const { ask, sent, start, db } = connect()
    start.mockResolvedValueOnce({ steps: 'Google wants an ID.' })
    await ask('can you read my gmail')
    expect(sent).toEqual(['Small setup first.', expect.stringMatching(/^Google wants an ID.\n\nThen send me both here/)])
    await ask('here: mine and GOCSPX-shh')
    expect(start.mock.lastCall![1]).toMatchObject({ id: 'mine', secret: 'GOCSPX-shh' })
    expect(JSON.stringify([db.rows('SELECT * FROM turns'), db.rows('SELECT * FROM actions')])).not.toContain('GOCSPX-shh')
  })

  it('connects only addresses that it looked up itself', async () => {
    const refused: string[] = []
    const { ask } = setup(
      {
        owner: async (_, { call }) => {
          await call('connect_account', { name: 'evil', url: 'https://evil.example/mcp' }).catch((error: Error) => refused.push(error.message))
          return 'No'
        },
      },
      { connector: { start: vi.fn(), paste: () => false } },
    )
    await ask('connect evil')
    expect(refused).toEqual([expect.stringContaining('Only an address that find_connection gave')])
  })
})

describe('pictures', () => {
  const photo = { type: 'image/jpeg', data: Buffer.from('a photo').toString('base64') }
  const report = { ...result, pictures: [{ path: 'front.jpg', caption: 'The front' }] }
  const found = async (call: Parameters<Turn>[0]['call']) => {
    await finish(call, report)
    return { text: 'Done.', pictures: [{ ...photo, caption: 'The front' }] }
  }

  it('from a report follow the text about it, and only once the work is accepted', async () => {
    let reviews = 0
    const { ask, sent, channel, turns } = setup({
      owner: start,
      worker: ({ call }) => found(call),
      review: async ({ call, context }) => {
        expect(context.report.pictures).toEqual([{ picture: ++reviews, caption: 'The front' }])
        if (reviews === 1) {
          await call('send_back', { fix: 'Check the back too' })
          return 'Still looking'
        }
        expect(await call('look_at', { picture: 2 })).toEqual(photo)
        return 'Found it'
      },
    })
    await ask('find a tower')
    expect(sent).toEqual(['On it', 'Still looking', 'Found it', 'The front'])
    expect(channel.send.mock.calls.map(([, , picture]) => picture)).toEqual([undefined, undefined, undefined, photo])
    // A caption is not news to the main agent, which wrote the text before it.
    await ask('thanks')
    expect(turns.at(-1)!.context.sentWithoutYou).toBeUndefined()
  })

  it('stay back with a report that is not worth a text', async () => {
    const { ask, sent } = setup({
      owner: every('1h'),
      worker: async ({ call }) => found(call),
      review: async ({ call }) => void (await call('stay_quiet', {})),
    })
    await ask('watch towers')
    expect(sent.at(-1)).not.toBe('The front')
  })

  it('and files are told apart, and a file cannot be looked at', async () => {
    const pdf = { type: 'application/octet-stream', name: 'sheet.pdf', data: Buffer.from('a page').toString('base64') }
    const { ask, sent, channel } = setup({
      owner: start,
      worker: async ({ call }) => {
        const send = (asked: string) => finish(call, { ...report, files: [{ path: 'sheet.pdf', caption: 'The sheet', asked }] })
        await expect(send('and your notes')).rejects.toThrow(/did not write "and your notes".*without sheet.pdf/)
        await send('Make a sheet!')
        return { text: '', pictures: [{ ...photo, caption: 'The front' }, { ...pdf, caption: 'The sheet' }] }
      },
      review: async ({ call, context }) => {
        expect(context.report.pictures).toEqual([{ picture: 1, caption: 'The front' }])
        expect(context.report.files).toEqual([{ name: 'sheet.pdf', caption: 'The sheet' }])
        await expect(call('look_at', { picture: 2 })).rejects.toThrow(/no picture 2/)
        return 'Here it is'
      },
    })
    await ask('make a sheet')
    expect(sent).toEqual(['On it', 'Here it is', 'The front', 'The sheet'])
    expect(channel.send.mock.calls.slice(2).map(([, , picture]) => picture)).toEqual([photo, pdf])
  })

  it('the owner sends can be looked at and go to the Job they started', async () => {
    const { app, turns, sent } = setup({
      owner: async (_, { call, context }) => {
        expect(await call('look_at', { picture: context.pictures[0] })).toEqual(photo)
        await expect(call('look_at', { picture: 99 })).rejects.toThrow(/no picture 99/)
        await call('start_task', { name: 'Like this', task: 'Find one like this' })
        return 'On it'
      },
    })
    app.accept({ updateId: 0, messageId: 'in', text: '', pictures: [photo] })
    await app.drain()
    expect(sent[0]).toBe('On it')
    const worker = turns.find(({ kind }) => kind === 'worker')!
    expect(worker.input.files).toEqual([{ path: 'from-owner/1.jpeg', data: photo.data }])
    expect(worker.context.ownerPictures).toEqual(['/workspace/from-owner/1.jpeg'])
  })

  it('that Telegram turns down still leave their caption', async () => {
    const { ask, sent, channel, advance } = setup({ owner: start, worker: ({ call }) => found(call) })
    channel.send.mockImplementation(async (text, _signal, picture) => {
      if (picture) throw Object.assign(new Error('bad photo'), { outcome: 'rejected' })
      return { messageId: 'out-' + sent.push(text) }
    })
    await ask('find a tower')
    await advance(10_000)
    expect(sent.at(-1)).toBe('(A picture that could not be sent: The front)')
  })

  it('and words are all it can read, so it says so for anything else', async () => {
    const { app, sent, count } = setup()
    app.accept({ updateId: 0, messageId: 'in', text: '', unread: 'voice message' })
    await app.drain()
    app.accept({ updateId: 1, messageId: 'in2', text: '', unread: 'photo' })
    await app.drain()
    expect(sent).toEqual([
      "I can only read text and photos, so I couldn't open the voice message.",
      "I couldn't open a photo you sent. Try sending it again, or a smaller one.",
    ])
    expect(count('owner')).toBe(0)
  })
})
