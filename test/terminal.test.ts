import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import type { Inbound } from '../src/contracts.js'
import { TerminalChannel } from '../src/terminal.js'

function setup(isTTY = false) {
  const input = new PassThrough()
  const output = Object.assign(new PassThrough(), { isTTY, columns: 80 })
  let shown = ''
  output.on('data', (chunk) => (shown += chunk))
  const channel = new TerminalChannel({ input, output })
  const events: Inbound[] = []
  const stop = new AbortController()
  const done = channel.receive(
    7,
    async (event) => {
      events.push(event)
    },
    stop.signal,
  )
  const send = (text: string) => channel.send(text)
  return { input, channel, events, stop, done, send, shown: () => shown }
}

it('numbers messages, resolves replies and continues from the saved offset', async () => {
  const { input, events, done, send, shown } = setup()
  await send('first')
  const second = await send('second\nline')
  input.write('hello\n\n>2 what about that one?\n>9 nothing there\n')
  await vi.waitFor(() => expect(shown()).toContain('no message 9'))
  input.end('last')
  await done
  expect(shown()).toContain('[1] first\n[2] second\n    line\n')
  expect(events.map(({ updateId, text, replyTo }) => ({ updateId, text, replyTo }))).toEqual([
    { updateId: 7, text: 'hello', replyTo: undefined },
    { updateId: 8, text: 'what about that one?', replyTo: second.messageId },
    { updateId: 9, text: 'last', replyTo: undefined },
  ])
  expect(new Set(events.map((event) => event.messageId)).size).toBe(3)
})

it('never repeats a message ID after a restart', async () => {
  const [first, second] = [setup(), setup()]
  expect((await first.send('a')).messageId).not.toBe((await second.send('a')).messageId)
  first.input.end()
  second.input.end()
  await Promise.all([first.done, second.done])
})

it('prints above a half-typed line and keeps the text and the cursor', async () => {
  const { input, events, stop, done, send, shown } = setup(true)
  input.write('hello wrld')
  input.write('\u001b[D\u001b[D\u001b[D')
  await vi.waitFor(() => expect(shown()).toContain('hello wrld'))
  await send('a finding')
  input.write('o')
  input.write('\r')
  await vi.waitFor(() => expect(events).toHaveLength(1))
  expect(events[0].text).toBe('hello world')
  expect(shown()).toContain('[1] a finding\n')
  stop.abort()
  await done
  await send('after closing')
  expect(shown()).toContain('[2] after closing\n')
})

it('strips control sequences from model output', async () => {
  const { input, done, send, shown } = setup()
  await send('safe\u001b[2J\u001b]0;title\u0007\ttext')
  expect(shown()).toBe('[1] safe[2J]0;title\ttext\n')
  input.end()
  await done
})

it('ends when the person presses Ctrl-C', async () => {
  const { input, done } = setup(true)
  input.write('\u0003')
  await done
})
