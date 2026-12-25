import type { McpQuestion } from './mcp.js'
import type { Store } from './store.js'

/**
 * `prepared` by a run that is not over, `held` until the main agent has looked at it, `asked` once it is on its
 * way to the owner, `going` while the server is asked to do it. `unknown` means the server never answered.
 */
export type ChangeStatus = 'prepared' | 'held' | 'asked' | 'going' | 'done' | 'refused' | 'unknown' | 'dropped'

/** One exact call that would change something in an account of the owner. Workers can only prepare them. */
export interface Change {
  id: number
  job: number
  /** The worker run that prepared it. */
  turn: number
  connection: string
  tool: string
  args: Record<string, unknown>
  status: ChangeStatus
  at: number
  /** The newest turn there was when the owner had all of it on their screen. Only a later message can say yes. */
  seen: number | null
  /** What the server wants to hear from the owner before it does it. */
  question: McpQuestion | null
  /** What the server said. */
  outcome: string | null
  /** 1 if an instruction of the owner to a repeating Job covered it, so they were not asked. */
  ruled: number
}

const MAX_SHOWN = 6000
/** A yes to something older than this may no longer fit. */
const LIFETIME_MS = 3 * 24 * 60 * 60_000

/** Characters that take no space or turn the text around could hide what is really in there. */
const visible = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => ('\n\t\u200d'.includes(c) ? c : `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`))

function write(value: unknown): string {
  if (Array.isArray(value) && value.every((item) => typeof item !== 'object')) return value.join(', ')
  return typeof value === 'object' ? JSON.stringify(value, null, 1) : String(value)
}
const isEmpty = (value: unknown) => value === null || value === '' || (Array.isArray(value) && !value.length)

export const nameChange = ({ connection, tool }: Pick<Change, 'connection' | 'tool'>) => `${tool.replace(/[_-]+/g, ' ')} in ${connection}`

/** The whole call as the owner sees it. Nothing that will be sent may be left out here. */
export function showChange(change: Pick<Change, 'connection' | 'tool' | 'args'>): string {
  const all = Object.entries(change.args)
  const lines = all
    .filter(([, value]) => !isEmpty(value))
    .map(([key, value]) => {
      const text = visible(write(value))
      return `${visible(key)}:${text.includes('\n') || text.length > 80 ? '\n' : ' '}${text}`
    })
  // An empty value can clear something.
  const empty = all.filter(([, value]) => isEmpty(value)).map(([key]) => visible(key))
  return [nameChange(change), ...lines, ...(empty.length ? [`empty: ${empty.join(', ')}`] : [])].join('\n')
}

/** Some servers ask the user themselves, in Markdown. */
export const showQuestion = (connection: string, { text, choices }: McpQuestion) =>
  [
    `${connection} asks you itself before it does this:`,
    visible(text.replace(/\*\*|__/g, '').replace(/ +\n/g, '\n')).slice(0, MAX_SHOWN),
    choices.map(({ label }, i) => `${i + 1}. ${visible(label)}`).join('\n'),
  ].join('\n\n')

/** A call in one line, for a text that only has to say which one is meant. */
export const nameFully = (change: Pick<Change, 'connection' | 'tool' | 'args'>) => {
  const line = showChange(change).replace(/\n+/g, ', ')
  return line.length > 150 ? `${line.slice(0, 149)}…` : line
}
export const tooLong = (change: Pick<Change, 'connection' | 'tool' | 'args'>) => showChange(change).length > MAX_SHOWN

export class Changes {
  constructor(
    private readonly store: Store,
    private readonly now: () => number,
  ) {
    // Their runs went down with the service, and nobody knows how far a call that was under way got.
    store.exec("UPDATE changes SET status='dropped' WHERE status='prepared'")
  }

  private find(where: string, ...args: (string | number)[]) {
    return this.store
      .rows<Omit<Change, 'args' | 'question'> & { args: string; question: string | null }>(`SELECT * FROM changes WHERE ${where} ORDER BY id`, ...args)
      .map((row): Change => ({ ...row, args: JSON.parse(row.args), question: row.question && JSON.parse(row.question) }))
  }

  get(id: number): Change | undefined {
    return this.find('id=?', id)[0]
  }

  /** What a run prepared. */
  from(turn: number, ...status: ChangeStatus[]) {
    return this.find('turn=?', turn).filter((change) => !status.length || status.includes(change.status))
  }

  /** The latest ones of a Job that it was not left to drop. */
  recent(job: number, limit: number) {
    return this.find("job=? AND status NOT IN ('prepared','dropped')", job).slice(-limit)
  }

  /** The ones the owner can say yes or no to. */
  waiting() {
    this.store.exec("UPDATE changes SET status='dropped' WHERE status='asked' AND at<?", this.now() - LIFETIME_MS)
    return this.find("status='asked'")
  }

  /** Calls that were under way when the service went down. */
  cutOff() {
    const lost = this.find("status='going'")
    this.store.exec("UPDATE changes SET status='unknown' WHERE status='going'")
    return lost
  }

  /** The newest one of a Job that is the very same call. */
  same(job: number, { connection, tool, args }: Pick<Change, 'connection' | 'tool' | 'args'>) {
    return this.find("job=? AND connection=? AND tool=? AND args=? AND status!='dropped'", job, connection, tool, JSON.stringify(args)).at(-1)
  }

  prepare(job: number, turn: number, { connection, tool, args }: Pick<Change, 'connection' | 'tool' | 'args'>) {
    const { lastInsertRowid } = this.store.exec(
      "INSERT INTO changes(job,turn,connection,tool,args,status,at) VALUES (?,?,?,?,?,'prepared',?)",
      job,
      turn,
      connection,
      tool,
      JSON.stringify(args),
      this.now(),
    )
    return Number(lastInsertRowid)
  }

  /** Whether nobody knows if the very same call already went through. */
  unsure({ job, connection, tool, args }: Change) {
    return this.find("job=? AND connection=? AND tool=? AND args=? AND status='unknown'", job, connection, tool, JSON.stringify(args)).length > 0
  }

  /** Once a run is over, only what its accepted report named is kept. */
  settle(turn: number, kept: number[]) {
    for (const { id } of this.from(turn, 'prepared')) this.set(id, kept.includes(id) ? 'held' : 'dropped')
  }

  /** Drops what a Job still has open. Without `all`, what the owner has already seen stays. */
  drop(job: number, all: boolean) {
    this.store.exec(
      `UPDATE changes SET status='dropped' WHERE job=? AND (status='held' OR (status='asked' AND ${all ? '1' : 'seen IS NULL'}))`,
      job,
    )
  }

  set(id: number, status: ChangeStatus, outcome: string | null = null) {
    this.store.exec('UPDATE changes SET status=?,outcome=? WHERE id=?', status, outcome, id)
  }

  /** The server asked something back, so nothing has happened and the owner has to be shown that. */
  ask(id: number, question: McpQuestion) {
    this.store.exec("UPDATE changes SET status='asked',seen=NULL,question=?,ruled=0,at=? WHERE id=?", JSON.stringify(question), this.now(), id)
  }

  /** Takes it for the one time it is done. */
  start(id: number, ruled: boolean) {
    const { changes } = this.store.exec(
      "UPDATE changes SET status='going',ruled=? WHERE id=? AND status IN ('held','asked')",
      Number(ruled),
      id,
    )
    if (!changes) throw new Error(`Change ${id} is not waiting`)
  }

  /** Called when a text that shows it has arrived. It can take several. */
  shown(id: number) {
    this.store.exec(
      `UPDATE changes SET seen=(SELECT max(id) FROM turns) WHERE id=?1
      AND NOT EXISTS (SELECT 1 FROM outbox WHERE change=?1 AND status IN ('queued','sending','uncertain'))`,
      id,
    )
  }

  /** How many a Job did since then without asking. */
  ruledSince(job: number, at: number) {
    return this.store.one<{ n: number }>('SELECT count(*) AS n FROM changes WHERE job=? AND ruled=1 AND at>=?', job, at)!.n
  }
}
