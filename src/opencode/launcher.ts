import { fileURLToPath } from 'node:url'
import type { Launch } from '../sandbox/launcher.js'
import { TOOL_BYTES } from '../workspace/docker-workspace.js'

/** OpenCode loads the plugin from a folder, which holds `server.js` once built. */
const plugin = fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, '')

/**
 * OpenCode keeps this next to its usual database, and T3 counts the usage in every one it finds there. It has
 * to be a separate one. A server resumes unfinished sessions from its database when it starts, so the owner's
 * own OpenCode would run those of Dashes itself, on this machine and without the plugin and policy below.
 */
const DATABASE = 'opencode-dashes.db'

/** The one tool of OpenCode that agents here use. It sends a query to a search service and touches no files. */
export const SEARCH = 'websearch'

/**
 * T3 starts this in place of OpenCode. One server then runs every thread, so what each may do is decided in
 * the plugin. The policy stops OpenCode's own shell and file tools even if T3 gives a thread full access, and
 * even if the plugin does not load. Both hold only for the server started here.
 */
export function planOpenCode(home: string, argv: readonly string[], given: NodeJS.ProcessEnv): Launch {
  const env: NodeJS.ProcessEnv = { ...given, OPENCODE_DB: given.OPENCODE_DB || DATABASE }
  if (argv.length === 1 && argv[0] === '--version') return { args: ['--version'], env }
  const [command, ...flags] = argv
  // A sign-in is kept in the database too, so the owner signs in to this one once. It cannot be copied from
  // theirs: OpenCode swaps the renewal key each time it uses it, so one of the two copies would stop working.
  if (command === 'auth' && ['login', 'logout', 'list'].includes(flags[0]))
    return { args: [...argv, '--standalone'], env }
  if (command !== 'serve' || !flags.every((flag) => /^--(port=\d+|hostname=127\.0\.0\.1)$/.test(flag)))
    throw new Error('Dashes only starts OpenCode for T3')

  const { compaction } = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}')
  const config = {
    ...(compaction && { compaction }),
    plugins: ['-opencode.tool.*', `opencode.tool.${SEARCH}`, '-opencode.skill', { package: plugin, options: { home } }],
    // Dashes limits output itself and says so. OpenCode would cut out the middle and point to a host file.
    tool_output: { max_lines: 1_000_000, max_bytes: 8 * TOOL_BYTES },
    policies: [
      { action: 'tool.use', resource: '*', effect: 'deny' },
      { action: 'tool.use', resource: `${SEARCH}:*`, effect: 'allow' },
      { action: 'plugin.use', resource: '*', effect: 'deny' },
      { action: 'plugin.use', resource: plugin, effect: 'allow' },
    ],
  }
  return { args: [...argv], env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }
}
