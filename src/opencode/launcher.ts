import { fileURLToPath } from 'node:url'
import type { Launch } from '../sandbox/launcher.js'
import { TOOL_BYTES } from '../workspace/docker-workspace.js'

/** OpenCode loads the plugin from a folder, which holds `server.js` once built. */
const plugin = fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, '')

/**
 * T3 starts this in place of OpenCode. One server then runs every thread, so what each may do is decided in
 * the plugin. The policy is what makes that safe: it stops OpenCode's own shell and file tools even if T3
 * gives a thread full access, and even if the plugin does not load.
 */
export function planOpenCode(home: string, argv: readonly string[], env: NodeJS.ProcessEnv): Launch {
  if (argv.length === 1 && argv[0] === '--version') return { args: ['--version'], env }
  const [command, ...flags] = argv
  if (command !== 'serve' || !flags.every((flag) => /^--(port=\d+|hostname=127\.0\.0\.1)$/.test(flag)))
    throw new Error('Dashes only starts OpenCode for T3')

  const { compaction } = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}')
  const config = {
    ...(compaction && { compaction }),
    plugins: ['-opencode.tool.*', '-opencode.skill', { package: plugin, options: { home } }],
    // Dashes limits output itself and says so. OpenCode would cut out the middle and point to a host file.
    tool_output: { max_lines: 1_000_000, max_bytes: 8 * TOOL_BYTES },
    policies: [
      { action: 'tool.use', resource: '*', effect: 'deny' },
      { action: 'plugin.use', resource: '*', effect: 'deny' },
      { action: 'plugin.use', resource: plugin, effect: 'allow' },
    ],
  }
  return { args: [...argv], env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }
}
