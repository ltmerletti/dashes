import { spawn } from 'node:child_process'

export interface CommandResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}
export interface CommandOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}
export type CommandRunner = (file: string, args: string[], options?: CommandOptions) => Promise<CommandResult>

const defaultRunner: CommandRunner = (file, args, options = {}) =>
  new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            child.kill('SIGKILL')
          }, options.timeoutMs)
    let finished = false
    const finish = (status: number | null, error?: Error) => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      resolve(error ? { status, stdout, stderr, error } : { status, stdout, stderr })
    }
    child.once('error', (error) => finish(null, error))
    child.once('close', (status) => finish(status))
  })

let runner: CommandRunner = defaultRunner

/** Tests replace this, so no test starts a real command. */
export function setCommandRunner(next?: CommandRunner) {
  runner = next ?? defaultRunner
}

/** The one place commands start. Arguments are passed as a list, never through a shell. */
export function runCommand(file: string, args: string[], options?: CommandOptions) {
  return runner(file, args, options)
}
