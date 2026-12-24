import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { createInterface } from 'node:readline'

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
  /** A file to send as the input, for one too big to hold in memory. */
  inputFile?: string
  /** Takes the output instead of `stdout`, as it arrives. The caller closes it. */
  outputFile?: FileHandle
  /** Keeps the input open, and writes the answer to each line of output there. */
  answer?: (line: string) => Promise<string>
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
      const fits = (chunk: Buffer) => {
        if (interruption) return false
        size += chunk.length
        if (size > limits.outputBytes) interrupt('Docker operation exceeded its output limit', 'output')
        return !interruption
      }
      const collect = (buffers: Buffer[]) => (chunk: Buffer) => {
        if (fits(chunk)) buffers.push(chunk)
      }
      // Reads no faster than the disk takes it.
      const save = async (file: FileHandle) => {
        for await (const chunk of child.stdout) if (fits(chunk)) await file.writeFile(chunk)
      }
      const { answer } = limits
      const reply = (line: string) =>
        answer!(line).then(
          (text) => child.stdin.write(text + '\n'),
          () => interrupt('Could not answer Docker output', 'error'),
        )
      let saved: Promise<void> | undefined
      if (limits.outputFile)
        saved = save(limits.outputFile).catch(() => interrupt('Could not save Docker output', 'error'))
      else if (answer) createInterface({ input: child.stdout }).on('line', reply)
      else child.stdout.on('data', collect(stdout))
      child.stderr.on('data', collect(stderr))
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') interrupt('Could not write Docker input', 'error')
      })
      child.on('error', (error) => {
        interruption ??= error
      })
      child.on('close', async (code) => {
        await saved
        clearTimeout(timer)
        limits.signal?.removeEventListener('abort', abort)
        if (interruption || code === null) {
          reject(interruption ?? new DockerInterrupted('Docker CLI exited without a status'))
        } else {
          resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
        }
      })
      if (limits.inputFile) {
        const source = createReadStream(limits.inputFile)
        source.on('error', () => interrupt('Could not read Docker input', 'error'))
        child.stdin.on('close', () => source.destroy())
        source.pipe(child.stdin)
      } else if (!answer) child.stdin.end(limits.input)
    })
}
