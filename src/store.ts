import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { WorkerTool } from './contracts.js'
import type { Picture } from './picture.js'
import type { Schedule } from './schedule.js'

export interface Job {
  id: number
  objective: string
  state: 'active' | 'paused' | 'stopped' | 'finished' | 'failed'
  /** Advances when unfinished work becomes obsolete. Results from an older revision are dropped. */
  revision: number
  /** Null for a one-time task. */
  schedule: Schedule | null
  urgent: number
  /** The next scheduled run, or NEVER once a one-time task has been handed out. */
  due: number
  handoff: string | null
  /** Failed runs in a row. */
  failures: number
  retry_at: number | null
  tools: WorkerTool[]
  /** Sites where it may use the login of the owner. */
  logins: string[]
  /** The owner's connections its workers may use, by name. */
  connections: string[]
  /** What a review said to fix in the next run. */
  fix: string | null
  /** The latest things reviews said to fix, for every later run. */
  corrections: { at: number; text: string }[]
  /** JSON with the names of connections it no longer has. Its files can still hold what it read there. */
  left_connections: string
  /** The words of the owner that let a repeating Job change something each time without asking. */
  may: string | null
  /** Times in a row a review sent the work back. */
  redos: number
  /** Null for Jobs from before they had names. */
  name: string | null
  /** A further request from the owner, until a run has dealt with it. */
  asked: string | null
  /** 1 if `objective` is a text to send to the owner when it is due, which takes no worker. */
  reminder: number
  /** For a reminder that is sent again until the owner writes something: how long to wait in seconds, and how often. */
  again: { every: number; times: number } | null
  /** When it is sent again if the owner has written nothing by then. */
  again_at: number | null
  again_left: number
  /** How often the owner wants it checked, in seconds, if that is faster than an agent can run. */
  check_every: number | null
  /** What a check printed, until an agent run has dealt with it. */
  found: string | null
  /** 1 while it owes the owner a run they asked for right then. Such a run does not wait for a spending limit. */
  wanted: number
}
export interface Turn {
  id: number
  kind: 'owner' | 'worker' | 'review' | 'summary'
  job: number | null
  revision: number | null
  /** What the owner wrote. For a worker, the further request to deal with instead of the whole task. */
  body: string
  reply_to: string | null
  /** The part of that message the owner picked out. */
  quote: string | null
  input: string | null
  attempt: number
  not_before: number
  /** The channel's name for the owner's message. Missing if Dashes started the turn on their behalf. */
  message: string | null
  /** If Dashes started it, the turn with the message of the owner that led to it. */
  cause: number | null
  /** The worker turn a review is about. */
  report: number | null
  /** For a worker, what a check had printed when the run started. */
  found: string | null
}
export interface Delivery {
  id: number
  body: string
  /** The picture that `body` is the caption of. */
  picture: number | null
  /** The change that `body` shows. */
  change: number | null
}
/** Something about the owner that the main agent always sees. */
export interface Fact {
  id: number
  fact: string
  at: number
}
export const NEVER = Number.MAX_SAFE_INTEGER
/** How much of an old message a search shows. */
const EXCERPT = 800

/** Append only. Each entry runs once, and `user_version` counts the ones applied. */
const migrations = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS inbox (
    update_id INTEGER PRIMARY KEY, message_id TEXT UNIQUE NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY, objective TEXT NOT NULL, state TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1, interval_s INTEGER, due INTEGER NOT NULL,
    handoff TEXT
  );
  CREATE INDEX IF NOT EXISTS due_jobs ON jobs(state,due);
  CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL,
    job INTEGER REFERENCES jobs(id), revision INTEGER, reply_to TEXT,
    status TEXT NOT NULL DEFAULT 'queued', request_id TEXT UNIQUE,
    thread_id TEXT, run_id TEXT, input TEXT, output TEXT, started INTEGER, finished INTEGER
  );
  CREATE INDEX IF NOT EXISTS pending ON turns(status,kind,id);
  CREATE INDEX IF NOT EXISTS by_job ON turns(job,kind,status);
  CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY, body TEXT NOT NULL, job INTEGER REFERENCES jobs(id),
    revision INTEGER, status TEXT NOT NULL DEFAULT 'queued', message_id TEXT
  );
  CREATE INDEX IF NOT EXISTS waiting ON outbox(status,id);`,

  `ALTER TABLE jobs ADD COLUMN schedule TEXT;
  UPDATE jobs SET schedule=json_object('every',interval_s) WHERE interval_s IS NOT NULL;
  ALTER TABLE jobs DROP COLUMN interval_s;
  ALTER TABLE jobs ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE jobs ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE jobs ADD COLUMN retry_at INTEGER;
  ALTER TABLE jobs ADD COLUMN change TEXT;
  ALTER TABLE jobs ADD COLUMN confirm_by INTEGER;
  UPDATE jobs SET confirm_by=due WHERE state='proposed';
  UPDATE jobs SET state='paused' WHERE state='failed' AND schedule IS NOT NULL;
  ALTER TABLE turns ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE turns ADD COLUMN not_before INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN report INTEGER REFERENCES turns(id);
  ALTER TABLE outbox ADD COLUMN at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE outbox ADD COLUMN hold INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE outbox ADD COLUMN report INTEGER REFERENCES turns(id);
  CREATE INDEX sent_messages ON outbox(message_id);
  CREATE TABLE actions (
    id INTEGER PRIMARY KEY, turn INTEGER NOT NULL REFERENCES turns(id), call TEXT NOT NULL,
    receipt TEXT NOT NULL, note TEXT NOT NULL, told INTEGER NOT NULL, UNIQUE(turn,call)
  );`,

  `UPDATE jobs SET state='stopped' WHERE state IN ('proposed','expired');
  ALTER TABLE jobs DROP COLUMN change;
  ALTER TABLE jobs DROP COLUMN confirm_by;
  ALTER TABLE actions DROP COLUMN told;
  ALTER TABLE outbox ADD COLUMN asks TEXT;
  ALTER TABLE jobs ADD COLUMN tools TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE jobs ADD COLUMN fix TEXT;
  ALTER TABLE jobs ADD COLUMN redos INTEGER NOT NULL DEFAULT 0;`,

  `ALTER TABLE jobs ADD COLUMN name TEXT;
  ALTER TABLE jobs ADD COLUMN asked TEXT;
  ALTER TABLE turns ADD COLUMN cost REAL;`,

  `ALTER TABLE jobs ADD COLUMN reminder INTEGER NOT NULL DEFAULT 0;`,

  `CREATE TABLE asks (
    job INTEGER NOT NULL REFERENCES jobs(id), turn INTEGER NOT NULL REFERENCES turns(id),
    PRIMARY KEY(job,turn)
  ) WITHOUT ROWID;
  CREATE TABLE pictures (
    id INTEGER PRIMARY KEY, turn INTEGER NOT NULL REFERENCES turns(id), caption TEXT NOT NULL,
    type TEXT NOT NULL, data BLOB NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX turn_pictures ON pictures(turn);
  ALTER TABLE outbox ADD COLUMN picture INTEGER REFERENCES pictures(id);`,

  `ALTER TABLE jobs ADD COLUMN corrections TEXT NOT NULL DEFAULT '[]';`,

  `CREATE TABLE checks (
    job INTEGER PRIMARY KEY REFERENCES jobs(id), command TEXT NOT NULL, rule TEXT NOT NULL,
    every INTEGER, due INTEGER NOT NULL, runs INTEGER NOT NULL DEFAULT 0, since INTEGER NOT NULL,
    last INTEGER, failures INTEGER NOT NULL DEFAULT 0, error TEXT, unsaved INTEGER NOT NULL DEFAULT 0
  );
  ALTER TABLE jobs ADD COLUMN check_every INTEGER;
  ALTER TABLE jobs ADD COLUMN found TEXT;
  ALTER TABLE turns ADD COLUMN found TEXT;`,
  `ALTER TABLE jobs ADD COLUMN wanted INTEGER NOT NULL DEFAULT 0;
  UPDATE jobs SET wanted=1 WHERE schedule IS NULL;
  ALTER TABLE turns ADD COLUMN list_price INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX spent ON turns(finished) WHERE cost IS NOT NULL;`,
  `ALTER TABLE jobs ADD COLUMN logins TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE turns ADD COLUMN message TEXT;`,

  `ALTER TABLE checks ADD COLUMN trial INTEGER NOT NULL DEFAULT 3;`,

  `ALTER TABLE pictures ADD COLUMN name TEXT;
  ALTER TABLE jobs ADD COLUMN again TEXT;
  ALTER TABLE jobs ADD COLUMN again_at INTEGER;
  ALTER TABLE jobs ADD COLUMN again_left INTEGER NOT NULL DEFAULT 0;`,

  `ALTER TABLE jobs ADD COLUMN connections TEXT NOT NULL DEFAULT '[]';`,

  `CREATE TABLE changes (
    id INTEGER PRIMARY KEY, job INTEGER NOT NULL REFERENCES jobs(id), turn INTEGER NOT NULL REFERENCES turns(id),
    connection TEXT NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL,
    seen INTEGER, outcome TEXT, question TEXT, ruled INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX job_changes ON changes(job,status);
  ALTER TABLE outbox ADD COLUMN change INTEGER REFERENCES changes(id);
  ALTER TABLE turns ADD COLUMN cause INTEGER REFERENCES turns(id);
  ALTER TABLE jobs ADD COLUMN left_connections TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE jobs ADD COLUMN may TEXT;`,

  `ALTER TABLE outbox ADD COLUMN turn INTEGER REFERENCES turns(id);
  ALTER TABLE turns ADD COLUMN quote TEXT;`,
]

/** One coordinator per database. Each asynchronous side effect has a durable claim. */
export class Store {
  private readonly db: DatabaseSync
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;
      PRAGMA secure_delete = ON;
    `)
    this.atomic(() => {
      const { user_version } = this.one<{ user_version: number }>('PRAGMA user_version')!
      if (user_version > migrations.length) throw new Error('This database needs a newer Dashes')
      for (const sql of migrations.slice(user_version)) this.db.exec(sql)
      this.db.exec(`PRAGMA user_version = ${migrations.length}`)
    })
  }
  close() {
    this.db.close()
  }
  exec(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args)
  }
  one<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined
  }
  rows<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[]
  }
  atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  get(key: string) {
    return this.one<{ value: string }>('SELECT value FROM settings WHERE key=?', key)?.value
  }
  set(key: string, value: string) {
    this.exec('INSERT OR REPLACE INTO settings VALUES (?,?)', key, value)
  }
  /** What the owner said about themselves that stays true. */
  facts(): Fact[] {
    return JSON.parse(this.get('about') ?? '[]')
  }
  /**
   * Removes what Jobs read and reported. The task, and what was texted about it, stay.
   * With `secure_delete` on, the old text is overwritten.
   */
  wipe(job: number) {
    const gone = JSON.stringify({ outcome: 'result', summary: 'Removed with the account it came from.' })
    this.exec("UPDATE turns SET output=?,found=NULL WHERE job=? AND kind='worker' AND output IS NOT NULL", gone, job)
    this.exec('UPDATE turns SET input=NULL WHERE job=? AND status NOT IN (?,?)', job, 'queued', 'running')
    this.exec("UPDATE pictures SET data=x'',caption='' WHERE turn IN (SELECT id FROM turns WHERE job=?)", job)
    this.exec("UPDATE jobs SET handoff=NULL,found=NULL,fix=NULL,corrections='[]' WHERE id=?", job)
    this.exec("UPDATE changes SET args='{}',outcome=NULL,question=NULL WHERE job=?", job)
  }
  /** Where a channel should carry on from, and when it last had news. */
  setOffset(key: string, offset: number, at: number) {
    this.set(key, String(offset))
    this.set(`${key}:at`, String(at))
  }
  /** Takes the part of the query after WHERE. */
  jobs(where: string, ...args: SQLInputValue[]): Job[] {
    return this.rows<Job>(`SELECT * FROM jobs WHERE ${where}`, ...args).map((job) => ({
      ...job,
      schedule: job.schedule && JSON.parse(String(job.schedule)),
      tools: JSON.parse(String(job.tools)),
      logins: JSON.parse(String(job.logins)),
      connections: JSON.parse(String(job.connections)),
      corrections: JSON.parse(String(job.corrections)),
      again: job.again && JSON.parse(String(job.again)),
    }))
  }
  job(id: number): Job | undefined {
    return this.jobs('id=?', id)[0]
  }
  queue(kind: Turn['kind'], body: string, link: { job?: Job; replyTo?: string; quote?: string; report?: number; message?: string; cause?: number } = {}) {
    const { lastInsertRowid } = this.exec(
      'INSERT INTO turns(kind,body,job,revision,reply_to,report,message,cause,quote) VALUES (?,?,?,?,?,?,?,?,?)',
      kind,
      body,
      link.job?.id ?? null,
      link.job?.revision ?? null,
      link.replyTo ?? null,
      link.report ?? null,
      link.message ?? null,
      link.cause ?? null,
      link.quote ?? null,
    )
    return Number(lastInsertRowid)
  }
  /** Keeps the pictures the owner sent, or the pictures and files a report came with. After a month only their captions are left. */
  addPictures(turn: number, pictures: (Picture & { caption?: string })[], now: number) {
    this.exec("UPDATE pictures SET data=x'' WHERE at<?", now - 30 * 24 * 60 * 60_000)
    for (const { caption = '', type, data, name } of pictures)
      this.exec(
        'INSERT INTO pictures(turn,caption,type,data,at,name) VALUES (?,?,?,?,?,?)',
        turn,
        caption,
        type,
        Buffer.from(data, 'base64'),
        now,
        name ?? null,
      )
  }
  /**
   * Replaces a secret in the latest things the owner wrote and in what the main agent made of them in a turn.
   * Returns the channel's names for the messages it was in.
   */
  forget(turn: number, secret: string, label: string): string[] {
    const found = this.atomic(() => {
      const messages = this.rows<{ id: number; message: string | null }>(
        "SELECT id,message FROM turns WHERE kind='owner' AND id>?-50 AND instr(body,?)>0",
        turn,
        secret,
      )
      for (const { id } of messages)
        this.exec('UPDATE turns SET body=replace(body,?,?),input=NULL WHERE id=?', secret, label, id)
      this.exec(
        `UPDATE turns SET body=replace(body,?,?) WHERE status='queued' AND job IN (SELECT job FROM asks WHERE turn=?)`,
        secret,
        label,
        turn,
      )
      const jobs = 'WHERE id IN (SELECT job FROM asks WHERE turn=?)'
      for (const column of ['name', 'objective', 'asked'])
        this.exec(`UPDATE jobs SET ${column}=replace(${column},?,?) ${jobs}`, secret, label, turn)
      const inJson = JSON.stringify(secret).slice(1, -1)
      this.exec('UPDATE actions SET call=replace(call,?,?) WHERE turn=?', inJson, label, turn)
      return messages.flatMap(({ message }) => message ?? [])
    })
    // The old pages are also in the write-ahead log.
    this.rows('PRAGMA wal_checkpoint(TRUNCATE)')
    return found
  }
  picture(id: number): Picture | undefined {
    const row = this.one<{ type: string; data: Uint8Array; name: string | null }>(
      'SELECT type,data,name FROM pictures WHERE id=? AND length(data)>0',
      id,
    )
    return row && { type: row.type, data: Buffer.from(row.data).toString('base64'), ...(row.name && { name: row.name }) }
  }
  /** Messages both ways that have any of the words, the ones with the most and rarest first. A long one is cut to the part around its rarest word. */
  searchChat(words: string[], except: number) {
    const chat = `(SELECT 'owner' AS who,body,started AS at,NULL AS job FROM turns WHERE kind='owner' AND started IS NOT NULL AND id!=${Number(except)}
      UNION ALL SELECT 'you',body,at,job FROM outbox WHERE status='sent')`
    const wanted = [...new Set(words.map((word) => word.toLowerCase()))]
    const found = wanted
      .map((word) => ({
        word,
        n: this.one<{ n: number }>(`SELECT count(*) AS n FROM ${chat} WHERE instr(lower(body),?)`, word)!.n,
      }))
      .sort((a, b) => a.n - b.n)
    const score = found.map(() => '(instr(lower(body),?)>0)*?').join('+')
    const messages = this.rows<{ who: string; body: string; at: number; job: number | null }>(
      `SELECT who,body,at,job FROM (SELECT *,${score} AS score FROM ${chat}) WHERE score>0 ORDER BY score DESC,at DESC LIMIT 12`,
      ...found.flatMap(({ word, n }) => [word, 1 / Math.max(n, 1)]),
    )
    return messages.map(({ body, ...message }) => {
      const lower = body.toLowerCase()
      const { word } = found.find(({ word }) => lower.includes(word)) ?? { word: '' }
      const from = body.length > EXCERPT ? Math.max(0, lower.indexOf(word) - EXCERPT / 2) : 0
      const text = body.slice(from, from + EXCERPT)
      return { ...message, text: `${from ? '…' : ''}${text}${from + EXCERPT < body.length ? '…' : ''}` }
    })
  }
  /**
   * T3 recognises a repeated request only within one sign-in. After a new one, unfinished chat turns
   * must be asked again from scratch. A turn that already did something is left for the next start to
   * report, because asking again could repeat it.
   */
  newSignIn() {
    this.exec(
      `UPDATE turns SET status='queued',input=NULL,request_id=NULL
       WHERE kind IN ('owner','review') AND status IN ('queued','running','uncertain','needs_input')
       AND NOT EXISTS (SELECT 1 FROM actions WHERE turn=turns.id)`,
    )
  }
  /**
   * Continues an interrupted chat turn under its original request ID, so the runtime can pick up the same
   * run. A worker cannot be continued because its sandbox is gone, so it needs a new run instead.
   */
  resumePending(id: number) {
    return (
      this.exec(
        `UPDATE turns SET status='queued',not_before=0
        WHERE id=? AND status IN ('uncertain','needs_input') AND kind!='worker' AND input IS NOT NULL
        AND (job IS NULL OR EXISTS (SELECT 1 FROM jobs WHERE jobs.id=turns.job AND jobs.revision=turns.revision))`,
        id,
      ).changes > 0
    )
  }
  /** A lost acknowledgment is not permission to repeat a send or a launch. */
  interrupted(): Turn[] {
    this.exec("UPDATE outbox SET status='uncertain' WHERE status='sending'")
    return this.rows<Turn>("SELECT * FROM turns WHERE status='running' ORDER BY id")
  }
}
