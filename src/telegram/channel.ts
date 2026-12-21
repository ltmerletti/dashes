import { OFFSET_LIFETIME_MS, type Channel, type Inbound } from '../contracts.js'
import { assertValidId, BotApiClient, computeBackoffMs, defaultSleep, telegramMessageSchema } from './api.js'
import { TelegramApiError } from './errors.js'

const DEFAULT_POLL_TIMEOUT_SECONDS = 30
const DEFAULT_BASE_BACKOFF_MS = 500
const DEFAULT_MAX_BACKOFF_MS = 30_000

export interface TelegramChannelOptions {
  token: string
  chatId: string
  userId: string
  apiBaseUrl?: string
  fetch?: typeof globalThis.fetch
  pollTimeoutSeconds?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  onPollError?: (error: unknown) => void
}

function isFatalPollError(error: unknown): boolean {
  return error instanceof TelegramApiError && (error.status === 401 || error.status === 404)
}

export class TelegramChannel implements Channel {
  private readonly api: BotApiClient
  private readonly chatId: string
  private readonly userId: string
  private readonly pollTimeoutSeconds: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly onPollError: ((error: unknown) => void) | undefined

  constructor(options: TelegramChannelOptions) {
    assertValidId(options.chatId, 'chatId')
    assertValidId(options.userId, 'userId')

    const pollTimeoutSeconds = options.pollTimeoutSeconds ?? DEFAULT_POLL_TIMEOUT_SECONDS
    if (!Number.isInteger(pollTimeoutSeconds) || pollTimeoutSeconds < 0) {
      throw new RangeError('pollTimeoutSeconds must be a non-negative integer')
    }

    const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS
    const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
    if (!Number.isFinite(baseBackoffMs) || baseBackoffMs < 0) {
      throw new RangeError('baseBackoffMs must be a non-negative number')
    }
    if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < baseBackoffMs) {
      throw new RangeError('maxBackoffMs must be >= baseBackoffMs')
    }

    this.api = new BotApiClient({
      token: options.token,
      ...(options.apiBaseUrl !== undefined ? { apiBaseUrl: options.apiBaseUrl } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    })
    this.chatId = options.chatId
    this.userId = options.userId
    this.pollTimeoutSeconds = pollTimeoutSeconds
    this.baseBackoffMs = baseBackoffMs
    this.maxBackoffMs = maxBackoffMs
    this.sleep = options.sleep ?? defaultSleep
    this.onPollError = options.onPollError
  }

  async receive(
    offset: number,
    accept: (event: Inbound) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError('offset must be a non-negative safe integer')
    }

    let nextOffset = offset
    let lastUpdate = Date.now()
    let consecutiveErrors = 0

    while (!signal.aborted) {
      // After a quiet week Telegram may start again from a lower number. It has forgotten every update
      // confirmed so far, so asking without an offset repeats nothing.
      if (Date.now() - lastUpdate > OFFSET_LIFETIME_MS) nextOffset = 0
      let updates
      try {
        updates = await this.api.getUpdates(
          {
            offset: nextOffset,
            timeout: this.pollTimeoutSeconds,
            allowedUpdates: ['message'],
          },
          // A connection that died while the computer slept would otherwise hang for minutes.
          AbortSignal.any([signal, AbortSignal.timeout((this.pollTimeoutSeconds + 15) * 1000)]),
        )
      } catch (error) {
        if (signal.aborted) {
          return
        }
        if (isFatalPollError(error)) {
          throw error
        }
        this.onPollError?.(error)
        const retryAfter = error instanceof TelegramApiError ? error.retryAfterSeconds : undefined
        const delayMs = computeBackoffMs(consecutiveErrors, this.baseBackoffMs, this.maxBackoffMs, retryAfter)
        consecutiveErrors += 1
        await this.sleep(delayMs, signal)
        continue
      }

      consecutiveErrors = 0
      if (updates.length > 0) lastUpdate = Date.now()
      const ordered = [...updates].sort((a, b) => a.update_id - b.update_id)

      for (const update of ordered) {
        if (signal.aborted) {
          return
        }
        if (update.update_id < nextOffset) {
          continue
        }

        const inbound = this.toInbound(update.update_id, update.message)
        if (inbound === undefined) {
          nextOffset = update.update_id + 1
          continue
        }

        await accept(inbound)
        nextOffset = update.update_id + 1
      }
    }
  }

  send(text: string, signal: AbortSignal): Promise<{ messageId: string }> {
    return this.api.sendMessage({ chatId: this.chatId, text }, signal)
  }

  private toInbound(updateId: number, rawMessage: unknown): Inbound | undefined {
    const parsed = telegramMessageSchema.safeParse(rawMessage)
    if (!parsed.success) {
      return undefined
    }

    const message = parsed.data
    if (message.chat.type !== 'private') {
      return undefined
    }
    if (String(message.chat.id) !== this.chatId) {
      return undefined
    }
    if (message.from === undefined || message.from.is_bot === true) {
      return undefined
    }
    if (String(message.from.id) !== this.userId) {
      return undefined
    }
    if (message.text === undefined) {
      return undefined
    }

    const inbound: Inbound = {
      updateId,
      messageId: String(message.message_id),
      text: message.text,
    }
    if (message.reply_to_message !== undefined) {
      inbound.replyTo = String(message.reply_to_message.message_id)
    }
    return inbound
  }
}
