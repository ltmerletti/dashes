import { setTimeout as delay } from 'node:timers/promises'
import { posix } from 'node:path'
import { z, type ZodType } from 'zod'
import type { TurnInput, TurnResult } from '../contracts.js'
import { resolveConfig, type ResolvedConfig, type RoleConfig, type T3RuntimeConfig } from './config.js'
import { T3Detach, T3RuntimeError, toRuntimeError, type T3ErrorDetails } from './errors.js'
import { readFinalText } from './final-text.js'
import { abortable, McpClient, McpError } from '../mcp.js'
import * as shape from './schemas.js'

export type { T3RuntimeConfig } from './config.js'
export { T3Detach, T3RuntimeError, type Submission, type T3ErrorCode } from './errors.js'
export {
  loginToT3,
  T3LoginError,
  type T3Access,
  type T3Login,
  type T3LoginErrorCode,
  type T3LoginOptions,
} from './login.js'
export { T3Setup, type AgentProvider } from './setup.js'

const MODE_RANK = ['approval-required', 'auto-accept-edits', 'auto', 'full-access']
const PRINTABLE_ID = /^[\x21-\x7e]{1,200}$/
const MAX_PROMPT_CHARS = 120_000

export interface T3ProbeReport {
  environmentId: string
  serverVersion: string
  /** The highest mode the sign-in may start. */
  runtimeModeLimit: string
}

interface Run {
  threadId: string
  runId: string
}

/** Runs Dashes turns as T3 threads. See docs/t3.md before connecting it to anything. */
export class T3Runtime {
  readonly #config: Omit<ResolvedConfig, 'token'>
  readonly #mcp: McpClient
  readonly #inFlight = new Set<string>()
  #probed: { generation: number; mainRoot: string } | undefined

  constructor(config: T3RuntimeConfig) {
    const { token, ...rest } = resolveConfig(config)
    this.#config = rest
    this.#mcp = new McpClient(rest.endpoint, token)
  }

  /** Checks the environment, version, tools, projects and model route. It changes nothing in T3. */
  async probe(signal?: AbortSignal): Promise<T3ProbeReport> {
    try {
      return await this.#probe(signal)
    } catch (cause) {
      if (signal?.aborted)
        throw new T3RuntimeError('aborted', 'Aborted during the T3 probe', { cause: signal.reason })
      throw toRuntimeError(cause)
    }
  }

  /** `onThread` hears the thread as soon as T3 accepts the turn. */
  async run(input: TurnInput, signal: AbortSignal, onThread?: (threadId: string) => void): Promise<TurnResult> {
    this.#validate(input)
    const key = `dashes:${input.role}:${input.requestId}`
    if (this.#inFlight.has(key)) {
      throw new T3RuntimeError('duplicate_request', `Request ${input.requestId} is already running here`, {
        submission: 'unknown',
      })
    }
    this.#inFlight.add(key)
    try {
      const args = await this.#prepare(input, signal)
      const run = await this.#submit(input, key, args, signal)
      onThread?.(run.threadId)
      try {
        return await this.#follow(run, signal)
      } finally {
        const left = signal.reason instanceof T3Detach
        if (input.role === 'worker' && !left) await this.#settle(run.threadId)
      }
    } finally {
      this.#inFlight.delete(key)
    }
  }

  /** Settles worker threads that an earlier service left open. Call at startup, before any worker runs. */
  async settleWorkers(projectIds: string[], signal?: AbortSignal): Promise<void> {
    for (const projectId of projectIds) {
      const args = { projectId, settled: false, limit: 50 }
      const list = await this.#call(shape.threadList, 't3_thread_list', args, signal).catch(() => undefined)
      for (const { threadId } of list?.threads ?? []) await this.#settle(threadId)
    }
  }

  /**
   * T3 keeps a finished thread's Pi process alive and its thread in the active list. Settling ends both
   * and keeps the history. Nothing depends on it, so a failure is ignored.
   */
  async #settle(threadId: string): Promise<void> {
    await this.#call(z.unknown(), 't3_thread_organize', { threadId, action: 'settle' }).catch(() => undefined)
  }

  #validate(input: TurnInput): void {
    const problem = !PRINTABLE_ID.test(input.requestId)
      ? 'requestId must be 1-200 printable ASCII characters without spaces'
      : input.jobId !== undefined && !PRINTABLE_ID.test(input.jobId)
        ? 'jobId must be 1-200 printable ASCII characters without spaces'
        : input.role === 'worker' && input.threadId !== undefined
          ? 'Workers always start in a new thread'
          : input.prompt.trim() === '' || input.prompt.length > MAX_PROMPT_CHARS
            ? `prompt must be 1-${MAX_PROMPT_CHARS} characters`
            : undefined
    if (problem !== undefined) throw new T3RuntimeError('invalid_input', problem)
  }

  async #probe(signal?: AbortSignal): Promise<T3ProbeReport> {
    const { main, worker, limits } = this.#config
    const tools = await this.#mcp.listTools({ timeoutMs: limits.requestTimeoutMs, signal })
    for (const [name, args] of Object.entries(shape.requiredArguments)) {
      const properties = tools.find((tool) => tool.name === name)?.inputSchema.properties
      const missing = args.filter((arg) => properties?.[arg] === undefined)
      if (!tools.some((tool) => tool.name === name)) probeFailed(`T3 does not offer ${name} to this sign-in`)
      if (missing.length > 0) probeFailed(`${name} lacks ${missing.join(', ')}`)
    }

    const environment = await this.#call(shape.environment, 't3_environment_read', {}, signal)
    if (environment.environmentId !== this.#config.expectedEnvironmentId) {
      probeFailed('This is not the expected T3 environment')
    }
    if (this.#config.serverVersions?.includes(environment.serverVersion) === false) {
      probeFailed(`T3 ${environment.serverVersion} is not in serverVersions`)
    }

    const runtimeModeLimit = await this.#checkRoute(main, signal)
    await this.#checkRoute(worker, signal)

    const mainRoot = await this.#projectRoot(main.projectId, signal)
    if (worker.workspace.kind === 'project') {
      await this.#checkWorkerProject(worker.workspace.projectId, mainRoot, signal)
    }
    this.#probed = { generation: this.#mcp.generation, mainRoot }
    return { ...environment, runtimeModeLimit }
  }

  async #checkRoute({ model, runtimeMode }: RoleConfig, signal?: AbortSignal): Promise<string> {
    const { providers, runtimeMode: limit } = await this.#call(
      shape.capabilities,
      'orchestrator_capabilities',
      { search: model.model },
      signal,
    )
    const provider = providers.find((candidate) => candidate.providerInstanceId === model.instanceId)
    if (provider === undefined) probeFailed(`T3 has no provider instance ${model.instanceId}`)
    const { driver } = this.#config
    if (provider.driverKind !== driver) {
      probeFailed(`${model.instanceId} runs ${provider.driverKind}, not ${driver}`)
    }
    if (!provider.models.some((candidate) => candidate.id === model.model)) {
      probeFailed(`${model.instanceId} does not list model ${model.model}`)
    }
    if (provider.runtimeModes !== undefined && !provider.runtimeModes.includes(runtimeMode)) {
      probeFailed(`${model.instanceId} does not support ${runtimeMode}`)
    }
    if (MODE_RANK.indexOf(runtimeMode) > MODE_RANK.indexOf(limit)) {
      probeFailed(`This sign-in allows ${limit}, below the configured ${runtimeMode}`)
    }
    return limit
  }

  async #projectRoot(projectId: string, signal?: AbortSignal): Promise<string> {
    const project = await this.#call(shape.project, 't3_project_read', { projectId }, signal)
    if (project.id !== projectId || project.archivedAt != null || project.deletedAt != null) {
      probeFailed(`T3 project ${projectId} is not available`)
    }
    return posix.resolve('/', project.workspaceRoot)
  }

  async #checkWorkerProject(projectId: string, mainRoot: string, signal?: AbortSignal): Promise<void> {
    const root = await this.#projectRoot(projectId, signal)
    if (contains(root, mainRoot) || contains(mainRoot, root)) {
      probeFailed(`Worker project ${projectId} overlaps the main project folder`)
    }
  }

  /** Read-only checks. Everything here happens before T3 can accept the turn. */
  async #prepare(
    input: TurnInput,
    signal: AbortSignal,
  ): Promise<{ tool: string; args: Record<string, unknown> }> {
    const details = input.threadId === undefined ? {} : { threadId: input.threadId }
    try {
      signal.throwIfAborted()
      if (this.#probed === undefined || this.#probed.generation !== this.#mcp.generation)
        await this.#probe(signal)
      return input.threadId === undefined
        ? await this.#prepareLaunch(input, signal)
        : await this.#prepareSend(input, input.threadId, signal)
    } catch (cause) {
      if (signal.aborted) {
        throw new T3RuntimeError('aborted', 'Aborted before submission', { ...details, cause: signal.reason })
      }
      throw toRuntimeError(cause, details)
    }
  }

  async #prepareLaunch(input: TurnInput, signal: AbortSignal) {
    const { main, worker } = this.#config
    const role = input.role === 'main' ? main : worker
    let projectId: string | undefined
    if (input.role === 'main') {
      projectId = main.projectId
    } else {
      const jobProject = input.jobId === undefined ? undefined : worker.projectForJob?.(input.jobId)
      if (jobProject !== undefined) await this.#checkWorkerProject(jobProject, this.#probed!.mainRoot, signal)
      projectId = jobProject ?? (worker.workspace.kind === 'project' ? worker.workspace.projectId : undefined)
    }
    const label = input.role === 'main' ? 'main' : `worker ${input.jobId ?? 'one-off'}`
    return {
      tool: 't3_thread_launch',
      args: {
        // Without an explicit root, a project default could start the thread in a Git worktree.
        ...(projectId === undefined ? { scratch: true } : { projectId, workspaceStrategy: { type: 'root' } }),
        // A fixed title avoids an extra model request for a generated one.
        title: input.title ?? `Dashes ${label}`,
        modelSelection: modelSelection(role),
        runtimeMode: role.runtimeMode,
        interactionMode: 'default',
        message: input.prompt,
      },
    }
  }

  async #prepareSend(input: TurnInput, threadId: string, signal: AbortSignal) {
    const { main } = this.#config
    const thread = await this.#readThread(threadId, signal)
    const drift = [
      thread.projectId !== main.projectId && 'project',
      thread.providerInstanceId !== main.model.instanceId && 'provider',
      thread.model !== main.model.model && 'model',
      thread.runtimeMode !== main.runtimeMode && 'permission mode',
      thread.archived && 'archived state',
      thread.readOnly === true && 'read-only state',
    ].filter((name) => name !== false)
    if (drift.length > 0) {
      throw new T3RuntimeError(
        'policy_mismatch',
        `The main thread no longer matches the configuration: ${drift.join(', ')}`,
        { threadId },
      )
    }
    if (thread.pendingRequestCount > 0) {
      throw new T3RuntimeError('needs_input', 'The main thread is waiting for an answer in T3', { threadId })
    }
    return {
      tool: 't3_thread_send',
      // `queue` always creates a separate turn, even if a question appears after the check above.
      args: { threadId, message: input.prompt, mode: 'queue' },
    }
  }

  async #submit(
    input: TurnInput,
    key: string,
    { tool, args }: { tool: string; args: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<Run> {
    const known = input.threadId === undefined ? {} : { threadId: input.threadId }
    // An abort must not cut off a submission whose outcome would then be unknown.
    const submission = this.#send(tool, { ...args, clientRequestId: key })
    const detached = new AbortController()
    const onAbort = () => {
      if (signal.reason instanceof T3Detach) detached.abort(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    let reply: unknown
    try {
      reply = await abortable(submission, detached.signal)
    } catch (cause) {
      if (detached.signal.aborted) {
        throw new T3RuntimeError('aborted', 'Detached before T3 confirmed the turn', {
          ...known,
          submission: 'unknown',
          cause,
        })
      }
      if (tool === 't3_thread_launch' && cause instanceof McpError && cause.kind === 'tool')
        await this.#checkOriginalProject(key, args.projectId, signal)
      throw toRuntimeError(cause, { ...known, submission: 'unknown' })
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
    return input.threadId === undefined
      ? this.#acceptLaunch(input, args, reply)
      : this.#acceptSend(input.threadId, reply)
  }

  /**
   * T3 refuses to repeat a launch in another project than the first time. That happens when a pool
   * picks a different project for a retry, so name the project where the run already is.
   */
  async #checkOriginalProject(key: string, projectId: unknown, signal: AbortSignal): Promise<void> {
    const args = { allProjects: true, clientRequestId: key }
    const list = await this.#call(shape.threadList, 't3_thread_list', args, signal).catch(() => undefined)
    const thread = list?.threads[0]
    if (thread === undefined || projectId === undefined || thread.projectId === projectId) return
    throw new T3RuntimeError('project_mismatch', 'This request already ran in another T3 project', {
      submission: 'submitted',
      threadId: thread.threadId,
      projectId: thread.projectId,
      ...(thread.latestRunId === null ? {} : { runId: thread.latestRunId }),
    })
  }

  /** Repeats only when T3 gives no usable reply. The same clientRequestId makes T3 replay the first call. */
  async #send(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const { requestTimeoutMs, submitAttempts, retryDelayMs } = this.#config.limits
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#mcp.callTool(tool, args, { timeoutMs: requestTimeoutMs })
      } catch (error) {
        if (!(error instanceof McpError) || error.kind !== 'transport' || attempt >= submitAttempts)
          throw error
        await delay(retryDelayMs * attempt)
      }
    }
  }

  async #acceptLaunch(input: TurnInput, args: Record<string, unknown>, reply: unknown): Promise<Run> {
    const parsed = shape.launched.safeParse(reply)
    if (!parsed.success) {
      throw new T3RuntimeError('correlation', 'T3 returned an unexpected launch result', {
        submission: 'unknown',
        cause: parsed.error,
      })
    }
    const { threadId, runId, projectId, modelSelection: used } = parsed.data
    if (runId === null) {
      throw new T3RuntimeError('correlation', 'T3 created a thread without a run', {
        submission: 'unknown',
        threadId,
      })
    }
    const { model } = this.#config[input.role]
    if (
      (args.projectId !== undefined && args.projectId !== projectId) ||
      (args.projectId === undefined && projectId === this.#config.main.projectId) ||
      used.instanceId !== model.instanceId ||
      used.model !== model.model
    ) {
      throw new T3RuntimeError('policy_mismatch', 'T3 launched the turn with a different project or model', {
        submission: 'submitted',
        threadId,
        runId,
        interruptRequested: await this.#interrupt({ threadId, runId }),
      })
    }
    return { threadId, runId }
  }

  #acceptSend(threadId: string, reply: unknown): Run {
    const parsed = shape.sent.safeParse(reply)
    if (!parsed.success || parsed.data.threadId !== threadId) {
      throw new T3RuntimeError('correlation', 'T3 returned an unexpected send result', {
        submission: 'unknown',
        threadId,
      })
    }
    const { runId, delivery } = parsed.data
    if (delivery !== 'queued' && delivery !== 'started') {
      // The run belongs to another turn, so its output and its interruption are not ours.
      throw new T3RuntimeError('correlation', `T3 delivered a queued turn as ${delivery}`, {
        submission: 'submitted',
        threadId,
        runId,
      })
    }
    return { threadId, runId }
  }

  async #follow(run: Run, signal: AbortSignal): Promise<TurnResult> {
    const { limits } = this.#config
    const timeout = AbortSignal.timeout(limits.turnTimeoutMs)
    const either = AbortSignal.any([signal, timeout])
    let failures = 0
    for (;;) {
      try {
        either.throwIfAborted()
        const state = await this.#mcp.call(
          shape.waited,
          't3_thread_wait',
          { ...run, timeoutMs: limits.waitSliceMs },
          { timeoutMs: limits.waitSliceMs + limits.requestTimeoutMs, signal: either },
        )
        if (state.threadId !== run.threadId || state.runId !== run.runId) {
          throw new T3RuntimeError('correlation', 'T3 moved the turn to another run', submitted(run))
        }
        if (!state.timedOut) {
          if (state.status !== 'completed') {
            throw new T3RuntimeError('run_failed', `The T3 run ended as ${state.status}`, {
              ...submitted(run),
              runStatus: state.status,
            })
          }
          const options = { timeoutMs: limits.requestTimeoutMs, signal: either }
          return { ...run, text: await readFinalText(this.#mcp, run, options) }
        }
        const thread = await this.#readThread(run.threadId, either)
        if (thread.pendingRequestCount > 0) {
          throw new T3RuntimeError('needs_input', 'The thread is waiting for an answer in T3', submitted(run))
        }
        failures = 0
      } catch (error) {
        if (either.aborted) throw await this.#stopped(run, signal, timeout)
        const transient = error instanceof McpError && error.kind === 'transport'
        failures += 1
        if (!transient || failures >= limits.followAttempts) throw toRuntimeError(error, submitted(run))
        await delay(limits.retryDelayMs, undefined, { signal: either }).catch(() => undefined)
      }
    }
  }

  async #stopped(run: Run, signal: AbortSignal, timeout: AbortSignal): Promise<T3RuntimeError> {
    if (signal.reason instanceof T3Detach) {
      return new T3RuntimeError('aborted', 'Detached from the T3 run', {
        ...submitted(run),
        cause: signal.reason,
      })
    }
    const details = { ...submitted(run), interruptRequested: await this.#interrupt(run) }
    return signal.aborted
      ? new T3RuntimeError('aborted', 'Aborted after submission', { ...details, cause: signal.reason })
      : new T3RuntimeError('timeout', 'The turn exceeded turnTimeoutMs', {
          ...details,
          cause: timeout.reason,
        })
  }

  /** Always names the run, so T3 refuses rather than stopping a newer turn. */
  async #interrupt(run: Run): Promise<boolean> {
    try {
      const { status } = await this.#call(shape.interrupted, 't3_thread_interrupt', {
        ...run,
        reason: 'Stopped by Dashes',
      })
      return status === 'interrupt_requested'
    } catch {
      return false
    }
  }

  async #readThread(threadId: string, signal: AbortSignal) {
    const { thread } = await this.#call(
      shape.threadRead,
      't3_thread_read',
      { threadId, limit: 1, runLimit: 1, maxCharsPerItem: 1 },
      signal,
    )
    if (thread.threadId !== threadId)
      throw new T3RuntimeError('correlation', 'T3 returned another thread', { threadId })
    return thread
  }

  #call<T>(
    schema: ZodType<T>,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.#mcp.call(schema, tool, args, { timeoutMs: this.#config.limits.requestTimeoutMs, signal })
  }
}

function modelSelection({ model }: RoleConfig) {
  return {
    instanceId: model.instanceId,
    model: model.model,
    ...(model.options === undefined
      ? {}
      : { options: Object.entries(model.options).map(([id, value]) => ({ id, value })) }),
  }
}

function submitted(run: Run): T3ErrorDetails {
  return { ...run, submission: 'submitted' }
}

function contains(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`)
}

function probeFailed(message: string): never {
  throw new T3RuntimeError('probe_failed', message)
}
