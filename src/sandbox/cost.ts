import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { sessionsFolder } from './launcher.js'

/** Where the OpenCode plugin keeps what each session has cost so far. */
export const costsFolder = (home: string) => join(home, 'opencode-costs')

/**
 * What the agent sessions started in `folder` since `since` cost in dollars, by the count of Pi or OpenCode.
 * Undefined if there are none, which for Pi is the case until T3 saves sessions where setup says.
 */
export async function sessionCost(home: string, folder: string, since: number): Promise<number | undefined> {
  const sessions = sessionsFolder(home)
  let total: number | undefined
  for (const name of await readdir(costsFolder(home)).catch(() => [])) {
    const file = join(costsFolder(home), name)
    // A folder holds one run at a time, so a record written during this run is this run's.
    if ((await stat(file)).mtimeMs < since) continue
    const record = JSON.parse(await readFile(file, 'utf8'))
    if (record.folder === folder) total = (total ?? 0) + record.cost
  }
  for (const name of await readdir(sessions).catch(() => [])) {
    const file = join(sessions, name)
    if (!name.endsWith('.jsonl') || (await stat(file)).mtimeMs < since) continue
    for (const line of (await readFile(file, 'utf8')).split('\n')) {
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue // Pi may still be writing the last line.
      }
      if (entry.type === 'session' && (entry.cwd !== folder || Date.parse(entry.timestamp) < since)) break
      const cost = entry.message?.usage?.cost?.total
      if (typeof cost === 'number') total = (total ?? 0) + cost
    }
  }
  return total
}
