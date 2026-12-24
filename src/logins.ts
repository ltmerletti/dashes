import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { readPrivate, replacePrivate } from './config.js'
import type { LoginGrant } from './contracts.js'

const HOUR_MS = 60 * 60_000
const CODE_MS = 15 * 60_000
const saved = z.record(z.string(), z.strictObject({ username: z.string(), password: z.string(), at: z.number() }))
const history = z.strictObject({
  /** When a Job last signed in, by Job and site. */
  used: z.record(z.string(), z.number()),
  /** When a site last refused the saved password. */
  wrong: z.record(z.string(), z.number()),
})
/** What the browser of a run may say to Dashes. See sandbox/browser/login-server.js. */
const message = z.union([
  z.strictObject({ check: z.string() }),
  z.strictObject({ ask: z.string() }),
  z.strictObject({ wrong: z.string() }),
])

/** The site in an address or name, or nothing if it is not one site, such as an ending that many sites share. */
export function siteName(text: string): string | undefined {
  const address = text.trim().replace(/^https?:\/\//i, '')
  if (/[\s@]/.test(address) || !URL.canParse(`https://${address}`)) return undefined
  const name = new URL(`https://${address}`).hostname.replace(/\.$/, '').replace(/^www\./, '')
  const shared = /^(ac|co|com|edu|gov|net|org)\.[a-z]{2}$/
  return /^([a-z0-9-]+\.)+[a-z][a-z0-9-]+$/.test(name) && !shared.test(name) ? name : undefined
}

/** The owner's logins, in files only Dashes can read. The values leave here only through `answer`. */
export class Logins {
  /** Codes are only good for minutes, so they are not saved. */
  private readonly codes = new Map<string, { code: string; at: number }>()

  constructor(
    private readonly home: string,
    private readonly now: () => number = Date.now,
  ) {}

  private read<T>(name: string, shape: z.ZodType<T>, empty: T): T {
    return existsSync(join(this.home, name)) ? shape.parse(JSON.parse(readPrivate(this.home, name))) : empty
  }
  private saved() {
    return this.read('logins.json', saved, {})
  }
  private history() {
    return this.read('sign-ins.json', history, { used: {}, wrong: {} })
  }

  sites(): string[] {
    return Object.keys(this.saved()).sort()
  }

  save(site: string, username: string, password: string) {
    const all = { ...this.saved(), [site]: { username, password, at: this.now() } }
    replacePrivate(this.home, 'logins.json', JSON.stringify(all))
  }

  remove(site: string): boolean {
    const { [site]: login, ...rest } = this.saved()
    if (login) replacePrivate(this.home, 'logins.json', JSON.stringify(rest))
    return !!login
  }

  giveCode(site: string, code: string) {
    this.codes.set(site, { code: code.replace(/\s/g, ''), at: this.now() })
  }

  /** Answers the browser of a Job's run, one line of JSON for one line of JSON. */
  answer(job: string, grant: LoginGrant, line: string): string {
    return JSON.stringify(this.decide(job, grant, message.parse(JSON.parse(line))))
  }

  private decide(job: string, { sites, askedAt }: LoginGrant, what: z.infer<typeof message>) {
    const site = 'check' in what ? what.check : 'ask' in what ? what.ask : what.wrong
    if (!sites.includes(site))
      return { refused: `This Job has not been given a login for ${site}. Say in your report what it would add.` }
    const login = this.saved()[site]
    if (!login) return { refused: `The login for ${site} has been removed. Say so in your report.` }
    const { used, wrong } = this.history()
    const now = this.now()
    if ('wrong' in what) {
      this.note({ used, wrong: { ...wrong, [site]: now } })
      return {}
    }
    if (wrong[site] >= login.at)
      return {
        refused: `${site} did not accept the saved login the last time, so it is not tried again. Say in your report that the owner has to give it again.`,
      }
    const given = this.codes.get(site)
    const code = given && given.at > now - CODE_MS ? given.code : undefined
    const key = `${job} ${site}`
    const last = used[key] ?? 0
    // What the owner asked for since then is worth one more.
    if (!code && last > now - HOUR_MS && last >= askedAt)
      return {
        refused: `This Job signed in to ${site} less than an hour ago, and signs in once an hour at most. Leave it for a later run, and say so in your report if it matters.`,
      }
    if ('check' in what) return { code: !!code }
    const recent = Object.entries(used).filter(([, at]) => at > now - HOUR_MS)
    this.note({ used: { ...Object.fromEntries(recent), [key]: now }, wrong })
    this.codes.delete(site)
    return { username: login.username, password: login.password, code }
  }

  private note(value: z.infer<typeof history>) {
    replacePrivate(this.home, 'sign-ins.json', JSON.stringify(value))
  }
}
