import { rmSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { z } from 'zod'
import type { Picture } from '../picture.js'

const CALL_BYTES = 256 * 1024
/** Room for a picture as base64. */
const REPLY_BYTES = 5 * 1024 * 1024
const TIMEOUT_MS = 30_000
const request = z.strictObject({ thread: z.string().max(400), name: z.string().max(64), args: z.unknown() })
const picture = z.strictObject({ type: z.string(), data: z.string() })
const response = z.union([
  z.strictObject({ ok: z.union([z.string(), picture]) }),
  z.strictObject({ error: z.string() }),
])

/** `thread` is the T3 thread whose Pi process made the call. */
export type SocketHandler = (name: string, args: unknown, thread: string) => Promise<string | Picture>

function readAll(socket: Socket, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > limit) socket.destroy(new Error('Tool call is too large'))
      else chunks.push(chunk)
    })
    socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('Dashes closed the connection')))
  })
}

/** Serves one role's tools on a socket in a private folder. Each connection carries one call. */
export async function serveTools(path: string, handler: SocketHandler): Promise<() => Promise<void>> {
  if (Buffer.byteLength(path) > 100) throw new Error('The Dashes state folder path is too long for a socket')
  rmSync(path, { force: true })
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket)
    socket.setTimeout(TIMEOUT_MS, () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    void (async () => {
      let reply: z.infer<typeof response>
      try {
        const { thread, name, args } = request.parse(JSON.parse(await readAll(socket, CALL_BYTES)))
        // Waiting for helpers can take most of an hour.
        socket.setTimeout(0)
        reply = { ok: await handler(name, args, thread) }
      } catch (error) {
        reply = { error: error instanceof Error ? error.message.slice(0, 2000) : 'Dashes refused that call' }
      }
      if (!socket.destroyed) socket.end(JSON.stringify(reply))
    })()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })
  return () => {
    for (const socket of sockets) socket.destroy()
    return new Promise((resolve) => server.close(() => resolve()))
  }
}

export async function callTool(
  path: string,
  thread: string,
  name: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<string | Picture> {
  signal?.throwIfAborted()
  const socket = createConnection({ path })
  const abort = () => socket.destroy(new Error('Cancelled'))
  signal?.addEventListener('abort', abort, { once: true })
  socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error('Dashes did not answer in time')))
  try {
    const reply = readAll(socket, REPLY_BYTES)
    // Once Dashes has the call, the socket closing is the only sign of trouble worth acting on.
    socket.end(JSON.stringify({ thread, name, args }), () => socket.setTimeout(0))
    const parsed = response.parse(JSON.parse(await reply))
    if ('error' in parsed) throw new Error(parsed.error)
    return parsed.ok
  } finally {
    signal?.removeEventListener('abort', abort)
    socket.destroy()
  }
}
