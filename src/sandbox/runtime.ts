import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentRuntime, ToolHandler, ToolSpec, TurnInput, TurnResult } from '../contracts.js'
import type { DockerWorkspace, WorkspaceRun } from '../workspace/docker-workspace.js'
import { bindPiWorkspace } from '../workspace/pi-binding.js'
import { publishBinding, resetBindings } from './bindings.js'
import { serveTools, type SocketHandler } from './tool-socket.js'

export interface Slot {
  projectId: string
  folder: string
}

/** Starts agents. `onThread` hears which thread took the turn as soon as that is known. */
export interface AgentStarter {
  run(input: TurnInput, signal: AbortSignal, onThread?: (threadId: string) => void): Promise<TurnResult>
}

export interface SandboxOptions {
  home: string
  mainFolder: string
  /** Reusable T3 projects. Each holds at most one run, so this also caps concurrent workers. */
  slots: Slot[]
  mainTools: ToolSpec[]
  workerTools: ToolSpec[]
  workspace: Pick<DockerWorkspace, 'open'>
  /** For Jobs that have the browser tool. Shares its saved files with `workspace`. */
  browserWorkspace: Pick<DockerWorkspace, 'open'>
}

/** A worker run that is certainly over, because its sandbox is gone. Retrying it is safe. */
class WorkerError extends Error {
  readonly code?: string
  readonly submission?: string
  readonly threadId?: string
  readonly runId?: string
  constructor(cause: unknown, launched: boolean) {
    super(cause instanceof Error ? cause.message : 'The worker run failed', { cause })
    const from = (cause ?? {}) as Partial<WorkerError>
    this.threadId = from.threadId
    this.runId = from.runId
    if (launched && from.submission !== 'not_submitted') this.code = 'run_failed'
    else {
      this.code = from.code
      this.submission = 'not_submitted'
    }
  }
}

const notRunning: SocketHandler = async () => {
  throw new Error('Dashes is not expecting that right now. Reply in plain text instead.')
}

/** Gives every turn its Dashes tools, and every worker turn its own sandbox. */
export class SandboxRuntime implements AgentRuntime {
  private readonly leases = new Map<string, Slot>()
  private onMainTool = notRunning
  private closeMain?: () => Promise<void>

  constructor(
    private readonly inner: AgentStarter,
    private readonly options: SandboxOptions,
  ) {}

  /** The T3 project leased to this Job's current run. */
  projectForJob = (jobId: string): string => {
    const slot = this.leases.get(jobId)
    if (!slot) throw new Error(`Job ${jobId} has no sandbox open`)
    return slot.projectId
  }

  /** Call once, before any turn. The main agent's process can outlive a restart, so its socket is fixed. */
  async start() {
    const { home, mainFolder, mainTools } = this.options
    resetBindings(home)
    const toolSocket = join(home, 'main.sock')
    this.closeMain = await serveTools(toolSocket, (...call) => this.onMainTool(...call))
    publishBinding(home, mainFolder, { role: 'main', tools: mainTools, toolSocket })
  }

  async stop() {
    await this.closeMain?.()
  }

  async run(input: TurnInput, signal: AbortSignal, onTool: ToolHandler): Promise<TurnResult> {
    if (input.role === 'worker') return this.runWorker(input, signal, onTool)
    // The coordinator runs one main turn at a time.
    // Any thread in the main folder gets the main tools, so only listen to the one taking this turn.
    const current = Promise.withResolvers<string | undefined>()
    if (input.threadId) current.resolve(input.threadId)
    const handler: SocketHandler = async (name, args, thread) => {
      if (thread !== (await current.promise)) return notRunning(name, args, thread)
      return onTool(name, args)
    }
    this.onMainTool = handler
    try {
      return await this.inner.run(input, signal, current.resolve)
    } finally {
      current.resolve(undefined)
      if (this.onMainTool === handler) this.onMainTool = notRunning
    }
  }

  private async runWorker(input: TurnInput, signal: AbortSignal, onTool: ToolHandler): Promise<TurnResult> {
    const { home, slots, workerTools } = this.options
    const workspace = input.tools?.includes('browser') ? this.options.browserWorkspace : this.options.workspace
    const jobId = input.jobId
    if (!jobId) throw new Error('A worker needs a Job')
    const slot = slots.find((candidate) => ![...this.leases.values()].includes(candidate))
    if (!slot || this.leases.has(jobId)) throw new WorkerError(new Error('No free sandbox for this Job'), false)
    this.leases.set(jobId, slot)
    let launched = false

    // Give T3 a plain abort, never the detach used at shutdown. Without its sandbox the agent can only
    // waste tokens, so it should stop.
    const stopped = new AbortController()
    const stop = () => stopped.abort(new Error('The worker was stopped'))

    const cleanup: Array<() => unknown> = [() => this.leases.delete(jobId)]
    const release = async () => {
      let failure: unknown
      for (const step of cleanup.splice(0).reverse()) {
        try {
          await step()
        } catch (error) {
          failure ??= error
        }
      }
      if (failure) throw failure
    }

    try {
      signal.throwIfAborted()
      const life = new AbortController()
      let save: (() => Promise<void>) | undefined
      const over = () => {
        // Out of time is the one ending where the files are still wanted. The next run carries on from them.
        if (save && (signal.reason as Error | undefined)?.name === 'TimeoutError') return void save().catch(stop)
        life.abort(signal.reason)
        stop()
      }
      signal.addEventListener('abort', over, { once: true })
      cleanup.push(() => signal.removeEventListener('abort', over))
      const run = await workspace.open(`job-${jobId}`, life.signal)
      cleanup.push(() => run.cancel())
      const { watched, activity, keep } = observed(run)
      save = keep
      const pipe = await bindPiWorkspace(watched)
      cleanup.push(() => pipe.close())
      const directory = await mkdtemp('/tmp/dashes-tools-')
      cleanup.push(() => rm(directory, { recursive: true, force: true }))
      const toolSocket = join(directory, 'tools.sock')
      cleanup.push(await serveTools(toolSocket, onTool))
      const binding = publishBinding(home, slot.folder, {
        role: 'worker',
        tools: workerTools,
        toolSocket,
        workspaceSocket: pipe.socketPath,
      })
      cleanup.push(() => binding.remove())

      // Also stop the agent when its sandbox expires.
      run.signal.addEventListener('abort', stop, { once: true })
      cleanup.push(() => run.signal.removeEventListener('abort', stop))
      if (run.signal.aborted) stop()
      launched = true
      const result = await this.inner.run(input, stopped.signal)
      if (binding.thread() !== result.threadId)
        throw new Error('A different T3 thread attached to this sandbox')
      return {
        ...result,
        activity,
        settle: async (accepted) => {
          try {
            if (accepted) await run.checkpoint()
          } finally {
            await release()
          }
        },
      }
    } catch (error) {
      // Report why the run failed, even if tidying up also fails.
      await release().catch(() => undefined)
      throw new WorkerError(error, launched)
    }
  }
}

/** Counts what the worker does, and can shut the door before its files are saved. */
function observed(run: WorkspaceRun) {
  const activity = { commands: 0, failedCommands: 0 }
  let closed = false
  // Pi may call several tools at once, and a sandbox runs one at a time.
  let last: Promise<unknown> = Promise.resolve()
  const watched: WorkspaceRun = {
    signal: run.signal,
    checkpoint: () => run.checkpoint(),
    cancel: () => run.cancel(),
    async execute(operation, signal) {
      const next = last.then(() => {
        if (closed) throw new Error('This run is over.')
        return run.execute(operation, signal)
      })
      last = next.catch(() => undefined)
      const result = await next
      if (operation.op === 'shell') {
        activity.commands++
        if (result.exitCode !== 0) activity.failedCommands++
      }
      return result
    },
  }
  /** Lets the current command end, then saves the files. */
  const keep = async () => {
    closed = true
    await last
    await run.checkpoint()
  }
  return { watched, activity, keep }
}
