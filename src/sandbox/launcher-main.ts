import { planLaunch } from './launcher.js'

const [home, pi, ...argv] = process.argv.slice(2)
try {
  const { args, env } = planLaunch(home, process.cwd(), argv, process.env)
  // Replacing this process keeps T3's pipes and signals attached directly to Pi.
  process.execve!(pi, [pi, ...args], env)
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Dashes could not start Pi'}\n`)
  process.exitCode = 1
}
