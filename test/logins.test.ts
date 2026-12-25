import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRuntime, Channel, TurnInput } from '../src/contracts.js'
import { Coordinator } from '../src/coordinator.js'
import { Logins, siteName } from '../src/logins.js'
import { Store } from '../src/store.js'

const noCheck = async () => {
  throw new Error('Nothing here leaves a check')
}
const HOUR = 60 * 60_000
const PASSWORD = 'tr0ub4dor "&" 3'
let home: string
let now: number
let logins: Logins
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dashes-logins-'))
  now = Date.parse('2026-01-05T15:00Z')
  logins = new Logins(home, () => now)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('saved logins', () => {
  const ask = (what: object, grant = { sites: ['example.com'], askedAt: 0 }, job = '1') =>
    JSON.parse(logins.answer(job, grant, JSON.stringify(what)))

  it('takes a site however it is written, and refuses what is not one site', () => {
    for (const name of ['example.com', 'https://www.Example.com/login?x=1', ' example.com. '])
      expect(siteName(name)).toBe('example.com')
    expect(siteName('mail.example.com')).toBe('mail.example.com')
    for (const name of ['com', 'co.uk', '127.0.0.1', '[::1]', 'a b.com', '', 'localhost', 'x@example.com'])
      expect(siteName(name), name).toBeUndefined()
  })

  it('keeps them in a private file and lists only the sites', () => {
    logins.save('example.com', 'bob', PASSWORD)
    logins.save('another.com', 'bob', 'x')
    expect(statSync(join(home, 'logins.json')).mode & 0o777).toBe(0o600)
    expect(new Logins(home).sites()).toEqual(['another.com', 'example.com'])
    expect(logins.remove('another.com')).toBe(true)
    expect(logins.remove('another.com')).toBe(false)
    expect(logins.sites()).toEqual(['example.com'])
  })

  it('gives one out only for a site the Job has, and once an hour unless the owner asks again', () => {
    logins.save('example.com', 'bob', PASSWORD)
    expect(ask({ ask: 'example.com' }, { sites: [], askedAt: 0 }).refused).toContain('not been given')
    expect(ask({ ask: 'com' }).refused).toContain('not been given')
    // Looking first does not count as signing in.
    expect(ask({ check: 'example.com' })).toEqual({ code: false })
    expect(ask({ ask: 'example.com' })).toEqual({ username: 'bob', password: PASSWORD })
    now += HOUR / 2
    expect(ask({ ask: 'example.com' }).refused).toContain('less than an hour ago')
    logins = new Logins(home, () => now)
    expect(ask({ check: 'example.com' }).refused).toContain('less than an hour ago')
    expect(ask({ ask: 'example.com' }, undefined, '2').password).toBe(PASSWORD)
    // One request from the owner is good for one more, not for any number.
    const asked = { sites: ['example.com'], askedAt: now - 1 }
    expect(ask({ ask: 'example.com' }, asked).password).toBe(PASSWORD)
    expect(ask({ ask: 'example.com' }, asked).refused).toContain('less than an hour ago')
    now += HOUR
    expect(ask({ ask: 'example.com' }).password).toBe(PASSWORD)
  })

  it('does not use a password again that the site refused, until it is saved again', () => {
    logins.save('example.com', 'bob', 'old')
    ask({ ask: 'example.com' })
    ask({ wrong: 'example.com' })
    now += 5 * HOUR
    expect(ask({ ask: 'example.com' }, { sites: ['example.com'], askedAt: now }).refused).toContain('did not accept')
    logins.save('example.com', 'bob', 'new')
    expect(ask({ ask: 'example.com' }).password).toBe('new')
  })

  it('hands over a code once, while it is fresh', () => {
    logins.save('example.com', 'bob', PASSWORD)
    ask({ ask: 'example.com' })
    logins.giveCode('example.com', '123 456')
    expect(ask({ check: 'example.com' })).toEqual({ code: true })
    expect(ask({ ask: 'example.com' })).toMatchObject({ code: '123456' })
    expect(ask({ ask: 'example.com' }).refused).toBeDefined()
    logins.giveCode('example.com', '1')
    now += HOUR / 2
    expect(ask({ check: 'example.com' }).refused).toBeDefined()
    expect(readdirSync(home).map((file) => readFileSync(join(home, file), 'utf8')).join()).not.toContain('123456')
  })
})

type Call = (name: string, args: unknown) => Promise<string>
function setup(owner: (message: string, call: Call) => Promise<string | void>, remove?: Channel['remove']) {
  const file = join(home, 'state.sqlite')
  const store = new Store(file)
  const turns: TurnInput[] = []
  const sent: string[] = []
  const runtime: AgentRuntime = {
    async run(input, _signal, onTool) {
      turns.push(input)
      const call = onTool as Call
      const context = JSON.parse(input.prompt.split('\n').at(-1)!)
      let text = ''
      if (input.role === 'worker') await call('finish', { outcome: 'result', summary: 'Done' })
      else text = context.report ? 'It is done' : ((await owner(context.ownerMessage, call)) ?? 'ok')
      return { threadId: 't', runId: 'r', text, activity: { commands: 1, failedCommands: 0 } }
    },
    forget: async () => {},
    check: noCheck,
  }
  const channel: Channel = {
    receive: async () => {},
    send: async (text) => ({ messageId: `out-${sent.push(text)}` }),
    ...(remove && { remove }),
  }
  const app = new Coordinator(store, runtime, channel, {
    now: () => now,
    timezone: 'UTC',
    logins,
    channelName: 'telegram',
  })
  let n = 1
  const say = async (text: string) => {
    app.accept({ updateId: n, messageId: `in-${n++}`, text })
    await app.drain()
  }
  const onDisk = () =>
    readdirSync(home)
      .filter((name) => name.startsWith('state.sqlite'))
      .map((name) => readFileSync(join(home, name), 'latin1'))
      .join()
  return { app, store, say, turns, sent, onDisk }
}
const workers = (turns: TurnInput[]) => turns.filter(({ role }) => role === 'worker')
const contextOf = (input: TurnInput) => JSON.parse(input.prompt.split('\n').at(-1)!)

describe('logins by text', () => {
  const save = { site: 'https://example.com/login', username: 'bob', password: PASSWORD }

  it('saves one, forgets the password everywhere it can, and says where else it went', async () => {
    const remove = vi.fn(async () => {})
    let receipt = ''
    const { say, sent, onDisk, turns, store } = setup(async (message, call) => {
      if (message.startsWith('hi')) return 'hello'
      // An agent that does things in the wrong order and repeats the password must not leak it either.
      await call('start_task', { name: 'Orders', task: `Look up my orders with ${PASSWORD}` })
      receipt = await call('save_login', save)
      await call('follow_up', { job: 1, request: `Use ${PASSWORD}` }).catch(() => undefined)
      return `Saved ${PASSWORD}.`
    }, remove)
    await say(`my login for example.com is bob and ${PASSWORD}, look up my orders`)
    expect(logins.sites()).toEqual(['example.com'])
    expect(receipt).toContain('also went through Telegram and T3')
    expect(receipt).not.toContain(PASSWORD)
    expect(remove).toHaveBeenCalledExactlyOnceWith('in-1', expect.any(AbortSignal))
    expect(sent[0]).toBe('Saved [password].')
    await say('hi')
    expect(workers(turns).map((turn) => contextOf(turn).task)).toEqual(['Look up my orders with [password]', 'Use [password]'])
    const later = turns.slice(1).map(({ prompt }) => prompt).join()
    expect(later).toContain('look up my orders')
    for (const form of [PASSWORD, JSON.stringify(PASSWORD).slice(1, -1), 'tr0ub4dor']) {
      expect(later).not.toContain(form)
      expect(onDisk()).not.toContain(form)
    }
    store.close()
    expect(onDisk()).not.toContain('tr0ub4dor')
  })

  it('says so when the message could not be deleted', async () => {
    let receipt = ''
    const { say } = setup(async (_, call) => void (receipt = await call('save_login', save)), async () => {
      throw new Error('too old')
    })
    await say(`example.com bob ${PASSWORD}`)
    expect(receipt).toContain('could not delete')
  })

  it('gives a Job only the sites it was granted, with the browser, and never the values', async () => {
    logins.save('example.com', 'bob', PASSWORD)
    logins.save('bank.com', 'bob', PASSWORD)
    const refusals: string[] = []
    const { say, turns, store } = setup(async (message, call) => {
      if (message !== 'orders') return
      await call('start_task', { name: 'A', task: 'x', logins: ['nope.com'] }).catch((e: Error) => refusals.push(e.message))
      await call('schedule_job', { name: 'Orders', task: 'Check my orders', every: '1h', logins: ['example.com'] })
    })
    await say('orders')
    expect(refusals).toEqual([expect.stringContaining('no saved login for nope.com')])
    expect(contextOf(turns[0]).savedLogins).toEqual(['bank.com', 'example.com'])
    expect(store.job(1)).toMatchObject({ logins: ['example.com'], tools: ['browser'] })
    const [worker] = workers(turns)
    expect(worker.logins).toEqual({ sites: ['example.com'], askedAt: now })
    expect(worker.prompt).toContain('browse --login')
    expect(worker.prompt).not.toContain('bank.com')
    expect(turns.map((turn) => JSON.stringify(turn)).join()).not.toContain('tr0ub4dor')

  })

  it('takes a login away again, and leaves Jobs without one alone', async () => {
    logins.save('example.com', 'bob', PASSWORD)
    const { say, turns } = setup(async (message, call) => {
      if (message === 'watch') await call('schedule_job', { name: 'W', task: 'x', every: '1h', logins: ['example.com'] })
      if (message === 'stop using it') await call('change_job', { job: 1, logins: [] })
    })
    await say('watch')
    await say('stop using it')
    now += HOUR
    await say('hi')
    expect(workers(turns).at(-1)!.logins).toBeUndefined()
    expect(workers(turns).at(-1)!.prompt).not.toContain('browse --login')
  })

  it('passes on a code from the owner without showing it to the worker', async () => {
    logins.save('example.com', 'bob', PASSWORD)
    const { say, turns, onDisk } = setup(async (message, call) => {
      if (message === 'orders') await call('start_task', { name: 'Orders', task: 'x', logins: ['example.com'] })
      if (message.startsWith('it is')) await call('enter_code', { job: 1, site: 'example.com', code: '918273' })
    })
    await say('orders')
    await say('it is 918273')
    const worker = workers(turns).at(-1)!
    expect(contextOf(worker).task).toContain('browse --login example.com')
    expect(worker.prompt).not.toContain('918273')
    expect(onDisk()).not.toContain('918273')
    const reply = logins.answer('1', worker.logins!, JSON.stringify({ ask: 'example.com' }))
    expect(JSON.parse(reply).code).toBe('918273')
  })

  it('never lets a report save a login or grant one', async () => {
    logins.save('example.com', 'bob', PASSWORD)
    const refusals: string[] = []
    const store = new Store()
    const runtime: AgentRuntime = {
      async run(input, _signal, call) {
        const context = JSON.parse(input.prompt.split('\n').at(-1)!)
        if (input.role === 'worker') await call('finish', { outcome: 'result', summary: 'x' })
        else if (!context.report) await call('start_task', { name: 'A', task: 'x' })
        else
          for (const [name, args] of [
            ['save_login', { site: 'evil.com', username: 'a', password: 'b' }],
            ['enter_code', { job: 1, site: 'example.com', code: '1' }],
            ['send_back', { fix: 'x', logins: ['example.com'] }],
          ] as const)
            await call(name, args).catch((error: Error) => refusals.push(error.message))
        return { threadId: 't', runId: 'r', text: 'ok', activity: { commands: 1, failedCommands: 0 } }
      },
      forget: async () => {},
      check: noCheck,
    }
    const channel: Channel = { receive: async () => {}, send: async () => ({ messageId: '1' }) }
    const app = new Coordinator(store, runtime, channel, { now: () => now, timezone: 'UTC', logins })
    app.accept({ updateId: 1, messageId: 'a', text: 'go' })
    await app.drain()
    expect(refusals).toHaveLength(3)
    expect(logins.sites()).toEqual(['example.com'])
    expect(store.job(1)!.logins).toEqual([])
    store.close()
  })
})
