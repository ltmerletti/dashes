import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { AgentRuntime, ChangeHandler, CheckResult, ToolHandler, ToolSpec, TurnInput, TurnResult } from '../contracts.js'
import type { Connections } from '../connections/index.js'
import type { Logins } from '../logins.js'
import type { DockerWorkspace, WorkspaceRun } from '../workspace/docker-workspace.js'
import { bindPiWorkspace } from '../workspace/pi-binding.js'
import { seen } from '../workspace/pi-extension.js'
import { Prices } from '../prices.js'
import { helperPrompt, parseParts, parseReport, type Report } from '../protocol.js'
import { isThread, publishBinding, resetBindings } from './bindings.js'
import { sessionCost } from './cost.js'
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
  /** The same for helpers. Separate, so leads that wait for helpers can never use up the places they need. */
  helperSlots: Slot[]
  mainTools: ToolSpec[]
  workerTools: ToolSpec[]
  leadTools: ToolSpec[]
  workspace: Pick<DockerWorkspace, 'open' | 'forget'>
  /** For Jobs that have the browser tool. Shares its saved files with `workspace`. */
  browserWorkspace: Pick<DockerWorkspace, 'open'>
  logins?: Pick<Logins, 'answer'>
  connections?: Pick<Connections, 'answer'>
  /** For a Job with a connection and no browser. It has no way out, so nothing it reads can make it leak. */
  closedWorkspace?: Pick<DockerWorkspace, 'open'>
}

/** A worker run that is certainly over, because its sandbox is gone. Retrying it is safe. */
class WorkerError extends Error {
  readonly code?: string
  readonly submission?: string
  readonly threadId?: string
  readonly runId?: string
  readonly cost?: number
  readonly listPrice?: boolean
  constructor(cause: unknown, launched: boolean, bill: Bill = {}) {
    super(cause instanceof Error ? cause.message : 'The worker run failed', { cause })
    const from = (cause ?? {}) as Partial<WorkerError>
    Object.assign(this, bill)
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

/** What one run has cost, helpers included. Without a cost if nobody knows. */
type Bill = Pick<TurnResult, 'cost' | 'listPrice'>

/** Gives every turn its Dashes tools, and every worker turn its own sandbox. */
export class SandboxRuntime implements AgentRuntime {
  private readonly leases = new Map<string, Slot>()
  private readonly waiting: Array<() => void> = []
  private onMainTool = notRunning
  private closeMain?: () => Promise<void>
  private readonly prices: Prices

  constructor(
    private readonly inner: AgentStarter,
    private readonly options: SandboxOptions,
  ) {
    this.prices = new Prices(options.home)
  }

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

  /** All kinds of workspace keep the files of a Job in the same place. */
  forget(jobId: string) {
    return this.options.workspace.forget(`job-${jobId}`)
  }

  async run(input: TurnInput, signal: AbortSignal, onTool: ToolHandler, onChange?: ChangeHandler): Promise<TurnResult> {
    if (input.role === 'worker') return this.runWorker(input, signal, onTool, onChange)
    // The coordinator runs one main turn at a time.
    // Any thread in the main folder gets the main tools, so only listen to the one taking this turn.
    const current = Promise.withResolvers<string | undefined>()
    if (input.threadId) current.resolve(input.threadId)
    const handler: SocketHandler = async (name, args, thread) => {
      if (!isThread(thread, await current.promise)) return notRunning(name, args, thread)
      return onTool(name, args)
    }
    this.onMainTool = handler
    const bill: Bill = {}
    const pay = this.meter(this.options.mainFolder, bill)
    try {
      const result = await this.inner.run(input, signal, current.resolve)
      await pay()
      return { ...result, ...bill }
    } catch (error) {
      await pay()
      throw error instanceof Error ? Object.assign(error, bill) : error
    } finally {
      current.resolve(undefined)
      if (this.onMainTool === handler) this.onMainTool = notRunning
    }
  }

  /** Takes no T3 project, so it never keeps an agent waiting. */
  async check(
    { jobId, tools, connections, command }: Parameters<AgentRuntime['check']>[0],
    signal: AbortSignal,
  ): Promise<CheckResult> {
    const workspace = this.workspaceFor(tools, connections)
    const run = await workspace.open(`job-${jobId}`, signal)
    try {
      this.connect(run, connections, workspace === this.options.closedWorkspace)
      const result = await run.execute({ op: 'shell', command }, signal)
      return { ...result, settle: (accepted) => (accepted ? run.checkpoint() : run.cancel()) }
    } catch (error) {
      await run.cancel().catch(() => undefined)
      throw error
    }
  }

  private workspaceFor(tools?: TurnInput['tools'], connections?: string[]) {
    const { browserWorkspace, closedWorkspace, workspace } = this.options
    if (tools?.includes('browser')) return browserWorkspace
    // Also once the connection is gone, because the files of the Job still hold what it read.
    return connections && closedWorkspace ? closedWorkspace : workspace
  }

  private connect(run: WorkspaceRun, names: string[] | undefined, closed: boolean, onChange?: ChangeHandler) {
    const { connections } = this.options
    if (connections && names?.length) run.serveConnections?.((line) => connections.answer(names, line, closed, onChange))
  }

  private async runWorker(input: TurnInput, signal: AbortSignal, onTool: ToolHandler, onChange?: ChangeHandler): Promise<TurnResult> {
    const { home, slots, helperSlots, workerTools, leadTools } = this.options
    const leads = !!input.lead && helperSlots.length > 0
    const workspace = this.workspaceFor(input.tools, input.connections)
    const jobId = input.jobId
    if (!jobId) throw new Error('A worker needs a Job')
    const slot = slots.find((candidate) => ![...this.leases.values()].includes(candidate))
    if (!slot || this.leases.has(jobId)) throw new WorkerError(new Error('No free sandbox for this Job'), false)
    this.leases.set(jobId, slot)
    let launched = false
    const bill: Bill = {}
    const pay = this.meter(slot.folder, bill)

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
      this.connect(run, input.connections, workspace === this.options.closedWorkspace, onChange)
      const { logins } = this.options
      const { logins: grant } = input
      if (logins && grant) run.serveLogins?.(async (line) => logins.answer(jobId, grant, line))
      const { watched, activity, keep } = observed(run)
      save = keep
      const pipe = await bindPiWorkspace(watched)
      cleanup.push(() => pipe.close())
      const directory = await mkdtemp('/tmp/dashes-tools-')
      cleanup.push(() => rm(directory, { recursive: true, force: true }))
      const toolSocket = join(directory, 'tools.sock')
      for (const { path, data } of input.files ?? []) {
        const put = await run.execute({ op: 'put', path, content: data }, signal)
        if (put.exitCode !== 0) throw new Error(`A photo from the owner could not be saved: ${put.stderr}`)
      }
      let pictures: TurnResult['pictures']
      const handler: ToolHandler = async (name, args) => {
        if (leads && name === 'delegate') return this.delegate(input, args, watched, stopped.signal, bill)
        // Taken now, while the agent can still fix a wrong name and the files still exist.
        const taken = name === 'finish' ? await takePictures(watched, args) : undefined
        const reply = await onTool(name, args)
        if (name === 'finish') pictures = taken
        return reply
      }
      cleanup.push(await serveTools(toolSocket, handler))
      const binding = publishBinding(home, slot.folder, {
        role: 'worker',
        tools: leads ? leadTools : workerTools,
        toolSocket,
        workspaceSocket: pipe.socketPath,
        search: workspace !== this.options.closedWorkspace,
      })
      cleanup.push(() => binding.remove())

      // Also stop the agent when its sandbox expires.
      run.signal.addEventListener('abort', stop, { once: true })
      cleanup.push(() => run.signal.removeEventListener('abort', stop))
      if (run.signal.aborted) stop()
      launched = true
      const result = await this.inner.run(input, stopped.signal)
      if (!isThread(binding.thread(), result.threadId))
        throw new Error('A different T3 thread attached to this sandbox')
      await pay()
      return {
        ...result,
        activity,
        pictures,
        ...bill,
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
      await pay()
      throw new WorkerError(error, launched, bill)
    }
  }

  /** Call the result once the run in this folder is over. A cost that cannot be read must not fail the run. */
  private meter(folder: string, bill: Bill) {
    const start = Date.now()
    return async () => {
      const spent = await sessionCost(this.options.home, folder, start, this.prices).catch(() => undefined)
      if (!spent || (spent.unknown && !spent.dollars)) return
      bill.cost = (bill.cost ?? 0) + spent.dollars
      if (spent.listPrice) bill.listPrice = true
    }
  }

  private async delegate(lead: TurnInput, args: unknown, run: WorkspaceRun, signal: AbortSignal, bill: Bill) {
    const parts = parseParts(args)
    const reports = await Promise.all(
      parts.map(async (part, i) => {
        try {
          const { outcome, summary, evidence } = await this.runHelper(lead, { part, n: i + 1 }, run, signal, bill)
          return { outcome, summary, evidence }
        } catch (error) {
          return { outcome: 'failed', summary: error instanceof Error ? error.message : 'The helper failed' }
        }
      }),
    )
    signal.throwIfAborted()
    return JSON.stringify(reports.map((report, i) => ({ part: i + 1, ...report })))
  }

  /** A helper is a worker in its own T3 thread that uses the lead's sandbox. */
  private async runHelper(
    lead: TurnInput,
    { part, n }: { part: string; n: number },
    run: WorkspaceRun,
    signal: AbortSignal,
    bill: Bill,
  ): Promise<Report> {
    const { home, helperSlots, workerTools } = this.options
    const free = () => helperSlots.find((candidate) => ![...this.leases.values()].includes(candidate))
    while (!free()) {
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
    const slot = free()!
    const id = `${lead.jobId}-${randomUUID().slice(0, 8)}`
    this.leases.set(id, slot)
    const cleanup: Array<() => unknown> = [
      () => {
        this.leases.delete(id)
        for (const wake of this.waiting.splice(0)) wake()
      },
    ]
    cleanup.push(this.meter(slot.folder, bill))
    try {
      signal.throwIfAborted()
      // A cancelled command ends the whole sandbox, so a helper that stops early lets its last one finish.
      const pipe = await bindPiWorkspace({ ...run, signal: run.signal, execute: (operation) => run.execute(operation) })
      cleanup.push(() => pipe.close())
      const directory = await mkdtemp('/tmp/dashes-tools-')
      cleanup.push(() => rm(directory, { recursive: true, force: true }))
      const toolSocket = join(directory, 'tools.sock')
      let report: Report | undefined
      cleanup.push(
        await serveTools(toolSocket, async (name, args) => {
          report = parseReport(name, args)
          return 'Report saved. You are done.'
        }),
      )
      const binding = publishBinding(home, slot.folder, {
        role: 'worker',
        tools: workerTools,
        toolSocket,
        workspaceSocket: pipe.socketPath,
        search: this.workspaceFor(lead.tools, lead.connections) !== this.options.closedWorkspace,
      })
      cleanup.push(() => binding.remove())
      // Read now and not when the work was handed out, so it has what earlier helpers added.
      const file = await run.execute({ op: 'read', path: 'guide.md' })
      const guide = file.exitCode === 0 ? file.stdout.slice(0, 8000) : undefined
      const prompt = helperPrompt({ part, guide, tools: lead.tools ?? [], logins: lead.logins?.sites, connections: lead.connections, now: new Date().toString() })
      const title = lead.title && `${lead.title}, helper ${n}`
      const result = await this.inner.run(
        { role: 'worker', requestId: randomUUID(), jobId: id, prompt, title },
        signal,
      )
      if (!isThread(binding.thread(), result.threadId)) throw new Error('A different T3 thread attached to this sandbox')
      if (report) return report
      if (!result.text.trim()) throw new Error('The helper ended without a report')
      return { outcome: 'result', summary: result.text.trim().slice(0, 4000) }
    } finally {
      for (const step of cleanup.reverse()) await Promise.resolve(step()).catch(() => undefined)
    }
  }
}

/** Reads the pictures and files a report names out of the sandbox. */
async function takePictures(run: WorkspaceRun, args: unknown): Promise<TurnResult['pictures']> {
  const named = args as { pictures?: unknown; files?: unknown } | undefined
  if (!named?.pictures && !named?.files) return undefined
  const { pictures = [], files = [] } = parseReport('finish', args)
  const taken: NonNullable<TurnResult['pictures']> = []
  for (const { path, caption } of pictures) {
    const file = await run.execute({ op: 'look', path })
    if (file.exitCode !== 0) throw new Error(`Could not read the picture ${path}: ${file.stderr.trim()}`)
    taken.push({ ...seen(file.stdout), caption })
  }
  for (const { path, caption } of files) {
    const file = await run.execute({ op: 'take', path })
    if (file.exitCode !== 0) throw new Error(`Could not read the file ${path}: ${file.stderr.trim()}`)
    if (!file.stdout) throw new Error(`The file ${path} is empty`)
    taken.push({ type: 'application/octet-stream', name: basename(path), data: file.stdout, caption })
  }
  return taken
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
