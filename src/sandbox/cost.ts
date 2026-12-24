import { appendFileSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { used, type Prices, type Tokens } from '../prices.js'
import { sessionsFolder } from './launcher.js'

/** Where the OpenCode plugin keeps what each session has used, one line per request. */
export const costsFolder = (home: string) => join(home, 'opencode-costs')

interface Usage {
  at: number
  folder: string
  /** Like "opencode-go/hy4-flash". */
  model?: string
  tokens: Tokens
  /** By the agent's own count, which is 0 on a subscription. */
  cost: number
}

export interface Cost {
  dollars: number
  /** Some of it was worked out from list prices, because the agent itself counted $0. */
  listPrice: boolean
  /** Tokens were used whose price nobody knows. */
  unknown: boolean
}

export function recordUsage(home: string, session: string, usage: Usage) {
  appendFileSync(join(costsFolder(home), `${session}.jsonl`), JSON.stringify(usage) + '\n', { mode: 0o600 })
}

/**
 * What the agents in `folder` have cost since `since`. Undefined if they left no record, which for Pi is the case
 * until T3 saves sessions where setup says.
 */
export async function sessionCost(
  home: string,
  folder: string,
  since: number,
  prices: Pick<Prices, 'cost'>,
): Promise<Cost | undefined> {
  const all = [
    ...(await records(costsFolder(home), since, (lines) => lines as unknown as Usage[])),
    ...(await records(sessionsFolder(home), since, fromPi)),
  ].filter((usage) => usage.folder === folder && usage.at >= since)
  if (!all.length) return undefined
  const total: Cost = { dollars: 0, listPrice: false, unknown: false }
  for (const { model, tokens, cost } of all) {
    const listed = cost > 0 || !used(tokens) ? undefined : model && (await prices.cost(model, tokens))
    if (listed) total.listPrice = true
    if (!cost && listed === undefined && used(tokens)) total.unknown = true
    total.dollars += cost || listed || 0
  }
  return total
}

type Line = Record<string, any>

async function records(folder: string, since: number, read: (lines: Line[]) => Usage[]): Promise<Usage[]> {
  const found: Usage[] = []
  for (const name of await readdir(folder).catch(() => [])) {
    const file = join(folder, name)
    // On Linux the time of a file can be a few milliseconds behind the clock.
    if (!name.endsWith('.jsonl') || (await stat(file)).mtimeMs < since - 1000) continue
    const lines: Line[] = []
    for (const line of (await readFile(file, 'utf8')).split('\n')) {
      try {
        lines.push(JSON.parse(line))
      } catch {
        // The agent may still be writing the last line.
      }
    }
    found.push(...read(lines))
  }
  return found
}

function fromPi(lines: Line[]): Usage[] {
  const folder: string = lines.find(({ type }) => type === 'session')?.cwd
  let model: string | undefined
  return lines.flatMap((line) => {
    // Pi writes the usage of cache warming and the like on lines of their own.
    const from = line.message ?? line
    if (from.provider && (from.model ?? from.modelId)) model = `${from.provider}/${from.model ?? from.modelId}`
    if (!from.usage) return []
    const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost } = from.usage
    const tokens = { input, output, cacheRead, cacheWrite }
    return [{ at: Date.parse(line.timestamp), folder, model, tokens, cost: cost?.total ?? 0 }]
  })
}
