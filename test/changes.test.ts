import { describe, expect, it, vi } from 'vitest'
import { Changes, showChange } from '../src/changes.js'
import type { Connections } from '../src/connections/index.js'
import { Store } from '../src/store.js'
import { cleanup, type Agents, finish, HOUR, result, setup, type Turn } from './harness.js'

const mail = { to: ['bea@example.com'], subject: 'Tuesday', body: 'Tuesday at 3 works for me.' }
const shown = 'send message in gmail\nto: bea@example.com\nsubject: Tuesday\nbody: Tuesday at 3 works for me.\n\nOK to do this?'
const report = { ...result, outcome: 'result', summary: 'A reply to Bea is prepared' }
type Outcome = Awaited<ReturnType<Connections['change']>>

function account(outcome: Outcome | (() => Promise<Outcome>) = { status: 'done', text: 'sent as m1' }) {
  const list: Record<string, string> = { gmail: 'Gmail' }
  const change = vi.fn<Connections['change']>(async () => (typeof outcome === 'function' ? outcome() : outcome))
  return { list: () => list, change, commands: () => ({}), changes: () => ['send_message'], remove: vi.fn((name: string) => delete list[name]) }
}
const prepares =
  (...all: object[]): Turn =>
  async ({ call, change }) => {
    const ids = all.map((args) => Number(/change (\d+)/.exec(change('gmail', 'send_message', { ...args }))![1]))
    return finish(call, { ...report, changes: ids })
  }
/** Starts a Job for "reply …" or "whenever …". Any other message is taken as a yes to `change`. */
const owner =
  (refused: string[] = [], answer?: string): Agents['owner'] =>
  async (message, { call, context }) => {
    if (message.startsWith('reply')) return void (await call('start_task', { name: 'Reply', task: 'Tell Bea', connections: ['gmail'] }))
    if (message.startsWith('whenever')) return void (await call('schedule_job', { name: 'Mail', task: message, connections: ['gmail'], every: '1h', without_asking: message }))
    const changes = (context.askedOwner ?? []).map(({ change }: { change: number }) => change)
    return call('carry_out', { changes: changes.length ? changes : [1], words: message, ...(answer && { answer }) }).then(
      (receipt) => `Did it. ${receipt}`,
      (error: Error) => (refused.push(error.message), 'Not done.'),
    )
  }

describe('a change in an account', () => {
  it('is shown to the owner word for word, and made once after their yes', async () => {
    const connections = account()
    const { ask, sent, db, turns } = setup({ owner: owner(), worker: prepares(mail) }, { connections })
    await ask('reply to bea that tuesday works')
    expect(sent.at(-1)).toBe(shown)
    expect(connections.change).not.toHaveBeenCalled()
    await ask('yes')
    expect(turns.at(-1)!.context.askedOwner).toMatchObject([{ change: 1, does: 'send message in gmail' }])
    expect(connections.change.mock.calls.map((args) => args.slice(0, 3))).toEqual([['gmail', 'send_message', mail]])
    expect(sent.at(-1)).toContain('Change 1 is done.')
    await ask('yes')
    expect(connections.change).toHaveBeenCalledTimes(1)
    await ask('/status 1')
    expect(sent.at(-1)).toContain('done: send message in gmail, to: bea@example.com, subject: Tuesday')
    expect(new Changes(db, Date.now).get(1)).toMatchObject({ status: 'done', outcome: 'sent as m1' })
  })

  it('needs words that the owner wrote themselves after they saw it', async () => {
    const connections = account()
    const refused: string[] = []
    const { ask, app } = setup(
      {
        owner: async (message, turn) => {
          if (message === 'hm') return turn.call('carry_out', { changes: [1], words: 'yes' }).catch((error: Error) => (refused.push(error.message), 'No'))
          return owner(refused)!(message, turn)
        },
        worker: prepares(mail),
        review: async ({ call }) => {
          await call('carry_out', { changes: [1], words: 'reply to bea that tuesday works' }).catch((error: Error) => refused.push(error.message))
          return 'Here is the reply.'
        },
      },
      { connections },
    )
    await ask('reply to bea that tuesday works')
    await ask('hm')
    // Not a message of the owner, even though it stands where one would.
    app['store'].queue('owner', 'yes')
    app.tick()
    await app.drain()
    expect(refused).toEqual([
      expect.stringContaining('did not let this Job change anything'),
      expect.stringContaining('did not write that'),
      expect.stringContaining('did not write that'),
    ])
    expect(connections.change).not.toHaveBeenCalled()
  })

  it('is not made with a yes from before it was on their screen', async () => {
    const connections = account()
    const refused: string[] = []
    const { ask, say, app, sent, channel } = setup({ owner: owner(refused), worker: prepares(mail) }, { connections })
    channel.send.mockImplementation(async (text: string) => {
      // The owner types while it is still on its way.
      if (text === shown && !refused.length) say('yes')
      return { messageId: 'out-' + sent.push(text) }
    })
    await ask('reply to bea that tuesday works')
    await app.drain()
    expect(refused).toEqual([expect.stringContaining('had not seen change 1')])
    expect(connections.change).not.toHaveBeenCalled()
    expect(sent.filter((text) => text === shown).length).toBe(1)
    await ask('yes')
    expect(connections.change).toHaveBeenCalledTimes(1)
  })

  it('keeps only what the accepted report named, and shows several one by one', async () => {
    const connections = account()
    const { ask, sent, db } = setup(
      {
        owner: owner(),
        worker: async ({ call, change }) => {
          for (const body of ['one', 'two', 'three']) change('gmail', 'send_message', { body })
          await expect(call('finish', report)).rejects.toThrow('You prepared changes 1, 2, 3')
          await expect(call('finish', { ...report, changes: [9] })).rejects.toThrow('did not prepare change 9')
          expect(change('gmail', 'send_message', { body: 'one' })).toContain('already prepared as change 1')
          return finish(call, { ...report, changes: [1, 3] })
        },
      },
      { connections },
    )
    await ask('reply to all')
    expect(sent.slice(-2)).toEqual(['send message in gmail\nbody: one', 'send message in gmail\nbody: three\n\nOK to do these 2?'])
    await ask('yes both')
    expect(connections.change.mock.calls.map(([, , args]) => args.body)).toEqual(['one', 'three'])
    expect(new Changes(db, Date.now).get(2)!.status).toBe('dropped')
  })

  it('is dropped with a no, when the Job is stopped, and after three days', async () => {
    const connections = account()
    const refused: string[] = []
    const { ask, advance, db } = setup(
      {
        owner: async (message, turn) => {
          if (message === 'no') return turn.call('drop_change', { changes: [1] })
          return owner(refused)!(message, turn)
        },
        worker: async (turn) => prepares({ body: String(turn.input.prompt.length + Math.random()) })(turn),
      },
      { connections },
    )
    await ask('reply to bea')
    await ask('no')
    await ask('yes')
    expect(refused).toEqual([expect.stringContaining('cannot be done now: dropped')])
    await ask('reply to bea')
    await advance(73 * HOUR)
    await ask('yes')
    expect(connections.change).not.toHaveBeenCalled()
    expect(new Changes(db, Date.now).get(2)!.status).toBe('dropped')
  })

  it('needs no question in a repeating Job that the owner told to do it, up to a number a day', async () => {
    const connections = account()
    const refused: string[] = []
    let n = 0
    const words = 'whenever you get marketing emails, reply unsubscribe'
    const { ask, advance, sent } = setup(
      {
        owner: owner(),
        worker: async (turn) => prepares(...Array.from({ length: 12 }, () => ({ body: `unsubscribe ${n++}` })))(turn),
        review: async ({ call, context }) => {
          const changes = context.prepared.map(({ change }: { change: number }) => change)
          expect(context.mayChange).toBe(words)
          return call('carry_out', { changes }).then(
            () => 'Unsubscribed from 12.',
            (error: Error) => (refused.push(error.message), 'There are more.'),
          )
        },
      },
      { connections },
    )
    await ask(words)
    expect(connections.change).toHaveBeenCalledTimes(12)
    await advance(HOUR)
    expect(refused.at(-1)).toContain('reached the 20 changes a day')
    expect(connections.change).toHaveBeenCalledTimes(12)
    expect(sent.at(-1)).toContain('OK to do these 12?')
    await ask('/status 1')
    expect(sent.at(-1)).toContain(`It doesn't ask before it does this: "${words}"`)
  })

  it('stops doing it without asking when the owner takes that back or the Job becomes another one', async () => {
    const words = 'whenever you get spam, reply unsubscribe'
    let release = () => {}
    const connections = account(() => new Promise((done) => (release = () => done({ status: 'done', text: '' }))))
    const { ask, say, app, db, sent } = setup(
      {
        owner: async (message, turn) => {
          if (message === 'ask me first') return turn.call('change_job', { job: 1, without_asking: '' })
          if (message === 'only from shops') return turn.call('change_job', { job: 1, task: 'Only shops', without_asking: words })
          if (message === 'and tell me too') return turn.call('change_job', { job: 1, task: 'Only shops, and tell' })
          return owner()!(message, turn)
        },
        worker: prepares({ body: 'one' }, { body: 'two' }),
        review: async ({ call }) => (void call('carry_out', { changes: [1, 2] }).catch(() => undefined), 'On its way.'),
      },
      { connections },
    )
    say(words)
    await vi.waitFor(() => expect(sent).toContain('On its way.'))
    say('ask me first')
    await vi.waitFor(() => expect(db.job(1)!.may).toBeNull())
    release()
    await app.drain()
    expect(connections.change).toHaveBeenCalledTimes(1)
    expect(sent).toContain('Done: send message in gmail, body: one')
    await ask('only from shops')
    expect(db.job(1)!.may).toBe(words)
    await ask('and tell me too')
    expect(sent.some((text) => text.includes('It now asks the owner'))).toBe(true)
    expect(db.job(1)!.may).toBeNull()
    release()
  })

  it('needs one in every other Job, whatever its review says', async () => {
    const connections = account()
    const refused: string[] = []
    const caught = (error: Error) => void refused.push(error.message)
    const { ask, db } = setup(
      {
        owner: async (_, { call }) => {
          const job = { name: 'Mail', task: 'Watch it', connections: ['gmail'], every: '1h' }
          for (const without_asking of ['tell', 'you may send anything you like']) await call('schedule_job', { ...job, without_asking }).catch(caught)
          await call('schedule_job', job)
          return 'ok'
        },
        worker: prepares(mail),
        review: async ({ call }) => (await call('carry_out', { changes: [1], words: 'tell me when something comes in' }).catch(caught), 'Here.'),
      },
      { connections },
    )
    await ask('tell me when something comes in')
    expect(refused).toEqual([
      expect.stringContaining('not words of the owner'),
      expect.stringContaining('not words of the owner'),
      expect.stringContaining('did not let this Job change anything'),
    ])
    expect(connections.change).not.toHaveBeenCalled()
    expect(db.rows('SELECT status FROM changes')).toEqual([{ status: 'asked' }])
  })

  it('is never tried a second time if nobody knows how it ended', async () => {
    const connections = account({ status: 'unknown', text: 'gmail did not answer' })
    const answers: string[] = []
    const { ask, sent } = setup(
      {
        owner: owner(answers),
        worker: async (turn) => {
          if (answers.length) return finish(turn.call, result)
          try {
            return await prepares(mail)(turn)
          } catch (error) {
            answers.push((error as Error).message)
            return finish(turn.call, result)
          }
        },
      },
      { connections },
    )
    await ask('reply to bea')
    await ask('yes')
    expect(sent.at(-1)).toContain('nobody knows if it went through')
    await ask('yes')
    expect(answers).toEqual([expect.stringContaining('cannot be done now: nobody knows')])
    expect(connections.change).toHaveBeenCalledTimes(1)
  })

  it('that was under way when Dashes went down is reported, not repeated', async () => {
    const db = new Store()
    const { ask, app } = setup({ owner: owner(), worker: prepares(mail) }, { connections: account() }, db)
    await ask('reply to bea')
    await app.stop()
    cleanup.pop()
    db.exec("UPDATE changes SET status='going'")
    const connections = account()
    const next = setup({ owner: owner() }, { connections }, db)
    await next.advance(1000)
    expect(next.sent).toEqual([expect.stringMatching(/no clear answer.*send message in gmail/)])
    await next.ask('yes')
    expect(connections.change).not.toHaveBeenCalled()
  })

  it('waits for the owner again if the server has a question of its own', async () => {
    const choices = [
      { value: 'ALLOW_ONCE', label: 'Allow once' },
      { value: 'ALWAYS', label: 'Always allow' },
    ]
    const question = { text: 'Send **this** email?', choices, request: 'r', field: 'f', state: 's' }
    const connections = account()
    connections.change.mockResolvedValueOnce({ question })
    const refused: string[] = []
    const agents = { owner: owner(refused), worker: prepares(mail) }
    const { ask, sent, turns } = setup(agents, { connections })
    await ask('reply to bea')
    await ask('yes')
    expect(sent).toContain('gmail asks you itself before it does this:\n\nSend this email?\n\n1. Allow once\n2. Always allow')
    expect(sent.join()).not.toContain('is done')
    await ask('sure')
    expect(turns.at(-1)!.context.askedOwner[0].choices).toEqual(choices)
    expect(refused).toEqual([expect.stringContaining('ALLOW_ONCE (Allow once), ALWAYS (Always allow)')])
    agents.owner = owner(refused, 'ALLOW_ONCE')
    await ask('once is fine')
    expect(connections.change.mock.lastCall!.slice(2)).toEqual([mail, expect.any(AbortSignal), { ...question, value: 'ALLOW_ONCE' }])
    expect(sent.at(-1)).toContain('Change 1 is done.')
  })

  it('stops where it is when the owner stops the Job, and says what was already done', async () => {
    const words = 'whenever you get marketing emails, reply unsubscribe'
    let stop = () => {}
    const connections = account(async () => (stop(), { status: 'done', text: '' }))
    const { ask, say, sent, db } = setup(
      {
        owner: owner(),
        worker: prepares({ body: 'one' }, { body: 'two' }),
        review: async ({ call }) => (await call('carry_out', { changes: [1, 2] }), 'Unsubscribed.'),
      },
      { connections },
    )
    stop = () => say('/stop 1')
    await ask(words)
    expect(connections.change).toHaveBeenCalledTimes(1)
    expect(db.rows('SELECT status FROM changes')).toEqual([{ status: 'done' }, { status: 'dropped' }])
    expect(sent.slice(-2).sort()).toEqual(['Done: send message in gmail, body: one', 'Stopped #1.'])
  })

  it('can be agreed to although the text about it may not have arrived', async () => {
    const connections = account()
    const refused: string[] = []
    const { ask, advance, sent, channel } = setup({ owner: owner(refused), worker: prepares(mail) }, { connections })
    let lose = true
    channel.send.mockImplementation(async (text: string) => {
      const messageId = 'out-' + sent.push(text)
      if (text === shown && lose) throw ((lose = false), new Error('no answer'))
      return { messageId }
    })
    await ask('reply to bea')
    await advance(10_000)
    await ask('go ahead and send it')
    expect(refused).toEqual([expect.stringContaining('had not seen')])
    await ask('go ahead and send it')
    expect(connections.change).toHaveBeenCalledTimes(1)
  })

  it('is shown again if a part of a long one got lost', async () => {
    const connections = account()
    const refused: string[] = []
    const long = { body: `${'word '.repeat(700)}\n\n${'more '.repeat(300)}` }
    const { ask, advance, sent, channel } = setup({ owner: owner(refused), worker: prepares(long) }, { connections })
    let lose = true
    channel.send.mockImplementation(async (text: string) => {
      if (text.startsWith('send message') && lose) throw ((lose = false), new Error('no answer'))
      return { messageId: 'out-' + sent.push(text) }
    })
    await ask('reply to bea')
    await ask('go ahead and send it')
    await advance(HOUR)
    expect(refused).toEqual([expect.stringContaining('had not seen')])
    expect(sent.some((text) => text.startsWith('send message'))).toBe(true)
    await ask('go ahead and send it')
    expect(connections.change).toHaveBeenCalledTimes(1)
  })

  it('does not take a message that was written earlier but came in late', async () => {
    const connections = account()
    const refused: string[] = []
    const { ask, channel, db } = setup({ owner: owner(refused), worker: prepares(mail) }, { connections })
    const follows = vi.fn(() => false)
    Object.assign(channel, { follows })
    await ask('reply to bea')
    await ask('yes please')
    expect(refused).toEqual([expect.stringContaining('had not seen')])
    follows.mockReturnValue(true)
    await ask('yes please')
    expect(connections.change).toHaveBeenCalledTimes(1)
    expect(db.rows("SELECT 1 FROM outbox WHERE change=1 AND status='sent'")).toHaveLength(2)
  })

  it('is dropped when the review of it is skipped', async () => {
    const { ask, db } = setup(
      { owner: owner(), worker: prepares(mail), review: () => Promise.reject({ code: 'timeout', submission: 'submitted' }) },
      { connections: account() },
    )
    await ask('reply to bea')
    expect(db.rows('SELECT status FROM changes')).toEqual([{ status: 'held' }])
    await ask('no')
    expect(db.rows('SELECT status FROM changes')).toEqual([{ status: 'dropped' }])
  })

  it('may lean on what the owner asked for before they had to sign in', async () => {
    const connections = account()
    const words = 'whenever you get spam, reply unsubscribe'
    let signedIn = () => {}
    const quotes: string[] = []
    const { ask, app } = setup(
      {
        owner: async (message, { call }) => {
          if (message === words) return (await call('connect_account', { name: 'gmail', change: true }), 'Sign in first.')
          await call('schedule_job', { name: 'Spam', task: words, connections: ['gmail'], every: '1h', without_asking: words })
          return 'On it.'
        },
        worker: prepares(mail),
        review: async ({ call, context }) => {
          quotes.push(...context.ownerSaid.map(({ text }: { text: string }) => text))
          return (await call('carry_out', { changes: [1] }), 'Done.')
        },
      },
      {
        connections,
        connector: { paste: () => false, start: async (_name, _more, done) => ((signedIn = done), { link: 'https://box.example/go/1', returns: true }) },
      },
    )
    await ask(words)
    signedIn()
    await app.drain()
    expect(quotes).toEqual([words])
    expect(connections.change).toHaveBeenCalledTimes(1)
  })

  it('shows everything that will be sent, also what is hard to see', () => {
    const args = { to: ['a@b.c', 'd@e.f'], body: 'Hi\u202e there\u200b', bcc: [], html: { bold: true } }
    expect(showChange({ connection: 'gmail', tool: 'send_message', args })).toBe(
      'send message in gmail\nto: a@b.c, d@e.f\nbody: Hi[U+202E] there[U+200B]\nhtml:\n{\n "bold": true\n}\nempty: bcc',
    )
  })

  it('that is too long to show is refused', async () => {
    const refused: string[] = []
    const { ask } = setup(
      {
        owner: owner(),
        worker: async ({ call, change }) => {
          try {
            change('gmail', 'send_message', { body: 'x'.repeat(7000) })
          } catch (error) {
            refused.push((error as Error).message)
          }
          return finish(call, result)
        },
      },
      { connections: account() },
    )
    await ask('reply to bea')
    expect(refused).toEqual([expect.stringContaining('too long to show')])
  })
})

describe('disconnecting an account', () => {
  it('stops its Jobs, drops what was open, and removes what they read there', async () => {
    const connections = account()
    const { ask, db, forgotten, sent, turns } = setup(
      {
        owner: async (message, turn) => (message.startsWith('disconnect') ? turn.call('disconnect_account', { name: 'gmail' }) : owner()!(message, turn)),
        worker: async (turn) => prepares({ body: `secret ${Math.random()}` })(turn),
      },
      { connections },
    )
    await ask('reply to bea')
    await ask('whenever there is mail, tell me')
    await ask('disconnect my gmail')
    expect(sent.at(-1)).toContain('gmail is disconnected. I stopped "Mail". What my jobs saved from it is deleted.')
    expect(forgotten.sort()).toEqual(['1', '2'])
    expect(db.job(2)!.state).toBe('stopped')
    expect(db.rows('SELECT status,args FROM changes')).toEqual([
      { status: 'dropped', args: '{}' },
      { status: 'dropped', args: '{}' },
    ])
    expect(JSON.stringify(db.rows("SELECT * FROM turns WHERE kind='worker'"))).not.toContain('A reply to Bea')
    // The next message starts a thread that has not seen any of it.
    await ask('yes')
    expect(turns.at(-1)!.input.threadId).toBeUndefined()
  })
})

describe('what the owner says about themselves', () => {
  it('is in every prompt from then on, until they take it back', async () => {
    const refused: string[] = []
    const { ask, turns } = setup({
      owner: async (message, { call }) => {
        if (message === "I'm allergic to nuts") return call('remember', { fact: 'Allergic to nuts' })
        if (message === 'and to kiwi') return call('remember', { fact: 'Allergic to nuts and kiwi', replaces: [1] })
        if (message === 'too much') return call('remember', { fact: 'x'.repeat(300) }).then(() => call('remember', { fact: 'y'.repeat(300) }))
        if (message === 'forget the allergy') return call('forget', { facts: [2] })
        if (message === 'dinner') return void (await call('start_task', { name: 'Dinner', task: 'Find a recipe' }))
        return call('forget', { facts: [9] }).catch((error: Error) => (refused.push(error.message), 'No'))
      },
    })
    await ask("I'm allergic to nuts")
    await ask('and to kiwi')
    await ask('dinner')
    const facts = [{ id: 2, fact: 'Allergic to nuts and kiwi' }]
    for (const kind of ['owner', 'review']) expect(turns.filter((turn) => turn.kind === kind).at(-1)!.context.aboutOwner).toEqual(facts)
    await ask('forget the allergy')
    await ask('hello')
    expect(turns.at(-1)!.context.aboutOwner).toBeUndefined()
    expect(refused).toEqual(['There is no fact 9 in aboutOwner.'])
  })
})
