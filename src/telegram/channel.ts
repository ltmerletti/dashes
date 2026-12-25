import { OFFSET_LIFETIME_MS, type Channel, type Inbound } from '../contracts.js'
import { PICTURE_BYTES, pictureType, type Picture } from '../picture.js'
import {
  assertValidId,
  BotApiClient,
  computeBackoffMs,
  defaultSleep,
  telegramMessageSchema,
  type TelegramMessage,
  type TelegramUpdate,
} from './api.js'
import { TelegramApiError } from './errors.js'

const DEFAULT_POLL_TIMEOUT_SECONDS = 30
const DEFAULT_BASE_BACKOFF_MS = 500
const DEFAULT_MAX_BACKOFF_MS = 30_000
const DOWNLOAD_TRIES = 3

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

      for (const updates of this.together(ordered.filter(({ update_id }) => update_id >= nextOffset))) {
        const inbound = await this.toInbound(updates, signal)
        if (signal.aborted) {
          return
        }
        if (inbound !== undefined) await accept(inbound)
        nextOffset = updates.at(-1)!.update_id + 1
      }
    }
  }

  send(text: string, signal: AbortSignal, picture?: Picture): Promise<{ messageId: string }> {
    return this.api.sendMessage({ chatId: this.chatId, text, ...(picture && { picture }) }, signal)
  }

  /** Telegram counts the messages of a chat in the order it got them. */
  follows(theirs: string, ours: string) {
    return Number(theirs) > Number(ours)
  }

  typing(signal: AbortSignal): Promise<void> {
    return this.api.sendTyping(this.chatId, signal)
  }

  offer(commands: Record<string, string>, signal: AbortSignal): Promise<void> {
    return this.api.setCommands(Object.entries(commands).map(([command, description]) => ({ command, description })), signal)
  }

  remove(messageId: string, signal: AbortSignal): Promise<void> {
    return this.api.deleteMessage(this.chatId, messageId, signal)
  }

  /** Photos sent in one go arrive as separate messages in a row. They are one message to the owner. */
  private together(updates: TelegramUpdate[]): TelegramUpdate[][] {
    const groups: TelegramUpdate[][] = []
    let last: string | undefined
    for (const update of updates) {
      const group = this.ownMessage(update.message)?.media_group_id
      if (group !== undefined && group === last) groups.at(-1)!.push(update)
      else groups.push([update])
      last = group
    }
    return groups
  }

  private async toInbound(updates: TelegramUpdate[], signal: AbortSignal): Promise<Inbound | undefined> {
    const messages = updates.flatMap(({ message }) => this.ownMessage(message) ?? [])
    const [first] = messages
    if (first === undefined) return undefined

    const pictures: Picture[] = []
    let unread: string | undefined
    for (const message of messages) {
      const file = photoIn(message)
      if (file) {
        const picture = await this.download(file, signal)
        if (picture) pictures.push(picture)
        else unread = 'photo'
      } else unread ??= KINDS.find(([kind]) => message[kind] !== undefined)?.[1]
    }
    const text = messages.map((message) => message.text ?? message.caption ?? '').filter(Boolean).join('\n')
    if (!text && !pictures.length && !unread) return undefined

    return {
      updateId: updates.at(-1)!.update_id,
      messageId: String(first.message_id),
      text,
      ...(pictures.length && { pictures }),
      ...(unread && { unread }),
      ...(first.reply_to_message && { replyTo: String(first.reply_to_message.message_id) }),
      ...(first.quote && { quote: first.quote.text }),
    }
  }

  private async download(fileId: string, signal: AbortSignal): Promise<Picture | undefined> {
    for (let attempt = 0; attempt < DOWNLOAD_TRIES && !signal.aborted; attempt++) {
      if (attempt) await this.sleep(computeBackoffMs(attempt, this.baseBackoffMs, this.maxBackoffMs), signal)
      try {
        const bytes = await this.api.getFile(fileId, AbortSignal.any([signal, AbortSignal.timeout(30_000)]))
        const type = pictureType(bytes)
        if (!type || bytes.length > PICTURE_BYTES) return undefined
        return { type, data: Buffer.from(bytes).toString('base64') }
      } catch (error) {
        if (!signal.aborted) this.onPollError?.(error)
      }
    }
  }

  /** The message if the owner wrote it in their private chat. */
  private ownMessage(rawMessage: unknown): TelegramMessage | undefined {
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
    return message
  }
}

/** What the owner is told about messages that cannot be read. */
const KINDS = [
  ['voice', 'voice message'],
  ['audio', 'audio file'],
  ['video', 'video'],
  ['video_note', 'video'],
  ['document', 'file'],
] as const

/** The largest version of a photo that is small enough, or a picture sent as a file. */
function photoIn({ photo = [], document }: TelegramMessage): string | undefined {
  const files = document?.mime_type?.startsWith('image/') ? [document] : photo
  return files.findLast(({ file_size = 0 }) => file_size <= PICTURE_BYTES)?.file_id
}
