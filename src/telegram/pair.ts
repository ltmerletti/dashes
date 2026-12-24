import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  assertValidToken,
  BotApiClient,
  computeBackoffMs,
  defaultSleep,
  telegramMessageSchema,
} from './api.js'
import { TelegramApiError, TelegramPairingError } from './errors.js'

const DEFAULT_PAIR_TTL_MS = 5 * 60_000
const DEFAULT_PAIR_POLL_TIMEOUT_SECONDS = 30
const DEFAULT_BASE_BACKOFF_MS = 500
const DEFAULT_MAX_BACKOFF_MS = 10_000
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/
const BOT_USERNAME_PATTERN = /^[A-Za-z0-9_]+$/
const START_COMMAND_PATTERN = /^\/start(?:@([A-Za-z0-9_]+))?[ \t]+([A-Za-z0-9_-]+)$/

export interface PairingIdentity {
  chatId: string
  userId: string
}

export interface PairResult {
  chatId: string
  userId: string
  offset: number
}

export interface PairTelegramOptions {
  apiBaseUrl?: string
  fetch?: typeof globalThis.fetch
  ttlMs?: number
  pollTimeoutSeconds?: number
  nonce?: string
  now?: () => number
  baseBackoffMs?: number
  maxBackoffMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

function generateNonce(): string {
  return randomBytes(24).toString('base64url')
}

function noncesEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) {
    return false
  }
  return timingSafeEqual(a, b)
}

function extractMatchingIdentity(
  rawMessage: unknown,
  botUsername: string,
  expectedNonce: string,
): (PairingIdentity & { name: string }) | undefined {
  const parsed = telegramMessageSchema.safeParse(rawMessage)
  if (!parsed.success) {
    return undefined
  }

  const message = parsed.data
  if (message.chat.type !== 'private') {
    return undefined
  }
  if (message.from === undefined || message.from.is_bot === true) {
    return undefined
  }
  if (message.text === undefined) {
    return undefined
  }

  const match = START_COMMAND_PATTERN.exec(message.text)
  if (match === null) {
    return undefined
  }

  const targetBot = match[1]
  const candidateNonce = match[2]
  if (targetBot !== undefined && targetBot.toLowerCase() !== botUsername.toLowerCase()) {
    return undefined
  }
  if (candidateNonce === undefined || !noncesEqual(expectedNonce, candidateNonce)) {
    return undefined
  }

  const { id, username, first_name, last_name } = message.from
  const shown = [first_name, last_name, username && `(@${username})`].filter(Boolean).join(' ')
  // Anyone can pick any name, so it must not be able to change what the terminal shows.
  const name = shown.replace(/\p{C}/gu, '') || `user ${id}`
  return { chatId: String(message.chat.id), userId: String(id), name }
}

export async function pairTelegram(
  token: string,
  showLink: (url: string) => void,
  confirm: (identity: PairingIdentity, name: string) => Promise<boolean>,
  signal: AbortSignal,
  options?: PairTelegramOptions,
): Promise<PairResult> {
  assertValidToken(token)
  if (signal.aborted) {
    throw new TelegramPairingError('aborted', 'Pairing cancelled')
  }

  const ttlMs = options?.ttlMs ?? DEFAULT_PAIR_TTL_MS
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError('ttlMs must be a positive finite number')
  }

  const pollTimeoutSeconds = options?.pollTimeoutSeconds ?? DEFAULT_PAIR_POLL_TIMEOUT_SECONDS
  if (!Number.isInteger(pollTimeoutSeconds) || pollTimeoutSeconds < 0) {
    throw new RangeError('pollTimeoutSeconds must be a non-negative integer')
  }

  const nonce = options?.nonce ?? generateNonce()
  if (!NONCE_PATTERN.test(nonce)) {
    throw new RangeError('nonce must be 16-64 URL-safe base64 characters')
  }

  const baseBackoffMs = options?.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS
  const maxBackoffMs = options?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
  if (!Number.isFinite(baseBackoffMs) || baseBackoffMs < 0) {
    throw new RangeError('baseBackoffMs must be a non-negative number')
  }
  if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < baseBackoffMs) {
    throw new RangeError('maxBackoffMs must be >= baseBackoffMs')
  }

  const now = options?.now ?? Date.now
  const sleep = options?.sleep ?? defaultSleep
  const api = new BotApiClient({
    token,
    ...(options?.apiBaseUrl !== undefined ? { apiBaseUrl: options.apiBaseUrl } : {}),
    ...(options?.fetch !== undefined ? { fetch: options.fetch } : {}),
  })

  let bot
  try {
    bot = await api.getMe(signal)
  } catch (error) {
    if (signal.aborted) {
      throw new TelegramPairingError('aborted', 'Pairing cancelled', { cause: error })
    }
    if (error instanceof TelegramApiError && (error.status === 401 || error.status === 404)) {
      throw new TelegramPairingError('invalid_token', 'Telegram bot token was rejected', {
        cause: error,
      })
    }
    throw new TelegramPairingError('api_error', 'Failed to verify Telegram bot identity', {
      cause: error,
    })
  }

  if (!BOT_USERNAME_PATTERN.test(bot.username)) {
    throw new TelegramPairingError('invalid_response', 'Telegram bot username has unexpected format')
  }

  if (signal.aborted) {
    throw new TelegramPairingError('aborted', 'Pairing cancelled')
  }

  const expiresAt = now() + ttlMs
  showLink(`https://t.me/${bot.username}?start=${nonce}`)

  let offset = 0
  let consecutiveErrors = 0

  while (!signal.aborted) {
    const remainingMs = expiresAt - now()
    if (remainingMs <= 0) {
      throw new TelegramPairingError('expired', 'Pairing link expired before completion')
    }

    const timeout = Math.min(pollTimeoutSeconds, Math.max(0, Math.floor(remainingMs / 1000)))
    let updates
    try {
      updates = await api.getUpdates(
        {
          offset,
          timeout,
          allowedUpdates: ['message'],
        },
        signal,
      )
    } catch (error) {
      if (signal.aborted) {
        throw new TelegramPairingError('aborted', 'Pairing cancelled', { cause: error })
      }
      if (error instanceof TelegramApiError && (error.status === 401 || error.status === 404)) {
        throw new TelegramPairingError('invalid_token', 'Telegram bot token was rejected', {
          cause: error,
        })
      }
      const retryAfter = error instanceof TelegramApiError ? error.retryAfterSeconds : undefined
      const delayMs = computeBackoffMs(consecutiveErrors, baseBackoffMs, maxBackoffMs, retryAfter)
      const waitMs = Math.min(delayMs, Math.max(0, expiresAt - now()))
      consecutiveErrors += 1
      await sleep(waitMs, signal)
      continue
    }

    consecutiveErrors = 0
    if (now() >= expiresAt) {
      throw new TelegramPairingError('expired', 'Pairing link expired before completion')
    }

    const ordered = [...updates].sort((a, b) => a.update_id - b.update_id)
    for (const update of ordered) {
      if (update.update_id < offset) {
        continue
      }
      offset = update.update_id + 1

      const found = extractMatchingIdentity(update.message, bot.username, nonce)
      if (found === undefined) {
        continue
      }
      const { name, ...identity } = found

      if (signal.aborted) {
        throw new TelegramPairingError('aborted', 'Pairing cancelled')
      }
      if (now() >= expiresAt) {
        throw new TelegramPairingError('expired', 'Pairing link expired before confirmation')
      }

      const approved = await confirm(identity, name)

      if (signal.aborted) {
        throw new TelegramPairingError('aborted', 'Pairing cancelled')
      }
      if (now() >= expiresAt) {
        throw new TelegramPairingError('expired', 'Pairing link expired before confirmation completed')
      }
      if (!approved) {
        throw new TelegramPairingError(
          'rejected',
          'Pairing rejected locally; start a new pairing attempt with a fresh link',
        )
      }

      return {
        chatId: identity.chatId,
        userId: identity.userId,
        offset,
      }
    }
  }

  throw new TelegramPairingError('aborted', 'Pairing cancelled')
}
