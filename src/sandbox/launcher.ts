import { chmodSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Settings } from '../config.js'
import { workspaceTools } from '../workspace/pi-extension.js'
import { gateAddresses } from '../gate.js'
import { claimBinding } from './bindings.js'

/**
 * T3 starts this in place of Pi, through a provider entry whose binary path is the script written by
 * `installLauncher`. It decides what the process may do from the folder T3 opened, then becomes Pi.
 * It refuses anything it does not recognise.
 */
export interface Launch {
  args: string[]
  env: NodeJS.ProcessEnv
}

const LOCKED = [
  '--no-approve',
  '--no-extensions',
  '--no-mcp',
  '--no-skills',
  '--no-prompt-templates',
  '--no-themes',
  '--no-context-files',
]
const FLAGS = new Set(['--no-session', '--offline', '--no-extensions', '--no-tools', '--no-approve'])
const VALUES = new Set(['--mode', '--session', '--session-dir', '--fork', '--model', '--provider', '--thinking'])

export const extensionPath = fileURLToPath(new URL('./pi-profile.js', import.meta.url))
export const gateExtensionPath = fileURLToPath(new URL('./pi-gate.js', import.meta.url))

export function planLaunch(home: string, cwd: string, argv: readonly string[], env: NodeJS.ProcessEnv): Launch {
  if (argv.length === 1 && argv[0] === '--version') return { args: ['--version'], env }
  // T3 asks this to explain a missing sign-in. It prints no credentials.
  if (argv[0] === 'auth' && argv[1] === 'check' && argv.includes('--no-refresh')) return { args: [...argv], env }

  const passed: string[] = []
  const extensions: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (FLAGS.has(arg)) passed.push(arg)
    else if ((VALUES.has(arg) || arg === '--extension') && argv[i + 1] !== undefined) {
      const value = argv[++i]
      if (arg === '--mode' && value !== 'rpc') throw new Error('Dashes only starts Pi for T3')
      if (arg === '--extension') extensions.push(value)
      else passed.push(arg, value)
    } else throw new Error(`Dashes does not pass ${arg.split('=')[0]} to Pi`)
  }
  if (!passed.includes('--mode')) throw new Error('Dashes only starts Pi for T3')

  // Pi starts through `env node`. Use the Node that Dashes was set up with, not whichever T3 finds.
  const clean: NodeJS.ProcessEnv = { ...env, PATH: [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter) }
  delete clean.DASHES_PI_WORKSPACE_SOCKET
  delete clean.DASHES_PI_PROFILE
  // Dashes supplies its own tools, so no Pi process it starts ever needs T3's address or credential.
  delete clean.T3_MCP_URL
  delete clean.T3_MCP_BEARER_TOKEN
  delete clean.DASHES_PI_GATE
  const locked = [...passed.filter((arg) => !LOCKED.includes(arg)), ...LOCKED]
  const throughGate = (main: boolean) => {
    const addresses = gateAddresses(home, main)
    if (!addresses.length) return
    clean.DASHES_PI_GATE = JSON.stringify(addresses)
    locked.push('--extension', gateExtensionPath)
  }

  // Without a T3 session this is model discovery or title writing, which needs no tools at all.
  if (!env.T3_MCP_URL) {
    throughGate(false)
    return { args: ['--no-tools', ...locked.filter((arg) => arg !== '--no-tools')], env: clean }
  }

  const bridge = env.T3_PI_MCP_EXTENSION_PATH
  if (!bridge || extensions.length !== 1 || resolve(extensions[0]) !== resolve(bridge))
    throw new Error('Dashes expected only the T3 extension')
  if (!env.T3CODE_THREAD_ID) throw new Error('T3 did not say which thread this is')

  const bound = claimBinding(home, cwd, env.T3CODE_THREAD_ID)
  throughGate(bound.role === 'main')
  clean.DASHES_PI_PROFILE = JSON.stringify(bound)
  if (bound.role === 'worker') clean.DASHES_PI_WORKSPACE_SOCKET = bound.workspaceSocket
  const tools = [...bound.tools.map(({ name }) => name), ...(bound.role === 'worker' ? workspaceTools : [])]
  return {
    // T3's extension stays because T3 sends it commands. Pi keeps every MCP tool unless the allowlist
    // has an mcp__ entry, hence one that matches nothing. Ours loads last so it can drop T3's prompt.
    args: [
      ...locked,
      '--no-builtin-tools',
      '--extension',
      bridge,
      '--extension',
      extensionPath,
      '--tools',
      [...tools, 'mcp__none'].join(','),
    ],
    env: clean,
  }
}

/** Kept apart from the owner's own Pi sessions, so that T3 can show what Dashes alone uses. */
export const sessionsFolder = (home: string) => join(home, 'pi-sessions')

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** Writes the script to use as the binary path of a dedicated provider entry in T3. */
export function installLauncher(home: string, agent: Settings['agent'], binary: string): string {
  if (!isAbsolute(binary)) throw new Error('Use the full path to the program')
  const script = join(home, `dashes-${agent}`)
  const entry = join(dirname(fileURLToPath(import.meta.url)), 'launcher-main.js')
  writeFileSync(
    script,
    `#!/bin/sh\nexec ${[process.execPath, entry, home, agent, binary].map(quote).join(' ')} "$@"\n`,
    { mode: 0o700 },
  )
  chmodSync(script, 0o700)
  return script
}
