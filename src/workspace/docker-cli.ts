import { spawn } from 'node:child_process'

export interface DockerResult {
  code: number
  stdout: Buffer
  stderr: Buffer
}

export interface DockerLimits {
  timeoutMs: number
  outputBytes: number
  signal?: AbortSignal
  input?: Buffer
}

export type DockerRequest = (args: readonly string[], limits: DockerLimits) => Promise<DockerResult>

export type DockerInterruptReason = 'timeout' | 'output' | 'cancelled' | 'error'

export class DockerInterrupted extends Error {
  constructor(
    message: string,
    readonly reason: DockerInterruptReason = 'error',
  ) {
    super(message)
  }
}

export function dockerCli(binary: string, socket: string, config: string): DockerRequest {
  return (args, limits) =>
    new Promise((resolve, reject) => {
      limits.signal?.throwIfAborted()
      const child = spawn(binary, ['--config', config, '--host', 'unix://' + socket, ...args], {
        env: { PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin' },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let size = 0
      let interruption: Error | undefined
      const interrupt = (message: string, reason: DockerInterruptReason) => {
        interruption ??= new DockerInterrupted(message, reason)
        child.kill('SIGKILL')
      }
      const abort = () => interrupt('Workspace operation cancelled', 'cancelled')
      const timer = setTimeout(
        () => interrupt('Docker operation exceeded its time limit', 'timeout'),
        limits.timeoutMs,
      )
      limits.signal?.addEventListener('abort', abort, { once: true })
      const collect = (buffers: Buffer[]) => (chunk: Buffer) => {
        if (interruption) return
        size += chunk.length
        if (size > limits.outputBytes) {
          interrupt('Docker operation exceeded its output limit', 'output')
          return
        }
        buffers.push(chunk)
      }
      child.stdout.on('data', collect(stdout))
      child.stderr.on('data', collect(stderr))
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') interrupt('Could not write Docker input', 'error')
      })
      child.on('error', (error) => {
        interruption ??= error
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        limits.signal?.removeEventListener('abort', abort)
        if (interruption || code === null) {
          reject(interruption ?? new DockerInterrupted('Docker CLI exited without a status'))
        } else {
          resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
        }
      })
      child.stdin.end(limits.input)
    })
}
