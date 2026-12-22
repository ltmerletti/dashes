/** One paired conversation per channel. Persist acceptance before advancing the offset. */
export interface Inbound {
  updateId: number
  messageId: string
  text: string
  replyTo?: string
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
  send(text: string, signal: AbortSignal): Promise<{ messageId: string }>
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
 * Resolve with a short receipt for the model. Reject to refuse, with a message that says how to fix it.
 */
export type ToolHandler = (name: string, args: unknown) => Promise<string>

/** Extras a Job can be given on top of a shell. */
export type WorkerTool = 'browser'

export interface TurnInput {
  role: 'main' | 'worker'
  requestId: string
  prompt: string
  threadId?: string
  jobId?: string
  /** For a worker. */
  tools?: WorkerTool[]
  /** For a worker that is in charge of a repeating Job and has helpers. */
  lead?: boolean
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
  /** In dollars, helpers included. Missing if it is not known. An error can carry it too. */
  cost?: number
  /**
   * Present when the turn holds a workspace. The caller must call it exactly once, after checking the
   * report and Job revision and before committing the result. True saves the files for the next run,
   * false discards them. A rejection means the files were not saved.
   */
  settle?(accepted: boolean): Promise<void>
}

export interface AgentRuntime {
  /** `onTool` is only called while the turn is running. */
  run(input: TurnInput, signal: AbortSignal, onTool: ToolHandler): Promise<TurnResult>
}
