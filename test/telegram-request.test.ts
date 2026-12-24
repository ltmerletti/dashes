import { createServer as createHttp, type IncomingMessage } from 'node:http'
import { createServer as createTcp, type AddressInfo, type Server } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { TelegramChannel } from '../src/telegram/index.js'
import { connectFetch } from '../src/telegram/request.js'

const open: Server[] = []
afterEach(() => {
  for (const server of open.splice(0)) server.close()
})
async function listen(server: Server) {
  open.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}
const read = async (request: IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('latin1')
}
const channel = (apiBaseUrl: string) => new TelegramChannel({ token: '1:x', userId: '5', chatId: '5', apiBaseUrl })

it('sends json and forms, and gives back the answer', async () => {
  const seen: Array<[string | undefined, string]> = []
  const port = await listen(
    createHttp(async (request, response) => {
      seen.push([request.headers['content-type'], await read(request)])
      response.writeHead(429, { 'retry-after': '3' }).end('{"ok":false}')
    }),
  )
  const url = `http://127.0.0.1:${port}/x`
  const headers = { 'content-type': 'application/json' }
  const answer = await connectFetch(url, { method: 'POST', headers, body: '{"a":1}' })
  expect([answer.status, answer.ok, answer.headers.get('retry-after'), await answer.text()]).toEqual([429, false, '3', '{"ok":false}'])
  const form = new FormData()
  form.set('photo', new Blob(['bytes'], { type: 'image/png' }), 'photo.png')
  await connectFetch(url, { method: 'POST', body: form })
  expect(seen[0]).toEqual(['application/json', '{"a":1}'])
  expect(seen[1]![0]).toMatch(/^multipart\/form-data; boundary=/)
  expect(seen[1]![1]).toContain('filename="photo.png"')
})

it('tries again when the connection drops while it is being set up, and a text then counts as unsent', async () => {
  let connections = 0
  const port = await listen(
    createTcp((socket) => {
      connections++
      socket.on('error', () => undefined)
      socket.once('data', () => socket.resetAndDestroy())
    }),
  )
  const sent = channel(`https://127.0.0.1:${port}`).send('Hello', AbortSignal.timeout(5000))
  await expect(sent).rejects.toMatchObject({ outcome: 'unsent' })
  expect(connections).toBe(4)
})

it('does not send a text twice when the connection drops after it went out', async () => {
  let requests = 0
  const port = await listen(
    createHttp(async (request) => {
      requests++
      await read(request)
      request.socket.destroy()
    }),
  )
  const sent = channel(`http://127.0.0.1:${port}`).send('Hello', AbortSignal.timeout(5000))
  await expect(sent).rejects.toMatchObject({ outcome: 'uncertain' })
  expect(requests).toBe(1)
})
