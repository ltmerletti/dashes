import type { Picture } from './picture.js'

/** One paired conversation per channel. Persist acceptance before advancing the offset. */
export interface Inbound {
  updateId: number
  messageId: string
  /** Empty for a photo sent without words. */
  text: string
  replyTo?: string
  /** The part of the message in `replyTo` that they picked out. */
  quote?: string
  pictures?: Picture[]
  /** Set if there was something in it that could not be read, such as a voice message. */
  unread?: string
}

/** An offset is forgotten after this long without a message, because the channel may renumber. */
export const OFFSET_LIFETIME_MS = 2 * 24 * 60 * 60_000

/**
 * What `Channel.send` may put on its error. `unsent`: it did not go out, so it is sent again later.
 * Anything else means it may have gone out or never can, so the owner is told instead.
 */
export interface SendFailure {
  outcome?: string
  retryAfterSeconds?: number
}

export interface Channel {
  receive(offset: number, accept: (event: Inbound) => Promise<void>, signal: AbortSignal): Promise<void>
  /** With a picture or a file, the text is its caption. */
  send(text: string, signal: AbortSignal, picture?: Picture): Promise<{ messageId: string }>
  /** Deletes a message of the owner, if the channel can. */
  remove?(messageId: string, signal: AbortSignal): Promise<void>
  /** Whether the owner wrote a message after one of ours. One that was held up can come in later than it was written. */
  follows?(theirs: string, ours: string): boolean
  /** Shows the owner for a few seconds that something is coming. */
  typing?(signal: AbortSignal): Promise<void>
  /** Offers commands in the app, by name. */
  offer?(commands: Record<string, string>, signal: AbortSignal): Promise<void>
}

/** A tool Dashes gives the agent. The set for each role is fixed when the service starts. */
export interface ToolSpec {
  name: string
  description: string
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>
}

/**
 * Handles one tool call made during a turn. The arguments are whatever the model sent, so validate them.
 * Resolve with a short receipt for the model, or a picture for it to look at. Reject to refuse, with a
 * message that says how to fix it.
 */
export type ToolHandler = (name: string, args: unknown) => Promise<string | Picture>

/**
 * Hears of a call by a worker that would change something in an account of the owner. It has not been made.
 * Returns what the worker is told, or throws to refuse it.
 */
export type ChangeHandler = (connection: string, tool: string, args: Record<string, unknown>) => string

/** Extras a Job can be given on top of a shell. */
export type WorkerTool = 'browser'

/** The sites a run may sign in to, and when the owner last asked for something from that Job. */
export interface LoginGrant {
  sites: string[]
  askedAt: number
}

export interface TurnInput {
  role: 'main' | 'worker'
  requestId: string
  prompt: string
  threadId?: string
  jobId?: string
  /** For a worker. */
  tools?: WorkerTool[]
  /** For a worker that may use an account of the owner. */
  logins?: LoginGrant
  /** For a worker that may use connections of the owner, by name. */
  connections?: string[]
  /** For a worker that is in charge of a repeating Job and has helpers. */
  lead?: boolean
  /** Put into a worker's files before it starts. Paths are inside its workspace. */
  files?: { path: string; data: string }[]
  /** What the thread is called in T3. */
  title?: string
}

/** What Dashes itself saw a worker do in its sandbox. The worker cannot edit this. */
export interface Activity {
  commands: number
  failedCommands: number
}

export interface TurnResult {
  threadId: string
  runId: string
  /** The agent's last message. Empty if it ended without one. */
  text: string
  activity?: Activity
  /** The pictures and files its last report named. */
  pictures?: (Picture & { caption: string })[]
  /** In dollars, helpers included. Missing if it is not known. An error can carry it too. */
  cost?: number
  /** Some of the cost was worked out from list prices, because the agent counted $0, as on a subscription. */
  listPrice?: boolean
  /**
   * Present when the turn holds a workspace. The caller must call it exactly once, after checking the
   * report and Job revision and before committing the result. True saves the files for the next run,
   * false discards them. A rejection means the files were not saved.
   */
  settle?(accepted: boolean): Promise<void>
}

export interface CheckResult {
  exitCode: number
  stdout: string
  stderr: string
  /** Call it exactly once. True saves the Job's files, false discards the changes. Rejects if they were not saved. */
  settle(accepted: boolean): Promise<void>
}

export interface AgentRuntime {
  /** Both handlers are only called while the turn is running. */
  run(input: TurnInput, signal: AbortSignal, onTool: ToolHandler, onChange?: ChangeHandler): Promise<TurnResult>
  /** Runs one command in a Job's sandbox, without an agent. */
  check(
    input: { jobId: string; tools: WorkerTool[]; connections?: string[]; command: string },
    signal: AbortSignal,
  ): Promise<CheckResult>
  /** Deletes the files of a Job. Rejects while a run still has them. */
  forget(jobId: string): Promise<void>
}
