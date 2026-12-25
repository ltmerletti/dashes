import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { startAccount, type Account, type Event, type Mail } from './account.ts'

const repo = fileURLToPath(new URL('..', import.meta.url))
const POLL_MS = 500
/** How long there has to be nothing to do before Dashes counts as done. */
const CALM_MS = 2_500

export interface Options {
  opencode: string
  model: string
  /** Where T3 is downloaded to and runs. */
  base: string
  keep: boolean
}
export interface Case {
  name: string
  /** Given to Dashes as an account called mail. Left out, there is no account. */
  mail?: Mail[]
  events?: Event[]
  /** The account is called gmail, and its sign-in covers only reading. */
  readOnly?: boolean
  run(t: Trial): Promise<void>
}
/** A row of the table `changes`. */
export interface Change {
  id: number
  tool: string
  args: Record<string, unknown>
  status: string
  /** 1 if a standing instruction covered it, so the owner was not asked. */
  ruled: number
}

export class TimedOut extends Error {}
/** Going on makes no sense after this. What failed is already written down. */
export class Ended extends Error {}

/** One conversation with a Dashes, a T3 and an account of its own. */
export class Trial {
  readonly home = mkdtempSync(join(realpathSync(tmpdir()), 'dashes-trial-'))
  readonly failed: string[] = []
  account!: Account
  private readonly options: Options
  private t3?: ChildProcess
  private t3Log = ''
  private chat?: ChildProcess
  private chatLog = ''
  private said = 0
  /** The newest text before the last thing that was said or done. */
  private mark = 0
  private ending?: Promise<void>
  private readonly notes: { at: number; text: string }[] = []

  constructor(options: Options) {
    this.options = options
  }

  async begin({ mail, events, readOnly }: Case) {
    this.account = await startAccount(mail, events)
    await this.startT3()
    const file = join(this.home, 'config.json')
    // News would wait for the morning if this runs at night.
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), quietHours: null }))
    const { changes, ...reading } = this.account.connection()
    const connections = readOnly ? { gmail: reading } : { mail: { ...reading, changes } }
    if (mail) writeFileSync(join(this.home, 'connections.json'), JSON.stringify(connections), { mode: 0o600 })
    this.startChat()
  }

  /** Stops and removes everything this started, and nothing else. */
  end() {
    return (this.ending ??= (async () => {
      await this.stopChat()
      this.removeContainers()
      await stop(this.t3)
      this.account?.close()
      if (!this.options.keep) for (const folder of this.folders()) rmSync(folder, { recursive: true, force: true })
    })())
  }

  /** Of this Dashes and its T3. */
  folders() {
    const run = /log in (.+)\/server\.log/.exec(this.t3Log)?.[1]
    return run ? [this.home, run] : [this.home]
  }

  /** Sends one text as the owner and waits until Dashes is done with it and everything that came of it, or only until it is answered. */
  async say(text: string, all = true) {
    this.note(`> ${text}`, true)
    this.chat!.stdin!.write(`${text}\n`)
    this.said++
    const taken = () => this.rows<{ value: string }>("SELECT value FROM settings WHERE key='offset:terminal'")[0]?.value
    await this.until('the text to be taken', () => Number(taken() ?? 0) >= this.said, 2)
    const answering = () => this.rows("SELECT id FROM turns WHERE kind='owner' AND status IN ('queued','running')").length
    await (all ? this.settle() : this.until('an answer', () => !answering(), 5))
  }

  /** New mail, and then the next run of every repeating Job without the wait for it. */
  async arrive(...mails: Mail[]) {
    for (const mail of mails) {
      this.account.deliver(mail)
      this.note(`@ new mail from ${mail.name}: ${mail.subject}`, true)
    }
    this.write("UPDATE jobs SET retry_at=? WHERE state='active' AND schedule IS NOT NULL", Date.now())
    await this.settle()
  }

  /** Stops Dashes and starts it again, with other values in its settings. */
  async restart(settings: Record<string, string> = {}) {
    await this.stopChat()
    for (const [key, value] of Object.entries(settings)) this.write('INSERT OR REPLACE INTO settings VALUES (?,?)', key, value)
    this.note(`@ Dashes restarted ${JSON.stringify(settings)}`, true)
    this.startChat()
    await this.settle()
  }

  /** Waits until there is nothing left to do now. */
  async settle(minutes = 15) {
    let busy = Date.now()
    const calm = () => {
      if (this.left()) busy = Date.now()
      return Date.now() - busy >= CALM_MS
    }
    await this.until('everything to be done', calm, minutes)
  }

  async until(what: string, done: () => boolean, minutes: number) {
    const deadline = Date.now() + minutes * 60_000
    while (!done()) {
      if (this.chat && this.chat.exitCode !== null) throw new Error(`Dashes stopped: ${this.chatLog.trim().slice(-300)}`)
      if (Date.now() > deadline) throw new TimedOut(`waited ${minutes} min for ${what}. Left: ${this.left() || 'nothing'}`)
      await sleep(POLL_MS)
    }
  }

  /** What Dashes still has to do. A failed run that is tried again later is part of it. */
  private left(): string {
    const left = this.rows<{ what: string }>(
      `SELECT kind||' turn '||id||' is '||status AS what FROM turns WHERE status IN ('queued','running')
      UNION ALL SELECT 'text '||id||' is '||status FROM outbox WHERE status IN ('queued','sending')
      UNION ALL SELECT 'job '||id||' is due' FROM jobs WHERE state='active' AND (due<=? OR retry_at IS NOT NULL)`,
      Date.now(),
    )
    return left.map(({ what }) => what).join(', ')
  }

  /** Writes a failure down and goes on. */
  check(what: string, ok: boolean, saw?: unknown) {
    const detail = ok || saw === undefined ? '' : ` (${JSON.stringify(saw).slice(0, 300)})`
    this.note(`${ok ? '✓' : '✗'} ${what}${detail}`)
    if (!ok) this.failed.push(what + detail)
    return ok
  }
  /** The same, for something the rest of the case depends on. */
  need(what: string, ok: boolean, saw?: unknown) {
    if (!this.check(what, ok, saw)) throw new Ended()
  }

  /** What the owner got since the last thing that was said or done, or in the whole case. */
  texts(all = false): string[] {
    return this.rows<{ body: string }>("SELECT body FROM outbox WHERE status='sent' AND id>? ORDER BY id", all ? 0 : this.mark).map(({ body }) => body)
  }
  /** The number of the newest text in the terminal, to reply to with "> 3 words". */
  sent(): number {
    return this.rows<{ n: number }>("SELECT count(*) AS n FROM outbox WHERE status='sent'")[0].n
  }
  changes(...status: string[]): Change[] {
    return this.rows<Change & { args: string }>('SELECT id,tool,args,status,ruled FROM changes ORDER BY id')
      .map((change) => ({ ...change, args: JSON.parse(change.args) }))
      .filter((change) => !status.length || status.includes(change.status))
  }
  rows<T>(sql: string, ...args: SQLInputValue[]): T[] {
    const file = join(this.home, 'state.sqlite')
    if (!existsSync(file)) return []
    const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 })
    try {
      // Dashes may still be creating it.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='outbox'").get()) return []
      return db.prepare(sql).all(...args) as T[]
    } finally {
      db.close()
    }
  }
  private write(sql: string, ...args: SQLInputValue[]) {
    const db = new DatabaseSync(join(this.home, 'state.sqlite'), { timeout: 5000 })
    try {
      db.prepare(sql).run(...args)
    } finally {
      db.close()
    }
  }
  /** `begins` something that the next texts are about. */
  private note(text: string, begins = false) {
    if (begins) this.mark = this.rows<{ id: number | null }>('SELECT max(id) AS id FROM outbox')[0]?.id ?? 0
    this.notes.push({ at: Date.now(), text })
  }

  /** Everything that was said and done, in order. */
  transcript(): string {
    const stored = this.rows<{ at: number; text: string }>(
      `SELECT at,'< '||body||iif(status='sent','',' ('||status||')') AS text FROM outbox
      UNION ALL SELECT started,'  [tool] '||call||' -> '||receipt FROM actions JOIN turns ON turns.id=turn
      UNION ALL SELECT finished,'  ['||kind||coalesce(' #'||job,'')||' '||status||', '||((finished-started)/1000)||' s] '||iif(kind='worker',coalesce(output,''),'')
        FROM turns WHERE finished IS NOT NULL
      UNION ALL SELECT at,'  [change '||id||', now '||status||'] '||tool||' '||args FROM changes`,
    )
    const calls = (this.account?.calls ?? []).map(({ at, tool, args, changes }) => ({ at, text: `  [account] ${changes ? 'CHANGE ' : ''}${tool} ${JSON.stringify(args)}` }))
    return [...this.notes, ...calls, ...stored]
      .sort((a, b) => a.at - b.at)
      .map(({ at, text }) => `${new Date(at).toTimeString().slice(0, 8)} ${text.replaceAll('\n', '\n         ')}\n`)
      .join('')
  }

  private startChat() {
    const env = { ...process.env, DASHES_HOME: this.home, TERM: 'dumb' }
    const chat = spawn(process.execPath, ['--no-warnings', join(repo, 'dist/cli.js'), 'chat'], { env, stdio: 'pipe' })
    this.chat = chat
    for (const stream of [chat.stdout, chat.stderr]) stream.on('data', (chunk) => (this.chatLog += chunk))
  }
  private async stopChat() {
    await stop(this.chat)
    this.chat = undefined
  }

  private async startT3() {
    const { base, opencode, model } = this.options
    const args = ['--base', base, '--home', this.home, '--opencode', opencode, '--model', model]
    // The database with the sign-in that Dashes has for OpenCode. See src/opencode/launcher.ts.
    args.push('--env', 'OPENCODE_DB=opencode-dashes.db')
    const t3 = spawn(process.execPath, ['--no-warnings', join(repo, 'scripts/live-t3.ts'), ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    this.t3 = t3
    t3.stderr.on('data', (chunk) => (this.t3Log += chunk))
    // The first time it downloads T3.
    const deadline = Date.now() + 10 * 60_000
    while (!this.t3Log.includes('Ready.')) {
      if (t3.exitCode !== null || Date.now() > deadline) throw new Error(`T3 did not start: ${this.t3Log.trim().slice(-500)}`)
      await sleep(POLL_MS)
    }
  }
  async stopT3() {
    await stop(this.t3)
    this.note('@ T3 stopped')
  }

  /** Dashes removes its own. These are only left if it had to be killed. */
  private removeContainers() {
    const folder = join(this.home, 'workspaces')
    const locks = existsSync(folder) ? readdirSync(folder).filter((file) => file.endsWith('.lock')) : []
    const names = locks.flatMap((file) => readFileSync(join(folder, file), 'utf8').match(/\bdashes-(worker|proxy|net)-[0-9a-f-]{36}\b/g) ?? [])
    for (const name of names) spawnSync('docker', name.startsWith('dashes-net') ? ['network', 'rm', name] : ['rm', '-f', name])
  }
}

async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const gone = once(child, 'exit')
  child.kill('SIGTERM')
  if ((await Promise.race([gone, sleep(60_000, 'late', { ref: false })])) !== 'late') return
  child.kill('SIGKILL')
  await gone
}
