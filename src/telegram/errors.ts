/** Remove raw and URL-encoded occurrences of a bot token from diagnostic text. */
export function redactToken(text: string, token: string): string {
  if (token.length === 0) {
    return text
  }
  let sanitized = text.split(token).join('[REDACTED]')
  const encoded = encodeURIComponent(token)
  if (encoded !== token) {
    sanitized = sanitized.split(encoded).join('[REDACTED]')
  }
  return sanitized
}

export class TelegramError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TelegramError'
  }
}

/** `rejected`: sending the same text again cannot work. `unsent`: it did not go out, so try again later. */
export type TelegramSendOutcome = 'rejected' | 'unsent' | 'uncertain'

export class TelegramSendError extends TelegramError {
  readonly outcome: TelegramSendOutcome
  readonly status?: number
  readonly errorCode?: number
  readonly description?: string
  readonly retryAfterSeconds?: number

  constructor(
    outcome: TelegramSendOutcome,
    message: string,
    details?: {
      status?: number
      errorCode?: number
      description?: string
      retryAfterSeconds?: number
      cause?: unknown
    },
  ) {
    super(message, details?.cause !== undefined ? { cause: details.cause } : undefined)
    this.name = 'TelegramSendError'
    this.outcome = outcome
    if (details?.status !== undefined) this.status = details.status
    if (details?.errorCode !== undefined) this.errorCode = details.errorCode
    if (details?.description !== undefined) this.description = details.description
    if (details?.retryAfterSeconds !== undefined) this.retryAfterSeconds = details.retryAfterSeconds
  }
}

export class TelegramApiError extends TelegramError {
  readonly status?: number
  readonly errorCode?: number
  readonly retryAfterSeconds?: number

  constructor(
    message: string,
    details?: {
      status?: number
      errorCode?: number
      retryAfterSeconds?: number
      cause?: unknown
    },
  ) {
    super(message, details?.cause !== undefined ? { cause: details.cause } : undefined)
    this.name = 'TelegramApiError'
    if (details?.status !== undefined) this.status = details.status
    if (details?.errorCode !== undefined) this.errorCode = details.errorCode
    if (details?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = details.retryAfterSeconds
    }
  }
}

export type TelegramPairingErrorReason =
  'expired' | 'rejected' | 'aborted' | 'invalid_token' | 'api_error' | 'invalid_response'

export class TelegramPairingError extends TelegramError {
  readonly reason: TelegramPairingErrorReason

  constructor(reason: TelegramPairingErrorReason, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TelegramPairingError'
    this.reason = reason
  }
}
