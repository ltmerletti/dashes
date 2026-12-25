import { execFile } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentRuntime, CheckResult, TurnInput } from '../src/contracts.js'
import { Coordinator, type CoordinatorOptions } from '../src/coordinator.js'
import { Store } from '../src/store.js'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const quiet = { outcome: 'quiet', summary: 'Nothing new', evidence: 'Read the list', closest: 'Any new row. None', check_missed: [] }
const news = { outcome: 'result', summary: 'Row 12 is new', evidence: 'Read it', check_missed: [] }
const check = { command: 'python3 check.py', rule: 'Prints rows that are not in seen.json' }
const nothing = { exitCode: 0, stdout: '', stderr: '' }
const prints = (stdout: string) => ({ ...nothing, stdout })
const down = { exitCode: 1, stdout: '', stderr: 'the list came back empty' }

type Context = Record<string, any>
type Call = (name: string, args: unknown) => Promise<string>
interface Turn {
  call: Call
  context: Context
  signal: AbortSignal
}
type Ran = Omit<CheckResult, 'settle'> & { settle?: (accepted: boolean) => Promise<void> }
interface Parts {
  owner?: (message: string, call: Call) => Promise<unknown>
  /** Returns the report. */
  worker?: (turn: Turn) => unknown
  review?: (turn: Turn) => Promise<string | void> | string | void
  check?: (command: string, signal: AbortSignal, job: string) => Ran | Promise<Ran>
}

const watch =
  (args: Context = {}) =>
  (_: string, call: Call) =>
    call('schedule_job', { name: 'Rows', task: 'Say when a row is added', every: '5m', ...args })

function setup(parts: Parts, options: CoordinatorOptions & { db?: Store; now?: () => number } = {}) {
  let now = options.now?.() ?? Date.parse('2026-01-05T15:00Z') // Monday, 10 AM in New York
  const db = options.db ?? new Store()
  const turns: Array<{ kind: string; context: Context; prompt: string }> = []
  const sent: string[] = []
  const settled: boolean[] = []
  const checks = vi.fn<NonNullable<Parts['check']>>(parts.check ?? (() => nothing))
  const runtime: AgentRuntime = {
    forget: async () => {},
    async run(input: TurnInput, signal, onTool) {
      const context: Context = JSON.parse(input.prompt.split('\n').at(-1)!)
      const kind = input.role === 'worker' ? 'worker' : context.report ? 'review' : 'owner'
      turns.push({ kind, context, prompt: input.prompt })
      const call = onTool as Call
      const turn = { call, context, signal }
      let text: string | void = 'OK'
      if (kind === 'worker') await call('finish', await (parts.worker ?? (() => ({ ...quiet, check })))(turn))
      else if (kind === 'owner') await (parts.owner ?? watch())(context.ownerMessage, call)
      else text = parts.review ? await parts.review(turn) : `Found: ${context.report.summary}`
      return {
        threadId: kind,
        runId: input.requestId,
        text: text ?? '',
        ...(kind === 'worker' && { activity: { commands: 1, failedCommands: 0 } }),
      }
    },
    async check({ jobId, command }, signal) {
      const result = await checks(command, signal, jobId)
      return {
        ...result,
        async settle(accepted) {
          settled.push(accepted)
          await result.settle?.(accepted)
        },
      }
    },
  }
  const channel = {
    send: async (text: string) => ({ messageId: `out-${sent.push(text)}` }),
    receive: async () => {},
  }
  const app = new Coordinator(db, runtime, channel, {
    timezone: 'America/New_York',
    quietHours: null,
    retryDelaysMs: [MINUTE, 10 * MINUTE],
    checkTrialRuns: 0,
    ...options,
    now: () => now,
  })
  cleanup.push(async () => {
    await app.stop().catch(() => undefined)
    if (!options.db) db.close()
  })
  const say = (text: string) => {
    const n = app.offset()
    app.accept({ updateId: n, messageId: `in-${n}`, text })
  }
  const ask = async (text: string) => {
    say(text)
    await app.drain()
  }
  const pass = (ms: number) => {
    now += ms
    app.tick()
  }
  const advance = async (ms: number) => {
    pass(ms)
    await app.drain()
  }
  const runs = () => turns.filter(({ kind }) => kind === 'worker')
  return { db, app, say, ask, pass, advance, turns, runs, sent, checks, settled, time: () => now }
}
type Setup = ReturnType<typeof setup>
const saved = ({ db }: Setup) => db.one<Context>('SELECT * FROM checks')
/** Leaves a check on the first run and none after that, like an agent with nothing to change. */
const once = (then: unknown = quiet) => {
  let first = true
  return () => (first ? ((first = false), { ...quiet, check }) : then)
}

describe('a new check', () => {
  it('takes over only after three full runs that say it missed nothing', async () => {
    const s = setup({ worker: once() }, { checkTrialRuns: undefined })
    await s.ask('watch')
    for (let i = 0; i < 3; i++) await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(4)
    expect(s.runs()[1]!.prompt).toContain('check_missed')
    expect(s.checks).not.toHaveBeenCalled()
    for (let i = 0; i < 3; i++) await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(4)
    expect(s.checks).toHaveBeenCalledTimes(3)
  })

  it('does not start over when the worker gives the same one again', async () => {
    const s = setup({ worker: () => ({ ...quiet, check }) }, { checkTrialRuns: 1 })
    await s.ask('watch')
    await s.advance(5 * MINUTE)
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(2)
    expect(s.checks).toHaveBeenCalledTimes(1)
  })

  it('has to be put right or dropped once it missed something', async () => {
    const refused: string[] = []
    const better = { ...check, command: 'python3 check2.py' }
    let run = 0
    const s = setup(
      {
        async worker({ call }) {
          if (++run !== 3) return run === 1 ? { ...quiet, check } : quiet
          const attempt = (report: Context) => call('finish', report).catch((error: Error) => refused.push(error.message))
          await attempt({ ...news, check_missed: undefined })
          await attempt({ ...news, check_missed: ['Row 12 was on the second page'] })
          await attempt({ ...news, check_missed: ['Row 12 was on the second page'], check })
          return { ...news, check_missed: ['Row 12 was on the second page'], check: better }
        },
      },
      { checkTrialRuns: 2 },
    )
    await s.ask('watch')
    await s.advance(5 * MINUTE)
    await s.advance(5 * MINUTE)
    expect(refused).toHaveLength(3)
    expect(refused[0]).toContain('say in check_missed')
    expect(refused[1]).toContain('cannot stay as it is')
    expect(saved(s)).toMatchObject({ command: better.command, trial: 2 })
    await s.advance(5 * MINUTE)
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(5)
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(5)
    expect(s.checks.mock.calls).toEqual([[better.command, expect.anything(), '1']])
  })
})

describe('a quick check', () => {
  it('goes on at a spending limit, and what it finds waits for the next day', async () => {
    let output = nothing
    const s = setup({ worker: once(news), check: () => output }, { spendingLimits: { perDay: 1, perJob: null } })
    await s.ask('watch')
    s.db.exec("UPDATE turns SET cost=2 WHERE kind='worker'")
    await s.advance(5 * MINUTE)
    await s.advance(5 * MINUTE)
    expect(s.checks).toHaveBeenCalledTimes(2)
    expect(s.sent.join()).not.toContain('limit')

    output = prints('Row 12')
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(1)
    expect(s.sent.at(-1)).toContain('until midnight')
    output = nothing
    await s.advance(14 * HOUR)
    expect(s.runs()).toHaveLength(2)
    expect(s.runs()[1]!.context.found).toBe('Row 12')
  })

  it('takes the place of the agent until it prints something', async () => {
    let output = nothing
    const s = setup({
      owner: async (message, call) => message === 'watch' && watch()(message, call),
      worker: once(news),
      check: () => output,
    })
    await s.ask('watch')
    expect(s.runs()).toHaveLength(1)
    expect(s.checks).not.toHaveBeenCalled()

    for (let i = 0; i < 3; i++) await s.advance(5 * MINUTE)
    expect(s.checks.mock.calls.map(([command]) => command)).toEqual(Array(3).fill(check.command))
    expect(s.settled).toEqual([true, true, true])
    expect(s.runs()).toHaveLength(1)
    // Nothing is kept for each of them but a count.
    expect(s.db.one('SELECT count(*) AS n FROM turns')).toEqual({ n: 3 })
    await s.ask('/status')
    expect(s.sent.at(-1)).toBe(
      '#1 every 5 minutes, runs next today at 10:20 AM, checked 3 times without an agent since 10:00 AM, last at 10:15 AM: Rows',
    )
    await s.ask('how is it going?')
    expect(s.turns.at(-1)!.context.jobs[0].check).toBe('checked 3 times without an agent since 10:00 AM, last at 10:15 AM')

    output = prints('row 12: hello\n')
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(2)
    expect(s.runs()[1].context).toMatchObject({ found: 'row 12: hello', check: { ...check, every: 'every 5 minutes' } })
    expect(s.sent.at(-1)).toBe('Found: Row 12 is new')
    expect(s.turns.at(-1)!.context.found).toBe('row 12: hello')

    // It is dealt with, so the check carries on.
    output = nothing
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(2)
    expect(s.checks).toHaveBeenCalledTimes(5)
  })

  it('keeps what it found until an agent run has dealt with it', async () => {
    let broken = true
    let output = nothing
    const first = once(news)
    const s = setup({
      worker: ({ context }) => {
        if (context.found && broken) throw { code: 'run_failed' }
        return first()
      },
      check: () => output,
    })
    await s.ask('watch')
    output = prints('row 12')
    await s.advance(5 * MINUTE)
    await s.advance(MINUTE)
    await s.advance(10 * MINUTE)
    expect(s.runs()).toHaveLength(4)
    // Out of retries, it stays with agents on the schedule, and no check runs meanwhile.
    broken = false
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(5)
    expect(s.runs().slice(1).every(({ context }) => context.found === 'row 12')).toBe(true)
    expect(s.checks).toHaveBeenCalledTimes(1)
    output = nothing
    await s.advance(5 * MINUTE)
    expect(s.checks).toHaveBeenCalledTimes(2)
    expect(s.runs()).toHaveLength(5)
  })

  it('leaves what it found alone while a question is answered or the work is blocked', async () => {
    const reports: unknown[] = [{ ...quiet, check }, { ...news, outcome: 'blocked' }, news, news]
    let output = nothing
    const s = setup({
      owner: (message, call) =>
        message === 'watch' ? watch()(message, call) : call('follow_up', { job: 1, request: 'how many rows?' }),
      worker: () => reports.shift(),
      check: () => output,
    })
    await s.ask('watch')
    output = prints('row 12')
    await s.advance(5 * MINUTE)
    expect(s.db.job(1)!.found).toBe('row 12')
    await s.ask('how many?')
    expect(s.runs()[2].context).toMatchObject({ task: 'how many rows?', earlierTask: 'Say when a row is added' })
    expect(s.runs()[2].context).not.toHaveProperty('found')
    expect(s.runs()[3].context).toMatchObject({ found: 'row 12' })
    expect(s.db.job(1)!.found).toBeNull()
  })

  it('caps what the agent is shown and says so', async () => {
    let output = nothing
    const s = setup({ worker: once(news), check: () => output })
    await s.ask('watch')
    output = prints('x'.repeat(30_000))
    await s.advance(5 * MINUTE)
    expect(s.runs()[1].context.found.length).toBeLessThan(9000)
    expect(s.runs()[1].context.found).toContain('It was 30000 characters in all')
  })

  it('brings in an agent after three failures, and agents do the work until it is repaired', async () => {
    let output: Ran = down
    const reports: unknown[] = [{ ...quiet, check }, quiet, { ...quiet, check: { ...check, command: 'python3 new.py' } }]
    const s = setup({ worker: () => reports.shift(), check: () => output })
    await s.ask('watch')
    await s.advance(5 * MINUTE)
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(1)
    expect(s.settled).toEqual([false, false])
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(2)
    expect(s.runs()[1].context.check.error).toBe('Exit code 1. the list came back empty')
    // That run did not repair it.
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(3)
    expect(s.checks).toHaveBeenCalledTimes(3)
    output = nothing
    await s.advance(5 * MINUTE)
    expect(s.checks.mock.calls.at(-1)![0]).toBe('python3 new.py')
    expect(saved(s)).toMatchObject({ failures: 0, runs: 1, error: null })
    expect(s.runs()).toHaveLength(3)
  })

  it('counts a sandbox that does not start and files that are not saved as failures', async () => {
    const results: Array<() => Ran> = [
      () => {
        throw new Error('Docker is not running')
      },
      () => ({ ...prints('row 12'), settle: () => Promise.reject(new Error('disk full')) }),
      () => prints('row 12\nrow 13'),
    ]
    const s = setup({ worker: once(news), check: () => results.shift()!() })
    await s.ask('watch')
    await s.advance(5 * MINUTE)
    expect(saved(s)).toMatchObject({ failures: 1, error: 'It could not run: Docker is not running' })
    await s.advance(5 * MINUTE)
    expect(saved(s)).toMatchObject({ failures: 2, error: 'It could not run: disk full' })
    expect(s.runs()).toHaveLength(1)
    // It had not noted row 12, so it prints it again. The agent gets it once.
    await s.advance(5 * MINUTE)
    expect(s.runs()[1].context.found).toBe('row 12\nrow 13')
  })

  it('tries a failed check of a slow Job again within minutes', async () => {
    const s = setup({ owner: watch({ every: '12h' }), worker: once(), check: () => down })
    await s.ask('watch')
    await s.advance(12 * HOUR)
    await s.advance(5 * MINUTE)
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(2)
  })

  it('still gets a full agent run once a day, which is reviewed with its rule', async () => {
    const s = setup({
      worker: once(),
      review: async ({ call, context }) => {
        if (!context.lastTold) return 'First check is done'
        await call('stay_quiet', {})
      },
    })
    await s.ask('watch')
    for (let i = 0; i < (3 * 24 * HOUR) / (5 * MINUTE); i++) await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(4)
    expect(s.checks.mock.calls.length).toBeGreaterThan(850)
    const looks = s.turns.filter(({ kind }) => kind === 'review')
    expect(looks).toHaveLength(4)
    expect(looks[3].context).toMatchObject({ quietRuns: 0, check })
    expect(s.sent).toEqual(['OK', 'First check is done'])
  })

  it('does the full run although the check keeps finding things', async () => {
    let n = 0
    const s = setup({ worker: once(), check: () => prints(`row ${++n}`) })
    await s.ask('watch')
    for (let i = 0; i < 25; i++) await s.advance(HOUR)
    expect(s.runs().slice(1).filter(({ context }) => !context.found)).toHaveLength(1)
  })

  it('that a Job of once a day leaves changes nothing about its daily run', async () => {
    const s = setup({ owner: watch({ every: undefined, times: ['08:30'] }), worker: once() })
    await s.ask('watch')
    await s.advance(22.5 * HOUR)
    await s.advance(24 * HOUR)
    expect(s.runs()).toHaveLength(2)
  })

  it('shows the review the command and rule, and the finding again if the work is sent back', async () => {
    const reports: unknown[] = [{ ...quiet, check }, news, news]
    let output = nothing
    let back = false
    const s = setup({
      worker: () => reports.shift(),
      review: async ({ call, context }) => {
        if (context.found && !back) {
          back = true
          return void (await call('send_back', { fix: 'Say what row 12 is' }))
        }
        return 'Fine'
      },
      check: () => output,
    })
    await s.ask('watch')
    const review = s.turns.find(({ kind }) => kind === 'review')!
    expect(review.context.check).toEqual({ ...check, every: 'every 5 minutes' })
    expect(review.prompt).toContain('Hold the rule against ownerSaid')
    output = prints('row 12')
    await s.advance(5 * MINUTE)
    expect(s.runs()).toHaveLength(3)
    expect(s.runs()[2].context).toMatchObject({ fix: 'Say what row 12 is', found: 'row 12' })
  })

  it('reviews a changed check even after a quiet run, but not the same one again', async () => {
    const other = { ...check, rule: 'Prints rows over 100' }
    const reports: unknown[] = [{ ...quiet, check }, { ...quiet, check }, { ...quiet, check: other }]
    const s = setup({ worker: () => reports.shift(), check: () => prints('row 12') })
    const reviews = () => s.turns.filter(({ kind }) => kind === 'review')
    await s.ask('watch')
    await s.advance(5 * MINUTE)
    expect(reviews()).toHaveLength(1)
    await s.advance(5 * MINUTE)
    expect(reviews()).toHaveLength(2)
    expect(reviews()[1].context.check).toMatchObject(other)
  })

  it('can be dropped, and is refused where it makes no sense', async () => {
    const refusals: string[] = []
    const s = setup({
      owner: (message, call) =>
        message === 'watch' ? watch()(message, call) : call('start_task', { name: 'Once', task: 'Count the rows' }),
      worker: async ({ call, context }) => {
        const refused = (report: unknown) =>
          call('finish', report).then(String, (error: Error) => refusals.push(error.message))
        if (!context.repeats) await refused({ ...news, check })
        else if (!context.check) {
          await refused({ ...quiet, check: { ...check, every: '30s' } })
          return { ...quiet, check }
        } else {
          await refused({ ...quiet, check, drop_check: true })
          return { ...quiet, drop_check: true }
        }
        return news
      },
      check: () => prints('row 12'),
    })
    await s.ask('watch')
    await s.advance(5 * MINUTE)
    expect(saved(s)).toBeUndefined()
    await s.advance(5 * MINUTE)
    expect(s.checks).toHaveBeenCalledTimes(1)
    expect(s.runs()).toHaveLength(3)
    await s.ask('count')
    expect(refusals.map((text) => text.replace(/[^]*✖ /, '').slice(0, 30))).toEqual([
      'A check can run every minute a',
      'Give either check or drop_chec',
      'A check can run every minute a',
      'This task does not repeat, so ',
    ])
  })
})

describe('faster than an agent can run', () => {
  it('takes the owner at their word, with agents every 5 minutes until there is a check', async () => {
    const receipts: string[] = []
    const reports: unknown[] = [quiet, { ...quiet, check }]
    const s = setup({
      owner: async (message, call) => {
        if (message === 'watch') receipts.push(await watch({ every: '1m' })(message, call))
        if (message === 'slower') receipts.push(await call('change_job', { job: 1, every: '10m' }))
      },
      worker: () => reports.shift(),
    })
    await s.ask('watch')
    expect(s.db.job(1)).toMatchObject({ schedule: { every: 300 }, check_every: 60 })
    expect(receipts[0]).toContain('#1 is on, every minute with a quick check if one can do it, and every 5 minutes until that is ready.')
    expect(s.runs()[0].context).toMatchObject({ repeats: 'every 5 minutes', checkEvery: 'every minute' })
    await s.advance(MINUTE)
    expect(s.runs()).toHaveLength(1)
    await s.advance(4 * MINUTE)
    expect(s.runs()).toHaveLength(2)

    for (let i = 0; i < 5; i++) await s.advance(MINUTE)
    expect(s.checks).toHaveBeenCalledTimes(5)
    await s.ask('/status')
    expect(s.sent.at(-1)).toContain('#1 every minute, runs next today at 10:11 AM, checked 5 times')

    await s.ask('slower')
    expect(saved(s)).toMatchObject({ every: null })
    await s.advance(5 * MINUTE)
    expect(s.checks).toHaveBeenCalledTimes(5)
    await s.advance(5 * MINUTE)
    expect(s.checks).toHaveBeenCalledTimes(6)
  })

  it('lets the worker pick a faster pace, and ignores a slower one', async () => {
    const paces = ['1m', '2h']
    const s = setup({
      owner: watch({ every: '1h' }),
      worker: () => ({ ...quiet, check: { ...check, every: paces.shift() } }),
      check: () => prints('row 12'),
    })
    await s.ask('watch')
    expect(saved(s)).toMatchObject({ every: 60 })
    await s.advance(MINUTE)
    expect(saved(s)).toMatchObject({ every: null })
  })

  it('does not go for reminders or for less than a minute', async () => {
    const refusals: string[] = []
    const s = setup({
      owner: async (message, call) => {
        for (const [name, args] of [
          ['remind', { name: 'Tea', text: 'Tea', every: '1m' }],
          ['schedule_job', { name: 'Rows', task: 'Rows', every: '30s' }],
        ] as const)
          refusals.push(await call(name, args).then(String, (error: Error) => error.message))
      },
    })
    await s.ask('go')
    expect(refusals).toEqual([
      'That is too often. The shortest is every 5 minutes.',
      'That is too often. The shortest is every minute.',
    ])
  })
})

describe('checks and everything else', () => {
  /** Checks that wait until they are let go or stopped. */
  function held() {
    const open: Array<(result: Ran) => void> = []
    const run = (_: string, signal: AbortSignal) =>
      new Promise<Ran>((resolve, reject) => {
        open.push(resolve)
        signal.addEventListener('abort', () => reject(new Error('stopped')))
      })
    return { open, run }
  }

  it('run two at a time, never twice for one Job, and take no place from agents', async () => {
    const { open, run } = held()
    const s = setup(
      {
        owner: (message, call) =>
          message === 'watch' ? watch()(message, call) : call('start_task', { name: 'Once', task: 'Count' }),
        worker: ({ context }) => (context.repeats ? { ...quiet, check } : news),
        check: run,
      },
      { maxWorkers: 1 },
    )
    for (let i = 0; i < 3; i++) await s.ask('watch')
    s.pass(5 * MINUTE)
    s.app.tick()
    s.pass(5 * MINUTE)
    expect(s.checks.mock.calls.map(([, , job]) => job)).toEqual(['1', '2'])
    s.say('count')
    await vi.waitFor(() => expect(s.sent.at(-1)).toBe('Found: Row 12 is new'))
    open[0](nothing)
    await vi.waitFor(() => expect(s.checks).toHaveBeenCalledTimes(3))
    expect(s.checks.mock.calls[2][2]).toBe('3')
    open[1](nothing)
    open[2](nothing)
    await s.app.drain()
    expect(s.runs()).toHaveLength(4)
  })

  it('make way for a run the owner asks for, which starts once the check is out of the files', async () => {
    const { run } = held()
    const s = setup({
      owner: (message, call) =>
        message === 'watch' ? watch()(message, call) : call('control_job', { jobs: [1], action: 'run_now' }),
      worker: once(news),
      check: run,
    })
    await s.ask('watch')
    s.pass(5 * MINUTE)
    expect(s.checks).toHaveBeenCalledTimes(1)
    await s.ask('check now')
    expect(s.runs()).toHaveLength(2)
    expect(saved(s)).toMatchObject({ failures: 0, runs: 0 })
  })

  it('stop when the Job is paused or stopped, and carry on when it is resumed', async () => {
    const { open, run } = held()
    const s = setup({ worker: once(), check: run })
    await s.ask('watch')
    s.pass(5 * MINUTE)
    await s.ask('/pause 1')
    expect(saved(s)).toMatchObject({ runs: 0, failures: 0 })
    await s.advance(HOUR)
    expect(s.checks).toHaveBeenCalledTimes(1)
    s.say('/resume 1')
    await vi.waitFor(() => expect(s.checks).toHaveBeenCalledTimes(2))
    open[1](nothing)
    await s.app.drain()
    expect(saved(s)).toMatchObject({ runs: 1 })
    await s.ask('/stop 1')
    expect(saved(s)).toBeUndefined()
    expect(s.runs()).toHaveLength(1)
  })

  it('are dropped when the Job becomes about something else, but not when it is renamed', async () => {
    const { run } = held()
    const s = setup({
      owner: (message, call) =>
        message === 'watch'
          ? watch()(message, call)
          : call('change_job', { job: 1, ...(message === 'rename' ? { name: 'Lines' } : { task: 'Watch columns' }) }),
      worker: once(),
      check: run,
    })
    await s.ask('watch')
    await s.ask('rename')
    expect(saved(s)).toMatchObject(check)
    s.pass(5 * MINUTE)
    await s.ask('columns')
    expect(saved(s)).toBeUndefined()
    await s.advance(5 * MINUTE)
    expect(s.runs()[1].context.task).toBe('Watch columns')
    expect(s.runs()[1].context).not.toHaveProperty('check')
  })

  it.each([
    ['were not saved', prints('row 12')],
    ['were saved', nothing],
  ])('report a finding once after a crash, if the files %s', async (_name, again) => {
    const db = new Store()
    cleanup.push(() => db.close())
    const saving = Promise.withResolvers<void>()
    const first = setup({ worker: once(), check: () => ({ ...prints('row 12'), settle: () => saving.promise }) }, { db })
    cleanup.push(() => saving.resolve())
    await first.ask('watch')
    first.pass(5 * MINUTE)
    // Dashes dies while the files are being saved, so nobody knows if they were.
    await vi.waitFor(() => expect(db.job(1)!.found).toBe('row 12'))
    const next = setup({ worker: () => news, check: () => again }, { db, now: first.time })
    await next.advance(0)
    expect(next.checks).toHaveBeenCalledTimes(1)
    expect(next.runs().map(({ context }) => context.found)).toEqual(['row 12'])
    await next.advance(MINUTE)
    expect(next.runs()).toHaveLength(1)
  })

  it('run again after a restart that cut one off, without counting it twice', async () => {
    const db = new Store()
    cleanup.push(() => db.close())
    const { run } = held()
    const first = setup({ worker: once(), check: run }, { db })
    await first.ask('watch')
    first.pass(5 * MINUTE)
    await first.app.stop()
    expect(saved(first)).toMatchObject({ runs: 0, failures: 0 })
    const next = setup({}, { db, now: first.time })
    await next.advance(0)
    expect(saved(next)).toMatchObject({ runs: 1, failures: 0 })
    expect(next.runs()).toHaveLength(0)
  })
})

/** The Job the owner wants most, with a real script, real files and a list that is served from here. */
it('tells the owner when a new model joins a list, and never takes an outage for news', async () => {
  let answer: { status?: number; body: string } = { body: '' }
  const list = (...ids: string[]) => ({ body: JSON.stringify({ data: ids.map((id) => ({ id })) }) })
  const server = createServer((_, response) => response.writeHead(answer.status ?? 200).end(answer.body))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => server.close())
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/models`

  let files = mkdtempSync(join(tmpdir(), 'dashes-models-'))
  cleanup.push(() => rmSync(files, { recursive: true, force: true }))
  const script = `
    import { readFileSync, writeFileSync } from 'node:fs'
    const seen = JSON.parse(readFileSync('seen.json', 'utf8'))
    const response = await fetch('${url}')
    if (!response.ok) throw new Error('the list answered ' + response.status)
    const ids = (await response.json()).data.map(({ id }) => id)
    if (ids.length < seen.length / 2) throw new Error('only ' + ids.length + ' of ' + seen.length + ' models')
    const added = ids.filter((id) => !seen.includes(id))
    if (added.length) writeFileSync('seen.json', JSON.stringify([...seen, ...added]))
    for (const id of added) console.log('New model: ' + id)`

  const s = setup({
    owner: watch({ name: 'New models', task: 'Say when a model is added to the plan' }),
    async worker({ context }) {
      if (context.found) return { outcome: 'result', summary: `${context.found}. It is a coding model`, evidence: 'Read its page' }
      if (context.check) return quiet
      const ids = JSON.parse(answer.body).data.map(({ id }: { id: string }) => id)
      writeFileSync(join(files, 'seen.json'), JSON.stringify(ids))
      writeFileSync(join(files, 'check.mjs'), script)
      return {
        ...quiet,
        summary: `Watching ${ids.length} models`,
        check: { command: `'${process.execPath}' check.mjs`, rule: 'Prints any model that is not in seen.json' },
      }
    },
    /** Like a container: it works on a copy, which replaces the files only when they are saved. */
    async check(command, signal) {
      const copy = mkdtempSync(join(dirname(files), 'dashes-models-'))
      cpSync(files, copy, { recursive: true })
      const ran = await new Promise<Ran>((resolve) =>
        execFile('/bin/sh', ['-c', command], { cwd: copy, signal }, (error, stdout, stderr) =>
          resolve({ exitCode: error ? Number(error.code) || 1 : 0, stdout, stderr }),
        ),
      )
      return {
        ...ran,
        async settle(accepted) {
          rmSync(accepted ? files : copy, { recursive: true, force: true })
          if (accepted) files = copy
        },
      }
    },
  })
  const seen = () => JSON.parse(readFileSync(join(files, 'seen.json'), 'utf8'))

  answer = list('ant-1', 'bee-2', 'cat-3')
  await s.ask('let me know whenever they add a new model to their plan')
  expect(s.sent).toEqual(['OK', 'Found: Watching 3 models'])
  for (let i = 0; i < 3; i++) await s.advance(5 * MINUTE)
  expect(s.checks).toHaveBeenCalledTimes(3)
  expect(s.runs()).toHaveLength(1)

  // Down, then empty. Neither is silence or news, and what is saved stays.
  answer = { status: 503, body: 'busy' }
  await s.advance(5 * MINUTE)
  expect(saved(s)!.error).toContain('the list answered 503')
  answer = list()
  await s.advance(5 * MINUTE)
  expect(saved(s)).toMatchObject({ failures: 2, error: expect.stringContaining('only 0 of 3 models') })
  expect(seen()).toEqual(['ant-1', 'bee-2', 'cat-3'])

  answer = list('ant-1', 'bee-2', 'cat-3', 'dog-4')
  await s.advance(5 * MINUTE)
  expect(s.runs()).toHaveLength(2)
  expect(s.runs()[1].context.found).toBe('New model: dog-4')
  expect(s.sent.at(-1)).toBe('Found: New model: dog-4. It is a coding model')

  // Once is enough. A list cut off in the middle does not parse.
  await s.advance(5 * MINUTE)
  expect(s.sent).toHaveLength(3)
  answer = { body: list('ant-1', 'bee-2', 'cat-3', 'dog-4').body.slice(0, 30) }
  for (let i = 0; i < 3; i++) await s.advance(5 * MINUTE)
  expect(seen()).toHaveLength(4)
  expect(s.runs()).toHaveLength(3)
  expect(s.runs()[2].context.check.error).toContain('JSON')
  expect(s.runs()[2].context).not.toHaveProperty('found')
  expect(s.sent).toHaveLength(3)
})
