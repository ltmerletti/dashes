import { planOpenCode } from '../opencode/launcher.js'
import { planLaunch } from './launcher.js'

const [home, agent, binary, ...argv] = process.argv.slice(2)
try {
  const { args, env } =
    agent === 'opencode'
      ? planOpenCode(home, argv, process.env)
      : planLaunch(home, process.cwd(), argv, process.env)
  // Replacing this process keeps T3's pipes and signals attached directly to it.
  process.execve!(binary, [binary, ...args], env)
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Dashes could not start the agent'}\n`)
  process.exitCode = 1
}
