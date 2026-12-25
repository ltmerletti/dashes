import { describe, expect, it, vi } from 'vitest'
import type { Inbound } from '../src/contracts.js'
import {
  DEFAULT_TELEGRAM_API_BASE_URL,
  pairTelegram,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  TelegramApiError,
  TelegramChannel,
  TelegramError,
  TelegramPairingError,
  TelegramSendError,
} from '../src/telegram/index.js'

const TEST_TOKEN = '123456:TEST_FAKE_BOT_TOKEN'
const TEST_CHAT_ID = '9001'
const TEST_USER_ID = '9001'

function jsonResponse(body: unknown, init?: { status?: number; headers?: Record<string, string> }): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...init?.headers,
    },
  })
}

function makeMessageUpdate(
  updateId: number,
  overrides?: {
    chatId?: number
    chatType?: string
    fromId?: number | null
    isBot?: boolean
    messageId?: number
    text?: string | null
    replyToMessageId?: number
  },
): Record<string, unknown> {
  const message: Record<string, unknown> = {
    message_id: overrides?.messageId ?? updateId * 10,
    chat: {
      id: overrides?.chatId ?? Number(TEST_CHAT_ID),
      type: overrides?.chatType ?? 'private',
    },
  }
  if (overrides?.fromId !== null) {
    message.from = {
      id: overrides?.fromId ?? Number(TEST_USER_ID),
      is_bot: overrides?.isBot ?? false,
    }
  }
  if (overrides?.text !== null) {
    message.text = overrides?.text ?? `message ${updateId}`
  }
  if (overrides?.replyToMessageId !== undefined) {
    message.reply_to_message = { message_id: overrides.replyToMessageId }
  }
  return {
    update_id: updateId,
    message,
  }
}

describe('TelegramChannel', () => {
  it('shows typing, offers its commands and passes on the part of a message that was picked', async () => {
    const calls: [string, unknown][] = []
    const controller = new AbortController()
    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: async (input, init) => {
        const method = String(input).split('/').at(-1)!
        calls.push([method, JSON.parse(String(init?.body))])
        if (method !== 'getUpdates') return jsonResponse({ ok: true, result: true })
        const update = makeMessageUpdate(1, { replyToMessageId: 77 })
        Object.assign(update.message as object, { quote: { text: 'every hour', position: 3 } })
        return jsonResponse({ ok: true, result: [update] })
      },
    })
    await channel.typing(controller.signal)
    await channel.offer({ status: 'What runs' }, controller.signal)
    expect(calls).toEqual([
      ['sendChatAction', { chat_id: TEST_CHAT_ID, action: 'typing' }],
      ['setMyCommands', { commands: [{ command: 'status', description: 'What runs' }] }],
    ])
    const accepted: Inbound[] = []
    await channel.receive(0, async (event) => (accepted.push(event), controller.abort()), controller.signal)
    expect(accepted[0]).toMatchObject({ replyTo: '77', quote: 'every hour' })
  })
})

describe('TelegramChannel.receive', () => {
  it('long-polls with persisted offset, delivers paired messages in order, and preserves replyTo', async () => {
    const controller = new AbortController()
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const accepted: Inbound[] = []

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push({ url, body })

      if (calls.length === 1) {
        return jsonResponse({
          ok: true,
          result: [
            makeMessageUpdate(12, { messageId: 120, text: 'second', replyToMessageId: 77 }),
            makeMessageUpdate(11, { messageId: 110, text: 'first' }),
          ],
        })
      }

      controller.abort()
      return jsonResponse({ ok: true, result: [] })
    }

    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: fakeFetch,
      pollTimeoutSeconds: 25,
    })

    await channel.receive(
      11,
      async (event) => {
        accepted.push(event)
      },
      controller.signal,
    )

    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toBe(`${DEFAULT_TELEGRAM_API_BASE_URL}/bot${TEST_TOKEN}/getUpdates`)
    expect(calls[0]?.body).toEqual({
      offset: 11,
      timeout: 25,
      allowed_updates: ['message'],
    })
    expect(calls[1]?.body.offset).toBe(13)

    expect(accepted).toEqual([
      { updateId: 11, messageId: '110', text: 'first' },
      { updateId: 12, messageId: '120', text: 'second', replyTo: '77' },
    ])
    expect('replyTo' in accepted[0]!).toBe(false)
  })

  it('ignores unpaired senders, groups, bots, non-text, malformed, and stale updates', async () => {
    const controller = new AbortController()
    const accepted: Inbound[] = []
    const requestedOffsets: unknown[] = []

    const fakeFetch: typeof globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requestedOffsets.push(body.offset)

      if (requestedOffsets.length === 1) {
        return jsonResponse({
          ok: true,
          result: [
            makeMessageUpdate(4, { text: 'stale below initial offset' }),
            makeMessageUpdate(5, { chatId: 1111, fromId: Number(TEST_USER_ID), text: 'wrong chat' }),
            makeMessageUpdate(6, { chatId: Number(TEST_CHAT_ID), fromId: 2222, text: 'wrong user' }),
            makeMessageUpdate(7, { chatType: 'group', text: 'group message' }),
            makeMessageUpdate(8, { isBot: true, text: 'bot message' }),
            makeMessageUpdate(9, { fromId: null, text: 'missing sender' }),
            makeMessageUpdate(10, { text: null }),
            { update_id: 11, message: { broken: true } },
            { update_id: 12, edited_message: { text: 'ignored edit' } },
            makeMessageUpdate(13, { messageId: 130, text: 'valid owner message' }),
          ],
        })
      }

      controller.abort()
      return jsonResponse({ ok: true, result: [] })
    }

    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: fakeFetch,
    })

    await channel.receive(
      5,
      async (event) => {
        accepted.push(event)
      },
      controller.signal,
    )

    expect(accepted).toEqual([{ updateId: 13, messageId: '130', text: 'valid owner message' }])
    expect(requestedOffsets).toEqual([5, 14])
  })

  it('fetches photos, takes ones sent together as one message, and names what it cannot read', async () => {
    const controller = new AbortController()
    const accepted: Inbound[] = []
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
    const polls: unknown[] = []
    const files: string[] = []
    const withFields = (id: number, fields: Record<string, unknown>) => {
      const update = makeMessageUpdate(id, { text: null })
      Object.assign(update.message as object, fields)
      return update
    }
    const photo = (name: string) => [
      { file_id: `${name}-small`, file_size: 100 },
      { file_id: `${name}-large`, file_size: 200 },
      { file_id: `${name}-huge`, file_size: 9_000_000 },
    ]
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.includes('/file/bot')) {
        files.push(url.split('/').at(-1)!)
        return files.length === 1 ? new Response('busy', { status: 500 }) : new Response(jpeg)
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      if (url.endsWith('/getFile')) return jsonResponse({ ok: true, result: { file_path: `photos/${body.file_id}` } })
      polls.push(body.offset)
      if (polls.length > 1) {
        controller.abort()
        return jsonResponse({ ok: true, result: [] })
      }
      return jsonResponse({
        ok: true,
        result: [
          withFields(1, { photo: photo('a'), caption: 'one like this', media_group_id: 'g' }),
          withFields(2, { photo: photo('b'), media_group_id: 'g' }),
          withFields(3, { document: { file_id: 'c', mime_type: 'image/jpeg' } }),
          withFields(4, { voice: { file_id: 'v' } }),
          withFields(5, { new_chat_title: 'hi' }),
        ],
      })
    }
    const errors = vi.fn()
    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: fakeFetch,
      sleep: async () => {},
      onPollError: errors,
    })
    await channel.receive(1, async (event) => void accepted.push(event), controller.signal)

    const picture = { type: 'image/jpeg', data: jpeg.toString('base64') }
    expect(accepted).toEqual([
      { updateId: 2, messageId: '10', text: 'one like this', pictures: [picture, picture] },
      { updateId: 3, messageId: '30', text: '', pictures: [picture] },
      { updateId: 4, messageId: '40', text: '', unread: 'voice message' },
    ])
    expect(files).toEqual(['a-large', 'a-large', 'b-large', 'c'])
    expect(polls).toEqual([1, 6])
    // The address of a file holds the bot's token.
    expect(JSON.stringify(errors.mock.calls.map(([error]) => [String(error), String(error.cause)]))).not.toContain('FAKE')
  })

  it('sends a picture with its caption', async () => {
    let sent: { url: string; body: FormData } | undefined
    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: async (input, init) => {
        sent = { url: String(input), body: init?.body as FormData }
        return jsonResponse({ ok: true, result: { message_id: 7 } })
      },
    })
    const picture = { type: 'image/png', data: Buffer.from('pixels').toString('base64') }
    expect(await channel.send('The front', new AbortController().signal, picture)).toEqual({ messageId: '7' })
    expect(sent!.url).toMatch(/\/sendPhoto$/)
    expect(sent!.body.get('caption')).toBe('The front')
    const file = sent!.body.get('photo') as File
    expect([file.type, file.name, await file.text()]).toEqual(['image/png', 'photo.png', 'pixels'])
  })

  it('sends any other file as a document under its own name', async () => {
    let sent: { url: string; body: FormData } | undefined
    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: async (input, init) => {
        sent = { url: String(input), body: init?.body as FormData }
        return jsonResponse({ ok: true, result: { message_id: 8 } })
      },
    })
    const file = { type: 'application/octet-stream', name: 'sheet.pdf', data: Buffer.from('a page').toString('base64') }
    expect(await channel.send('The sheet', new AbortController().signal, file)).toEqual({ messageId: '8' })
    expect(sent!.url).toMatch(/\/sendDocument$/)
    expect(sent!.body.get('caption')).toBe('The sheet')
    const document = sent!.body.get('document') as File
    expect([document.name, await document.text()]).toEqual(['sheet.pdf', 'a page'])
  })

  it('does not advance past an update when accept throws', async () => {
    const controller = new AbortController()
    let calls = 0

    const fakeFetch: typeof globalThis.fetch = async () => {
      calls += 1
      return jsonResponse({
        ok: true,
        result: [makeMessageUpdate(20, { text: 'ok' }), makeMessageUpdate(21, { text: 'fail persist' })],
      })
    }

    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: fakeFetch,
    })

    const received: number[] = []
    await expect(
      channel.receive(
        20,
        async (event) => {
          if (event.updateId === 21) {
            throw new Error('disk full')
          }
          received.push(event.updateId)
        },
        controller.signal,
      ),
    ).rejects.toThrow('disk full')

    expect(calls).toBe(1)
    expect(received).toEqual([20])

    // Restarting from the max persisted offset (21) redelivers update 21 and advances to 22 once accepted.
    const retryController = new AbortController()
    const nextOffsets: unknown[] = []
    const retryChannel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        nextOffsets.push(body.offset)
        if (nextOffsets.length === 1) {
          return jsonResponse({
            ok: true,
            result: [makeMessageUpdate(21, { text: 'fail persist' })],
          })
        }
        retryController.abort()
        return jsonResponse({ ok: true, result: [] })
      },
    })

    await retryChannel.receive(
      21,
      async (event) => {
        received.push(event.updateId)
      },
      retryController.signal,
    )

    expect(nextOffsets).toEqual([21, 22])
    expect(received).toEqual([20, 21])
  })

  it('backs off on transient poll errors and respects retry_after', async () => {
    const controller = new AbortController()
    const sleeps: number[] = []
    const errors: unknown[] = []
    let calls = 0

    const fakeFetch: typeof globalThis.fetch = async () => {
      calls += 1
      if (calls === 1) {
        return jsonResponse(
          { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 2 } },
          { status: 429 },
        )
      }
      if (calls === 2) {
        throw new TypeError(`fetch failed for ${TEST_TOKEN}`)
      }
      controller.abort()
      return jsonResponse({ ok: true, result: [] })
    }

    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: fakeFetch,
      baseBackoffMs: 100,
      maxBackoffMs: 5000,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      onPollError: (error) => {
        errors.push(error)
      },
    })

    await channel.receive(0, async () => {}, controller.signal)

    expect(calls).toBe(3)
    expect(sleeps).toEqual([2000, 200])
    expect(errors).toHaveLength(2)
    expect(errors[0]).toBeInstanceOf(TelegramApiError)
    const errText = String(errors[1])
    expect(errText).not.toContain(TEST_TOKEN)
  })

  it('propagates fatal 401 unauthorized errors immediately instead of looping', async () => {
    const controller = new AbortController()
    const fakeFetch: typeof globalThis.fetch = async () =>
      jsonResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 })

    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: fakeFetch,
    })

    await expect(channel.receive(0, async () => {}, controller.signal)).rejects.toThrow(TelegramApiError)
  })

  it('forgets its offset after days without updates, in case Telegram renumbers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const stop = new AbortController()
      const offsets: number[] = []
      const texts: string[] = []
      const channel = new TelegramChannel({
        token: TEST_TOKEN,
        chatId: TEST_CHAT_ID,
        userId: TEST_USER_ID,
        fetch: async (_url, init) => {
          const { offset } = JSON.parse(String(init!.body))
          offsets.push(offset)
          if (offsets.length === 1) vi.setSystemTime(Date.now() + 3 * 24 * 3_600_000)
          return jsonResponse({ ok: true, result: offsets.length === 2 ? [makeMessageUpdate(5, { text: 'hi' })] : [] })
        },
      })
      await channel.receive(
        900,
        async ({ text }) => {
          texts.push(text)
          stop.abort()
        },
        stop.signal,
      )
      expect(offsets).toEqual([900, 0])
      expect(texts).toEqual(['hi'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects negative or invalid offsets and invalid tokens without leaking the token', async () => {
    expect(() => new TelegramChannel({ token: 'bad token/with slash', chatId: '1', userId: '1' })).toThrow(
      TelegramError,
    )

    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: async () => jsonResponse({ ok: true, result: [] }),
    })

    await expect(channel.receive(-1, async () => {}, new AbortController().signal)).rejects.toThrow(
      RangeError,
    )
  })
})

describe('TelegramChannel.send', () => {
  it('sends text to the paired chat and returns messageId', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; redirect: unknown }> = []
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        redirect: init?.redirect,
      })
      return jsonResponse({ ok: true, result: { message_id: 555 } })
    }

    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: fakeFetch,
    })

    const result = await channel.send('hello owner', new AbortController().signal)
    expect(result).toEqual({ messageId: '555' })
    expect(calls).toEqual([
      {
        url: `${DEFAULT_TELEGRAM_API_BASE_URL}/bot${TEST_TOKEN}/sendMessage`,
        body: { chat_id: TEST_CHAT_ID, text: 'hello owner' },
        redirect: 'error',
      },
    ])
  })

  it('throws uncertain without retrying on network error', async () => {
    let calls = 0
    const fakeFetch: typeof globalThis.fetch = async () => {
      calls += 1
      throw new TypeError(`socket hang up https://api.telegram.org/bot${TEST_TOKEN}/sendMessage`)
    }

    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: fakeFetch,
    })

    try {
      await channel.send('important update', new AbortController().signal)
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(TelegramSendError)
      const sendErr = error as TelegramSendError
      expect(sendErr.outcome).toBe('uncertain')
      expect(sendErr.message).not.toContain(TEST_TOKEN)
      expect(String(sendErr.cause)).not.toContain(TEST_TOKEN)
    }

    expect(calls).toBe(1)
  })

  it('throws uncertain without retrying on 5xx, 408, invalid JSON, or missing message_id', async () => {
    const responses: Array<() => Response> = [
      () => jsonResponse({ ok: false, error_code: 502, description: 'Bad Gateway' }, { status: 502 }),
      () => jsonResponse({ ok: false, error_code: 408, description: 'Request Timeout' }, { status: 408 }),
      () => new Response('not json', { status: 200 }),
      () => jsonResponse({ ok: true, result: {} }, { status: 200 }),
    ]

    for (const makeResponse of responses) {
      let calls = 0
      const channel = new TelegramChannel({
        token: TEST_TOKEN,
        chatId: TEST_CHAT_ID,
        userId: TEST_USER_ID,
        fetch: async () => {
          calls += 1
          return makeResponse()
        },
      })

      await expect(channel.send('hello', new AbortController().signal)).rejects.toMatchObject({
        name: 'TelegramSendError',
        outcome: 'uncertain',
      })
      expect(calls).toBe(1)
    }
  })

  it('says a message was not sent when it was rate limited or never connected', async () => {
    const send = (fetch: typeof globalThis.fetch) =>
      new TelegramChannel({ token: TEST_TOKEN, chatId: TEST_CHAT_ID, userId: TEST_USER_ID, fetch }).send(
        'hello',
        new AbortController().signal,
      )
    const limited = { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } }
    await expect(send(async () => jsonResponse(limited, { status: 429 }))).rejects.toMatchObject({
      outcome: 'unsent',
      retryAfterSeconds: 7,
    })
    // The shapes Node's fetch gives for one address and for several.
    const refused = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    for (const cause of [refused, new AggregateError([refused, refused])])
      await expect(
        send(async () => {
          throw new TypeError('fetch failed', { cause })
        }),
      ).rejects.toMatchObject({ outcome: 'unsent' })
    await expect(
      send(async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })
      }),
    ).rejects.toMatchObject({ outcome: 'uncertain' })
  })

  it('throws rejected without retrying on 4xx API errors, empty text, oversized text, or pre-aborted signal', async () => {
    let calls = 0
    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: async () => {
        calls += 1
        return jsonResponse(
          { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
          { status: 403 },
        )
      },
    })

    await expect(channel.send('   ', new AbortController().signal)).rejects.toMatchObject({
      outcome: 'rejected',
    })
    await expect(
      channel.send('x'.repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 1), new AbortController().signal),
    ).rejects.toMatchObject({
      outcome: 'rejected',
    })

    const aborted = new AbortController()
    aborted.abort()
    await expect(channel.send('hello', aborted.signal)).rejects.toMatchObject({
      outcome: 'unsent',
    })
    expect(calls).toBe(0)

    await expect(channel.send('hello', new AbortController().signal)).rejects.toMatchObject({
      name: 'TelegramSendError',
      outcome: 'rejected',
      status: 403,
      errorCode: 403,
    })
    expect(calls).toBe(1)
  })
})

describe('TelegramChannel.remove', () => {
  it('deletes a message of the owner, and fails if Telegram will not', async () => {
    const asked: unknown[] = []
    let ok = true
    const channel = new TelegramChannel({
      token: TEST_TOKEN,
      chatId: TEST_CHAT_ID,
      userId: TEST_USER_ID,
      fetch: async (input, init) => {
        asked.push([String(input).split('/').at(-1), JSON.parse(String(init!.body))])
        return ok
          ? jsonResponse({ ok: true, result: true })
          : jsonResponse({ ok: false, error_code: 400, description: "message can't be deleted" }, { status: 400 })
      },
    })
    await channel.remove('70', new AbortController().signal)
    expect(asked).toEqual([['deleteMessage', { chat_id: TEST_CHAT_ID, message_id: 70 }]])
    ok = false
    await expect(channel.remove('70', new AbortController().signal)).rejects.toThrow(TelegramApiError)
  })
})

describe('pairTelegram', () => {
  it('shows a deep link with opaque nonce, ignores non-matching updates, confirms locally, and returns next offset', async () => {
    const shownLinks: string[] = []
    const confirmed: Array<{ chatId: string; userId: string }> = []
    const nonce = 'test_nonce_1234567890_abcdef'
    let pollCount = 0

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/getMe')) {
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: 'DashesTestBot' } })
      }
      pollCount += 1
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      if (pollCount === 1) {
        expect(body.offset).toBe(0)
        return jsonResponse({
          ok: true,
          result: [
            makeMessageUpdate(1, { chatId: 100, fromId: 100, text: `/start wrong_nonce_value` }),
            makeMessageUpdate(2, { chatId: 200, fromId: 200, chatType: 'group', text: `/start ${nonce}` }),
            makeMessageUpdate(3, { chatId: 300, fromId: 300, isBot: true, text: `/start ${nonce}` }),
            makeMessageUpdate(4, { chatId: 400, fromId: 400, text: 'hello before pairing' }),
          ],
        })
      }
      expect(body.offset).toBe(5)
      return jsonResponse({
        ok: true,
        result: [
          makeMessageUpdate(5, { chatId: 777, fromId: 888, text: `/start@dashestestbot ${nonce}` }),
          // Replay within the same response batch must never be confirmed twice.
          makeMessageUpdate(6, { chatId: 999, fromId: 999, text: `/start ${nonce}` }),
        ],
      })
    }

    const result = await pairTelegram(
      TEST_TOKEN,
      (url) => shownLinks.push(url),
      async (identity) => {
        confirmed.push(identity)
        return true
      },
      new AbortController().signal,
      {
        fetch: fakeFetch,
        nonce,
        ttlMs: 60_000,
        now: () => 1_000,
      },
    )

    expect(shownLinks).toEqual([`https://t.me/DashesTestBot?start=${nonce}`])
    expect(confirmed).toEqual([{ chatId: '777', userId: '888' }])
    expect(result).toEqual({ chatId: '777', userId: '888', offset: 6 })
  })

  it('rejects locally when confirm returns false without reusing the nonce', async () => {
    const confirm = vi.fn(async () => false)
    const nonce = 'one_time_nonce_1234567890'

    const fakeFetch: typeof globalThis.fetch = async (input) => {
      if (String(input).endsWith('/getMe')) {
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: 'DashesTestBot' } })
      }
      return jsonResponse({
        ok: true,
        result: [
          makeMessageUpdate(10, { chatId: 500, fromId: 500, text: `/start ${nonce}` }),
          makeMessageUpdate(11, { chatId: 600, fromId: 600, text: `/start ${nonce}` }),
        ],
      })
    }

    await expect(
      pairTelegram(TEST_TOKEN, () => {}, confirm, new AbortController().signal, {
        fetch: fakeFetch,
        nonce,
        ttlMs: 60_000,
        now: () => 1000,
      }),
    ).rejects.toMatchObject({
      name: 'TelegramPairingError',
      reason: 'rejected',
    })

    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('fails with expired error once TTL elapses and caps poll timeout to remaining TTL', async () => {
    let clock = 1_000
    const timeouts: unknown[] = []

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/getMe')) {
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: 'DashesTestBot' } })
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      timeouts.push(body.timeout)
      clock += 6_000
      return jsonResponse({ ok: true, result: [] })
    }

    await expect(
      pairTelegram(
        TEST_TOKEN,
        () => {},
        async () => true,
        new AbortController().signal,
        {
          fetch: fakeFetch,
          ttlMs: 10_000,
          pollTimeoutSeconds: 30,
          now: () => clock,
        },
      ),
    ).rejects.toMatchObject({
      name: 'TelegramPairingError',
      reason: 'expired',
    })

    expect(timeouts).toEqual([10, 4])
  })

  it('rejects pairing if the link expires while awaiting local confirmation', async () => {
    let clock = 1_000
    const nonce = 'expiring_during_confirm_1234'

    const fakeFetch: typeof globalThis.fetch = async (input) => {
      if (String(input).endsWith('/getMe')) {
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: 'DashesTestBot' } })
      }
      return jsonResponse({
        ok: true,
        result: [makeMessageUpdate(1, { chatId: 777, fromId: 777, text: `/start ${nonce}` })],
      })
    }

    await expect(
      pairTelegram(
        TEST_TOKEN,
        () => {},
        async () => {
          clock += 15_000
          return true
        },
        new AbortController().signal,
        { fetch: fakeFetch, nonce, ttlMs: 10_000, now: () => clock },
      ),
    ).rejects.toMatchObject({
      name: 'TelegramPairingError',
      reason: 'expired',
    })
  })

  it('fails cleanly with invalid_token on 401 and does not leak the token', async () => {
    const fakeFetch: typeof globalThis.fetch = async () =>
      jsonResponse(
        { ok: false, error_code: 401, description: `Unauthorized for ${TEST_TOKEN}` },
        { status: 401 },
      )

    try {
      await pairTelegram(
        TEST_TOKEN,
        () => {},
        async () => true,
        new AbortController().signal,
        { fetch: fakeFetch },
      )
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(TelegramPairingError)
      expect((error as TelegramPairingError).reason).toBe('invalid_token')
      expect(String(error)).not.toContain(TEST_TOKEN)
    }
  })

  it('fails with aborted error when cancelled via AbortSignal', async () => {
    const controller = new AbortController()
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      if (String(input).endsWith('/getMe')) {
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: 'DashesTestBot' } })
      }
      controller.abort()
      throw new DOMException('Aborted', 'AbortError')
    }

    await expect(
      pairTelegram(
        TEST_TOKEN,
        () => {},
        async () => true,
        controller.signal,
        { fetch: fakeFetch },
      ),
    ).rejects.toMatchObject({
      name: 'TelegramPairingError',
      reason: 'aborted',
    })
  })

  it('generates unique URL-safe random nonces when none is supplied', async () => {
    const urls: string[] = []
    for (let i = 0; i < 2; i += 1) {
      const controller = new AbortController()
      await expect(
        pairTelegram(
          TEST_TOKEN,
          (url) => {
            urls.push(url)
            controller.abort()
          },
          async () => true,
          controller.signal,
          {
            fetch: async () =>
              jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: 'DashesTestBot' } }),
          },
        ),
      ).rejects.toMatchObject({ reason: 'aborted' })
    }

    expect(urls[0]).toMatch(/^https:\/\/t\.me\/DashesTestBot\?start=[A-Za-z0-9_-]{32}$/)
    expect(urls[1]).toMatch(/^https:\/\/t\.me\/DashesTestBot\?start=[A-Za-z0-9_-]{32}$/)
    expect(urls[0]).not.toBe(urls[1])
  })
})
