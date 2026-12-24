import { readPrivate, replacePrivate } from './config.js'

const SOURCE = 'https://models.dev/api.json'
const DAY = 86_400_000
/** How long to leave the site alone after it did not answer. */
const PAUSE = 10 * 60_000

/** For one request. `output` includes reasoning, `input` leaves out what the cache fields count. */
export interface Tokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}
/** Dollars per million tokens, as models.dev writes them. */
interface Rate {
  input: number
  output: number
  cache_read?: number
  cache_write?: number
}
interface Price extends Rate {
  /** Replaces the rates once a request has more context than `size`. */
  tiers?: (Rate & { tier: { type: string; size: number } })[]
}
interface Saved {
  at: number
  models: Record<string, Price>
}

export const used = ({ input, output, cacheRead, cacheWrite }: Tokens) => input + output + cacheRead + cacheWrite

/**
 * List prices, for agents that count $0 on a subscription. OpenCode empties its own price list there, so these
 * come from models.dev, which is also where OpenCode takes them from.
 */
export class Prices {
  private saved?: Saved
  private triedAt = 0
  private loading?: Promise<void>

  constructor(
    private readonly home: string,
    private readonly source = SOURCE,
  ) {}

  /** Undefined if nobody knows the price. A free model costs 0. `model` is like "opencode-go/hy4-flash". */
  async cost(model: string, tokens: Tokens): Promise<number | undefined> {
    await (this.loading ??= this.load().finally(() => (this.loading = undefined)))
    const price = this.saved?.models[model]
    if (!price) return undefined
    const context = tokens.input + tokens.cacheRead + tokens.cacheWrite
    const rate =
      price.tiers
        ?.filter(({ tier }) => tier.type === 'context' && context > tier.size)
        .sort((a, b) => b.tier.size - a.tier.size)[0] ?? price
    const { input, output, cache_read = input, cache_write = input } = rate
    return (
      (tokens.input * input + tokens.output * output + tokens.cacheRead * cache_read + tokens.cacheWrite * cache_write) /
      1e6
    )
  }

  /** An old list is better than none, so a failed download changes nothing. */
  private async load() {
    try {
      this.saved ??= JSON.parse(readPrivate(this.home, 'prices.json')) as Saved
    } catch {
      // There is none yet.
    }
    const now = Date.now()
    if (now - (this.saved?.at ?? 0) < DAY || now - this.triedAt < PAUSE) return
    this.triedAt = now
    try {
      const response = await fetch(this.source, { signal: AbortSignal.timeout(20_000) })
      if (!response.ok) return
      const providers = (await response.json()) as Record<string, { models?: Record<string, { cost?: Price }> }>
      const models: Saved['models'] = {}
      for (const [provider, { models: list = {} }] of Object.entries(providers))
        for (const [id, { cost }] of Object.entries(list))
          if (typeof cost?.input === 'number' && typeof cost.output === 'number') {
            const { input, output, cache_read, cache_write, tiers } = cost
            models[`${provider}/${id}`] = { input, output, cache_read, cache_write, tiers }
          }
      if (!Object.keys(models).length) return
      this.saved = { at: now, models }
      replacePrivate(this.home, 'prices.json', JSON.stringify(this.saved))
    } catch {
      // Tried again later.
    }
  }
}
