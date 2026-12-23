import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import {
  workspaceOperation,
  workspaceResult,
  type WorkspaceOperation,
  type WorkspaceResult,
  type WorkspaceRun,
} from './docker-workspace.js'

const CALL_BYTES = 512 * 1024
/** Room for a picture as base64. */
const REPLY_BYTES = 5 * 1024 * 1024
/** Exceeds the maximum 5-minute command timeout with headroom for transport and cleanup. */
export const SOCKET_TIMEOUT_MS = 330_000
const responseSchema = z.union([
  z.strictObject({ result: workspaceResult }),
  z.strictObject({ error: z.string().max(1024) }),
])

export interface PiWorkspaceBindingOptions {
  timeoutMs?: number
}

export interface PiWorkspaceBinding {
  readonly socketPath: string
  close(): Promise<void>
}

function receive(socket: Socket, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let bytes = 0
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > limit) {
        socket.destroy(new Error('Workspace message exceeds its size limit'))
        return
      }
      chunks.push(chunk)
    })
    socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('Workspace socket closed')))
  })
}

/** Trusted launcher creates a separate capability for each run and passes it only to its Pi process. */
export async function bindPiWorkspace(
  run: WorkspaceRun,
  options?: PiWorkspaceBindingOptions,
): Promise<PiWorkspaceBinding> {
  run.signal.throwIfAborted()
  const timeoutMs = options?.timeoutMs ?? SOCKET_TIMEOUT_MS
  const directory = await mkdtemp('/tmp/dashes-pi-')
  const socketPath = join(directory, 'run.sock')
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket)
    const operation = new AbortController()
    socket.setTimeout(timeoutMs, () => socket.destroy())
    socket.once('close', () => {
      sockets.delete(socket)
      operation.abort()
    })
    void (async () => {
      try {
        const raw = await receive(socket, CALL_BYTES)
        const input = workspaceOperation.parse(JSON.parse(raw))
        const result = await run.execute(input, operation.signal)
        socket.end(JSON.stringify({ result }))
      } catch (error) {
        if (!socket.destroyed) {
          const message = error instanceof Error ? error.message.slice(0, 1024) : 'Workspace operation failed'
          socket.end(JSON.stringify({ error: message }))
        }
      }
    })()
  })
  server.maxConnections = 8
  let closing: Promise<void> | undefined
  const close = () => {
    closing ??= (async () => {
      run.signal.removeEventListener('abort', revoke)
      for (const socket of sockets) socket.destroy()
      try {
        if (server.listening)
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()))
          })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })()
    return closing
  }
  const revoke = () => {
    void close().catch(() => undefined)
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    run.signal.addEventListener('abort', revoke, { once: true })
    run.signal.throwIfAborted()
    return { socketPath, close }
  } catch (error) {
    await close()
    throw error
  }
}

export async function callPiWorkspace(
  socketPath: string,
  operation: WorkspaceOperation,
  signal?: AbortSignal,
  options?: PiWorkspaceBindingOptions,
): Promise<WorkspaceResult> {
  signal?.throwIfAborted()
  const timeoutMs = options?.timeoutMs ?? SOCKET_TIMEOUT_MS
  const validated = workspaceOperation.parse(operation)
  const socket = createConnection({ path: socketPath })
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error('Workspace connection timed out')))
  const abort = () => socket.destroy(new Error('Workspace tool cancelled'))
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const reply = receive(socket, REPLY_BYTES)
    socket.end(JSON.stringify(validated))
    const response = responseSchema.parse(JSON.parse(await reply))
    if ('error' in response) throw new Error(response.error)
    return response.result
  } finally {
    signal?.removeEventListener('abort', abort)
    socket.destroy()
  }
}
