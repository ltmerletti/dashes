import { randomUUID } from 'node:crypto'
import {
  OFFSET_LIFETIME_MS,
  type AgentRuntime,
  type Channel,
  type Inbound,
  type SendFailure,
  type ToolHandler,
  type TurnInput,
  type TurnResult,
} from './contracts.js'
import {
  ownerPrompt,
  parseMainCall,
  parseReport,
  provesQuiet,
  Refusal,
  reviewPrompt,
  summaryPrompt,
  workerPrompt,
  type Cadence,
  type MainCall,
  type Report,
} from './protocol.js'
import {
  describeSchedule,
  friendlyTime,
  isQuiet,
  localTime,
  nextRun,
  parseLocal,
  type QuietHours,
  type Schedule,
} from './schedule.js'
import { NEVER, Store, type Change, type Delivery, type Job, type Turn } from './store.js'

export interface CoordinatorOptions {
  now?: () => number
  /** Worker runs at the same time. */
  maxWorkers?: number
  /** Jobs that are proposed, active or paused at the same time. */
  maxJobs?: number
  /** IANA name. Defaults to the timezone of this machine. */
  timezone?: string
  /** Null turns quiet hours off. */
  quietHours?: QuietHours | null
  minIntervalSeconds?: number
  /** Waits between attempts at one run or review. The number of entries is the number of retries. */
  retryDelaysMs?: number[]
  turnTimeoutMs?: number
  /** Main turns before the conversation moves to a new thread. */
  maxMainTurns?: number
  /** Each channel numbers its own updates. */
  channelName?: string
}

interface Failure {
  /** Only `failed` means the run is known to be over, so only that is ever retried automatically. */
  status: 'failed' | 'uncertain' | 'needs_input'
  reason: string
  code?: string
  threadId?: string
  runId?: string
}
interface Action {
  call: string
  receipt: string
  /** What the owner hears about it if the agent's own reply never arrives. */
  note: string
  /** The service already texted the owner about this. */
  told: number
}

const HOUR = 3_600_000
const OWNER_RETRY_MS = [5_000, 30_000]
const MAX_ACTIONS = 10
const MAX_MESSAGE = 4000
const unfinished = "status IN ('queued','running','uncertain','needs_input')"
const stuck = "status IN ('uncertain','needs_input')"
const commands = /^\/(help|status|confirm|pause|resume|stop|retry|skip)(?:\s+#?(\d+))?$/i
const help = [
  'Just text me what you need. I also understand:',
  '/status or /status 3',
  '/confirm 3 starts a repeating job I proposed, or accepts a change to one',
  '/pause 3, /resume 3, /stop 3',
  '/retry or /retry 3 tries again when something is stuck',
  '/skip or /skip 3 drops the stuck part and moves on',
].join('\n')

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1) + '…' : text)

function split(text: string): string[] {
  const parts: string[] = []
  let rest = clip(text.trim(), 3 * MAX_MESSAGE)
  while (rest.length > MAX_MESSAGE) {
    const head = rest.slice(0, MAX_MESSAGE)
    const cut = Math.max(head.lastIndexOf('\n'), head.lastIndexOf(' '))
    parts.push(rest.slice(0, cut > 0 ? cut : MAX_MESSAGE))
    rest = rest.slice(cut > 0 ? cut : MAX_MESSAGE).trim()
  }
  return rest ? [...parts, rest] : parts
}

const LOST = 'One of my messages may not have reached you. /retry sends it again, /skip drops it.'

function classify(error: unknown): Failure {
  const { code, submission, threadId, runId } = (error ?? {}) as Partial<Record<string, string>>
  const status =
    code === 'needs_input'
      ? 'needs_input'
      : submission === 'not_submitted' || code === 'run_failed'
        ? 'failed'
        : 'uncertain'
  const reason =
    code === 'unavailable'
      ? "T3 isn't reachable"
      : code === 'unauthorized'
        ? 'T3 needs you to sign in again'
        : code === 'run_failed'
          ? 'the run ended early'
          : code === 'probe_failed'
            ? 'T3 is not set up the way I expect. Run "dashes check" on my computer to see why'
          : code === 'timeout'
            ? 'it ran out of time'
          : "the run couldn't start"
  return { status, reason, code, threadId, runId }
}

export class Coordinator {
  private readonly pending = new Set<Promise<void>>()
  private readonly running = new Map<number, AbortController>()
  private readonly halt = new AbortController()
  private readonly cancelled = new Set<number>()
  private closed = false
  private fault: unknown
  private sendFailures = 0
  private sendAt = 0

  private readonly now: () => number
  private readonly maxWorkers: number
  private readonly maxJobs: number
  private readonly timezone: string
  private readonly quietHours: QuietHours | null
  private readonly minIntervalSeconds: number
  private readonly retryDelaysMs: number[]
  private readonly turnTimeoutMs: number
  private readonly maxMainTurns: number
  private readonly offsetKey: string

  constructor(
    readonly store: Store,
    private readonly runtime: AgentRuntime,
    private readonly channel: Channel,
    options: CoordinatorOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.maxWorkers = options.maxWorkers ?? 2
    this.maxJobs = options.maxJobs ?? 50
    this.timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    this.quietHours = options.quietHours === undefined ? { start: '00:00', end: '08:00' } : options.quietHours
    this.minIntervalSeconds = options.minIntervalSeconds ?? 300
    this.retryDelaysMs = options.retryDelaysMs ?? [60_000, 600_000]
    this.turnTimeoutMs = options.turnTimeoutMs ?? 15 * 60_000
    this.maxMainTurns = options.maxMainTurns ?? 40
    this.offsetKey = options.channelName ? `offset:${options.channelName}` : 'offset'
    localTime(0, this.timezone) // Fail now rather than on the first message if the name is wrong.
    this.transact(() => {
      const cutOff = store.one("SELECT 1 FROM outbox WHERE status='sending'")
      const turns = store.interrupted()
      if (cutOff) this.flagLost()
      for (const turn of turns) {
        // T3 recognises the original request, so asking again picks up the same run instead of repeating it.
        const resumable = turn.input && !this.actions(turn.id).length
        if ((turn.kind === 'owner' || turn.kind === 'review') && resumable) this.setStatus(turn, 'queued')
        // A worker cannot outlive the service, because its sandbox and tools go with it. That is not the
        // Job's fault, so it starts again now and does not count as a failure.
        else if (turn.kind === 'worker' && this.current(turn)) {
          this.setStatus(turn, 'failed')
          store.exec('UPDATE jobs SET retry_at=? WHERE id=?', this.now(), turn.job)
        } else this.commit(turn, undefined, undefined, { status: 'failed', reason: 'Dashes restarted' })
      }
    })
  }

  /** Where the channel should carry on from. */
  offset(initial = 0): number {
    const saved = this.store.get(this.offsetKey)
    if (saved === undefined) return initial
    const at = Number(this.store.get(`${this.offsetKey}:at`) ?? 0)
    return this.now() - at > OFFSET_LIFETIME_MS ? 0 : Number(saved)
  }

  // The channel acknowledgment is independent of network calls and inference.
  accept(event: Inbound) {
    this.transact(() => {
      const db = this.store
      if (event.updateId < this.offset()) return
      db.setOffset(this.offsetKey, event.updateId + 1, this.now())
      const command = commands.exec(event.text.trim())
      if (command) return this.command(command[1].toLowerCase(), Number(command[2] ?? 0))
      if (event.text.trim().toLowerCase() === 'stop') return this.command('stop', this.stopTarget(event))
      db.queue('owner', event.text, { replyTo: event.replyTo })
      if (db.one(`SELECT 1 FROM turns WHERE kind!='worker' AND ${stuck}`))
        this.tell("Got it, but I'm still stuck on something earlier. Send /retry or /skip first.")
    })
    this.tick()
  }

  private stopTarget({ replyTo }: Inbound): number {
    const linked = replyTo ? this.message(replyTo)?.job : undefined
    if (linked) return linked
    const jobs = this.store.jobs("state IN ('active','paused') LIMIT 2")
    return jobs.length === 1 ? jobs[0].id : 0
  }

  private command(name: string, id: number) {
    try {
      this.tell(this.control(name, id))
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
      this.tell(error.message)
    }
  }

  /** The one path for owner commands, typed or asked for in plain words. Returns what happened. */
  private control(action: string, id: number): string {
    const db = this.store
    if (action === 'help') return help
    if (action === 'status') return this.status(id)
    if (action === 'retry' || action === 'skip') return this.unstick(action, id)
    if (!id) throw new Refusal(`Which one? Send /${action} with its number. /status lists them.`)
    const job = this.find(id)
    const now = this.now()
    if (action === 'confirm') {
      if (job.state === 'expired' || (job.confirm_by && job.confirm_by <= now))
        throw new Refusal(`#${id} timed out. Ask me again and I'll set it up.`)
      if (job.state === 'stopped' || !job.confirm_by)
        throw new Refusal(`There's nothing to confirm for #${id}.`)
      this.apply(job, job.change ?? {})
      const after = db.job(id)!
      if (after.state === 'paused') return `Updated #${id}. It's still paused, and /resume ${id} starts it.`
      return `#${id} is on, ${describeSchedule(after.schedule!)}. ${this.nextUp(after)}`
    }
    if (action === 'pause' && job.state === 'active') {
      const dropped = this.invalidate(job)
      db.exec(
        "UPDATE jobs SET state='paused',retry_at=NULL,due=? WHERE id=?",
        job.due === NEVER ? now : job.due,
        id,
      )
      const news = dropped ? ` I dropped the news I was holding for you, so ask if you want it.` : ''
      return `Paused #${id}. /resume ${id} starts it again.${news}`
    }
    if (action === 'resume' && job.state === 'paused') {
      db.exec(
        "UPDATE jobs SET state='active',failures=0,due=? WHERE id=?",
        job.schedule ? this.firstRun(job.schedule) : job.due,
        id,
      )
      return `#${id} is back on. ${this.nextUp(db.job(id)!)}`
    }
    if (action === 'stop' && ['proposed', 'active', 'paused'].includes(job.state)) {
      this.invalidate(job)
      db.exec("UPDATE jobs SET state='stopped',retry_at=NULL,change=NULL WHERE id=?", id)
      return `Stopped #${id}.`
    }
    throw new Refusal(`I can't ${action} #${id}. It's ${job.state}.`)
  }

  /** Clears whatever an interrupted run or message is holding up. Only the owner can decide this. */
  private unstick(action: 'retry' | 'skip', id: number): string {
    const db = this.store
    const blocked = db.rows<Turn>(
      `SELECT * FROM turns WHERE ${stuck} AND (?=0 OR job=?) ORDER BY kind='worker',id`,
      id,
      id,
    )
    if (!id && blocked.length > 1 && blocked[0].kind === 'worker')
      throw new Refusal(`Which one? ${blocked.map((turn) => `/${action} ${turn.job}`).join(' or ')}`)
    const lost = id
      ? 0
      : Number(
          db.exec(
            "UPDATE outbox SET status=?,hold=0 WHERE status='uncertain'",
            action === 'retry' ? 'queued' : 'skipped',
          ).changes,
        )
    const turn = blocked[0]
    if (!turn) {
      if (id && action === 'retry') {
        const job = this.find(id)
        const failed = job.state === 'failed' || (job.state === 'active' && job.failures > 0)
        if (failed && !this.liveRun(id)) return this.rerun(job)
      }
      if (!lost) return id ? `#${id} isn't stuck.` : "Nothing's stuck right now."
      return action === 'retry' ? 'Sending again what may not have reached you.' : 'OK, all clear.'
    }
    if (action === 'retry' && db.resumePending(turn.id)) return 'OK, picking that up again.'
    db.exec("UPDATE turns SET status='skipped' WHERE id=?", turn.id)
    if (turn.kind !== 'worker') {
      this.forgetThread()
      return turn.kind === 'owner'
        ? "OK, I've dropped that. Go ahead."
        : `OK, I've dropped that. Ask me about #${turn.job} if you want the details.`
    }
    const job = db.job(turn.job!)!
    if (job.state === 'paused') return `OK, cleared. /resume ${job.id} starts it again.`
    if (action === 'retry') return this.rerun(job)
    if (job.schedule) return `OK, moving on. ${this.nextUp(job)}`
    db.exec("UPDATE jobs SET state='failed' WHERE id=?", job.id)
    return `OK, I've dropped #${job.id}.`
  }

  private rerun(job: Job): string {
    const failures = job.state === 'failed' ? 0 : job.failures
    this.store.exec(
      "UPDATE jobs SET state='active',retry_at=?,failures=? WHERE id=?",
      this.now(),
      failures,
      job.id,
    )
    return `Trying #${job.id} again.`
  }

  /** Makes unfinished work obsolete. A run in progress is cancelled. Returns how many texts were dropped. */
  private invalidate({ id }: Job) {
    const db = this.store
    db.exec('UPDATE jobs SET revision=revision+1 WHERE id=?', id)
    // A stuck review holds up the chat, and its thread may still be busy with it.
    if (db.one(`SELECT 1 FROM turns WHERE job=? AND kind='review' AND ${stuck}`, id)) this.forgetThread()
    db.exec(`UPDATE turns SET status='stale' WHERE job=? AND (status='queued' OR ${stuck})`, id)
    this.cancelled.add(id)
    return Number(
      db.exec("UPDATE outbox SET status='stale' WHERE job=? AND status IN ('queued','uncertain')", id).changes,
    )
  }

  /** Starts a confirmed Job, or edits or restarts an existing one. */
  private apply(job: Job, change: Change, at?: number) {
    const db = this.store
    const now = this.now()
    const schedule = change.schedule ?? job.schedule
    const open = job.state === 'active' || job.state === 'paused'
    const rewritten = open && change.objective !== undefined && change.objective !== job.objective
    // The new instructions replace a run that was due or in progress, so that run is owed again.
    const owed = rewritten && (job.retry_at !== null || this.liveRun(job.id) !== undefined)
    if (rewritten) this.invalidate(job)
    let due = at ?? job.due
    if (job.state === 'proposed') due = this.firstRun(schedule!)
    else if (change.schedule)
      due = owed ? this.firstRun(change.schedule) : nextRun(change.schedule, now, now, this.timezone)
    else if (owed) due = now
    db.exec(
      `UPDATE jobs SET state=?,objective=?,schedule=?,urgent=?,due=?,
      failures=0,retry_at=NULL,change=NULL,confirm_by=NULL WHERE id=?`,
      job.state === 'paused' ? 'paused' : 'active',
      change.objective ?? job.objective,
      schedule && JSON.stringify(schedule),
      Number(change.urgent ?? job.urgent),
      due,
      job.id,
    )
  }

  /** A new or resumed interval starts right away. Calendar times wait for the next one. */
  private firstRun(schedule: Schedule) {
    const now = this.now()
    return 'every' in schedule ? now : nextRun(schedule, now, now, this.timezone)
  }

  /** Runs one action from an owner turn. It stays done even if the turn later fails. */
  private act(turn: Turn, call: MainCall): string {
    const receipt = this.transact(() => {
      const key = JSON.stringify(call)
      const past = this.actions(turn.id)
      const repeat = past.find((action) => action.call === key)
      if (repeat) return repeat.receipt
      if (past.length >= MAX_ACTIONS)
        throw new Refusal('That is enough changes for one message. Reply to the owner now.')
      const { receipt, note, told } = this.perform(call)
      this.store.exec(
        'INSERT INTO actions(turn,call,receipt,note,told) VALUES (?,?,?,?,?)',
        turn.id,
        key,
        receipt,
        note,
        Number(told ?? false),
      )
      return receipt
    })
    // The action is committed, so a problem starting other work must not look like a refusal.
    try {
      this.tick()
    } catch (error) {
      this.fault ??= error
    }
    return receipt
  }

  private actions(turn: number) {
    return this.store.rows<Action>(
      'SELECT call,receipt,note,told FROM actions WHERE turn=? ORDER BY id',
      turn,
    )
  }

  private perform(call: MainCall): { receipt: string; note: string; told?: boolean } {
    const db = this.store
    switch (call.name) {
      case 'control_job': {
        const note = this.control(call.args.action, call.args.job)
        return { receipt: note, note }
      }
      case 'start_task': {
        const at = this.when(call.args.at)
        const id = this.create(call.args.task, 'active', at ?? this.now())
        return this.started(id, at)
      }
      case 'schedule_job': {
        const schedule = this.cadence(call.args)
        if (!schedule)
          throw new Refusal(
            'Give every, like "4h", or times, like ["08:30"]. Use start_task for one-time work.',
          )
        const id = this.create(call.args.task, 'proposed', NEVER, schedule, call.args.urgent)
        return this.propose(id, {})
      }
      case 'change_job': {
        const { job: id, task, at: local, urgent } = call.args
        const job = this.find(id)
        if (job.state === 'stopped' || job.state === 'expired')
          throw new Refusal(`Job ${id} is ${job.state}. Set up a new one instead.`)
        const schedule = this.cadence(call.args)
        const at = this.when(local)
        const change: Change = {
          ...(task !== undefined && { objective: task }),
          ...(schedule && { schedule }),
          ...(urgent !== undefined && { urgent }),
        }
        if (!Object.keys(change).length && at === undefined) throw new Refusal('Say what should change.')
        if (schedule || job.schedule) {
          if (at !== undefined) throw new Refusal('at is only for one-time work. Use start_task for that.')
          return this.propose(id, { ...job.change, ...change })
        }
        if (job.state === 'finished' || job.state === 'failed')
          throw new Refusal(
            `Job ${id} is over. Use follow_up to continue it, or give every or times to repeat it.`,
          )
        if (job.due === NEVER) throw new Refusal(`Job ${id} is already under way. Wait for it or stop it.`)
        this.apply(job, change, at)
        if (job.state !== 'paused') return this.started(id, db.job(id)!.due)
        const note = `Updated #${id}. It's still paused.`
        return { receipt: note, note }
      }
      case 'follow_up': {
        const { job: id, request, at: local } = call.args
        const job = this.find(id)
        if (job.schedule)
          throw new Refusal(`Job ${id} repeats. Use change_job, or start_task for separate work.`)
        if (job.state !== 'finished' && job.state !== 'failed')
          throw new Refusal(`Job ${id} isn't finished. It's ${job.state}.`)
        const objective = `${job.objective}\n\nFollow-up: ${request}`
        if (objective.length > 6000)
          throw new Refusal(`Job ${id} has grown too long. Use start_task instead.`)
        const at = this.when(local)
        this.apply(job, { objective }, at ?? this.now())
        return this.started(id, at)
      }
      default:
        throw new Refusal(`${call.name} does not change anything.`)
    }
  }

  private create(objective: string, state: Job['state'], due: number, schedule?: Schedule, urgent = false) {
    const db = this.store
    const { n } = db.one<{ n: number }>(
      "SELECT count(*) AS n FROM jobs WHERE state IN ('proposed','active','paused')",
    )!
    if (n >= this.maxJobs)
      throw new Refusal(`There are already ${n} open Jobs, which is the limit. One has to be stopped first.`)
    const { lastInsertRowid } = db.exec(
      'INSERT INTO jobs(objective,state,schedule,urgent,due) VALUES (?,?,?,?,?)',
      objective,
      state,
      schedule ? JSON.stringify(schedule) : null,
      Number(urgent),
      due,
    )
    return Number(lastInsertRowid)
  }

  private started(id: number, at?: number) {
    if (at !== undefined && at > this.now()) {
      const when = friendlyTime(at, this.now(), this.timezone)
      return { receipt: `Job ${id} will run ${when}. Tell the owner.`, note: `#${id} is set for ${when}.` }
    }
    return {
      receipt: `Job ${id} has gone to a worker. Its report comes later, so just tell the owner it's under way.`,
      note: `On it (#${id}). I'll text you when it's done.`,
    }
  }

  /** The service words this message itself, so the owner confirms exactly what will run. */
  private propose(id: number, change: Change) {
    const db = this.store
    db.exec('UPDATE jobs SET change=?,confirm_by=? WHERE id=?', JSON.stringify(change), this.now() + HOUR, id)
    const job = db.job(id)!
    const fresh = job.state === 'proposed'
    this.tell(
      [
        `${fresh ? 'New job' : 'Change to'} #${id}, ${describeSchedule((change.schedule ?? job.schedule)!)}:`,
        change.objective ?? job.objective,
        ...((change.urgent ?? job.urgent) ? ['It can text you during quiet hours.'] : []),
        '',
        `Send /confirm ${id} within an hour ${fresh ? `to start it, or /stop ${id} to drop it.` : 'to accept, or ignore this to keep it as it is.'}`,
      ].join('\n'),
    )
    return {
      receipt: `Job ${id} proposed. The owner still has to confirm it. They already have the details and the command, so do not repeat them.`,
      note: `#${id} is waiting for your /confirm ${id}.`,
      told: true,
    }
  }

  private cadence({ every, times, days }: Cadence): Schedule | undefined {
    if (every && (times || days)) throw new Refusal('Give either every or times, not both.')
    if (every) {
      const unit = { s: 1, m: 60, h: 3600, d: 86_400 }[every.slice(-1)]!
      const seconds = parseInt(every) * unit
      if (seconds < this.minIntervalSeconds)
        throw new Refusal(
          `That is too often. The shortest is ${describeSchedule({ every: this.minIntervalSeconds })}.`,
        )
      return { every: seconds }
    }
    if (days && !times) throw new Refusal('Give times as well. Ask the owner if they did not say.')
    return (
      times && {
        times: [...new Set(times)].sort(),
        days: days ?? ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
      }
    )
  }

  private when(local?: string): number | undefined {
    if (local === undefined) return undefined
    const at = parseLocal(local, this.timezone)
    if (at === undefined) throw new Refusal(`${local} is not a real date and time.`)
    if (at <= this.now())
      throw new Refusal(`That time has passed. It is ${localTime(this.now(), this.timezone)} for the owner.`)
    return at
  }

  private find(id: number): Job {
    const job = this.store.job(id)
    if (!job) throw new Refusal(`There's no #${id}. /status lists what there is.`)
    return job
  }

  private liveRun(job: number) {
    return this.store.one<{ status: string }>(
      `SELECT status FROM turns WHERE job=? AND kind='worker' AND ${unfinished}`,
      job,
    )?.status
  }

  private recentJobs() {
    return this.store.jobs("1 ORDER BY state IN ('active','paused','proposed') DESC,id DESC LIMIT 12")
  }

  private nextUp(job: Job): string {
    return job.due <= this.now()
      ? 'Starting now.'
      : `Next run is ${friendlyTime(job.due, this.now(), this.timezone)}.`
  }

  private failing(job: Job) {
    return job.failures > this.retryDelaysMs.length
  }

  private phase(job: Job): string {
    if (job.state === 'proposed') return `waiting for /confirm ${job.id}`
    if (job.state !== 'active') return job.state
    const live = this.liveRun(job.id)
    if (live === 'running') return 'working on it now'
    if (live === 'uncertain' || live === 'needs_input')
      return `stuck, needs /retry ${job.id} or /skip ${job.id}`
    const next = job.retry_at ?? job.due
    const when = live || next <= this.now() ? 'soon' : friendlyTime(next, this.now(), this.timezone)
    return `${this.failing(job) ? 'failing, tries again' : job.failures ? 'hit a problem, tries again' : 'runs next'} ${when}`
  }

  private status(id: number): string {
    const db = this.store
    const jobs = id ? [this.find(id)] : this.recentJobs()
    const lines = jobs.map((job) => {
      const cadence = job.schedule ? describeSchedule(job.schedule) + ', ' : ''
      return `#${job.id} ${cadence}${this.phase(job)}: ${id ? clip(job.objective, 1000) : clip(job.objective.replace(/\s+/g, ' '), 80)}`
    })
    if (id) {
      const worked = this.lastSuccess(id)
      if (worked) lines.push(`Last worked ${friendlyTime(worked, this.now(), this.timezone)}.`)
      if (jobs[0].change && jobs[0].state !== 'proposed')
        lines.push(`A change is waiting for /confirm ${id}.`)
    } else {
      if (db.one(`SELECT 1 FROM turns WHERE kind!='worker' AND ${stuck}`))
        lines.unshift("I'm stuck on an earlier message. Send /retry or /skip.")
      const { n } = db.one<{ n: number }>("SELECT count(*) AS n FROM outbox WHERE status='uncertain'")!
      if (n) lines.push(`${n} of my messages may not have reached you. /retry sends them again.`)
    }
    return lines.join('\n') || 'Nothing on my plate. Text me what you need.'
  }

  private lastSuccess(job: number) {
    return this.store.one<{ at: number | null }>(
      `SELECT max(finished) AS at FROM turns WHERE job=? AND kind='worker' AND status='done'
      AND json_extract(output,'$.outcome')!='blocked'`,
      job,
    )!.at
  }

  /** The latest report, then the latest ones that had something to say. */
  private reports(job: number, limit: number) {
    return this.store
      .rows<{ output: string; finished: number }>(
        `SELECT output,finished FROM turns WHERE job=?1 AND kind='worker' AND status='done'
        AND (json_extract(output,'$.outcome')!='quiet'
          OR id=(SELECT max(id) FROM turns WHERE job=?1 AND kind='worker' AND status='done'))
        ORDER BY id DESC LIMIT ?2`,
        job,
        limit,
      )
      .map(({ output, finished }) => ({
        at: localTime(finished, this.timezone),
        ...(JSON.parse(output) as Report),
      }))
  }

  private message(id: string) {
    return this.store.one<{ body: string; job: number | null; report: string | null }>(
      `SELECT outbox.body,outbox.job,turns.output AS report FROM outbox LEFT JOIN turns ON turns.id=outbox.report
      WHERE message_id=? ORDER BY outbox.id DESC LIMIT 1`,
      id,
    )
  }

  private schedule() {
    const db = this.store
    const now = this.now()
    db.exec("UPDATE jobs SET state='expired' WHERE state='proposed' AND confirm_by<=?", now)
    db.exec('UPDATE jobs SET change=NULL,confirm_by=NULL WHERE confirm_by<=?', now)
    const due = db.jobs(
      `state='active' AND (due<=? OR retry_at<=?)
      AND NOT EXISTS (SELECT 1 FROM turns WHERE job=jobs.id AND kind='worker' AND ${unfinished})
      ORDER BY due,id LIMIT 50`,
      now,
      now,
    )
    for (const job of due) {
      // Any number of missed runs, and a retry that is also due, become one run.
      const next =
        job.due > now ? job.due : job.schedule ? nextRun(job.schedule, job.due, now, this.timezone) : NEVER
      db.exec('UPDATE jobs SET due=?,retry_at=NULL WHERE id=?', next, job.id)
      db.queue('worker', '', { job })
    }
  }

  /** Synchronous claims, separate asynchronous lanes for chat, workers and delivery. */
  tick() {
    if (this.fault) throw this.fault
    if (this.closed) return
    const db = this.store
    const now = this.now()
    const { launches, delivery } = this.transact(() => {
      this.schedule()
      const launches: Array<[Turn, TurnInput]> = []
      const mainBusy = db.one(
        `SELECT id FROM turns WHERE kind!='worker' AND status IN ('running','uncertain','needs_input')`,
      )
      if (!mainBusy) {
        // An owner message waiting to be retried keeps its place. A waiting review lets others pass.
        const turn = db.one<Turn>(
          `SELECT * FROM turns WHERE kind!='worker' AND status='queued' AND (kind='owner' OR not_before<=?)
          ORDER BY input IS NOT NULL DESC,kind='owner' DESC,kind='review' DESC,id LIMIT 1`,
          now,
        )
        if (turn && turn.not_before <= now) launches.push([turn, this.claim(turn)])
      }
      const workers = db.rows<Turn>(
        "SELECT * FROM turns WHERE kind='worker' AND status='queued' ORDER BY id LIMIT ?",
        Math.max(0, this.maxWorkers - this.running.size),
      )
      for (const worker of workers) launches.push([worker, this.claim(worker)])
      let delivery: Delivery | undefined
      if (now >= this.sendAt && !db.one("SELECT id FROM outbox WHERE status='sending'")) {
        delivery = db.one<Delivery>(
          "SELECT * FROM outbox WHERE status='queued' AND hold<=? ORDER BY id LIMIT 1",
          isQuiet(now, this.quietHours, this.timezone) ? 0 : 1,
        )
        if (delivery) db.exec("UPDATE outbox SET status='sending' WHERE id=?", delivery.id)
      }
      return { launches, delivery }
    })
    for (const [turn, input] of launches) this.track(this.execute(turn, input))
    if (delivery) this.track(this.send(delivery))
  }

  private claim(turn: Turn): TurnInput {
    const db = this.store
    if (turn.input) {
      db.exec("UPDATE turns SET status='running', finished=NULL WHERE id=?", turn.id)
      return JSON.parse(turn.input) as TurnInput
    }
    const input: TurnInput = { requestId: randomUUID(), role: 'main', prompt: this.prompt(turn) }
    if (turn.kind === 'worker') {
      input.role = 'worker'
      input.jobId = String(turn.job)
    } else {
      input.threadId = db.get('mainThread') || undefined
      db.set('mainTurns', String(input.threadId ? Number(db.get('mainTurns') ?? 0) + 1 : 1))
    }
    db.exec(
      "UPDATE turns SET request_id=?, started=?, status='running', input=? WHERE id=?",
      input.requestId,
      this.now(),
      JSON.stringify(input),
      turn.id,
    )
    return input
  }

  private prompt(turn: Turn): string {
    const db = this.store
    const { timezone } = this
    const now = localTime(this.now(), timezone)
    if (turn.kind === 'summary') return summaryPrompt
    if (turn.kind === 'worker') {
      const job = db.job(turn.job!)!
      return workerPrompt({ task: job.objective, handoff: job.handoff, now, timezone })
    }
    const earlierSummary = db.get('mainThread') ? undefined : db.get('summary')
    if (turn.kind === 'review') {
      const job = db.job(turn.job!)!
      const lastTold = db.one<{ body: string }>(
        "SELECT body FROM outbox WHERE job=? AND report IS NOT NULL AND status IN ('sent','sending','queued') ORDER BY id DESC LIMIT 1",
        job.id,
      )?.body
      const { output } = db.one<{ output: string }>('SELECT output FROM turns WHERE id=?', turn.report)!
      return reviewPrompt({
        now,
        earlierSummary,
        job: job.id,
        task: clip(job.objective, 6000),
        oneTime: !job.schedule,
        // /confirm never reaches the agent, so its thread may still say that the Job is waiting for it.
        status: job.schedule ? `confirmed and running, ${describeSchedule(job.schedule)}` : undefined,
        lastTold: lastTold && clip(lastTold, 1000),
        report: JSON.parse(output),
      })
    }
    const replied = turn.reply_to ? this.message(turn.reply_to) : undefined
    const recentMessages = db
      .rows<{ who: string; body: string }>(
        `SELECT 'owner' AS who,body,started AS at FROM turns WHERE kind='owner' AND started IS NOT NULL AND id!=?
        UNION ALL SELECT 'you',body,at FROM outbox WHERE status='sent' ORDER BY at DESC LIMIT 8`,
        turn.id,
      )
      .reverse()
      .map(({ who, body }) => `${who}: ${clip(body, 500)}`)
    return ownerPrompt({
      now,
      timezone,
      earlierSummary,
      recentMessages,
      jobs: this.recentJobs().map((job) => this.view(job)),
      replyingTo: replied && {
        message: replied.body,
        job: replied.job ?? undefined,
        report: replied.report ? JSON.parse(replied.report) : undefined,
      },
      ownerMessage: turn.body,
    })
  }

  private view(job: Job) {
    const worked = this.lastSuccess(job.id)
    const { schedule, objective, urgent } = job.change ?? {}
    return {
      job: job.id,
      task: clip(job.objective, 2000),
      repeats: job.schedule ? describeSchedule(job.schedule) : undefined,
      urgent: job.urgent ? true : undefined,
      status: this.phase(job),
      lastWorked: worked ? localTime(worked, this.timezone) : undefined,
      unconfirmedChange: job.change
        ? { task: objective, repeats: schedule && describeSchedule(schedule), urgent }
        : undefined,
      latestReports: this.reports(job.id, 2).map(({ at, outcome, summary }) => ({
        at,
        outcome,
        summary: clip(summary, 400),
      })),
    }
  }

  private async execute(turn: Turn, input: TurnInput) {
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      this.halt.signal,
      AbortSignal.timeout(this.turnTimeoutMs),
    ])
    const worker = turn.kind === 'worker'
    if (worker) this.running.set(turn.job!, controller)
    const made: { report?: Report; quiet?: boolean } = {}
    let open = true
    const onTool: ToolHandler = async (name, args) => {
      if (!open || signal.aborted) throw new Refusal('This turn is over, so nothing was done.')
      if (worker) {
        made.report = parseReport(name, args)
        return 'Report saved. You are done.'
      }
      const call = parseMainCall(name, args)
      if (call.name === 'read_report') {
        const reports = this.reports(this.find(call.args.job).id, 3)
        return reports.length ? JSON.stringify(reports) : `Job ${call.args.job} has no reports yet.`
      }
      if (call.name === 'stay_quiet') {
        if (turn.kind !== 'review' || !this.store.job(turn.job!)?.schedule)
          throw new Refusal('The owner is waiting for an answer. Reply in plain text.')
        made.quiet = true
        return 'OK, nothing will be sent.'
      }
      if (turn.kind !== 'owner')
        throw new Refusal('Only the owner can ask for that. Tell them what you found and let them decide.')
      return this.act(turn, call)
    }
    try {
      let result: TurnResult | undefined
      let failure: Failure | undefined
      try {
        result = await this.runtime.run(input, signal, onTool)
      } catch (error) {
        failure = classify(error)
        // When picking up an earlier run, failing to reach it says nothing about how that run ended.
        if (turn.input && failure.status === 'failed' && failure.code !== 'run_failed')
          failure.status = 'uncertain'
      }
      open = false
      if (result) {
        const text = result.text.trim()
        const reject = (reason: string) => (failure = { status: 'failed', reason })
        if (worker) {
          if (text) made.report ??= { outcome: 'result', summary: clip(text, 4000) }
          if (!made.report) reject('it ended without a report')
          else if (made.report.outcome === 'quiet' && !provesQuiet(result.activity))
            reject("it reported nothing new, but I couldn't see that it checked")
        } else if (!text && this.needsWords(turn, made.quiet)) {
          reject('I came up blank')
        }
        const accepted = !failure && this.current(turn)
        try {
          await result.settle?.(accepted)
        } catch {
          if (accepted) reject("its files couldn't be saved")
        }
      }
      // Cut off by our own shutdown. Left as running, it is picked up by the next start.
      if (failure && this.closed) return
      // The Job may have changed while its files were being saved, so commit checks the revision again.
      this.transact(() => this.commit(turn, result, made, failure))
    } finally {
      if (worker) this.running.delete(turn.job!)
    }
  }

  /** Whether a blank reply is worth another try. After a one-time task the owner is told right away instead. */
  private needsWords(turn: Turn, quiet = false) {
    if (turn.kind === 'owner') return !this.actions(turn.id).length
    return turn.kind === 'review' && !quiet && !!this.store.job(turn.job!)?.schedule
  }

  private current(turn: Turn) {
    return turn.job === null || this.store.job(turn.job)?.revision === turn.revision
  }

  private commit(
    turn: Turn,
    result: TurnResult | undefined,
    made: { report?: Report; quiet?: boolean } = {},
    failure?: Failure,
  ) {
    const db = this.store
    const ref = result ?? failure
    db.exec(
      'UPDATE turns SET thread_id=coalesce(?,thread_id),run_id=coalesce(?,run_id),finished=? WHERE id=?',
      ref?.threadId ?? null,
      ref?.runId ?? null,
      this.now(),
      turn.id,
    )
    if (turn.kind !== 'worker' && ref?.threadId) db.set('mainThread', ref.threadId)
    if (turn.kind === 'summary') {
      // Whatever happens, the next message starts a new thread. An older summary is better than none.
      if (result?.text.trim()) db.set('summary', clip(result.text.trim(), 3000))
      this.setStatus(turn, failure ? 'failed' : 'done')
      return this.forgetThread()
    }
    if (!this.current(turn)) {
      if (failure && turn.kind === 'review') this.forgetThread()
      return this.setStatus(turn, 'stale')
    }
    if (failure) return this.fail(turn, failure)
    const text = result!.text.trim()
    db.exec(
      "UPDATE turns SET status='done',input=NULL,output=? WHERE id=?",
      JSON.stringify(made.report ?? text),
      turn.id,
    )
    const job = turn.job ? db.job(turn.job)! : undefined
    if (turn.kind === 'worker') return this.complete(turn, job!, made.report!)
    if (turn.kind === 'review') {
      if (!made.quiet) this.tell(text || this.unwritten(job!), job, turn.report)
    } else {
      this.tell(text || this.notes(this.actions(turn.id).filter((action) => !action.told)))
    }
    if (
      Number(db.get('mainTurns')) >= this.maxMainTurns &&
      !db.one("SELECT 1 FROM turns WHERE kind='summary' AND status='queued'")
    )
      db.queue('summary', '')
  }

  private complete(turn: Turn, job: Job, report: Report) {
    const db = this.store
    const worked = report.outcome !== 'blocked'
    db.exec(
      'UPDATE jobs SET handoff=coalesce(?,handoff),failures=?,state=? WHERE id=?',
      report.handoff ?? null,
      worked ? 0 : job.failures,
      job.schedule ? job.state : 'finished',
      job.id,
    )
    if (worked && job.schedule && this.failing(job)) this.tell(`#${job.id} is working again.`, job)
    if (report.outcome !== 'quiet' || !job.schedule) db.queue('review', '', { job, report: turn.id })
  }

  private fail(turn: Turn, failure: Failure) {
    const db = this.store
    const job = turn.job ? db.job(turn.job)! : undefined
    const { status, reason } = failure
    if (turn.kind === 'owner') {
      const actions = this.actions(turn.id)
      if (actions.length) {
        // Running this turn again could repeat what it already did.
        this.setStatus(turn, 'failed')
        this.forgetThread()
        return this.tell(`I got cut off partway, but this went through:\n${this.notes(actions)}`)
      }
    }
    this.setStatus(turn, status)
    if (status !== 'failed') {
      const first = failure.code === 'unauthorized' ? 'T3 needs you to sign in again first. ' : ''
      return this.tell(first + this.stuckNotice(turn, status), job)
    }

    if (turn.kind === 'worker') {
      const failures = job!.failures + 1
      const delay = this.retryDelaysMs[failures - 1]
      db.exec(
        'UPDATE jobs SET failures=?,retry_at=?,state=? WHERE id=?',
        failures,
        delay === undefined ? null : this.now() + delay,
        delay === undefined && !job!.schedule ? 'failed' : job!.state,
        job!.id,
      )
      if (delay !== undefined) return
      if (!job!.schedule)
        return this.tell(
          `#${job!.id} didn't work out: ${reason}. I tried ${failures} times. /retry ${job!.id} tries again.`,
          job,
        )
      if (failures === this.retryDelaysMs.length + 1)
        this.tell(
          `#${job!.id} keeps failing: ${reason}. I'll keep trying on schedule and tell you when it works again.`,
          job,
        )
      return
    }

    // The thread itself may be the problem, unless T3 was simply out of reach.
    if (failure.code !== 'unavailable') this.forgetThread()
    const delay = (turn.kind === 'owner' ? OWNER_RETRY_MS : this.retryDelaysMs)[turn.attempt - 1]
    if (delay !== undefined) {
      db.exec(
        "UPDATE turns SET status='queued',input=NULL,request_id=NULL,attempt=attempt+1,not_before=? WHERE id=?",
        this.now() + delay,
        turn.id,
      )
    } else if (turn.kind === 'owner') {
      this.tell(
        `Sorry, I couldn't answer "${clip(turn.body, 60)}": ${reason}. Try sending it again in a bit.`,
      )
    } else {
      this.tell(this.unwritten(job!), job, turn.report)
    }
  }

  private unwritten(job: Job) {
    return `#${job.id} has something for you, but I couldn't write it up. Ask me what it found.`
  }

  private notes(actions: Action[]) {
    return actions.map((action) => action.note).join('\n')
  }

  private stuckNotice(turn: Turn, status: string) {
    if (turn.kind === 'worker') {
      const what =
        status === 'needs_input'
          ? `#${turn.job} stopped to ask something I can't answer.`
          : `I lost track of #${turn.job} partway, so I don't know if it finished.`
      return `${what} /retry ${turn.job} runs it again, /skip ${turn.job} moves on.`
    }
    const what = turn.kind === 'owner' ? `"${clip(turn.body, 60)}"` : `the update on #${turn.job}`
    return status === 'needs_input'
      ? `I'm stuck on ${what} because T3 is asking a question. Answer it in T3 and send /retry, or send /skip to drop it. I can't answer anything else until then.`
      : `I got cut off while working on ${what}. Send /retry to pick it up again or /skip to drop it. I can't answer anything else until then.`
  }

  private setStatus(turn: Turn, status: string) {
    this.store.exec('UPDATE turns SET status=? WHERE id=?', status, turn.id)
  }

  /** The next main turn starts a new thread. */
  private forgetThread() {
    this.store.set('mainThread', '')
    this.store.exec("UPDATE turns SET status='skipped' WHERE kind='summary' AND status='queued'")
  }

  /** Queues a text. Unprompted news from a repeating Job waits until quiet hours are over. */
  private tell(text: string, job?: Job, report: number | null = null) {
    for (const body of split(text))
      this.store.exec(
        'INSERT INTO outbox(body,job,revision,hold,report,at) VALUES (?,?,?,?,?,?)',
        body,
        job?.id ?? null,
        job?.revision ?? null,
        Number(!!job?.schedule && !job.urgent),
        report,
        this.now(),
      )
  }

  /** Asks the owner about texts that may not have arrived. Repeating this one does no harm. */
  private flagLost() {
    const db = this.store
    db.exec("UPDATE outbox SET status='queued' WHERE status='uncertain' AND body=?", LOST)
    if (
      db.one("SELECT 1 FROM outbox WHERE status='uncertain'") &&
      !db.one("SELECT 1 FROM outbox WHERE status='queued' AND body=?", LOST)
    )
      this.tell(LOST)
  }

  private async send(delivery: Delivery) {
    let messageId: string
    try {
      const signal = AbortSignal.any([this.halt.signal, AbortSignal.timeout(30_000)])
      messageId = (await this.channel.send(delivery.body, signal)).messageId
    } catch (error) {
      const { outcome, retryAfterSeconds } = (error ?? {}) as SendFailure
      this.transact(() => {
        if (outcome === 'unsent') this.store.exec("UPDATE outbox SET status='queued' WHERE id=?", delivery.id)
        else {
          this.store.exec("UPDATE outbox SET status='uncertain' WHERE id=?", delivery.id)
          this.flagLost()
        }
      })
      const wait = retryAfterSeconds ? retryAfterSeconds * 1000 : Math.min(5_000 * 2 ** this.sendFailures++, 300_000)
      this.sendAt = this.now() + wait
      return
    }
    this.sendFailures = 0
    this.store.exec("UPDATE outbox SET status='sent',message_id=? WHERE id=?", messageId, delivery.id)
  }

  /** Cancels runs only once the change that made them obsolete is committed. */
  private transact<T>(fn: () => T): T {
    this.cancelled.clear()
    const result = this.store.atomic(fn)
    for (const id of this.cancelled) this.running.get(id)?.abort()
    return result
  }

  private track(work: Promise<void>) {
    const task = work
      .then(() => this.tick())
      .catch((error) => {
        this.fault = error
      })
      .finally(() => this.pending.delete(task))
    this.pending.add(task)
  }

  async drain() {
    while (this.pending.size) await Promise.all([...this.pending])
    if (this.fault) throw this.fault
  }

  /** Texts the owner something about the service itself. */
  notice(text: string) {
    this.transact(() => this.tell(text))
  }

  async stop(reason?: Error) {
    this.closed = true
    this.halt.abort(reason)
    await this.drain()
  }
}
