import { request as http } from 'node:http'
import { request as https } from 'node:https'

/** The connection was never set up, so the server cannot have seen the request. */
export const NOT_CONNECTED = 'NOT_CONNECTED'
const ATTEMPTS = 4

/**
 * Like fetch, but it knows whether a request can have reached the server. Some networks drop the connection
 * to Telegram while it is being set up, and fetch reports that the same way as a drop halfway through.
 */
export const connectFetch: typeof globalThis.fetch = async (url, init = {}) => {
  // Response turns a form into bytes with the right content type.
  const body = new Response(init.body)
  const headers = new Headers(init.headers)
  const type = body.headers.get('content-type')
  if (type && !headers.has('content-type')) headers.set('content-type', type)
  const bytes = Buffer.from(await body.arrayBuffer())
  if (bytes.length) headers.set('content-length', String(bytes.length))
  for (let attempt = 1; ; attempt++) {
    try {
      return await once(new URL(String(url)), init.method ?? 'GET', headers, bytes, init.signal ?? undefined)
    } catch (error) {
      if ((error as { code?: string }).code !== NOT_CONNECTED || attempt === ATTEMPTS || init.signal?.aborted) throw error
    }
  }
}

function once(url: URL, method: string, headers: Headers, body: Buffer, signal?: AbortSignal) {
  return new Promise<Response>((resolve, reject) => {
    const secure = url.protocol === 'https:'
    let connected = false
    const fail = (cause: Error) =>
      reject(connected ? cause : Object.assign(new Error('Could not connect', { cause }), { code: NOT_CONNECTED }))
    // A connection of its own for every request, because a reused one can close just as something is sent on it.
    const request = (secure ? https : http)(url, { method, headers: Object.fromEntries(headers), agent: false, signal })
    request.on('socket', (socket) => socket.once(secure ? 'secureConnect' : 'connect', () => (connected = true)))
    request.on('error', fail)
    request.on('response', (message) => {
      const status = message.statusCode ?? 0
      if (status >= 300 && status < 400) {
        message.resume()
        return reject(new Error('Unexpected redirect'))
      }
      const chunks: Buffer[] = []
      message.on('data', (chunk: Buffer) => chunks.push(chunk))
      message.on('error', fail)
      message.on('end', () => {
        const received = new Headers()
        for (const [name, value] of Object.entries(message.headers)) if (typeof value === 'string') received.set(name, value)
        resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status, headers: received }))
      })
    })
    request.end(body)
  })
}
