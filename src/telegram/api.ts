import { z } from 'zod'
import type { Picture } from '../picture.js'
import { connectFetch, NOT_CONNECTED } from './request.js'
import { redactToken, TelegramApiError, TelegramError, TelegramSendError } from './errors.js'

export const DEFAULT_TELEGRAM_API_BASE_URL = 'https://api.telegram.org'
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096
export const TELEGRAM_MAX_CAPTION_LENGTH = 1024

const TOKEN_PATTERN = /^[^\s/?#\\]+$/

const envelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error_code: z.number().int().optional(),
  description: z.string().optional(),
  parameters: z
    .object({
      retry_after: z.number().positive().optional(),
    })
    .optional(),
})

export const telegramUserSchema = z.object({
  id: z.number().int(),
  is_bot: z.boolean().optional(),
  username: z.string().optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
})

export const telegramChatSchema = z.object({
  id: z.number().int(),
  type: z.string(),
})

const fileSchema = z.object({ file_id: z.string(), file_size: z.number().optional() })

export const telegramMessageSchema = z.object({
  message_id: z.number().int(),
  date: z.number().int().optional(),
  chat: telegramChatSchema,
  from: telegramUserSchema.optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  /** The same photo in several sizes. */
  photo: z.array(fileSchema).optional(),
  document: fileSchema.extend({ mime_type: z.string().optional() }).optional(),
  voice: z.unknown().optional(),
  audio: z.unknown().optional(),
  video: z.unknown().optional(),
  video_note: z.unknown().optional(),
  /** Shared by photos that were sent together. Each arrives as a message of its own. */
  media_group_id: z.string().optional(),
  reply_to_message: z
    .object({
      message_id: z.number().int(),
    })
    .optional(),
  /** What the owner selected in the message they reply to. */
  quote: z.object({ text: z.string() }).optional().catch(undefined),
})

export const telegramUpdateSchema = z.object({
  update_id: z.number().int().nonnegative(),
  message: z.unknown().optional(),
})

const getMeResultSchema = z.object({
  id: z.number().int(),
  is_bot: z.literal(true),
  username: z.string().min(1),
})

const sendMessageResultSchema = z.object({
  message_id: z.number().int(),
})

const getFileResultSchema = z.object({ file_path: z.string() })

const getUpdatesResultSchema = z.array(telegramUpdateSchema)

export type TelegramUpdate = z.infer<typeof telegramUpdateSchema>
export type TelegramMessage = z.infer<typeof telegramMessageSchema>
export type TelegramBotInfo = z.infer<typeof getMeResultSchema>

export interface BotApiClientOptions {
  token: string
  apiBaseUrl?: string
  fetch?: typeof globalThis.fetch
}

export function assertValidToken(token: string): void {
  if (token.length === 0 || !TOKEN_PATTERN.test(token)) {
    throw new TelegramError('Invalid Telegram bot token format')
  }
}

export function assertValidId(value: string, label: string): void {
  if (value.trim().length === 0 || /\s/.test(value)) {
    throw new RangeError(`Invalid Telegram ${label}`)
  }
}

export function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function computeBackoffMs(
  attempt: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
  retryAfterSeconds?: number,
): number {
  if (retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    return Math.min(maxBackoffMs, Math.ceil(retryAfterSeconds * 1000))
  }
  const exp = Math.min(attempt, 10)
  return Math.min(maxBackoffMs, baseBackoffMs * 2 ** exp)
}

function parseRetryAfterHeader(response: Response): number | undefined {
  const header = response.headers.get('retry-after')
  if (header === null) {
    return undefined
  }
  const seconds = Number(header.trim())
  if (Number.isFinite(seconds) && seconds > 0) {
    return seconds
  }
  return undefined
}

const NO_CONNECTION = new Set([
  NOT_CONNECTED,
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'UND_ERR_CONNECT_TIMEOUT',
])

/** True if the request cannot have reached the server. */
function neverConnected(error: unknown): boolean {
  const { code, cause, errors } = (error ?? {}) as { code?: string; cause?: unknown; errors?: unknown[] }
  if (code !== undefined && NO_CONNECTION.has(code)) return true
  if (Array.isArray(errors) && errors.length > 0) return errors.every(neverConnected)
  return cause !== undefined && neverConnected(cause)
}

function parseJsonBody(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown }
  } catch {
    return { ok: false }
  }
}

function uploadForm(chatId: string, caption: string, { type, data, name }: Picture): FormData {
  const form = new FormData()
  form.set('chat_id', chatId)
  form.set('caption', caption)
  const bytes = new Blob([Buffer.from(data, 'base64')], { type })
  if (name) form.set('document', bytes, name)
  else form.set('photo', bytes, `photo.${type.split('/')[1]}`)
  return form
}

function sanitizeCause(cause: unknown, token: string): unknown {
  if (cause instanceof Error) {
    const clean = new Error(redactToken(cause.message, token))
    clean.name = cause.name
    return clean
  }
  if (typeof cause === 'string') {
    return redactToken(cause, token)
  }
  return undefined
}

export class BotApiClient {
  private readonly token: string
  private readonly baseUrl: string
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(options: BotApiClientOptions) {
    assertValidToken(options.token)
    this.token = options.token
    const rawBase = options.apiBaseUrl ?? DEFAULT_TELEGRAM_API_BASE_URL
    this.baseUrl = rawBase.replace(/\/+$/, '')
    this.fetchImpl = options.fetch ?? connectFetch
  }

  private methodUrl(method: string): string {
    return `${this.baseUrl}/bot${this.token}/${method}`
  }

  private sanitize(text: string): string {
    return redactToken(text, this.token)
  }

  private async request(
    method: string,
    body: Record<string, unknown> | FormData,
    signal: AbortSignal,
  ): Promise<{ response: Response; raw: string }> {
    const form = body instanceof FormData
    const response = await this.fetchImpl(this.methodUrl(method), {
      method: 'POST',
      ...(form ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      redirect: 'error',
      signal,
    })
    const raw = await response.text()
    return { response, raw }
  }

  private async callReadMethod<T>(
    method: string,
    body: Record<string, unknown>,
    resultSchema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<T> {
    let response: Response
    let raw: string
    try {
      ;({ response, raw } = await this.request(method, body, signal))
    } catch (cause) {
      const safeCause = sanitizeCause(cause, this.token)
      throw new TelegramApiError(this.sanitize(`Telegram ${method} request failed`), {
        ...(safeCause !== undefined ? { cause: safeCause } : {}),
      })
    }

    const parsedJson = parseJsonBody(raw)
    if (!parsedJson.ok) {
      const retryAfterSeconds = parseRetryAfterHeader(response)
      throw new TelegramApiError(`Telegram ${method} returned invalid JSON (HTTP ${response.status})`, {
        status: response.status,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      })
    }

    const envelope = envelopeSchema.safeParse(parsedJson.value)
    if (!envelope.success) {
      throw new TelegramApiError(`Telegram ${method} returned malformed envelope (HTTP ${response.status})`, {
        status: response.status,
      })
    }

    if (!response.ok || !envelope.data.ok) {
      const errorCode = envelope.data.error_code
      const retryAfterSeconds = envelope.data.parameters?.retry_after ?? parseRetryAfterHeader(response)
      const description =
        envelope.data.description !== undefined ? this.sanitize(envelope.data.description) : undefined
      const detail = description ?? `HTTP ${response.status}`
      throw new TelegramApiError(`Telegram ${method} failed: ${detail}`, {
        status: response.status,
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      })
    }

    const parsedResult = resultSchema.safeParse(envelope.data.result)
    if (!parsedResult.success) {
      throw new TelegramApiError(`Telegram ${method} returned invalid result payload`, {
        status: response.status,
      })
    }
    return parsedResult.data
  }

  getMe(signal: AbortSignal): Promise<TelegramBotInfo> {
    return this.callReadMethod('getMe', {}, getMeResultSchema, signal)
  }

  getUpdates(
    params: { offset: number; timeout: number; allowedUpdates?: readonly string[] },
    signal: AbortSignal,
  ): Promise<TelegramUpdate[]> {
    return this.callReadMethod(
      'getUpdates',
      {
        offset: params.offset,
        timeout: params.timeout,
        allowed_updates: params.allowedUpdates ?? ['message'],
      },
      getUpdatesResultSchema,
      signal,
    )
  }

  /** Downloads a file that the owner sent. */
  async getFile(fileId: string, signal: AbortSignal): Promise<Uint8Array> {
    const { file_path } = await this.callReadMethod('getFile', { file_id: fileId }, getFileResultSchema, signal)
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/file/bot${this.token}/${file_path}`, {
        redirect: 'error',
        signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return new Uint8Array(await response.arrayBuffer())
    } catch (cause) {
      const safeCause = sanitizeCause(cause, this.token)
      throw new TelegramApiError('Telegram file download failed', {
        ...(safeCause !== undefined ? { cause: safeCause } : {}),
      })
    }
  }

  /** Works on the owner's messages too, for two days after they were sent. */
  async deleteMessage(chatId: string, messageId: string, signal: AbortSignal): Promise<void> {
    const params = { chat_id: chatId, message_id: Number(messageId) }
    await this.callReadMethod('deleteMessage', params, z.literal(true), signal)
  }

  /** Telegram shows this for five seconds, or until the next message. */
  async sendTyping(chatId: string, signal: AbortSignal): Promise<void> {
    await this.callReadMethod('sendChatAction', { chat_id: chatId, action: 'typing' }, z.literal(true), signal)
  }

  /** Fills the menu next to the text box. */
  async setCommands(commands: { command: string; description: string }[], signal: AbortSignal): Promise<void> {
    await this.callReadMethod('setMyCommands', { commands }, z.literal(true), signal)
  }

  async sendMessage(
    params: { chatId: string; text: string; picture?: Picture },
    signal: AbortSignal,
  ): Promise<{ messageId: string }> {
    assertValidId(params.chatId, 'chatId')
    const { chatId, text, picture } = params
    const method = picture?.name ? 'sendDocument' : picture ? 'sendPhoto' : 'sendMessage'
    const limit = picture ? TELEGRAM_MAX_CAPTION_LENGTH : TELEGRAM_MAX_MESSAGE_LENGTH

    if (text.trim().length === 0) {
      throw new TelegramSendError('rejected', 'Message text must not be empty')
    }
    if (text.length > limit) {
      throw new TelegramSendError('rejected', `Message text exceeds Telegram limit of ${limit} characters`)
    }
    if (signal.aborted) {
      throw new TelegramSendError('unsent', 'Send aborted before request started')
    }

    let response: Response
    let raw: string
    try {
      ;({ response, raw } = await this.request(
        method,
        picture ? uploadForm(chatId, text, picture) : { chat_id: chatId, text },
        signal,
      ))
    } catch (cause) {
      const safeCause = sanitizeCause(cause, this.token)
      const outcome = neverConnected(cause) ? 'unsent' : 'uncertain'
      throw new TelegramSendError(
        outcome,
        this.sanitize(`Telegram ${method} failed, ${outcome}`),
        { ...(safeCause !== undefined ? { cause: safeCause } : {}) },
      )
    }

    const isUncertainStatus = response.status === 408 || response.status >= 500
    const parsedJson = parseJsonBody(raw)

    if (!parsedJson.ok) {
      throw new TelegramSendError(
        isUncertainStatus || response.ok ? 'uncertain' : 'rejected',
        `Telegram ${method} returned invalid JSON (HTTP ${response.status})`,
        { status: response.status },
      )
    }

    const envelope = envelopeSchema.safeParse(parsedJson.value)
    if (!envelope.success) {
      throw new TelegramSendError(
        isUncertainStatus || response.ok ? 'uncertain' : 'rejected',
        `Telegram ${method} returned malformed envelope (HTTP ${response.status})`,
        { status: response.status },
      )
    }

    if (!response.ok || !envelope.data.ok) {
      const errorCode = envelope.data.error_code
      const description =
        envelope.data.description !== undefined ? this.sanitize(envelope.data.description) : undefined
      const retryAfterSeconds = envelope.data.parameters?.retry_after ?? parseRetryAfterHeader(response)
      const outcome =
        isUncertainStatus || (errorCode !== undefined && errorCode >= 500)
          ? 'uncertain'
          : response.status === 429
            ? 'unsent'
            : 'rejected'
      const detail = description ?? `HTTP ${response.status}`
      throw new TelegramSendError(outcome, `Telegram ${method} ${outcome}: ${detail}`, {
        status: response.status,
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      })
    }

    const parsedResult = sendMessageResultSchema.safeParse(envelope.data.result)
    if (!parsedResult.success) {
      throw new TelegramSendError('uncertain', `Telegram ${method} succeeded without a valid message_id`, {
        status: response.status,
      })
    }

    return { messageId: String(parsedResult.data.message_id) }
  }
}
