import { describeSchedule, friendlyTime, nextRun, type Schedule } from './schedule.js'
import { NEVER, type Job, type Store } from './store.js'

/** A command that a repeating Job left behind. Dashes runs it by itself in place of an agent. */
export interface Check {
  job: number
  command: string
  /** What the worker says it looks for. */
  rule: string
  /** In seconds, if it runs faster than the Job's schedule. */
  every: number | null
  due: number
  /** Runs since `since`, which is when an agent last did the work. */
  runs: number
  since: number
  last: number | null
  /** Failed checks in a row, and why the last one did. */
  failures: number
  error: string | null
  /** 1 from when its output is noted until its files are known to be saved. */
  unsaved: number
  /** Full agent runs it still has to come through without missing anything, before it takes their place. */
  trial: number
}

/** The shortest time between two checks, in seconds. */
export const CHECK_SECONDS = 60
export const MAX_CHECKS = 2
/** Failed checks in a row before an agent has to repair it. */
const MAX_FAILURES = 3
export const TRIAL_RUNS = 3
const DAY = 24 * 60 * 60_000

export const broken = (check: Check) => check.failures >= MAX_FAILURES
/** Whether a day will have passed before the next chance to do something about it. */
export const dayPasses = (since: number, next: number) => next > since + DAY

/** Adds what a check printed to what still waits for an agent. A check that ran again can print the same lines. */
export function addFound(found: string | null, output: string) {
  if (!found || !output) return found || output
  const known = new Set(found.split('\n'))
  return [found, ...output.split('\n').filter((line) => !known.has(line))].join('\n')
}

export class Checks {
  constructor(
    private readonly store: Store,
    private readonly now: () => number,
    private readonly timezone: string,
    /** The longest wait after a failed check, in seconds. */
    private readonly retrySeconds: number,
    private readonly trialRuns = TRIAL_RUNS,
  ) {}

  of(job: number) {
    return this.store.one<Check>('SELECT * FROM checks WHERE job=?', job)
  }

  /** The ones that can run now. They wait while the Job has an agent run ahead of it or needs one. */
  due() {
    return this.store.rows<Check>(
      `SELECT checks.* FROM checks JOIN jobs ON jobs.id=checks.job
      WHERE jobs.state='active' AND checks.due<=? AND checks.failures<?
      AND jobs.retry_at IS NULL AND jobs.failures=0 AND (jobs.found IS NULL OR checks.unsaved=1)
      AND NOT EXISTS (SELECT 1 FROM turns WHERE job=jobs.id AND kind='worker'
        AND status IN ('queued','running','uncertain','needs_input'))
      ORDER BY checks.due,checks.job`,
      this.now(),
      MAX_FAILURES,
    )
  }

  /** Whether the Job's next scheduled run needs an agent, although it may have a check. */
  needsAgent(job: Job, next: number) {
    const check = this.of(job.id)
    if (!check || check.trial > 0 || broken(check) || job.failures > 0 || (job.found && !check.unsaved)) return true
    const full = this.store.one<{ at: number | null }>(
      "SELECT max(finished) AS at FROM turns WHERE job=? AND kind='worker' AND status='done' AND body='' AND found IS NULL",
      job.id,
    )!.at
    return dayPasses(full ?? 0, next)
  }

  /** Every so many seconds, or null if that is no faster than the Job itself. */
  pace(job: Job, wanted?: number): number | null {
    const every = Math.min(wanted ?? NEVER, job.check_every ?? NEVER)
    const usual = job.schedule && 'every' in job.schedule ? job.schedule.every : DAY / 1000
    return every < usual ? every : null
  }

  describePace(job: Job, every: number | null) {
    return describeSchedule(every ? { every } : job.schedule!)
  }

  private next(job: Job, every: number | null) {
    const now = this.now()
    const schedule: Schedule = every ? { every } : job.schedule!
    return nextRun(schedule, every ? now : job.due, now, this.timezone)
  }

  /** Puts a new check in place of the old one. It has to prove itself again. */
  save(job: Job, command: string, rule: string, every: number | null) {
    this.store.exec(
      'INSERT OR REPLACE INTO checks(job,command,rule,every,due,since,trial) VALUES (?,?,?,?,?,?,?)',
      job.id,
      command,
      rule,
      every,
      this.next(job, every),
      this.now(),
      this.trialRuns,
    )
  }

  /** An agent did all of the work next to the check, and the check had missed nothing. */
  passed(job: number) {
    this.store.exec('UPDATE checks SET trial=max(0,trial-1) WHERE job=?', job)
  }

  drop(job: number) {
    this.store.exec('DELETE FROM checks WHERE job=?', job)
  }

  /** The Job has a new schedule, so a pace the worker chose for the old one is over. */
  reschedule(job: Job) {
    this.store.exec('UPDATE checks SET every=? WHERE job=?', this.pace(job), job.id)
    this.resume(job)
  }

  resume(job: Job) {
    this.store.exec('UPDATE checks SET due=iif(every IS NULL,?,?) WHERE job=?', job.due, this.now(), job.id)
  }

  /** An agent has done the Job's work, so the check starts counting again. */
  restart(job: Job) {
    const check = this.of(job.id)
    if (check)
      this.store.exec(
        'UPDATE checks SET runs=0,since=?,last=NULL,due=?,unsaved=0 WHERE job=?',
        this.now(),
        this.next(job, check.every),
        job.id,
      )
  }

  /** Notes what a check printed before its files are saved, so a crash in between cannot lose it. */
  found(job: Job, output: string) {
    this.store.exec('UPDATE jobs SET found=? WHERE id=?', addFound(job.found, output), job.id)
    this.store.exec('UPDATE checks SET unsaved=1 WHERE job=?', job.id)
  }

  /** Returns whether an agent should start now. */
  ran(job: Job, error?: string): boolean {
    const check = this.of(job.id)
    if (!check) return false
    const now = this.now()
    const next = this.next(job, check.every)
    const failures = error === undefined ? 0 : check.failures + 1
    this.store.exec(
      'UPDATE checks SET due=?,runs=runs+1,last=?,failures=?,error=?,unsaved=? WHERE job=?',
      failures ? Math.min(next, now + this.retrySeconds * 1000) : next,
      now,
      failures,
      error ?? null,
      failures ? check.unsaved : 0,
      job.id,
    )
    return failures ? failures >= MAX_FAILURES : job.found !== null
  }

  /** For the owner, like "checked 58 times without an agent since 9:00 AM, last at 2:20 PM". */
  summary(check: Check) {
    if (broken(check)) return 'its quick check broke, so an agent does the work until that is fixed'
    if (check.trial) return 'has a new quick check, and an agent still does every run to see that it misses nothing'
    if (!check.last) return 'has a quick check that runs without an agent'
    const [since, last] = [check.since, check.last].map((at) =>
      friendlyTime(at, this.now(), this.timezone).replace('today at ', ''),
    )
    const times = check.runs === 1 ? 'once' : `${check.runs} times`
    const failed = check.failures ? ', and that one failed' : ''
    return `checked ${times} without an agent since ${since}, last ${last.includes(' at ') ? '' : 'at '}${last}${failed}`
  }
}
