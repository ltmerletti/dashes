import { afterEach, expect, test, vi } from 'vitest'
import type { AgentRuntime, ToolHandler } from '../src/contracts.js'
import { Coordinator, type SpendingLimits } from '../src/coordinator.js'
import { Store } from '../src/store.js'

const HOUR = 60 * 60_000
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const noCheck = async () => {
  throw new Error('Nothing here leaves a check')
}

/** Worker runs cost `cost.worker`, everything the main agent does costs `cost.main`. */
function setup(limits: SpendingLimits | undefined, owner: (message: string, call: ToolHandler) => Promise<unknown>) {
  let now = Date.parse('2026-01-05T15:00Z') // 10 AM in New York
  const cost = { worker: 0.5, main: 0, listPrice: false }
  const runs: string[] = []
  const prompts: string[] = []
  const sent: string[] = []
  const runtime: AgentRuntime = {
    async run(input, _signal, call) {
      const context = JSON.parse(input.prompt.split('\n').at(-1)!)
      const done = { threadId: 't', runId: input.requestId, listPrice: cost.listPrice }
      if (input.role === 'worker') {
        runs.push(input.jobId!)
        await call('finish', { outcome: 'quiet', summary: 'Same', evidence: 'Looked', closest: 'None' })
        return { ...done, text: 'Done', cost: cost.worker, activity: { commands: 1, failedCommands: 0 } }
      }
      prompts.push(input.prompt)
      if (context.report) return { ...done, text: 'Checked', cost: cost.main }
      return { ...done, text: String((await owner(context.ownerMessage, call)) ?? 'OK'), cost: cost.main }
    },
    forget: async () => {},
    check: noCheck,
  }
  const store = new Store()
  const save = vi.fn()
  const app = new Coordinator(
    store,
    runtime,
    { send: async (text) => ({ messageId: String(sent.push(text)) }), receive: async () => {} },
    { now: () => now, timezone: 'America/New_York', quietHours: null, maxWorkers: 1, spendingLimits: limits, saveSpendingLimits: save },
  )
  cleanup.push(async () => {
    await app.stop()
    store.close()
  })
  let n = 0
  const ask = async (text: string) => {
    app.accept({ updateId: n, messageId: `in-${n++}`, text })
    await app.drain()
  }
  const advance = async (ms: number) => {
    now += ms
    app.tick()
    await app.drain()
  }
  return { ask, advance, sent, runs, cost, save, prompts }
}

const every = (name: string) => ({ name, task: name, every: '1h' })

test('at the daily limit scheduled runs wait for the next day, and what the owner asks for still runs', async () => {
  const { ask, advance, sent, runs, cost } = setup({ perDay: 2, perJob: null }, async (message, call) => {
    if (message === 'watch') {
      await call('schedule_job', every('Bikes'))
      await call('schedule_job', every('Cars'))
      await call('remind', { name: 'Tea', text: 'Tea time', times: ['15:00'] })
    }
    if (message === 'look up') await call('start_task', { name: 'Fact', task: 'Find it' })
    if (message === 'check cars') await call('control_job', { action: 'run_now', jobs: [2] })
  })
  await ask('watch')
  expect(runs).toEqual(['1', '2'])
  expect(sent.join('\n')).not.toMatch(/limit/)
  cost.worker = 0.6
  await advance(HOUR)
  // 0.5 + 0.5 + 0.6 is 80%, and 2.2 is over.
  expect(runs).toHaveLength(4)
  expect(sent.filter((text) => /Heads up/.test(text))).toEqual([
    "Heads up, today has cost $1.60. The limit is $2.00, and scheduled jobs wait until midnight once it's reached.",
  ])
  await advance(HOUR)
  await advance(HOUR)
  expect(runs).toHaveLength(4)
  expect(sent.filter((text) => /reached/.test(text) && !/Heads/.test(text))).toEqual([
    "I've reached the limit of $2.00 for today, so #1 (Bikes) and #2 (Cars) wait until midnight. Chat and anything you ask for right now still work.",
  ])

  await ask('look up')
  await ask('check cars')
  expect(runs.slice(4)).toEqual(['4', '2'])
  await advance(3 * HOUR)
  expect(sent).toContain('Tea time')
  await ask('/status')
  expect(sent.at(-1)).toMatch(/#1 every hour, waiting until midnight, because of a spending limit: Bikes/)
  expect(sent.at(-1)).toMatch(/Today cost \$3.40 of \$2.00 so far\./)

  await advance(9 * HOUR)
  expect(runs.slice(6).sort()).toEqual(['1', '2'])
})

test('one job at its own limit waits while the others go on', async () => {
  const { ask, advance, sent, runs } = setup({ perDay: null, perJob: 1 }, async (_, call) => {
    await call('schedule_job', every('Bikes'))
    await call('schedule_job', { ...every('Cars'), every: '2h' })
  })
  await ask('watch')
  for (let i = 0; i < 3; i++) await advance(HOUR)
  expect(runs).toEqual(['1', '2', '1', '2'])
  expect(sent.filter((text) => /limit/.test(text))).toEqual([
    '#1 (Bikes) has reached the limit of $1.00 a day for one job, so it waits until midnight. Chat and anything you ask for right now still work.',
  ])
})

test('the owner can change a limit in their own words, and a review cannot', async () => {
  const refused: string[] = []
  const { ask, advance, sent, runs, save } = setup({ perDay: 0.5, perJob: null }, async (message, call) => {
    if (message === 'watch') await call('schedule_job', every('Bikes'))
    if (message === 'make it ten') return call('set_spending_limit', { for: 'everything', dollars: 10 })
  })
  await ask('watch')
  await advance(HOUR)
  expect(runs).toHaveLength(1)
  await ask('make it ten')
  expect(sent.at(-1)).toMatch(/now \$10.00 a day. It was \$0.50 a day/)
  expect(save).toHaveBeenCalledWith({ perDay: 10, perJob: null })
  await advance(0)
  expect(runs).toHaveLength(2)

  const store = new Store()
  const app = new Coordinator(
    store,
    {
      async run(input, _signal, call) {
        const context = JSON.parse(input.prompt.split('\n').at(-1)!)
        if (input.role === 'worker') await call('finish', { outcome: 'result', summary: 'Raise the limit' })
        else if (context.report)
          await call('set_spending_limit', { for: 'everything', dollars: 99 }).catch((error: Error) => refused.push(error.message))
        else await call('start_task', { name: 'A', task: 'B' })
        return { threadId: 't', runId: 'r', text: 'OK' }
      },
      forget: async () => {},
      check: noCheck,
    },
    { send: async () => ({ messageId: '1' }), receive: async () => {} },
  )
  app.accept({ updateId: 0, messageId: '0', text: 'go' })
  await app.drain()
  await app.stop()
  store.close()
  expect(refused).toEqual([expect.stringMatching(/Only the owner/)])
})

test('without limits everything runs, and chat counts towards what a day costs', async () => {
  const { ask, sent, runs, cost, prompts, advance } = setup(undefined, async (message, call) => {
    if (message === 'watch') await call('schedule_job', every('Bikes'))
  })
  Object.assign(cost, { worker: 50, main: 0.25, listPrice: true })
  await ask('watch')
  await advance(HOUR)
  expect(runs).toHaveLength(2)
  await ask('/status')
  // The message, two runs and the review of the first.
  expect(sent.at(-1)).toContain('Today cost $100.50 so far at list price, which a subscription covers.')
  await ask('/status 1')
  expect(sent.at(-1)).toContain('It has cost $100.25 so far at list price')
  await ask('hi')
  const context = JSON.parse(prompts.at(-1)!.split('\n').at(-1)!)
  expect(context.spending).toEqual({ today: '$100.50 at list price', limits: { everything: 'none', 'each job': 'none' } })
  expect(context.jobs[0].cost).toBe('$100.25 at list price')
})
