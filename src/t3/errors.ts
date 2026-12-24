import { McpError } from '../mcp.js'

export type T3ErrorCode =
  | 'invalid_input'
  | 'duplicate_request'
  | 'probe_failed'
  | 'unauthorized'
  | 'unavailable'
  | 'rejected'
  | 'policy_mismatch'
  | 'project_mismatch'
  | 'needs_input'
  | 'correlation'
  | 'run_failed'
  | 'timeout'
  | 'aborted'

/**
 * What this call knows about the turn. `unknown` means T3 may have accepted it.
 * A retry of an operation submitted earlier can still report `not_submitted`.
 */
export type Submission = 'not_submitted' | 'unknown' | 'submitted'

export interface T3ErrorDetails {
  submission?: Submission
  threadId?: string
  runId?: string
  runStatus?: string
  /** With `project_mismatch`: the project this request already runs in. */
  projectId?: string
  /** T3 accepted an interrupt request. The run may still take time to stop. */
  interruptRequested?: boolean
  cause?: unknown
}

export class T3RuntimeError extends Error {
  readonly code: T3ErrorCode
  readonly submission: Submission
  readonly threadId?: string
  readonly runId?: string
  readonly runStatus?: string
  readonly projectId?: string
  readonly interruptRequested?: boolean

  constructor(code: T3ErrorCode, message: string, details: T3ErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'T3RuntimeError'
    this.code = code
    this.submission = details.submission ?? 'not_submitted'
    if (details.threadId !== undefined) this.threadId = details.threadId
    if (details.runId !== undefined) this.runId = details.runId
    if (details.runStatus !== undefined) this.runStatus = details.runStatus
    if (details.projectId !== undefined) this.projectId = details.projectId
    if (details.interruptRequested !== undefined) this.interruptRequested = details.interruptRequested
  }
}

/** Abort reason for a shutdown that should leave the T3 run going. */
export class T3Detach extends Error {
  constructor(message = 'Detached from the T3 run') {
    super(message)
    this.name = 'T3Detach'
  }
}

export function toRuntimeError(cause: unknown, details: T3ErrorDetails = {}): T3RuntimeError {
  if (cause instanceof T3RuntimeError) return cause
  if (!(cause instanceof McpError))
    return new T3RuntimeError('unavailable', 'The T3 request failed', { ...details, cause })
  // T3 answers 401 before it runs a call, but an earlier attempt may have been accepted.
  const code =
    cause.kind === 'unauthorized' ? 'unauthorized' : cause.kind === 'transport' ? 'unavailable' : 'rejected'
  return new T3RuntimeError(code, cause.message, { ...details, cause })
}
