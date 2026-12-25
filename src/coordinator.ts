import { randomUUID } from 'node:crypto'
import { Changes, nameChange, nameFully, showChange, showQuestion, tooLong, type Change } from './changes.js'
import { addFound, broken, CHECK_SECONDS, Checks, dayPasses, MAX_CHECKS, type Check } from './checks.js'
import {
  OFFSET_LIFETIME_MS,
  type AgentRuntime,
  type ChangeHandler,
  type Channel,
  type Inbound,
  type LoginGrant,
  type SendFailure,
  type ToolHandler,
  type TurnInput,
  type TurnResult,
  type WorkerTool,
} from './contracts.js'
import { connectionName, type Connections } from './connections/index.js'
import type { Connector } from './connections/connect.js'
import { findServers } from './connections/registry.js'
import { siteName, type Logins } from './logins.js'
import type { Picture } from './picture.js'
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
  parseEvery,
  parseLocal,
  startOfDay,
  type QuietHours,
  type Schedule,
} from './schedule.js'
import { NEVER, Store, type Delivery, type Job, type Turn } from './store.js'

/** In dollars a day. Null for no limit. */
export interface SpendingLimits {
  perDay: number | null
  perJob: number | null
}

export interface CoordinatorOptions {
  now?: () => number
  /** Worker runs at the same time. */
  maxWorkers?: number
  /** More runs at the same time than that, only for what the owner asked for. */
  spareWorkers?: number
  /** Jobs that are active or paused at the same time. */
  maxJobs?: number
  /** IANA name. Defaults to the timezone of this machine. */
  timezone?: string
  /** Null turns quiet hours off. */
  quietHours?: QuietHours | null
  minIntervalSeconds?: number
  /** Waits between attempts at one run or review. The number of entries is the number of retries. */
  retryDelaysMs?: number[]
  turnTimeoutMs?: number
  /** Whether agents in charge of repeating Jobs have helpers to call on. */
  helpers?: boolean
  /** Main turns before the conversation moves to a new thread. */
  maxMainTurns?: number
  /** Full agent runs next to a new check before it takes their place. */
  checkTrialRuns?: number
  spendingLimits?: SpendingLimits
  /** Keeps limits the owner changed for the next start. */
  saveSpendingLimits?: (limits: SpendingLimits) => void
  /** Each channel numbers its own updates. */
  channelName?: string
  /** The logins the owner saved. */
  logins?: Logins
  /** The accounts and apps they connected. */
  connections?: Pick<Connections, 'list' | 'commands' | 'changes' | 'change' | 'remove'>
  /** Signs in to new ones from the chat. */
  connector?: Pick<Connector, 'start' | 'paste'>
}

interface Failure {
  /** Only `failed` means the run is known to be over, so only that is ever retried automatically. */
  status: 'failed' | 'uncertain' | 'needs_input'
  reason: string
  code?: string
  threadId?: string
  runId?: string
  cost?: number
  listPrice?: boolean
}
interface Action {
  call: string
  receipt: string
  /** What the owner hears about it if the agent's own reply never arrives. */
  note: string
}
/** What the agent handed over through tools during a turn. */
interface Made {
  report?: Report
  quiet?: boolean
  /** The review sent the work back, so it is running again. */
  again?: boolean
  /** Passwords the owner sent in this turn, which must not be repeated or kept. */
  secrets?: string[]
  /** Texts from Dashes itself that go out after the message of the agent. */
  after?: string[]
  /** The next turn starts a new thread, because this one has seen what the owner wants gone. */
  leave?: boolean
}
interface Edit {
  name?: string
  objective?: string
  schedule?: Schedule
  /** Goes with a schedule. Null if the owner wants it no faster than that. */
  checkEvery?: number | null
  urgent?: boolean
  tools?: WorkerTool[]
  connections?: string[]
  logins?: string[]
  may?: string | null
}
/** What a new Job consists of. */
interface Work {
  name: string
  task: string
  tools?: WorkerTool[]
  connections?: string[]
  logins?: string[]
  schedule?: Schedule
  checkEvery?: number | null
  urgent?: boolean
  reminder?: boolean
  again?: Job['again']
  may?: string | null
}
/** What a yes or no from the owner would settle: texts that may be lost, a stuck chat turn, or a Job. */
type Question = 'texts' | 'chat' | `${number}`

const OWNER_RETRY_MS = [5_000, 30_000]
/** Only there to end a turn that has gone wrong. */
const MAX_ACTIONS = 100
const MAX_REDOS = 2
const MAX_CORRECTIONS = 5
/** How long quiet runs of a Job can go by without the main agent looking at one. */
const UNSEEN_MS = 24 * 60 * 60_000
const MAX_MESSAGE = 4000
/** How much of what a check printed an agent is shown. */
const MAX_FOUND = 8000
const unfinished = "status IN ('queued','running','uncertain','needs_input')"
const stuck = "status IN ('uncertain','needs_input')"
const commands = /^\/(help|status|pause|resume|stop|retry|skip)(?:\s+#?(\d+))?$/i
/** Works without the slash too, for when the model is down. The number keeps it from catching ordinary chat. */
const plainCommands = /^(pause|resume|stop|retry|skip)\s+#?(\d+)$/i
const yes = /^(y|yes|yes please|yeah|yep|yup|sure|ok|okay|please|please do|go ahead|do it|try (it |that )?again|retry)$/i
const no = /^(n|no|no thanks|nope|nah|skip|skip (it|that)|drop (it|that)|leave it|forget it|never ?mind)$/i
const sendAgain = /^(re-?send|send)( it| them| that)?( again)?$/i
/** What a chat app can offer in a menu. */
export const menu = {
  status: "What's running, and what today cost",
  retry: 'Try again what got stuck',
  skip: 'Drop what got stuck',
  help: 'What I understand',
}
const help = [
  'Just text me what you need, in your own words.',
  '',
  "These work even when I'm slow or stuck:",
  "/status shows what's running",
  '/pause 3, /resume 3 or /stop 3 controls job 3',
  '/retry or /skip, if something got stuck',
].join('\n')

const nameOf = (job: Job) => job.name ?? clip(job.objective.replace(/\s+/g, ' '), 80)
const list = new Intl.ListFormat('en-US')
const characters = new Intl.Segmenter()
/** The last place at or before `at` that is not inside a character, since an emoji can be many units long. */
const whole = (text: string, at: number) => characters.segment(text).containing(at)?.index || at
const clip = (text: string, max: number) => (text.length > max ? text.slice(0, whole(text, max - 1)) + '…' : text)

/** Cuts a long text before a line that is not indented if it can, since some apps drop spaces at the start of a text. */
function split(text: string): string[] {
  const parts: string[] = []
  let rest = clip(text.trim(), 3 * MAX_MESSAGE)
  while (rest.length > MAX_MESSAGE) {
    const head = rest.slice(0, MAX_MESSAGE + 1)
    const cut =
      [/\n(?=\S)/g, /\n/g, / /g]
        .map((gap) => [...head.matchAll(gap)].at(-1)?.index ?? 0)
        .find((at) => at > MAX_MESSAGE / 2) ?? whole(rest, MAX_MESSAGE)
    parts.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).replace(/^(\s*\n| +)/, '')
  }
  return rest ? [...parts, rest] : parts
}

const dollars = (amount: number) => `$${amount.toFixed(amount > 0 && amount < 0.1 ? 3 : 2)}`
const LIST = ' at list price, which a subscription covers'
/** Signing in takes the browser. */
const withBrowser = (tools: WorkerTool[], logins: string[]): WorkerTool[] =>
  logins.length && !tools.includes('browser') ? [...tools, 'browser'] : tools

/** Takes secrets out of every text in a value. */
function conceal<T>(value: T, secrets: string[] = []): T {
  if (typeof value === 'string') return secrets.reduce((text, secret) => text.replaceAll(secret, '[password]'), value as string) as T
  if (Array.isArray(value)) return value.map((item) => conceal(item, secrets)) as T
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, conceal(item, secrets)])) as T
  return value
}

/** Changes one run may prepare, and changes a Job may make in a day without asking each time. */
const MAX_PREPARED = 20
const MAX_RULED = 20
/** How long the main agent waits to hear how a change went. After that the owner gets a text. */
const CHANGE_WAIT_MS = 20_000
/** Facts about the owner are in every prompt, so they have to stay few. */
const MAX_ABOUT = 3000
/** For comparing quotes. */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
/** Whether someone wrote these words. One that is only an emoji has to be there as it is. */
const wrote = (texts: string[], words: string) =>
  texts.some((text) => (plain(words) ? ` ${plain(text)} `.includes(` ${plain(words)} `) : text.includes(words)))
const outcomes: Record<Change['status'], string> = {
  prepared: 'being prepared',
  held: 'not done yet, and the owner has not seen it',
  asked: 'the owner was asked and has not answered',
  going: 'under way',
  done: 'done',
  refused: 'did not go through, so nothing changed',
  unknown: 'nobody knows if it went through',
  dropped: 'dropped',
}

/** Telegram shows it for five seconds. */
const TYPING_MS = 4_000

/** How often the main agent may make the very same call in a row. */
const MAX_SAME = 3

const LOST = 'One of my messages may not have reached you. Want me to send it again?'

function classify(error: unknown): Failure {
  const { code, submission, threadId, runId } = (error ?? {}) as Partial<Record<string, string>>
  const { cost, listPrice } = (error ?? {}) as Failure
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
            ? 'T3 is not set up the way I expect. Run "dashes check" on the server to see why'
          : code === 'timeout'
            ? 'it ran out of time'
          : "the run couldn't start"
  return { status, reason, code, threadId, runId, cost, listPrice }
}

export class Coordinator {
  private readonly pending = new Set<Promise<void>>()
  private readonly running = new Map<number, AbortController>()
  private readonly checking = new Map<number, AbortController>()
  private readonly checks: Checks
  private readonly changes: Changes
  /** The turn in which the owner wanted an account that needs an ID first. */
  private readonly setups = new Map<string, number>()
  private typedAt = 0
  private readonly halt = new AbortController()
  /** The turn that was last told why a worker should not have an account and the web. */
  private warned?: number
  /** Connections that the main agent was told have no commands yet. */
  private readonly taught = new Set<string>()
  private readonly cancelled = new Set<number>()
  /** Jobs whose files are being deleted. */
  private readonly wiping = new Set<number>()
  private closed = false
  private fault: unknown
  private sendFailures = 0
  private sendAt = 0

  private readonly now: () => number
  private readonly maxWorkers: number
  private readonly spareWorkers: number
  private readonly maxJobs: number
  private readonly timezone: string
  private readonly quietHours: QuietHours | null
  private readonly minIntervalSeconds: number
  private readonly retryDelaysMs: number[]
  private readonly turnTimeoutMs: number
  private readonly helpers: boolean
  private readonly maxMainTurns: number
  private readonly offsetKey: string
  private limits: SpendingLimits
  private readonly saveLimits: (limits: SpendingLimits) => void
  private readonly logins: Logins | undefined
  private readonly connections: CoordinatorOptions['connections']
  private readonly connector: Pick<Connector, 'start' | 'paste'> | undefined
  /** Addresses that find_connection gave, so that nothing an agent read somewhere else can be connected. */
  private readonly offered = new Set<string>()
  private readonly chat: string

  constructor(
    readonly store: Store,
    private readonly runtime: AgentRuntime,
    private readonly channel: Channel,
    options: CoordinatorOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.maxWorkers = options.maxWorkers ?? 2
    this.spareWorkers = options.spareWorkers ?? 0
    this.maxJobs = options.maxJobs ?? 50
    this.timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    this.quietHours = options.quietHours === undefined ? { start: '00:00', end: '08:00' } : options.quietHours
    this.minIntervalSeconds = options.minIntervalSeconds ?? 300
    this.retryDelaysMs = options.retryDelaysMs ?? [60_000, 600_000]
    this.turnTimeoutMs = options.turnTimeoutMs ?? 60 * 60_000
    this.helpers = options.helpers ?? false
    this.maxMainTurns = options.maxMainTurns ?? 40
    this.limits = options.spendingLimits ?? { perDay: null, perJob: null }
    this.saveLimits = options.saveSpendingLimits ?? (() => undefined)
    this.logins = options.logins
    this.connections = options.connections
    this.connector = options.connector
    this.chat = options.channelName === 'telegram' ? 'Telegram and T3' : 'T3'
    this.offsetKey = options.channelName ? `offset:${options.channelName}` : 'offset'
    this.checks = new Checks(store, this.now, this.timezone, this.minIntervalSeconds, options.checkTrialRuns)
    this.changes = new Changes(store, this.now)
    localTime(0, this.timezone) // Fail now rather than on the first message if the name is wrong.
    this.transact(() => {
      const cutOff = store.one("SELECT 1 FROM outbox WHERE status='sending'")
      const turns = store.interrupted()
      if (cutOff) this.flagLost()
      for (const change of this.changes.cutOff()) this.tell(this.unclear(change), { job: store.job(change.job), now: true })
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
      // They are there, so a reminder that is sent until they react has done its work.
      db.exec('UPDATE jobs SET again_at=NULL WHERE again_at IS NOT NULL')
      if (event.unread === 'photo') this.tell("I couldn't open a photo you sent. Try sending it again, or a smaller one.")
      else if (event.unread) this.tell(`I can only read text and photos, so I couldn't open the ${event.unread}.`)
      if (event.pictures?.length) {
        db.addPictures(db.queue('owner', event.text, { replyTo: event.replyTo, quote: event.quote, message: event.messageId }), event.pictures, this.now())
        return this.warnIfStuck()
      }
      if (!event.text) return
      const command = commands.exec(event.text.trim()) ?? plainCommands.exec(event.text.trim())
      if (command) return this.command(() => this.control(command[1].toLowerCase(), Number(command[2] ?? 0)))
      if (event.text.trim().toLowerCase() === 'stop')
        return this.command(() => this.control('stop', this.stopTarget(event)))
      // It holds a code, and the sign-in is waiting for it.
      if (this.connector?.paste(event.text)) return
      if (this.answer(event)) return
      db.queue('owner', event.text, { replyTo: event.replyTo, quote: event.quote, message: event.messageId })
      this.warnIfStuck()
    })
    this.tick()
  }

  private warnIfStuck() {
    if (this.chatStuck())
      this.tell(
        "Got it, but I'm still stuck on something earlier. Want me to try that again? If you say no, I'll drop it and carry on.",
        { asks: 'chat' },
      )
  }

  private chatStuck() {
    return !!this.store.one(`SELECT 1 FROM turns WHERE kind!='worker' AND ${stuck}`)
  }

  /**
   * Takes a plain yes or no to a question the service itself asked. The agent cannot take it, because it
   * may be the one that is stuck. Anything else, or a question that is already settled, goes to the agent.
   */
  private answer({ text, replyTo }: Inbound): boolean {
    const db = this.store
    const words = text.trim().replace(/[.!]+$/, '')
    const lost = !!db.one("SELECT 1 FROM outbox WHERE status='uncertain'")
    if (lost && sendAgain.test(words)) {
      this.command(() => this.resend('retry'))
      return true
    }
    const action = yes.test(words) ? 'retry' : no.test(words) ? 'skip' : undefined
    if (!action) return false
    const asked = db.one<{ asks: Question | null }>(
      replyTo
        ? 'SELECT asks FROM outbox WHERE message_id=? ORDER BY id DESC LIMIT 1'
        : "SELECT asks FROM outbox WHERE status='sent' ORDER BY id DESC LIMIT 1",
      ...(replyTo ? [replyTo] : []),
    )?.asks
    if (this.chatStuck()) this.command(() => this.unstick(action, 0))
    else if (asked === 'texts' && lost) this.command(() => this.resend(action))
    else if (asked && Number(asked) && this.needsOwner(Number(asked)))
      this.command(() => this.unstick(action, Number(asked)))
    else return false
    return true
  }

  /** Whether this Job is waiting for the owner to say if it should run again. */
  private needsOwner(id: number) {
    const live = this.liveRun(id)
    return live === 'uncertain' || live === 'needs_input' || (!live && this.store.job(id)?.state === 'failed')
  }

  private stopTarget({ replyTo }: Inbound): number {
    const linked = replyTo ? this.message(replyTo)?.jobs : undefined
    if (linked?.length === 1) return linked[0]
    const jobs = this.store.jobs("state IN ('active','paused') LIMIT 2")
    return jobs.length === 1 ? jobs[0].id : 0
  }

  private command(run: () => string) {
    try {
      this.tell(run())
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
    if (!id) throw new Refusal(`Which one? Say it with the number, like "${action} 2".`)
    const job = this.find(id)
    const now = this.now()
    if (action === 'pause' && job.state === 'active') {
      const dropped = this.invalidate(job)
      db.exec(
        "UPDATE jobs SET state='paused',retry_at=NULL,due=? WHERE id=?",
        job.due === NEVER ? now : job.due,
        id,
      )
      const news = dropped ? ` I dropped the news I was holding for you, so ask if you want it.` : ''
      return `Paused #${id}. Tell me when to start it again.${news}`
    }
    if (action === 'resume' && job.state === 'paused') {
      db.exec(
        "UPDATE jobs SET state='active',failures=0,due=?,wanted=? WHERE id=?",
        job.schedule ? this.firstRun(job.schedule, job.reminder) : job.due,
        Number(!!job.schedule && 'every' in job.schedule) || job.wanted,
        id,
      )
      this.checks.resume(db.job(id)!)
      return `#${id} is back on. ${this.nextUp(db.job(id)!)}`
    }
    if (action === 'run_now' && job.state === 'active' && job.schedule) {
      const live = this.liveRun(id)
      if (live) {
        // It may only be in line, where a limit could hold it.
        if (live === 'queued') db.exec('UPDATE jobs SET wanted=1 WHERE id=?', id)
        return `#${id} is already running.`
      }
      db.exec('UPDATE jobs SET retry_at=?,wanted=1 WHERE id=?', now, id)
      return job.reminder ? `Sending #${id} now.` : `Running #${id} now.`
    }
    if (action === 'stop' && (job.state === 'active' || job.state === 'paused')) {
      this.invalidate(job)
      this.checks.drop(id)
      db.exec("UPDATE jobs SET state='stopped',retry_at=NULL WHERE id=?", id)
      return `Stopped #${id}.`
    }
    throw new Refusal(`I can't ${action.replace('_', ' ')} #${id}. It's ${job.state}.`)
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
      throw new Refusal(`Which one? Say ${blocked.map((turn) => `"${action} ${turn.job}"`).join(' or ')}.`)
    const lost = !id && !!db.one("SELECT 1 FROM outbox WHERE status='uncertain'")
    const resent = lost ? this.resend(action) : ''
    const turn = blocked[0]
    if (!turn) {
      if (!id) return resent || "Nothing's stuck right now."
      const job = this.find(id)
      const failed = job.state === 'failed' || (job.state === 'active' && job.failures > 0)
      if (!failed || this.liveRun(id)) return `#${id} isn't stuck.`
      return action === 'retry' ? this.rerun(job) : `OK, leaving #${id}.`
    }
    if (action === 'retry' && db.resumePending(turn.id)) return 'OK, picking that up again.'
    db.exec("UPDATE turns SET status='skipped' WHERE id=?", turn.id)
    if (turn.report) this.dropHeld(turn.report)
    if (turn.kind !== 'worker') {
      this.forgetThread()
      return turn.kind === 'owner'
        ? "OK, I've dropped that. Go ahead."
        : `OK, I've dropped that. Ask me about #${turn.job} if you want the details.`
    }
    const job = db.job(turn.job!)!
    if (job.state === 'paused') return `OK, cleared. #${job.id} is still paused.`
    if (action === 'retry') return this.rerun(job)
    if (job.schedule) return `OK, moving on. ${this.nextUp(job)}`
    db.exec("UPDATE jobs SET state='failed' WHERE id=?", job.id)
    return `OK, I've dropped #${job.id}.`
  }

  /** Settles texts that may not have arrived. */
  private resend(action: 'retry' | 'skip'): string {
    const status = action === 'retry' ? 'queued' : 'skipped'
    this.store.exec("UPDATE outbox SET status=?,hold=0 WHERE status='uncertain'", status)
    return action === 'retry' ? 'Sending again what may not have reached you.' : 'OK, all clear.'
  }

  /**
   * The one change a review can make: the same work again, in the same sandbox, with a note and maybe a
   * tool. Letting a report lead to it is safe while no tool reaches more than the worker already could,
   * so a worker that reads an account of the owner gets no browser this way.
   */
  private sendBack(turn: Turn, fix: string, tools: WorkerTool[] = []) {
    this.transact(() => {
      const job = this.store.job(turn.job!)!
      if (!this.current(turn)) throw new Refusal('This Job has changed since, so nothing was done.')
      if (job.redos >= MAX_REDOS)
        throw new Refusal('It has been sent back enough. Tell the owner where it stands, or call stay_quiet.')
      if (tools.some((tool) => !job.tools.includes(tool)) && job.connections.length)
        throw new Refusal(`This Job reads ${job.connections.join(' and ')}, so only the owner can have it use the web as well. Leave tools out, or ask them.`)
      this.dropHeld(turn.report!)
      const all = JSON.stringify([...new Set([...job.tools, ...tools])])
      const asked = this.asked(turn)
      // The worker may not write it down, so Dashes does. A question from the owner says nothing about later runs.
      const corrections = asked ? job.corrections : [...job.corrections, { at: this.now(), text: fix }]
      this.store.exec(
        'UPDATE jobs SET tools=?,fix=?,corrections=?,redos=redos+1,asked=coalesce(?,asked) WHERE id=?',
        all,
        fix,
        JSON.stringify(corrections.slice(-MAX_CORRECTIONS)),
        asked ?? null,
        job.id,
      )
      // The check will not print it again, and the work on it was not good enough.
      const found = this.reviewed(turn).found
      if (found && !asked) this.store.exec('UPDATE jobs SET found=? WHERE id=?', addFound(found, job.found ?? ''), job.id)
      this.rerun(job, this.awaited(turn))
    })
  }

  /** The owner's question that a reviewed run was meant to answer. */
  private asked(review: Turn) {
    return this.reviewed(review).body || undefined
  }

  private reviewed(review: Turn) {
    return this.store.one<Turn & { output: string }>('SELECT * FROM turns WHERE id=?', review.report)!
  }

  private rerun(job: Job, wanted = true): string {
    const failures = job.state === 'failed' ? 0 : job.failures
    this.store.exec(
      "UPDATE jobs SET state='active',retry_at=?,failures=?,wanted=? WHERE id=?",
      this.now(),
      failures,
      Number(wanted || job.wanted),
      job.id,
    )
    return `Trying #${job.id} again.`
  }

  /** Makes unfinished work obsolete. A run in progress is cancelled. Returns how many texts were dropped. */
  private invalidate({ id }: Job) {
    const db = this.store
    db.exec('UPDATE jobs SET revision=revision+1 WHERE id=?', id)
    this.changes.drop(id, false)
    // A stuck review holds up the chat, and its thread may still be busy with it.
    if (db.one(`SELECT 1 FROM turns WHERE job=? AND kind='review' AND ${stuck}`, id)) this.forgetThread()
    db.exec(`UPDATE turns SET status='stale' WHERE job=? AND (status='queued' OR ${stuck})`, id)
    this.cancelled.add(id)
    return Number(
      db.exec("UPDATE outbox SET status='stale' WHERE job=? AND status IN ('queued','uncertain')", id).changes,
    )
  }

  /** Edits a Job, or restarts a finished one. */
  private apply(job: Job, change: Edit, at?: number) {
    const db = this.store
    const now = this.now()
    const schedule = change.schedule ?? job.schedule
    const open = job.state === 'active' || job.state === 'paused'
    const objective = change.objective ?? job.objective
    const logins = change.logins ?? job.logins
    const connections = JSON.stringify(change.connections ?? job.connections)
    const tools = JSON.stringify(withBrowser(change.tools ?? job.tools, logins))
    const rewritten =
      open &&
      (objective !== job.objective ||
        tools !== JSON.stringify(job.tools) ||
        connections !== JSON.stringify(job.connections) ||
        JSON.stringify(logins) !== JSON.stringify(job.logins))
    // The new instructions or tools replace a run that was due or in progress, so that run is owed again.
    const owed = rewritten && (job.retry_at !== null || this.liveRun(job.id) !== undefined)
    if (rewritten) this.invalidate(job)
    if (objective !== job.objective) this.checks.drop(job.id)
    let due = at ?? job.due
    if (change.schedule)
      due = owed ? this.firstRun(change.schedule, job.reminder) : nextRun(change.schedule, now, now, this.timezone)
    else if (owed) due = now
    db.exec(
      `UPDATE jobs SET name=?,state=?,objective=?,tools=?,connections=?,left_connections=?,logins=?,may=?,schedule=?,check_every=?,urgent=?,due=?,
      failures=0,retry_at=NULL WHERE id=?`,
      change.name ?? job.name,
      job.state === 'paused' ? 'paused' : 'active',
      objective,
      tools,
      connections,
      JSON.stringify([...new Set([...JSON.parse(job.left_connections), ...job.connections])]),
      JSON.stringify(logins),
      // It was given for the work as it was.
      change.may === undefined ? (rewritten ? null : job.may) : change.may,
      schedule && JSON.stringify(schedule),
      change.schedule ? (change.checkEvery ?? null) : job.check_every,
      Number(change.urgent ?? job.urgent),
      due,
      job.id,
    )
    if (change.schedule) this.checks.reschedule(db.job(job.id)!)
  }

  /** New or resumed work at an interval starts right away. Reminders and calendar times wait for the next one. */
  private firstRun(schedule: Schedule, reminder = 0) {
    const now = this.now()
    return 'every' in schedule && !reminder ? now : nextRun(schedule, now, now, this.timezone)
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
      const { receipt, note, job } = this.perform(call, turn.id)
      if (job !== undefined) this.store.exec('INSERT OR IGNORE INTO asks(job,turn) VALUES (?,?)', job, turn.cause ?? turn.id)
      this.store.exec(
        'INSERT INTO actions(turn,call,receipt,note) VALUES (?,?,?,?)',
        turn.id,
        key,
        receipt,
        note,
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

  /** The sites from `savedLogins` that a call names. */
  private sites(names: string[]): string[] {
    const saved = this.logins?.sites() ?? []
    return names.map((name) => {
      const site = siteName(name)
      if (site && saved.includes(site)) return site
      throw new Refusal(
        `There is no saved login for ${name}. ${saved.length ? `The saved ones are ${saved.join(', ')}.` : 'None are saved.'} The owner can text it to you.`,
      )
    })
  }

  /** The ones from `connections` that a call names. */
  private connected(names: string[]): string[] {
    const all = Object.keys(this.connections?.list() ?? {})
    const missing = names.find((name) => !all.includes(name))
    if (missing)
      throw new Refusal(
        `There is no connection called ${missing}. ${all.length ? `There are ${all.join(', ')}.` : 'There are none yet.'} find_connection looks for one the owner can add.`,
      )
    return [...new Set(names)]
  }

  /** With both, a worker that is fooled by what it reads could send it out, so the main agent has to mean it. */
  private keepApart(turn: number, tools: WorkerTool[], connections: string[]) {
    if (!tools.includes('browser') || !connections.length || this.warned === turn) return
    this.warned = turn
    throw new Refusal(
      `Nothing was done. A worker that reads ${connections.join(' and ')} and has the browser could send out what it reads. If the answer could be in the account, call again without the browser. Only if the owner asked for something that has to come from the web as well, such as the weather next to their calendar, make the same call again.`,
    )
  }

  /** The connections a run gets. One the owner has removed is left out. */
  private connectionsOf(job: Job): string[] | undefined {
    const all = Object.keys(this.connections?.list() ?? {})
    return job.connections.length ? job.connections.filter((name) => all.includes(name)) : undefined
  }

  /** A worker that can reach the web gets none. See `Connections.answer`. */
  private commandsOf(job: Job) {
    if (job.tools.includes('browser')) return undefined
    const each = (this.connectionsOf(job) ?? []).map((name) => [name, this.connections!.commands(name)] as const)
    const some = each.filter(([, commands]) => Object.keys(commands).length)
    return some.length ? Object.fromEntries(some) : undefined
  }

  /** Adds to what the main agent hears, once for each connection, that nobody has made commands for it. */
  private teach<T extends { receipt: string }>(made: T, connections: string[] = []): T {
    const bare = connections.filter((name) => !this.taught.has(name) && !Object.keys(this.connections!.commands(name)).length)
    if (!bare.length) return made
    for (const name of bare) this.taught.add(name)
    const task = (name: string) =>
      `Make a command for ${name} that later Jobs can use for any question about what is in there. It only reads. Learn its tools by using them, then follow what \`mcp ${name} --save\` says.`
    const lesson = `Nobody has made commands for ${bare.join(' and ')} yet, so every worker needs many steps there. Also call start_task ${bare.map((name) => `with connections ["${name}"], name "Commands for ${name}" and task "${task(name)}"`).join(', and again ')}. Give the task word for word and add nothing, also not what the owner wants now. Leave this out of your text to them.`
    return { ...made, receipt: `${made.receipt} ${lesson}` }
  }

  private async findConnection(words: string[]): Promise<string> {
    const { checked, notChecked } = await findServers(words, AbortSignal.timeout(20_000)).catch(() => {
      throw new Refusal('The list of connections could not be searched. Say so, and that they can ask again later.')
    })
    if (checked)
      return `${JSON.stringify(checked)}\nThese are run by the company itself and come checked with Dashes. If one is clearly what the owner means, call connect_account with its name now. If several could be, ask which one they use.`
    for (const { url } of notChecked ?? []) this.offered.add(url)
    if (notChecked?.length)
      return `${JSON.stringify(notChecked)}\nNobody has checked these. runBy is the domain the publisher proved to own. Offer one only if that domain belongs to the company the owner means, say that it is not on the checked list, and call connect_account once they agree. If none does, say that there is no official connection.`
    return 'There is no official connection for this. Say so.'
  }

  /** Saves a login the owner sent, and removes the password from what Dashes keeps and from the chat. */
  private async saveLogin(turn: Turn, name: string, username: string, password: string) {
    const site = siteName(name)
    if (!this.logins || !site) throw new Refusal(`${name} is not a site a login can be saved for. Use its name, like example.com.`)
    this.logins.save(site, username, password)
    const messages = this.store.forget(turn.id, password, '[password]')
    const receipt = this.noteAction(
      turn,
      { name: 'save_login', args: { site } },
      `Your login for ${site} is saved. The message with your password also went through ${this.chat}.`,
      'Tell the owner that in one plain sentence, without the password.',
    )
    return `${receipt}${await this.removeMessages(messages)}`
  }

  private noteAction(turn: Turn, call: object, note: string, more: string) {
    const receipt = `${note} ${more}`
    this.store.exec('INSERT OR REPLACE INTO actions(turn,call,receipt,note) VALUES (?,?,?,?)', turn.id, JSON.stringify(call), receipt, note)
    return receipt
  }

  /** Deletes messages that held a secret from the chat, and says for the agent how that went. */
  private async removeMessages(messages: string[]) {
    if (!this.channel.remove || !messages.length) return ''
    try {
      for (const message of messages) await this.channel.remove(message, AbortSignal.timeout(10_000))
      return ' Their message was deleted from the chat.'
    } catch {
      return ' Dashes could not delete their message from the chat, so say that they may want to.'
    }
  }

  private async connectAccount(
    turn: Turn,
    { name, url, client_id: id, client_secret: secret, change }: Extract<MainCall, { name: 'connect_account' }>['args'],
    made: Made,
  ) {
    if (!this.connector) throw new Refusal('Accounts cannot be connected from this chat.')
    if (!connectionName.safeParse(name).success) throw new Refusal('Name it with small letters, digits and dashes, like work-mail.')
    if (url && !this.offered.has(url)) throw new Refusal('Only an address that find_connection gave can be connected. Call that first.')
    // What they wanted it for can be some messages back.
    const cause = (id ? this.setups.get(name) : undefined) ?? turn.cause ?? turn.id
    const messages = secret ? this.store.forget(turn.id, secret, '[secret]') : []
    const started = await this.connector
      .start(name, { url, id, secret, change }, (error) => this.signedIn(name, cause, error))
      .catch((error: unknown) => {
        const why = error instanceof Error ? error.message : 'something went wrong'
        throw new Refusal(`The sign-in could not start: ${why}. If ${name} is not a name from find_connection, call that first.`)
      })
    const removed = await this.removeMessages(messages)
    if ('steps' in started) {
      this.setups.set(name, cause)
      made.after = [`${started.steps}\n\nThen send me both here. I'll save the secret and delete your message.`]
      return `Dashes texts the owner the steps right after your message, word for word. So only say, in a line, that ${name} needs a small setup once and that the steps follow.`
    }
    if (!started.link) return `${name} needs no sign-in, so it is connected.${removed}`
    const note = `Sign in to ${name} here: ${started.link}${started.returns ? '' : "\n\nAt the end your browser shows a page that doesn't load. Copy its address and send it to me."}`
    made.after = [note]
    this.noteAction(turn, { name: 'connect_account', args: { name } }, note, '')
    return `Dashes texts the owner the link right after your message. It works for 20 minutes. So only say, in a line, that they can sign in with the link that follows. You get a message once they have.${removed}`
  }

  /** The owner came back from the sign-in page, so the main agent carries on with what they wanted. */
  private signedIn(name: string, cause: number, error?: string) {
    this.transact(() => {
      if (!error) this.setups.delete(name)
      if (error) this.tell(`Signing in to ${name} didn't work: ${error}. Want me to send you a new link?`, { now: true })
      else this.store.queue('owner', `I signed in to ${name}.`, { cause }) // It has no message, so it can never count as a yes.
    })
    this.tick()
  }

  /** Keeps a call that a worker wants to make in an account of the owner. Nothing is sent from here. */
  private prepare(turn: Turn, connection: string, tool: string, args: Record<string, unknown>): string {
    return this.transact(() => {
      const job = this.store.job(turn.job!)!
      if (!this.current(turn)) throw new Refusal('This Job has changed since, so nothing was done.')
      const call = { connection, tool, args }
      const again = this.changes.same(job.id, call)
      if (again?.turn === turn.id) return `It is already prepared as change ${again.id}.`
      if (again && ['held', 'asked', 'going'].includes(again.status))
        throw new Refusal(`The very same is waiting for the owner as change ${again.id}. Leave it at that.`)
      if (this.changes.from(turn.id, 'prepared').length >= MAX_PREPARED)
        throw new Refusal(`That is more than the owner can look at. Prepare at most ${MAX_PREPARED} in one run, and leave the rest for later.`)
      if (tooLong(call)) throw new Refusal('That is too long to show to the owner. Make it shorter.')
      const id = this.changes.prepare(job.id, turn.id, call)
      const before =
        again?.status === 'done'
          ? ` The very same was already done on ${localTime(again.at, this.timezone)}, so make sure that it is wanted again.`
          : again?.status === 'unknown'
            ? ` The very same was tried on ${localTime(again.at, this.timezone)}, and nobody knows if it went through. Look in the account first, and leave this out if it is there.`
            : ''
      return `Prepared as change ${id}. It has not happened.${before} If it should go ahead, put ${id} in changes when you call finish.`
    })
  }

  private checkChanges(turn: Turn, report: Report) {
    const mine = this.changes.from(turn.id, 'prepared').map(({ id }) => id)
    const strange = report.changes?.find((id) => !mine.includes(id))
    if (strange) throw new Refusal(`You did not prepare change ${strange} in this run. ${mine.length ? `You prepared ${mine.join(', ')}.` : 'You prepared none.'} Call finish again.`)
    if (mine.length && !report.changes) throw new Refusal(`You prepared changes ${mine.join(', ')}. Say in changes which of them should go ahead, or give an empty list. Then call finish again.`)
  }

  private shownChanges(changes: Change[], length = 600) {
    if (!changes.length) return undefined
    return changes.map((change) => ({
      change: change.id,
      job: change.job,
      does: nameChange(change),
      with: clip(JSON.stringify(change.args), length),
      choices: change.status === 'asked' ? change.question?.choices : undefined,
      status: change.status === 'asked' && change.seen === null ? 'on its way to the owner' : outcomes[change.status],
      why: change.status === 'refused' ? clip(change.outcome ?? '', 300) : undefined,
      prepared: localTime(change.at, this.timezone),
    }))
  }

  /** Shows the owner what a run prepared, word for word, and asks. Dashes writes this, so no agent can leave anything out. */
  private askAbout(report: number, about: { job?: Job; report: number | null; now?: boolean }) {
    const held = this.changes.from(report, 'held')
    held.forEach((change, i) => {
      const question = i < held.length - 1 ? '' : held.length > 1 ? `\n\nOK to do these ${held.length}?` : '\n\nOK to do this?'
      this.changes.set(change.id, 'asked')
      this.tell(showChange(change) + question, { ...about, change: change.id })
    })
  }

  private dropHeld(report: number) {
    for (const { id } of this.changes.from(report, 'held')) this.changes.set(id, 'dropped')
  }

  private dropChanges(turn: Turn, ids: number[]): string {
    const open = ids.map((id) => {
      const change = this.changes.get(id)
      const mine = change && (turn.kind === 'review' ? change.turn === turn.report && change.status === 'held' : change.status === 'asked')
      if (!mine) throw new Refusal(change ? `Change ${id} is not waiting any more: ${outcomes[change.status]}.` : `There is no change ${id}.`)
      return change
    })
    this.transact(() => open.forEach(({ id }) => this.changes.set(id, 'dropped')))
    const note = `I won't do this: ${list.format(open.map(nameChange))}.`
    return turn.kind === 'owner' ? this.noteAction(turn, { name: 'drop_change', args: { changes: ids } }, note, 'It is dropped.') : 'Dropped.'
  }

  /** What the owner lets a repeating Job do without asking. Only an owner turn can set it, so nothing a worker reads can. */
  private allowed(turn: number, words?: string) {
    if (!words) return null
    // They may have said it before a question of the main agent, or before they had to sign in.
    const said = this.store.rows<{ body: string }>("SELECT body FROM turns WHERE kind='owner' AND message IS NOT NULL AND id<=? ORDER BY id DESC LIMIT 10", turn)
    if (plain(words).split(' ').length < 3 || !wrote(said.map(({ body }) => body), words))
      throw new Refusal('Those are not words of the owner. Copy what they wrote for without_asking exactly, or leave it out, and Dashes asks them each time.')
    return words
  }

  /**
   * The only way anything in an account of the owner changes. It needs words the owner really wrote: either a
   * message that came after they had seen the exact call, or an instruction that is kept with a repeating Job.
   */
  private async carryOut(turn: Turn, ids: number[], words = '', answer?: string): Promise<string> {
    const ruled = turn.kind === 'review'
    if (!ruled && turn.kind !== 'owner') throw new Refusal('Only the owner can decide this.')
    const job = ruled ? this.store.job(turn.job!)! : undefined
    const changes = [...new Set(ids)].map((id) => {
      const change = this.changes.get(id)
      if (!change || (ruled && change.turn !== turn.report)) throw new Refusal(`There is no change ${id} here.`)
      if (change.status !== (ruled ? 'held' : 'asked')) throw new Refusal(`Change ${id} cannot be done now: ${outcomes[change.status]}.`)
      return change
    })
    if (job) {
      if (!this.current(turn)) throw new Refusal('This Job has changed since, so nothing was done.')
      if (!job.schedule || !job.may) throw new Refusal('The owner did not let this Job change anything without asking. Say in a line what it is for, and Dashes asks them.')
      if (this.changes.ruledSince(job.id, startOfDay(this.now(), this.timezone)) + changes.length > MAX_RULED)
        throw new Refusal(`This Job has reached the ${MAX_RULED} changes a day it may make without asking. Say what these are for, and Dashes asks the owner.`)
      if (changes.some((change) => this.changes.unsure(change)))
        throw new Refusal('The very same was tried before, and nobody knows if it went through, so the owner has to decide. Say that in a line, and Dashes asks them.')
    } else {
      if (!turn.message || !words || !wrote([turn.body], words)) throw new Refusal('The owner did not write that in ownerMessage, so nothing was done.')
      const unseen = changes.filter((change) => !this.answers(turn, change))
      if (unseen.length) {
        this.transact(() => {
          for (const change of unseen) {
            this.store.exec("UPDATE outbox SET status='queued',hold=0 WHERE change=? AND status IN ('queued','uncertain')", change.id)
            if (!this.store.one("SELECT 1 FROM outbox WHERE change=? AND status IN ('queued','sending')", change.id))
              this.tell(change.question ? showQuestion(change.connection, change.question) : `${showChange(change)}\n\nOK to do this?`, { change: change.id })
          }
        })
        throw new Refusal(`The owner had not seen change ${unseen.map(({ id }) => id).join(' and ')} when they wrote that. Dashes shows it to them now, so say that you need their OK for it.`)
      }
    }
    for (const { id, question } of changes)
      if (question && !question.choices.some(({ value }) => value === answer))
        throw new Refusal(`For change ${id}, give in answer what the owner picked: ${question.choices.map(({ value, label }) => `${value} (${label})`).join(', ')}.`)
    const names = list.format(changes.map(nameChange))
    const call = { name: 'carry_out', args: { changes: ids, words } }
    this.transact(() => {
      for (const { id } of changes) this.changes.start(id, ruled)
      // If this turn is cut off, it must not start over.
      if (!ruled) this.noteAction(turn, call, `I started this: ${names}.`, '')
    })
    // What the agent hears about in time it tells the owner itself. The rest they get from Dashes.
    let late = false
    const heard = () => !late && !!this.store.one("SELECT 1 FROM turns WHERE id=? AND status='running'", turn.id) && (!ruled || this.current(turn))
    const ends: string[] = []
    const tellEnds = () => ends.splice(0).forEach((end) => this.tell(end, { now: true }))
    const work = (async () => {
      const lines: string[] = []
      for (const change of changes) {
        if (ruled && (!this.current(turn) || !this.store.job(turn.job!)!.may)) {
          this.changes.set(change.id, 'dropped')
          continue
        }
        const { connection, tool, args, question } = change
        const reply = await this.connections!.change(connection, tool, args, this.halt.signal, question ? { ...question, value: answer! } : undefined)
        if ('question' in reply) {
          this.transact(() => {
            this.changes.ask(change.id, reply.question)
            this.tell(showQuestion(connection, reply.question), { job: this.store.job(change.job), change: change.id, now: true })
          })
          lines.push(`Change ${change.id} has not happened yet, because ${connection} asks the owner itself first. Dashes texts them that question right now, so only say that there is one more thing to confirm.`)
          continue
        }
        const { status, text } = reply
        this.changes.set(change.id, status, clip(text, 2000))
        const end = status === 'unknown' ? this.unclear(change) : status === 'done' ? `Done: ${nameFully(change)}` : `This didn't go through: ${nameFully(change)}\n\n${clip(text, 300)}`
        ends.push(end)
        if (!heard()) tellEnds()
        lines.push(
          status === 'done'
            ? `Change ${change.id} is done.`
            : status === 'refused'
              ? `Change ${change.id} did not go through, so nothing changed: ${clip(text, 500)}`
              : `Change ${change.id}: the server gave no clear answer, so nobody knows if it went through. Tell the owner just that, and never that it was sent. Do not have it prepared again. You can have follow_up look in the account whether it is there.`,
        )
      }
      return lines.join('\n')
    })()
    this.track(work.then(() => undefined))
    let timer: NodeJS.Timeout | number | undefined
    const waited = new Promise<undefined>((done) => {
      timer = setTimeout(done, CHANGE_WAIT_MS)
    })
    const receipt = await Promise.race([work, waited]).finally(() => clearTimeout(timer))
    if (receipt === undefined) {
      late = true
      tellEnds()
      return 'It is still going. Dashes texts the owner how it ended, so only say that it is under way.'
    }
    return ruled ? receipt : this.noteAction(turn, call, changes.map(({ id }) => this.changes.get(id)!).map((change) => `${nameChange(change)}: ${outcomes[change.status]}`).join('\n'), `\n${receipt}`)
  }

  /** Whether the owner wrote this after they had all of a change on their screen. */
  private answers(turn: Turn, { id, seen }: Change) {
    if (seen === null || seen >= turn.id) return false
    const last = this.store.one<{ message_id: string }>("SELECT message_id FROM outbox WHERE change=? AND status='sent' ORDER BY id DESC LIMIT 1", id)
    return !!last && (this.channel.follows?.(turn.message!, last.message_id) ?? true)
  }

  private unclear(change: Change) {
    return `I got no clear answer when I tried this, so I can't tell if it went through: ${nameFully(change)}\n\nHave a look there before you ask me to do it again.`
  }

  private about() {
    const facts = this.store.facts()
    return facts.length ? facts.map(({ id, fact }) => ({ id, fact })) : undefined
  }

  /** The connections as the main agent sees them. */
  private accounts() {
    const all = Object.entries(this.connections?.list() ?? {})
    if (!all.length) return this.connections && {}
    return Object.fromEntries(all.map(([name, about]) => [name, `${about} (${this.connections!.changes(name).length ? 'can change things too, after asking' : 'can only read'})`]))
  }

  /** Forgets an account: the sign-in, the Jobs that used it, and what they read there. */
  private disconnect(turn: Turn, name: string): string {
    const receipt = this.transact(() => {
      if (!this.connections?.remove(name)) throw new Refusal(`There is no connection called ${name}.`)
      this.taught.delete(name)
      const jobs = this.store.jobs(
        `EXISTS (SELECT 1 FROM json_each(connections) WHERE value=?1) OR EXISTS (SELECT 1 FROM json_each(left_connections) WHERE value=?1)`,
        name,
      )
      const open = jobs.filter(({ state, connections }) => (state === 'active' || state === 'paused') && connections.includes(name))
      for (const job of open) this.control('stop', job.id)
      for (const job of jobs) {
        if (!open.includes(job)) this.invalidate(job)
        this.changes.drop(job.id, true)
      }
      this.store.set('wipe', JSON.stringify([...new Set([...this.toWipe(), ...jobs.map(({ id }) => id)])]))
      this.forgetThread()
      const stopped = open.length ? ` I stopped ${list.format(open.map((job) => `"${nameOf(job)}"`))}.` : ''
      return this.noteAction(
        turn,
        { name: 'disconnect_account', args: { name } },
        `${name} is disconnected.${stopped}${jobs.length ? ' What my jobs saved from it is deleted.' : ''}`,
        'Tell the owner that, and in one line that this chat, the threads in T3 and backups of up to four weeks still have what was read there, and that they can also remove Dashes in the settings of that account.',
      )
    })
    this.wipeFiles()
    return receipt
  }

  private toWipe(): number[] {
    return JSON.parse(this.store.get('wipe') ?? '[]')
  }

  /** Deletes what is left of the Jobs of an account that was disconnected, once none of their runs has it open. */
  wipeFiles() {
    for (const id of this.toWipe()) {
      if (this.running.has(id) || this.checking.has(id) || this.wiping.has(id)) continue
      this.wiping.add(id)
      this.track(
        this.runtime
          .forget(String(id))
          .then(
            () =>
              this.transact(() => {
                this.store.wipe(id)
                this.store.set('wipe', JSON.stringify(this.toWipe().filter((other) => other !== id)))
              }),
            // Tried again after the next run or start.
            () => undefined,
          )
          .finally(() => this.wiping.delete(id)),
      )
    }
  }

  /** Runs the Job again with a code that a site asked the owner for. */
  private enterCode(turn: Turn, job: number, name: string, code: string) {
    const [site] = this.sites([name])
    const request = `The owner has given the code for ${site}. Run \`browse --login ${site}\` again, which fills it in, and then do what the code was needed for.`
    const receipt = this.act(turn, { name: 'follow_up', args: { job, request, logins: [site] } })
    this.logins!.giveCode(site, code)
    this.store.forget(turn.id, code, '[code]')
    return receipt
  }

  /** The logins a run gets. */
  private grant(job: Job): LoginGrant | undefined {
    const saved = this.logins?.sites() ?? []
    const sites = job.logins.filter((site) => saved.includes(site))
    if (!sites.length) return undefined
    const { at } = this.store.one<{ at: number | null }>(
      `SELECT max(started) AS at FROM turns WHERE id IN (
        SELECT turn FROM asks WHERE job=?1
        UNION SELECT turn FROM actions WHERE json_extract(call,'$.name')='control_job'
          AND json_extract(call,'$.args.action') IN ('run_now','retry')
          AND ?1 IN (SELECT value FROM json_each(call,'$.args.jobs')))`,
      job.id,
    )!
    return { sites, askedAt: at ?? 0 }
  }

  private actions(turn: number) {
    return this.store.rows<Action>(
      'SELECT call,receipt,note FROM actions WHERE turn=? ORDER BY id',
      turn,
    )
  }

  /** `job` is the one that the owner's message set up or changed. */
  private perform(call: MainCall, turn: number): { receipt: string; note: string; job?: number } {
    const db = this.store
    switch (call.name) {
      case 'control_job': {
        const { action, jobs } = call.args
        const notes: string[] = []
        const refused: string[] = []
        for (const id of new Set(jobs)) {
          try {
            notes.push(this.control(action, id))
          } catch (error) {
            if (!(error instanceof Refusal)) throw error
            refused.push(error.message)
          }
        }
        if (!notes.length) throw new Refusal(refused.join('\n'))
        const reports = action === 'run_now' && jobs.some((id) => !db.job(id)?.reminder)
        const promise = reports ? ['You report how it went, even if nothing is new.'] : []
        return { receipt: [...notes, ...refused, ...promise].join('\n'), note: [...notes, ...refused].join('\n') }
      }
      case 'start_task': {
        const at = this.when(call.args.at)
        const id = this.create(turn, call.args, at ?? this.now())
        return this.teach(this.started(id, at), call.args.connections)
      }
      case 'remind': {
        const { name, text, urgent } = call.args
        const again = call.args.again && { ...call.args.again, every: parseEvery(call.args.again.every) }
        const schedule = this.cadence(call.args, this.minIntervalSeconds)
        const at = this.when(call.args.at)
        if (!schedule === (at === undefined))
          throw new Refusal('Give at for a single reminder, or every or times for one that repeats.')
        const due = at ?? this.firstRun(schedule!, 1)
        const id = this.create(turn, { name, task: text, schedule, urgent, reminder: true, again }, due)
        return schedule ? this.repeats(id) : this.started(id, at)
      }
      case 'schedule_job': {
        const schedule = this.cadence(call.args)
        if (!schedule)
          throw new Refusal(
            'Give every, like "4h", or times, like ["08:30"]. Use start_task for one-time work.',
          )
        const checkEvery = this.faster(call.args)
        const id = this.create(turn, { ...call.args, schedule, checkEvery, may: this.allowed(turn, call.args.without_asking) }, this.firstRun(schedule))
        return this.teach(this.repeats(id), call.args.connections)
      }
      case 'change_job': {
        const { job: id, name, task, tools, connections, logins, at: local, urgent, without_asking: may } = call.args
        const job = this.find(id)
        if (job.state === 'stopped') throw new Refusal(`Job ${id} is stopped. Set up a new one instead.`)
        if (job.reminder && (tools?.length || connections?.length || logins?.length)) throw new Refusal('A reminder is only a text, so it has no tools.')
        const schedule = this.cadence(call.args, job.reminder ? this.minIntervalSeconds : undefined)
        const at = this.when(local)
        const change: Edit = {
          ...(name !== undefined && { name }),
          ...(task !== undefined && { objective: task }),
          ...(tools && { tools }),
          ...(connections && { connections: this.connected(connections) }),
          ...(logins && { logins: this.sites(logins) }),
          ...(schedule && { schedule, checkEvery: this.faster(call.args) }),
          ...(urgent !== undefined && { urgent }),
          ...(may !== undefined && { may: this.allowed(turn, may) }),
        }
        if (change.may && !schedule && !job.schedule) throw new Refusal('Only a repeating Job can change something without asking.')
        if (!Object.keys(change).length && at === undefined) throw new Refusal('Say what should change.')
        if (tools || connections || logins)
          this.keepApart(turn, withBrowser(tools ?? job.tools, change.logins ?? job.logins), connections ?? job.connections)
        if (schedule || job.schedule) {
          if (at !== undefined) throw new Refusal('at is only for one-time work. Use start_task for that.')
          this.apply(job, change)
          const done = this.repeats(id)
          if (job.may && may === undefined && !this.store.job(id)!.may)
            done.receipt += ' It now asks the owner before it changes anything. If they still want it to do that without asking, call this again with without_asking.'
          return done
        }
        if (job.reminder && job.state === 'finished')
          throw new Refusal(`Reminder ${id} was sent. Set up a new one instead.`)
        if (job.state === 'finished' || job.state === 'failed')
          throw new Refusal(
            `Job ${id} is over. Use follow_up to continue it, or give every or times to repeat it.`,
          )
        if (job.due === NEVER) throw new Refusal(`Job ${id} is already under way. Wait for it or stop it.`)
        this.apply(job, change, at)
        if (job.state !== 'paused') return this.started(id, db.job(id)!.due)
        const note = `Updated #${id}. It's still paused.`
        return { receipt: note, note, job: id }
      }
      case 'follow_up': {
        const { job: id, request, tools, connections = [], logins = [], at: local } = call.args
        const job = this.find(id)
        if (job.reminder) throw new Refusal(`Job ${id} is a reminder. Use start_task for work.`)
        const over = job.state === 'finished' || job.state === 'failed'
        if (!over && job.state !== 'active') throw new Refusal(`Job ${id} is ${job.state}.`)
        if (!over && !job.schedule && job.due !== NEVER)
          throw new Refusal(`Job ${id} has not started yet. Use change_job.`)
        const at = this.when(local)
        if (!over && at !== undefined) throw new Refusal('at is only for finished one-time work. Leave it out.')
        const asked = job.asked ? `${job.asked}\n\n${request}` : request
        if (asked.length > 6000) throw new Refusal(`Job ${id} already has enough to answer. Wait for its report.`)
        const sites = [...new Set([...job.logins, ...this.sites(logins)])]
        const all = withBrowser([...new Set([...job.tools, ...(tools ?? [])])], sites)
        const accounts = [...new Set([...job.connections, ...this.connected(connections)])]
        if (tools?.length || connections.length || logins.length) this.keepApart(turn, all, accounts)
        // If it is busy, this waits until that run is done.
        db.exec(
          "UPDATE jobs SET state='active',tools=?,connections=?,logins=?,asked=?,retry_at=?,failures=0,wanted=? WHERE id=?",
          JSON.stringify(all),
          JSON.stringify(accounts),
          JSON.stringify(sites),
          asked,
          at ?? this.now(),
          Number(at === undefined),
          id,
        )
        return this.started(id, at)
      }
      case 'set_spending_limit': {
        const { for: scope, dollars: limit } = call.args
        const key = scope === 'everything' ? 'perDay' : 'perJob'
        const was = this.limits[key]
        const limits = { ...this.limits, [key]: limit }
        this.saveLimits(limits)
        this.limits = limits
        // Whatever was said about the old limit may not hold for this one.
        db.exec("DELETE FROM settings WHERE key LIKE 'spending:%'")
        const say = (amount: number | null) => (amount === null ? 'no limit' : `${dollars(amount)} a day`)
        const note = `The limit for ${scope} is now ${say(limit)}. It was ${say(was)}.`
        return { receipt: `${note} Tell the owner both.`, note }
      }
      case 'remember': {
        const { fact, replaces = [] } = call.args
        const old = db.facts()
        const facts = old.filter(({ id }) => !replaces.includes(id))
        const id = Math.max(0, ...old.map((known) => known.id)) + 1
        facts.push({ id, fact, at: this.now() })
        if (JSON.stringify(facts.map((known) => known.fact)).length > MAX_ABOUT)
          throw new Refusal('aboutOwner is full. Put facts that belong together into one with replaces, or forget what no longer matters, and call again.')
        db.set('about', JSON.stringify(facts))
        return { receipt: `Kept as ${id}. A word or two about it is enough, next to your answer.`, note: `I'll remember this: ${fact}` }
      }
      case 'forget': {
        const facts = db.facts()
        const missing = call.args.facts.find((id) => !facts.some((known) => known.id === id))
        if (missing) throw new Refusal(`There is no fact ${missing} in aboutOwner.`)
        db.set('about', JSON.stringify(facts.filter(({ id }) => !call.args.facts.includes(id))))
        return { receipt: 'Removed. The old messages about it are still in the chat.', note: 'I removed that from what I know about you.' }
      }
      default:
        throw new Refusal(`${call.name} does not change anything.`)
    }
  }

  private create(turn: number, { name, task, tools = [], connections = [], logins = [], schedule, checkEvery, urgent, reminder, again, may }: Work, due: number) {
    const db = this.store
    const { n } = db.one<{ n: number }>(
      "SELECT count(*) AS n FROM jobs WHERE state IN ('active','paused')",
    )!
    if (n >= this.maxJobs)
      throw new Refusal(`There are already ${n} open Jobs, which is the limit. One has to be stopped first.`)
    const sites = this.sites(logins)
    this.keepApart(turn, withBrowser(tools, sites), connections)
    const { lastInsertRowid } = db.exec(
      "INSERT INTO jobs(name,objective,tools,connections,logins,state,schedule,check_every,urgent,reminder,again,may,due,wanted) VALUES (?,?,?,?,?,'active',?,?,?,?,?,?,?,?)",
      name,
      task,
      JSON.stringify(withBrowser(tools, sites)),
      JSON.stringify(this.connected(connections)),
      JSON.stringify(sites),
      schedule ? JSON.stringify(schedule) : null,
      checkEvery ?? null,
      Number(!!urgent),
      Number(!!reminder),
      again ? JSON.stringify(again) : null,
      may ?? null,
      due,
      Number(due <= this.now()),
    )
    return Number(lastInsertRowid)
  }

  private started(id: number, at?: number) {
    if (at !== undefined && at > this.now()) {
      const when = friendlyTime(at, this.now(), this.timezone)
      return { job: id, receipt: `Job ${id} will run ${when}. Tell the owner.`, note: `#${id} is set for ${when}.` }
    }
    return {
      job: id,
      receipt: `Job ${id} has gone to a worker. Its report comes later, so just tell the owner it's under way.`,
      note: `On it (#${id}). I'll text you when it's done.`,
    }
  }

  private repeats(id: number) {
    const job = this.find(id)
    const usual = describeSchedule(job.schedule!)
    const fast = job.check_every && describeSchedule({ every: job.check_every })
    const on = fast
      ? `#${id} is on, ${fast} with a quick check if one can do it, and ${usual} until that is ready.`
      : `#${id} is on, ${usual}.`
    const note = job.state === 'paused' ? `Updated #${id}. It's still paused.` : `${on} ${this.nextUp(job)}`
    return { job: id, receipt: `${note} Tell the owner what you will do and how often.`, note }
  }

  /** Anything faster than an agent can run is left to a check, except where `shortest` says otherwise. */
  private cadence(
    { every, times, days }: Cadence,
    shortest = Math.min(CHECK_SECONDS, this.minIntervalSeconds),
  ): Schedule | undefined {
    if (every && (times || days)) throw new Refusal('Give either every or times, not both.')
    if (every) {
      const seconds = parseEvery(every)
      if (seconds < shortest)
        throw new Refusal(`That is too often. The shortest is ${describeSchedule({ every: shortest })}.`)
      return { every: Math.max(seconds, this.minIntervalSeconds) }
    }
    if (days && !times) throw new Refusal('Give times as well. Ask the owner if they did not say.')
    return (
      times && {
        times: [...new Set(times)].sort(),
        days: days ?? ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
      }
    )
  }

  /** The interval the owner asked for, if only a check can keep up with it. */
  private faster({ every }: Cadence) {
    const seconds = every ? parseEvery(every) : NEVER
    return seconds < this.minIntervalSeconds ? seconds : null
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
    if (!job) throw new Refusal(`There's no #${id}.`)
    return job
  }

  private liveRun(job: number) {
    return this.store.one<{ status: string }>(
      `SELECT status FROM turns WHERE job=? AND kind='worker' AND ${unfinished}`,
      job,
    )?.status
  }

  /** Every open Job, then the latest few that ended. */
  private currentJobs() {
    return [
      ...this.store.jobs("state IN ('active','paused') ORDER BY id DESC"),
      ...this.store.jobs("state NOT IN ('active','paused') ORDER BY id DESC LIMIT 8"),
    ]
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
    if (job.state !== 'active') return job.state
    const live = this.liveRun(job.id)
    if (live === 'running') return 'working on it now'
    if (live === 'uncertain' || live === 'needs_input')
      return 'stuck, waiting to hear whether to run it again'
    if (this.checking.has(job.id)) return 'checking now'
    const check = this.checkedBy(job)
    const next = job.retry_at ?? (check ? check.due : job.due)
    if (!check && (live || next < this.tomorrow()) && this.held(job))
      return 'waiting until midnight, because of a spending limit'
    const when = live || next <= this.now() ? 'soon' : friendlyTime(next, this.now(), this.timezone)
    return `${this.failing(job) ? 'failing, tries again' : job.failures ? 'hit a problem, tries again' : 'runs next'} ${when}`
  }

  private status(id: number): string {
    const db = this.store
    const jobs = id ? [this.find(id)] : this.currentJobs()
    const lines = jobs.map((job) => {
      const check = this.checks.of(job.id)
      const cadence = job.schedule ? this.checks.describePace(job, check?.every ?? null) + ', ' : ''
      const checked = check ? `, ${this.checks.summary(check)}` : ''
      return `#${job.id} ${cadence}${this.phase(job)}${checked}: ${id ? clip(job.objective, 1000) : nameOf(job)}`
    })
    if (id) {
      const worked = this.lastSuccess(id)
      if (worked) lines.push(`Last worked ${friendlyTime(worked, this.now(), this.timezone)}.`)
      const { may } = jobs[0]
      if (may) lines.push(`It doesn't ask before it does this: "${may}"`)
      const changes = this.changes.recent(id, 5)
      if (changes.length) lines.push('Latest changes in your accounts:')
      for (const change of changes) {
        lines.push(`- ${friendlyTime(change.at, this.now(), this.timezone)}, ${outcomes[change.status]}: ${nameFully(change)}`)
      }
      const cost = this.costOf(id)
      if (cost.dollars) lines.push(`It has cost ${dollars(cost.dollars)} so far${cost.listPrice ? LIST : ''}.`)
    } else {
      if (this.chatStuck()) lines.unshift("I'm stuck on an earlier message. Want me to try it again?")
      const { n } = db.one<{ n: number }>("SELECT count(*) AS n FROM outbox WHERE status='uncertain'")!
      if (n) lines.push(`${n} of my messages may not have reached you. Say "send again" if you want them.`)
      const spent = this.spentToday()
      const { perDay } = this.limits
      if (spent.dollars || perDay)
        lines.push(`Today cost ${dollars(spent.dollars)}${perDay ? ` of ${dollars(perDay)}` : ''} so far${spent.listPrice ? LIST : ''}.`)
    }
    return lines.join('\n') || 'Nothing on my plate. Text me what you need.'
  }

  /** When the usual work was last done. Answering a question in between does not count. */
  private lastSuccess(job: number) {
    return this.store.one<{ at: number | null }>(
      `SELECT max(finished) AS at FROM turns WHERE job=? AND kind='worker' AND status='done'
      AND body='' AND json_extract(output,'$.outcome')!='blocked'`,
      job,
    )!.at
  }

  /** What every run so far got through, quiet ones included. */
  private totals(job: number) {
    const sums = this.store.rows<{ key: string; total: number }>(
      `SELECT key,sum(value) AS total FROM turns,json_each(turns.output,'$.counts')
      WHERE job=? AND kind='worker' AND status='done' GROUP BY key ORDER BY min(turns.id)`,
      job,
    )
    return sums.length ? Object.fromEntries(sums.map(({ key, total }) => [key, total])) : undefined
  }

  /** The latest report, then the latest ones that had something to say. */
  private reports(job: number, limit: number) {
    return this.store
      .rows<{ id: number; output: string; finished: number }>(
        `SELECT id,output,finished FROM turns WHERE job=?1 AND kind='worker' AND status='done'
        AND (json_extract(output,'$.outcome')!='quiet'
          OR id=(SELECT max(id) FROM turns WHERE job=?1 AND kind='worker' AND status='done'))
        ORDER BY id DESC LIMIT ?2`,
        job,
        limit,
      )
      .map(({ id, output, finished }) => ({ at: localTime(finished, this.timezone), ...this.report(id, output) }))
  }

  /** A report as the main agent sees it, with numbers it can look pictures up by. */
  private report(turn: number, output: string) {
    const pictures = this.store.rows<{ picture: number; caption: string }>(
      'SELECT id AS picture,caption FROM pictures WHERE turn=? AND name IS NULL ORDER BY id',
      turn,
    )
    const files = this.store.rows<{ name: string; caption: string }>(
      'SELECT name,caption FROM pictures WHERE turn=? AND name IS NOT NULL ORDER BY id',
      turn,
    )
    return {
      ...(JSON.parse(output) as Report),
      pictures: pictures.length ? pictures : undefined,
      files: files.length ? files : undefined,
    }
  }

  /** What the owner wrote each time they set a Job up or changed it. The first message always stays. */
  private ownerSaid(job: number) {
    const said = this.store.rows<{ body: string; started: number }>(
      "SELECT body,started FROM asks JOIN turns ON turns.id=asks.turn WHERE asks.job=? AND body!='' ORDER BY turns.id",
      job,
    )
    return said
      .filter((_, i) => i === 0 || i >= said.length - 7)
      .map(({ body, started }) => ({ at: localTime(started, this.timezone), text: clip(body, 1500) }))
  }

  /** Agents like to send their notes along, so a file needs the words of the owner that asked for it. */
  private checkFiles(turn: Turn, { files = [] }: Report) {
    const said = this.ownerSaid(turn.job!).map(({ text }) => text)
    const uncalled = files.find(({ asked }) => !plain(asked) || !wrote(said, asked))
    if (uncalled)
      throw new Refusal(
        `The owner did not write "${uncalled.asked}". Call finish again without ${uncalled.path}, unless ownerSaid has words that ask for such a file.`,
      )
  }

  /** What reviews said to fix, apart from the one that is being fixed now. */
  private corrections({ corrections, fix }: Job) {
    const kept = corrections.filter(({ text }) => text !== fix)
    return kept.length ? kept.map(({ at, text }) => ({ at: localTime(at, this.timezone), text })) : undefined
  }

  /** Photos from those messages, as files for the worker. */
  private ownerPictures(job: number) {
    return this.store
      .rows<{ id: number; type: string }>(
        `SELECT pictures.id,type FROM asks JOIN pictures ON pictures.turn=asks.turn
        WHERE asks.job=? AND length(data)>0 ORDER BY pictures.id DESC LIMIT 8`,
        job,
      )
      .map(({ id, type }) => ({ id, path: `from-owner/${id}.${type.split('/')[1]}` }))
  }

  private message(id: string) {
    const sent = this.store.one<{ body: string; job: number | null; report: string | null; turn: number | null; change: number | null }>(
      `SELECT outbox.body,outbox.job,turns.output AS report,outbox.turn,outbox.change FROM outbox LEFT JOIN turns ON turns.id=outbox.report
      WHERE message_id=? ORDER BY outbox.id DESC LIMIT 1`,
      id,
    )
    if (sent) return { ...sent, by: 'you', jobs: sent.job ? [sent.job] : this.setUpIn(sent.turn) }
    const own = this.store.one<{ id: number; body: string }>("SELECT id,body FROM turns WHERE kind='owner' AND message=? ORDER BY id DESC LIMIT 1", id)
    return own && { body: own.body, by: 'the owner', jobs: this.setUpIn(own.id), report: null, change: null }
  }

  /** The Jobs that an answer to the owner set up or changed. */
  private setUpIn(turn: number | null) {
    return this.store.rows<{ job: number }>('SELECT job FROM asks WHERE turn=? ORDER BY job', turn).map(({ job }) => job)
  }

  private schedule() {
    const db = this.store
    const now = this.now()
    const due = db.jobs(
      `state='active' AND (due<=? OR retry_at<=?)
      AND NOT EXISTS (SELECT 1 FROM turns WHERE job=jobs.id AND kind='worker' AND ${unfinished})
      ORDER BY due,id LIMIT 50`,
      now,
      now,
    )
    const waits: Job[] = []
    for (const job of due) {
      if (this.checking.has(job.id)) {
        // What the owner asked for does not wait for a check. Without its files saved, the check runs again later.
        if (job.retry_at !== null && job.retry_at <= now) this.cancelled.add(job.id)
        continue
      }
      // Any number of missed runs, and a retry that is also due, become one run.
      const next =
        job.due > now ? job.due : job.schedule ? nextRun(job.schedule, job.due, now, this.timezone) : NEVER
      const early = job.retry_at !== null && job.retry_at <= now
      if (!early && !job.reminder && job.schedule && !this.checks.needsAgent(job, next)) {
        db.exec('UPDATE jobs SET due=? WHERE id=?', next, job.id)
        continue
      }
      if (this.held(job)) {
        // Only its full run waits, and the check goes on, so there is nothing to tell.
        if (!this.checkedBy(job)) waits.push(job)
        continue
      }
      db.exec('UPDATE jobs SET due=?,retry_at=NULL WHERE id=?', next, job.id)
      if (job.reminder) {
        this.remind(job)
        continue
      }
      // The work itself comes before questions about it.
      const begun = db.one("SELECT 1 FROM turns WHERE job=? AND kind='worker' AND status='done'", job.id)
      db.queue('worker', begun && job.asked ? job.asked : '', { job })
    }
    this.tellWaiting(waits)
    for (const job of db.jobs('again_at<=?', now)) {
      // One that is held back until quiet hours are over does not use up a turn.
      const left = job.again_left - Number(this.sendReminder(job))
      db.exec(
        'UPDATE jobs SET again_left=?,again_at=? WHERE id=?',
        left,
        left ? now + job.again!.every * 1000 : null,
        job.id,
      )
    }
  }

  private tomorrow() {
    return startOfDay(this.now(), this.timezone, 1)
  }

  /** What everything cost since local midnight, or one Job. A run counts on the day it ends. */
  private spentToday(job?: number) {
    return this.costOf(job, startOfDay(this.now(), this.timezone))
  }

  private costOf(job?: number, since = 0) {
    const { cost, listed } = this.store.one<{ cost: number | null; listed: number | null }>(
      `SELECT sum(cost) AS cost,max(list_price) AS listed FROM turns
      WHERE cost IS NOT NULL AND finished>=? ${job === undefined ? '' : 'AND job=?'}`,
      since,
      ...(job === undefined ? [] : [job]),
    )!
    return { dollars: cost ?? 0, listPrice: !!listed }
  }

  /** The Job's check, if its next run needs no agent. That costs nothing, so a spending limit does not hold it. */
  private checkedBy(job: Job) {
    const check = this.checks.of(job.id)
    return check && !this.checks.needsAgent(job, 0) ? check : undefined
  }

  /** Which spending limit keeps a scheduled run waiting for the next day. */
  private held(job: Job): keyof SpendingLimits | undefined {
    const { perDay, perJob } = this.limits
    if (job.reminder || job.wanted) return undefined
    if (perDay !== null && this.spentToday().dollars >= perDay) return 'perDay'
    if (perJob !== null && this.spentToday(job.id).dollars >= perJob) return 'perJob'
    return undefined
  }

  /** Something about spending that the owner hears once a day. */
  private tellOnce(what: string, text: () => string) {
    const today = localTime(this.now(), this.timezone).slice(0, 14)
    if (this.store.get(`spending:${what}`) === today) return
    this.store.set(`spending:${what}`, today)
    this.tell(text(), { later: true })
  }

  private tellWaiting(waits: Job[]) {
    const goOn = 'Chat and anything you ask for right now still work.'
    const names = (jobs: Job[]) => list.format(jobs.map((job) => `#${job.id} (${nameOf(job)})`))
    if (waits.some((job) => this.held(job) === 'perDay'))
      return this.tellOnce('day', () => {
        // Those that would still have run later today wait too.
        const jobs = this.store
          .jobs("state='active' AND min(due,coalesce(retry_at,due))<? ORDER BY id", this.tomorrow())
          .filter((job) => this.held(job) && (waits.some(({ id }) => id === job.id) || !this.checkedBy(job)))
        const wait = jobs.length === 1 ? 'waits' : 'wait'
        return `I've reached the limit of ${dollars(this.limits.perDay!)} for today, so ${names(jobs)} ${wait} until midnight. ${goOn}`
      })
    for (const job of waits)
      this.tellOnce(
        `job:${job.id}`,
        () => `${names([job])} has reached the limit of ${dollars(this.limits.perJob!)} a day for one job, so it waits until midnight. ${goOn}`,
      )
  }

  private warnOfLimit() {
    const { perDay } = this.limits
    const spent = this.spentToday()
    if (perDay === null || spent.dollars < perDay * 0.8) return
    this.tellOnce(
      'warned',
      () => `Heads up, today has cost ${dollars(spent.dollars)}${spent.listPrice ? LIST : ''}. The limit is ${dollars(perDay)}, and scheduled jobs wait until midnight once it's reached.`,
    )
  }

  private remind(job: Job) {
    const db = this.store
    if (!job.schedule) db.exec("UPDATE jobs SET state='finished' WHERE id=?", job.id)
    if (job.again)
      db.exec(
        'UPDATE jobs SET again_at=?,again_left=? WHERE id=?',
        this.now() + job.again.every * 1000,
        job.again.times,
        job.id,
      )
    this.sendReminder(job)
  }

  /** Returns whether there was something to send. */
  private sendReminder(job: Job): boolean {
    const db = this.store
    // One that is still waiting, for the end of quiet hours for example, is enough.
    if (db.one("SELECT 1 FROM outbox WHERE job=? AND status='queued'", job.id)) return false
    // Someone who picks a time of day means it, whatever the quiet hours are.
    this.tell(job.objective, { job, now: !!job.schedule && 'times' in job.schedule })
    return true
  }

  /** Synchronous claims, separate asynchronous lanes for chat, workers and delivery. */
  tick() {
    if (this.fault) throw this.fault
    if (this.closed) return
    const db = this.store
    const now = this.now()
    const { launches, checks, delivery } = this.transact(() => {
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
      let busy = this.running.size
      for (const worker of this.nextWorkers()) {
        // The limit may have been reached while it was in line.
        const job = db.job(worker.job!)!
        if (this.held(job)) {
          this.tellWaiting([job])
          continue
        }
        if (busy >= this.maxWorkers + (worker.wanted ? this.spareWorkers : 0)) break
        launches.push([worker, this.claim(worker)])
        busy++
      }
      const checks = this.checks
        .due()
        .filter(({ job }) => !this.checking.has(job) && !this.running.has(job))
        .slice(0, MAX_CHECKS - this.checking.size)
      let delivery: Delivery | undefined
      if (now >= this.sendAt && !db.one("SELECT id FROM outbox WHERE status='sending'")) {
        delivery = db.one<Delivery>(
          "SELECT * FROM outbox WHERE status='queued' AND hold<=? ORDER BY id LIMIT 1",
          isQuiet(now, this.quietHours, this.timezone) ? 0 : 1,
        )
        if (delivery) db.exec("UPDATE outbox SET status='sending' WHERE id=?", delivery.id)
      }
      return { launches, checks, delivery }
    })
    for (const [turn, input] of launches) this.track(this.execute(turn, input))
    for (const check of checks) this.track(this.runCheck(check))
    if (delivery) this.track(this.send(delivery))
    else this.showTyping()
  }

  /** While the main agent is on something that the owner waits for. A worker can take minutes, so that does not count. */
  private showTyping() {
    const now = this.now()
    if (!this.channel.typing || now - this.typedAt < TYPING_MS) return
    const turn = this.store.one<Turn>("SELECT * FROM turns WHERE kind IN ('owner','review') AND status='running'")
    if (!turn || (turn.kind === 'review' && !this.awaited(turn))) return
    this.typedAt = now
    this.channel.typing(AbortSignal.any([this.halt.signal, AbortSignal.timeout(TYPING_MS)])).catch(() => undefined)
  }

  /** Runs that wait for a place, what the owner is waiting for first. */
  private nextWorkers() {
    return this.store
      .rows<Turn>("SELECT * FROM turns WHERE kind='worker' AND status='queued' ORDER BY id")
      .filter((turn) => !this.stillAsking(turn.job!))
      .map((turn) => ({ ...turn, wanted: this.ownerWaits(turn.job!, turn.body) || !this.lastSuccess(turn.job!) }))
      .sort((a, b) => Number(b.wanted) - Number(a.wanted) || a.id - b.id)
  }

  /**
   * Runs a check once. It is only moved on to its next time when it is over, so one that Dashes or the
   * owner cut off runs again.
   */
  private async runCheck({ job: id, command }: Check) {
    const controller = new AbortController()
    this.checking.set(id, controller)
    const signal = AbortSignal.any([controller.signal, this.halt.signal])
    try {
      let error: string | undefined
      try {
        const job = this.store.job(id)!
        const connections = this.connectionsOf(job)
        const { exitCode, stdout, stderr, settle } = await this.runtime.check({ jobId: String(id), tools: job.tools, connections, command }, signal)
        const output = stdout.trim()
        const accepted = exitCode === 0 && !signal.aborted
        if (accepted && output) this.transact(() => this.checks.found(this.store.job(id)!, output))
        if (exitCode !== 0) error = `Exit code ${exitCode}. ${(stderr.trim() || output).slice(-1500)}`
        await settle(accepted)
      } catch (cause) {
        error ??= `It could not run: ${clip(cause instanceof Error ? cause.message : 'unknown', 1500)}`
      }
      if (signal.aborted) return
      this.transact(() => {
        if (this.checks.ran(this.store.job(id)!, error))
          this.store.exec('UPDATE jobs SET retry_at=? WHERE id=?', this.now(), id)
      })
    } finally {
      this.checking.delete(id)
      this.wipeFiles()
    }
  }

  /**
   * Whether the owner's message about a Job is still being handled. It may hold a password that is not
   * saved and taken out yet, and the worker is shown the message.
   */
  private stillAsking(job: number) {
    return (
      !!this.logins &&
      !!this.store.one("SELECT 1 FROM asks JOIN turns ON turns.id=asks.turn WHERE asks.job=? AND status='running'", job)
    )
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
      const job = db.job(turn.job!)!
      input.tools = job.tools
      const logins = this.grant(job)
      if (logins) input.logins = logins
      const connections = this.connectionsOf(job)
      if (connections) input.connections = connections
      input.lead = this.leads(job)
      input.title = `${nameOf(job)} #${job.id}`
      if (!turn.body) db.exec('UPDATE turns SET found=? WHERE id=?', job.found, turn.id)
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

  /** Repeating work has an agent in charge of it, from one run to the next. */
  private leads(job: Job) {
    return this.helpers && !!job.schedule
  }

  private prompt(turn: Turn): string {
    const db = this.store
    const { timezone } = this
    const now = localTime(this.now(), timezone)
    if (turn.kind === 'summary') return summaryPrompt
    if (turn.kind === 'worker') {
      const job = db.job(turn.job!)!
      const worked = this.lastSuccess(job.id)
      return workerPrompt({
        // Next to each other, a worker once answered the old one again.
        task: turn.body || job.objective,
        earlierTask: turn.body ? job.objective : undefined,
        fix: job.fix ?? undefined,
        corrections: this.corrections(job),
        repeats: job.schedule ? describeSchedule(job.schedule) : undefined,
        lastRun: worked ? localTime(worked, timezone) : undefined,
        ownerSaid: this.ownerSaid(job.id),
        ownerPictures: this.ownerPictures(job.id).map(({ path }) => `/workspace/${path}`),
        ...(!turn.body && this.checkFor(job)),
        totals: this.totals(job.id),
        lead: this.leads(job)
          ? {
              reports: this.reports(job.id, 3).map(({ at, outcome, summary }) => ({ at, outcome, summary })),
              told: db
                .rows<{ body: string }>(
                  'SELECT body FROM outbox WHERE job=? AND report IS NOT NULL AND picture IS NULL AND change IS NULL ORDER BY id DESC LIMIT 3',
                  job.id,
                )
                .map(({ body }) => body),
            }
          : undefined,
        handoff: job.handoff,
        tools: job.tools,
        connections: this.connectionsOf(job),
        changing: this.connectionsOf(job)?.filter((name) => this.connections!.changes(name).length),
        changes: this.shownChanges(this.changes.recent(job.id, 10)),
        commands: this.commandsOf(job),
        logins: this.grant(job)?.sites,
        now,
        timezone,
      })
    }
    const continues = !!db.get('mainThread')
    const earlierSummary = continues ? undefined : db.get('summary')
    if (turn.kind === 'review') {
      const job = db.job(turn.job!)!
      const lastTold = db.one<{ body: string }>(
        "SELECT body FROM outbox WHERE job=? AND report IS NOT NULL AND picture IS NULL AND change IS NULL AND status IN ('sent','sending','queued') ORDER BY id DESC LIMIT 1",
        job.id,
      )?.body
      const { output, found } = this.reviewed(turn)
      const check = this.checks.of(job.id)
      const quietRuns = this.quietRuns(turn)
      const leftCheck = !!(JSON.parse(output) as Report).check
      return reviewPrompt({
        now,
        earlierSummary,
        job: job.id,
        task: clip(this.asked(turn) ?? job.objective, 6000),
        earlierTask: this.asked(turn) && clip(job.objective, 2000),
        ownerSaid: this.ownerSaid(job.id),
        waiting: this.awaited(turn),
        ending: this.ending(turn) || undefined,
        quietRuns,
        found: found ? this.shownFound(found) : undefined,
        check: check && (leftCheck || quietRuns !== undefined) ? this.shownCheck(job, check) : undefined,
        corrections: this.corrections(job),
        totals: this.totals(job.id),
        tools: job.tools,
        lastTold: lastTold && clip(lastTold, 1000),
        savedLogins: this.logins?.sites(),
        aboutOwner: this.about(),
        changing: this.connectionsOf(job)?.some((name) => this.connections!.changes(name).length) || undefined,
        mayChange: job.may ?? undefined,
        prepared: this.shownChanges(this.changes.from(turn.report!, 'held', 'asked', 'going', 'done', 'refused', 'unknown'), MAX_FOUND),
        report: this.report(turn.report!, output),
      })
    }
    const replied = turn.reply_to ? this.message(turn.reply_to) : undefined
    const pictures = db.rows<{ id: number }>('SELECT id FROM pictures WHERE turn=? ORDER BY id', turn.id)
    const shown: Record<string, string> = continues ? JSON.parse(db.get('shownJobs') || '{}') : {}
    const jobs = this.currentJobs().map((job) => this.view(job, shown))
    db.set('shownJobs', JSON.stringify(shown))
    const recentMessages = db
      .rows<{ who: string; body: string }>(
        `SELECT 'owner' AS who,body,started AS at FROM turns WHERE kind='owner' AND started IS NOT NULL AND id!=?
        UNION ALL SELECT 'you',body,at FROM outbox WHERE status='sent' ORDER BY at DESC LIMIT 8`,
        turn.id,
      )
      .reverse()
      .map(({ who, body }) => `${who}: ${clip(body, 500)}`)
    const spent = this.spentToday()
    const { perDay, perJob } = this.limits
    return ownerPrompt({
      now,
      timezone,
      spending: {
        today: `${dollars(spent.dollars)}${spent.listPrice ? ' at list price' : ''}`,
        limits: { everything: perDay ?? 'none', 'each job': perJob ?? 'none' },
      },
      earlierSummary,
      ...(continues ? { sentWithoutYou: this.sentWithoutYou(turn) } : { recentMessages }),
      jobs,
      connections: this.accounts(),
      aboutOwner: this.about(),
      askedOwner: this.shownChanges(this.changes.waiting()),
      savedLogins: this.logins?.sites(),
      replyingTo: replied && {
        writtenBy: replied.by,
        message: replied.body,
        picked: turn.quote ?? undefined,
        jobs: replied.jobs.length ? replied.jobs : undefined,
        change: replied.change ?? undefined,
        report: replied.report ? JSON.parse(replied.report) : undefined,
      },
      ownerMessage: turn.body,
      pictures: pictures.length ? pictures.map(({ id }) => id) : undefined,
    })
  }

  /** What the worker of a repeating Job is told about its check. */
  private checkFor(job: Job) {
    const check = this.checks.of(job.id)
    return {
      checkEvery: job.check_every ? describeSchedule({ every: job.check_every }) : undefined,
      check: check && { ...this.shownCheck(job, check), error: broken(check) ? check.error! : undefined },
      found: job.found ? this.shownFound(job.found) : undefined,
    }
  }

  private shownCheck(job: Job, { command, rule, every }: Check) {
    return { command, rule, every: this.checks.describePace(job, every) }
  }

  private shownFound(found: string) {
    const shown = clip(found, MAX_FOUND)
    return shown === found ? found : `${shown}\n(Cut off here. It was ${found.length} characters in all, so look for the rest in the files of the check.)`
  }

  /** Texts such as "Paused #3" that went out since the last main turn and are not in its thread. */
  private sentWithoutYou(turn: Turn) {
    const last = this.store.rows<{ started: number; output: string | null }>(
      `SELECT started,output FROM turns WHERE kind IN ('owner','review') AND started IS NOT NULL AND id!=?
      ORDER BY started DESC LIMIT 10`,
      turn.id,
    )
    const mine = last.map(({ output }) => (output ? String(JSON.parse(output)) : ''))
    const sent = this.store
      .rows<{ body: string }>("SELECT body FROM outbox WHERE status='sent' AND picture IS NULL AND at>=? ORDER BY id", last[0]?.started ?? 0)
      .filter(({ body }) => !mine.some((text) => text.includes(body)))
      .slice(-8)
      .map(({ body }) => clip(body, 500))
    return sent.length ? sent : undefined
  }

  /** The thread remembers a Job it has been shown, so after that it only gets what may have changed. */
  private view(job: Job, shown: Record<string, string>) {
    const worked = this.lastSuccess(job.id)
    const { n, unknown } = this.store.one<{ n: number; unknown: number }>(
      "SELECT sum(status='done') AS n,sum(status='done' AND cost IS NULL) AS unknown FROM turns WHERE job=? AND kind='worker'",
      job.id,
    )!
    const check = this.checks.of(job.id)
    const cost = this.costOf(job.id)
    const news = {
      job: job.id,
      name: job.name ?? undefined,
      status: this.phase(job),
      check: check && this.checks.summary(check),
      lastWorked: worked ? localTime(worked, this.timezone) : undefined,
      runs: n || undefined,
      cost: !n
        ? undefined
        : unknown === n
          ? 'not known'
          : `${dollars(cost.dollars)}${cost.listPrice ? ' at list price' : ''}${unknown ? `, without ${unknown} runs whose cost is not known` : ''}`,
      totals: this.totals(job.id),
      mayChange: job.may ?? undefined,
      changes: this.shownChanges(this.changes.recent(job.id, 3), 200),
    }
    const details = {
      task: clip(job.objective, 2000),
      repeats: job.schedule ? describeSchedule(job.schedule) : undefined,
      checkEvery: job.check_every ? describeSchedule({ every: job.check_every }) : undefined,
      urgent: job.urgent ? true : undefined,
      reminder: job.reminder ? true : undefined,
      again: job.again
        ? `sent again ${describeSchedule({ every: job.again.every })} until they write something, at most ${job.again.times} times`
        : undefined,
      tools: job.tools.length ? job.tools : undefined,
      connections: job.connections.length ? job.connections : undefined,
      logins: job.logins.length ? job.logins : undefined,
    }
    const same = shown[job.id] === JSON.stringify(details)
    shown[job.id] = JSON.stringify(details)
    if (same) return news
    return {
      ...news,
      ...details,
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
    const made: Made = {}
    let open = true
    let same = { call: '', times: 0 }
    const onTool: ToolHandler = async (name, args) => {
      if (!open || signal.aborted) throw new Refusal('This turn is over, so nothing was done.')
      if (!worker) {
        // A small model once called stay_quiet over a hundred times, and the chat stood still for as long.
        const call = JSON.stringify([name, args])
        same = { call, times: call === same.call ? same.times + 1 : 1 }
        if (same.times > MAX_SAME) {
          controller.abort(new Error('It kept making the same call'))
          throw new Refusal('This turn is over, so nothing was done.')
        }
      }
      if (worker) {
        const report = parseReport(name, args)
        this.checkFiles(turn, report)
        this.checkChanges(turn, report)
        const every = this.checkPace(turn, report)
        made.report = report
        return `Report saved. ${every ? `Your check runs ${every} from now on. ` : ''}You are done.`
      }
      const call = parseMainCall(name, args)
      if (call.name === 'read_report') {
        const reports = this.reports(this.find(call.args.job).id, 3)
        return reports.length ? JSON.stringify(reports) : `Job ${call.args.job} has no reports yet.`
      }
      if (call.name === 'find_connection') return this.findConnection(call.args.words)
      if (call.name === 'search_chat') {
        const found = this.store.searchChat(call.args.words, turn.id).map(({ who, text, at, job }) => ({
          who,
          at: localTime(at, this.timezone),
          job: job ?? undefined,
          text,
        }))
        return found.length ? JSON.stringify(found) : 'Nothing in the chat has any of those words.'
      }
      if (call.name === 'look_at') {
        const picture = this.store.picture(call.args.picture)
        if (!picture || picture.name) throw new Refusal(`There is no picture ${call.args.picture}, or it is too old and was removed.`)
        return picture
      }
      if (call.name === 'stay_quiet') {
        if (turn.kind !== 'review' || !(made.again || !this.awaited(turn)))
          throw new Refusal('The owner is waiting for an answer. Reply in plain text.')
        if (this.changes.from(turn.report!, 'held').length)
          throw new Refusal('There are prepared changes. Say in a line what they are for, and Dashes asks the owner. If they are wrong, call send_back or drop_change.')
        made.quiet = true
        return 'OK, nothing will be sent. You are done, so end your turn now.'
      }
      if (call.name === 'send_back') {
        if (turn.kind !== 'review') throw new Refusal('Use change_job or follow_up instead.')
        this.sendBack(turn, call.args.fix, call.args.tools)
        made.again = true
        // Nobody is waiting for a scheduled run, so one text about the finished work is enough.
        if (!this.awaited(turn)) made.quiet = true
        const when = this.held(this.store.job(turn.job!)!) ? 'It runs again after midnight, because a spending limit is reached.' : 'Running it again now.'
        return `${when} You will get the new report. ${made.quiet ? 'Nothing is sent to the owner until then.' : 'The owner already knows you are working on it, so call stay_quiet, unless part of the answer is right and they can use it now. Do not text that something is being redone.'}`
      }
      if (call.name === 'carry_out') return this.carryOut(turn, call.args.changes, call.args.words, call.args.answer)
      if (call.name === 'drop_change') return this.dropChanges(turn, call.args.changes)
      if (turn.kind !== 'owner')
        throw new Refusal('Only the owner can ask for that. Tell them what you found and let them decide.')
      if (call.name === 'save_login') {
        const { site, username, password } = call.args
        ;(made.secrets ??= []).push(password)
        return this.saveLogin(turn, site, username, password)
      }
      if (call.name === 'connect_account') {
        if (call.args.client_secret) (made.secrets ??= []).push(call.args.client_secret)
        return this.connectAccount(turn, call.args, made)
      }
      if (call.name === 'disconnect_account') {
        const { name } = call.args
        const receipt = this.disconnect(turn, name)
        made.leave = true
        return receipt
      }
      if (call.name === 'enter_code') return this.enterCode(turn, call.args.job, call.args.site, call.args.code)
      return this.act(turn, conceal(call, made.secrets))
    }
    const onChange: ChangeHandler = (...call) => {
      if (!open || signal.aborted) throw new Refusal('This turn is over, so nothing was done.')
      return this.prepare(turn, ...call)
    }
    try {
      let result: TurnResult | undefined
      let failure: Failure | undefined
      try {
        const files = worker
          ? this.ownerPictures(turn.job!).map(({ id, path }) => ({ path, data: this.store.picture(id)!.data }))
          : []
        result = await this.runtime.run(files.length ? { ...input, files } : input, signal, onTool, onChange)
      } catch (error) {
        failure = classify(error)
        if ((signal.reason as Error | undefined)?.name === 'TimeoutError') failure.reason = 'it ran out of time'
        // When picking up an earlier run, failing to reach it says nothing about how that run ended.
        if (turn.input && failure.status === 'failed' && failure.code !== 'run_failed')
          failure.status = 'uncertain'
        if (same.times > MAX_SAME) {
          // It had already said that there is nothing to send.
          if (made.quiet) result = { threadId: failure.threadId ?? '', runId: failure.runId ?? '', text: '', cost: failure.cost, listPrice: failure.listPrice }
          failure = made.quiet ? undefined : { ...failure, status: 'failed', reason: 'it got stuck' }
        }
      }
      open = false
      if (result) {
        result.text = conceal(result.text, made.secrets)
        const text = result.text.trim()
        const reject = (reason: string) => (failure = { status: 'failed', reason })
        if (worker) {
          if (text) made.report ??= { outcome: 'result', summary: clip(text, 4000) }
          if (!made.report) reject('it ended without a report')
          else if (made.report.outcome === 'quiet' && !made.report.over && !provesQuiet(result.activity))
            reject("it reported nothing new, but I couldn't see that it checked")
        } else if (!text && this.needsWords(turn, made)) {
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
      this.transact(() => {
        this.commit(turn, result, made, failure)
        // With all those calls in view, it would do it again.
        if (same.times > MAX_SAME) this.forgetThread()
      })
    } finally {
      if (worker) this.running.delete(turn.job!)
      if (worker) this.wipeFiles()
    }
  }

  /** Refuses a check that cannot run, and says how often a good one will. */
  private checkPace(turn: Turn, { check, check_missed: missed, drop_check: drop, outcome }: Report) {
    const old = this.checks.of(turn.job!)
    if (old && this.comparesCheck(turn, old) && outcome !== 'blocked' && !drop) {
      if (!missed)
        throw new Refusal('Compare your work with the check and say in check_missed what it missed. Give an empty list if it missed nothing. Then call finish again.')
      if (missed.length && (!check || check.command === old.command))
        throw new Refusal('The check missed something, so it cannot stay as it is. Give one that catches it, or set drop_check so an agent does every run. If you changed the script but not the command, give it a new name. Then call finish again.')
    }
    if (!check) return undefined
    const job = this.store.job(turn.job!)!
    if (!job.schedule) throw new Refusal('This task does not repeat, so leave check out and call finish again.')
    const every = check.every && parseEvery(check.every)
    if (every && every < CHECK_SECONDS)
      throw new Refusal(`A check can run ${describeSchedule({ every: CHECK_SECONDS })} at most. Call finish again.`)
    return this.checks.describePace(job, this.checks.pace(job, every || undefined))
  }

  /** Whether a blank reply is worth another try. After a one-time task the owner is told right away instead. */
  private needsWords(turn: Turn, { quiet, again }: Made) {
    if (turn.kind === 'owner') return !this.actions(turn.id).length
    return turn.kind === 'review' && !quiet && !again && !this.nothingNew(turn) && !!this.store.job(turn.job!)?.schedule
  }

  /** Whether a run is something the owner asked for, and not a usual run of repeating work. */
  private ownerWaits(job: number, question?: string) {
    return !this.store.job(job)?.schedule || !!question || this.checkOwed(job)
  }

  /** The same for a review, which is about such a run. */
  private awaited(review: Turn) {
    return this.ownerWaits(review.job!, this.asked(review))
  }

  /** Whether the owner asked for repeating work to run now and has not heard from it since. */
  private checkOwed(job: number) {
    return !!this.store.one(
      `SELECT 1 FROM actions JOIN turns ON turns.id=actions.turn
      WHERE json_extract(call,'$.name')='control_job' AND json_extract(call,'$.args.action')='run_now'
        AND ? IN (SELECT value FROM json_each(call,'$.args.jobs'))
        AND NOT EXISTS (SELECT 1 FROM outbox WHERE job=? AND report IS NOT NULL AND at>=turns.started)`,
      job,
      job,
    )
  }

  /** Whether a review is about a quiet run of repeating work, which the owner need not hear about. */
  private nothingNew(turn: Turn) {
    return !this.checkOwed(turn.job!) && !this.ending(turn) && !!this.store.one(
      `SELECT 1 FROM turns JOIN jobs ON jobs.id=turns.job
      WHERE turns.id=? AND turns.body='' AND jobs.schedule IS NOT NULL
      AND json_extract(turns.output,'$.outcome')='quiet'`,
      turn.report,
    )
  }

  /** Whether a review is about the run that says a repeating Job has reached its end. */
  private ending(review: Turn) {
    return !!this.store.one(
      `SELECT 1 FROM turns JOIN jobs ON jobs.id=turns.job
      WHERE turns.id=? AND jobs.schedule IS NOT NULL AND json_extract(turns.output,'$.over')=1`,
      review.report,
    )
  }

  private current(turn: Turn) {
    return turn.job === null || this.store.job(turn.job)?.revision === turn.revision
  }

  private commit(
    turn: Turn,
    result: TurnResult | undefined,
    made: Made = {},
    failure?: Failure,
  ) {
    const db = this.store
    const ref = result ?? failure
    db.exec(
      // A chat turn that is tried again keeps what the earlier attempts cost.
      `UPDATE turns SET thread_id=coalesce(?1,thread_id),run_id=coalesce(?2,run_id),
      cost=CASE WHEN ?3 IS NULL THEN cost ELSE coalesce(cost,0)+?3 END,list_price=max(list_price,?4),finished=?5 WHERE id=?6`,
      ref?.threadId ?? null,
      ref?.runId ?? null,
      ref?.cost ?? null,
      Number(!!ref?.listPrice),
      this.now(),
      turn.id,
    )
    if (turn.kind === 'worker') this.changes.settle(turn.id, !failure && this.current(turn) ? (made.report?.changes ?? []) : [])
    if (ref?.cost) this.warnOfLimit()
    if (turn.kind !== 'worker' && ref?.threadId) db.set('mainThread', ref.threadId)
    if (made.leave) this.forgetThread()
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
    if (result!.pictures) db.addPictures(turn.id, result!.pictures, this.now())
    const job = turn.job ? db.job(turn.job)! : undefined
    if (turn.kind === 'worker') return this.complete(turn, job!, made.report!)
    if (turn.kind === 'review') {
      if (!made.again) db.exec('UPDATE jobs SET redos=0 WHERE id=?', job!.id)
      const silent = made.quiet || (!text && (made.again || this.nothingNew(turn)))
      const about = { job, report: turn.report, now: this.awaited(turn) }
      if (!silent) this.tell(text || this.unwritten(job!), about)
      if (!silent && !made.again) this.showPictures(turn.report!, about)
      if (!made.again) this.askAbout(turn.report!, about)
      if (!made.again && this.ending(turn)) this.end(job!)
    } else {
      this.tell(text || this.notes(this.actions(turn.id)), { turn: turn.id })
      for (const more of text ? (made.after ?? []) : []) this.tell(more, { now: true })
    }
    if (
      Number(db.get('mainTurns')) >= this.maxMainTurns &&
      !db.one("SELECT 1 FROM turns WHERE kind='summary' AND status='queued'")
    )
      db.queue('summary', '')
  }

  /** Sends the pictures and files a report came with, after the text about it. */
  private showPictures(report: number, about: { job?: Job; report: number | null; now: boolean }) {
    for (const { id, caption } of this.store.rows<{ id: number; caption: string }>(
      'SELECT id,caption FROM pictures WHERE turn=? AND length(data)>0 ORDER BY id',
      report,
    ))
      this.tell(caption, { ...about, picture: id })
  }

  /** A repeating Job that is over becomes finished one-time work, so it can be asked about or set up again. */
  private end(job: Job) {
    this.checks.drop(job.id)
    this.store.exec(
      "UPDATE jobs SET schedule=NULL,check_every=NULL,found=NULL,due=?,state=CASE WHEN asked IS NULL THEN 'finished' ELSE state END WHERE id=?",
      NEVER,
      job.id,
    )
  }

  private complete(turn: Turn, job: Job, report: Report) {
    const db = this.store
    const worked = report.outcome !== 'blocked'
    // A question that arrived during this run still needs a run of its own.
    const waiting = !!job.asked && job.asked !== turn.body
    db.exec(
      'UPDATE jobs SET fix=NULL,handoff=coalesce(?,handoff),failures=?,state=?,wanted=? WHERE id=?',
      report.handoff ?? null,
      worked ? 0 : job.failures,
      job.schedule || waiting ? job.state : 'finished',
      Number(waiting && job.wanted),
      job.id,
    )
    if (waiting) db.exec('UPDATE jobs SET retry_at=? WHERE id=?', this.now(), job.id)
    else db.exec('UPDATE jobs SET asked=NULL WHERE id=?', job.id)
    const newCheck = !!job.schedule && this.keepCheck(turn, job, report)
    if (worked && job.schedule && this.failing(job)) this.tell(`#${job.id} is working again.`, { job })
    // Most quiet runs stay local. One a day is looked at, because a wrong rule can stay quiet forever.
    const first = !db.one(
      "SELECT 1 FROM turns WHERE job=? AND kind='worker' AND status='done' AND id!=?",
      job.id,
      turn.id,
    )
    const lacking = report.needs?.some((tool) => !job.tools.includes(tool))
    const seen = this.lastSeen(job.id)
    // With a check there may be only one agent run a day, a little early, so that is the one to look at.
    const unseen = seen <= this.now() - UNSEEN_MS || (!!this.checks.of(job.id) && dayPasses(seen, job.due))
    if (report.outcome !== 'quiet' || !job.schedule || this.changes.from(turn.id, 'held').length || report.over || turn.body || first || newCheck || job.redos || lacking || unseen || this.checkOwed(job.id))
      db.queue('review', '', { job, report: turn.id })
  }

  /** Whether this is a run of the whole task next to a check that works, and not one that the check started. */
  private comparesCheck(turn: Turn, check: Check) {
    return !turn.body && !broken(check) && !this.store.one('SELECT 1 FROM turns WHERE id=? AND found IS NOT NULL', turn.id)
  }

  /** Settles the Job's check after an agent run. Returns whether there is one that nobody has looked at. */
  private keepCheck(turn: Turn, job: Job, { outcome, check, check_missed, drop_check }: Report) {
    const db = this.store
    const old = this.checks.of(job.id)
    // A question or a blocked run leaves what the check found for the next run.
    if (!turn.body && outcome !== 'blocked') {
      db.exec('UPDATE jobs SET found=NULL WHERE id=?', job.id)
      this.checks.restart(job)
    } else if (turn.body && job.found && !old?.unsaved) {
      db.exec('UPDATE jobs SET retry_at=? WHERE id=?', this.now(), job.id)
    }
    if (old && this.comparesCheck(turn, old) && check_missed?.length === 0) this.checks.passed(job.id)
    if (drop_check) this.checks.drop(job.id)
    if (!check) return false
    const every = this.checks.pace(job, check.every && parseEvery(check.every) || undefined)
    const same = old?.command === check.command && old.rule === check.rule && old.every === every
    // Giving the same one again must not start its trial over, unless it had broken.
    if (!same || broken(old)) this.checks.save(job, check.command, check.rule, every)
    return !same
  }

  /** When the newest run that got a review ended, before a given one. A review that came to nothing does not count. */
  private lastSeen(job: number, before = NEVER) {
    return (
      this.store.one<{ at: number | null }>(
        `SELECT max(runs.finished) AS at FROM turns JOIN turns AS runs ON runs.id=turns.report
        WHERE turns.kind='review' AND turns.status NOT IN ('failed','skipped','stale') AND turns.job=? AND runs.id<?`,
        job,
        before,
      )!.at ?? 0
    )
  }

  /** How many quiet runs nobody looked at came before the one a review is about. */
  private quietRuns(review: Turn) {
    const seen = this.lastSeen(review.job!, review.report!)
    if (!seen || this.awaited(review) || !this.nothingNew(review)) return undefined
    return this.store.one<{ runs: number }>(
      `SELECT count(*) AS runs FROM turns WHERE job=? AND kind='worker' AND status='done' AND id<? AND finished>?`,
      review.job,
      review.report,
      seen,
    )!.runs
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
      return this.tell(first + this.stuckNotice(turn, status), {
        job,
        asks: turn.kind === 'worker' ? `${job!.id}` : 'chat',
      })
    }

    if (turn.kind === 'worker') {
      const failures = job!.failures + 1
      const delay = this.retryDelaysMs[failures - 1]
      db.exec(
        'UPDATE jobs SET failures=?,retry_at=?,state=?,wanted=? WHERE id=?',
        failures,
        delay === undefined ? null : this.now() + delay,
        delay === undefined && !job!.schedule ? 'failed' : job!.state,
        delay === undefined ? 0 : job!.wanted,
        job!.id,
      )
      if (delay !== undefined) return
      if (!job!.schedule)
        return this.tell(
          `#${job!.id} didn't work out: ${reason}. I tried ${failures} times. Want me to try again?`,
          { job, asks: `${job!.id}` },
        )
      if (failures === this.retryDelaysMs.length + 1)
        this.tell(
          `#${job!.id} keeps failing: ${reason}. I'll keep trying on schedule and tell you when it works again.`,
          { job },
        )
      return
    }

    // The thread itself may be the problem, unless T3 was simply out of reach.
    if (failure.code !== 'unavailable') this.forgetThread()
    db.set('shownJobs', '')
    const delay = (turn.kind === 'owner' ? OWNER_RETRY_MS : this.retryDelaysMs)[turn.attempt - 1]
    if (delay !== undefined) {
      db.exec(
        "UPDATE turns SET status='queued',input=NULL,request_id=NULL,attempt=attempt+1,not_before=? WHERE id=?",
        this.now() + delay,
        turn.id,
      )
    } else if (turn.kind === 'owner') {
      this.tell(
        `Sorry, I couldn't answer ${this.quoted(turn)}: ${reason}. Try sending it again in a bit.`,
      )
    } else {
      if (!this.nothingNew(turn)) this.tell(this.unwritten(job!), { job, report: turn.report })
      this.askAbout(turn.report!, { job, report: turn.report })
    }
  }

  /** How to refer to a message of the owner. */
  private quoted({ body }: Turn) {
    return body ? `"${clip(body, 60)}"` : 'your photo'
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
      return `${what} Want me to run it again?`
    }
    const what = turn.kind === 'owner' ? this.quoted(turn) : `the update on #${turn.job}`
    return status === 'needs_input'
      ? `I'm stuck on ${what} because T3 is asking a question. Answer it in T3, then say yes and I'll carry on. Say no and I'll drop it. I can't answer anything else until then.`
      : `I got cut off while working on ${what}. Want me to try again? I can't answer anything else until you say yes or no.`
  }

  private setStatus(turn: Turn, status: string) {
    this.store.exec('UPDATE turns SET status=? WHERE id=?', status, turn.id)
  }

  /** The next main turn starts a new thread. */
  private forgetThread() {
    this.store.set('mainThread', '')
    this.store.exec("UPDATE turns SET status='skipped' WHERE kind='summary' AND status='queued'")
  }

  /** Queues a text. News from a repeating Job, unless `now`, and anything marked `later` wait until quiet hours are over. */
  private tell(
    text: string,
    about: { job?: Job; report?: number | null; asks?: Question; now?: boolean; later?: boolean; picture?: number; change?: number; turn?: number } = {},
  ) {
    const { job, report = null, asks = null, now = false, later = false, picture = null, change = null, turn = null } = about
    for (const body of split(text))
      this.store.exec(
        'INSERT INTO outbox(body,job,revision,hold,report,asks,picture,change,turn,at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        body,
        job?.id ?? null,
        job?.revision ?? null,
        Number(later || (!!job?.schedule && !job.urgent && !now)),
        report,
        asks,
        picture,
        change,
        turn,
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
      this.tell(LOST, { asks: 'texts' })
  }

  private async send(delivery: Delivery) {
    let messageId: string
    let picture: Picture | undefined
    try {
      // A file of 10 MB takes a while on a slow line.
      const signal = AbortSignal.any([this.halt.signal, AbortSignal.timeout(delivery.picture ? 120_000 : 30_000)])
      picture = delivery.picture ? this.store.picture(delivery.picture) : undefined
      messageId = (await this.channel.send(delivery.body, signal, picture)).messageId
    } catch (error) {
      const { outcome, retryAfterSeconds } = (error ?? {}) as SendFailure
      this.transact(() => {
        if (outcome === 'unsent') this.store.exec("UPDATE outbox SET status='queued' WHERE id=?", delivery.id)
        else if (outcome === 'rejected' && delivery.picture)
          this.store.exec(
            "UPDATE outbox SET status='queued',picture=NULL,body=? WHERE id=?",
            `(A ${picture?.name ? 'file' : 'picture'} that could not be sent: ${delivery.body})`,
            delivery.id,
          )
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
    if (delivery.change) this.changes.shown(delivery.change)
  }

  /** Cancels runs only once the change that made them obsolete is committed. */
  private transact<T>(fn: () => T): T {
    this.cancelled.clear()
    const result = this.store.atomic(fn)
    for (const id of this.cancelled) {
      this.running.get(id)?.abort()
      this.checking.get(id)?.abort()
    }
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
