import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { gateAddress, startGate, type GateOptions } from '../src/gate.js'
import type { Tokens } from '../src/prices.js'
import { mainTools } from '../src/protocol.js'
import { publishBinding, resetBindings, sessionThread } from '../src/sandbox/bindings.js'
import { sessionCost } from '../src/sandbox/cost.js'

let home: string
const cleanup: Array<() => unknown> = []
beforeEach(() => {
  home = realpathSync(mkdtempSync('/tmp/dashes-test-'))
  resetBindings(home)
})
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

type Seen = { url: string; key?: string; body: string; at: number }
type Answer = (res: ServerResponse, n: number, req: IncomingMessage) => unknown

async function upstream(answer: Answer) {
  const seen: Seen[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push({ url: req.url!, key: req.headers.authorization, body, at: Date.now() })
    await answer(res, seen.length, req)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => (server.closeAllConnections(), server.close()))
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }
}

async function gate(limit: { url: string; perMinute?: number; atOnce?: number }, options: GateOptions = {}) {
  const close = await startGate(home, { uni: limit }, { retryMs: 10, ...options })
  cleanup.push(close)
  const call = (path = '/chat', { main = false, signal }: { main?: boolean; signal?: AbortSignal } = {}) =>
    fetch(gateAddress(home, 'uni', main) + path, { method: 'POST', body: 'hello', signal, headers: { authorization: 'Bearer secret' } })
  return { close, call }
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('passes requests on with their key, only to the address in the settings', async () => {
  const { seen, url } = await upstream((res) => res.writeHead(400, { 'x-from': 'uni' }).end('no such model'))
  const { call, close } = await gate({ url, atOnce: 4 })
  const reply = await call('/chat?x=1')
  expect([reply.status, reply.headers.get('x-from'), await reply.text()]).toEqual([400, 'uni', 'no such model'])
  expect(seen).toMatchObject([{ url: '/v1/chat?x=1', key: 'Bearer secret', body: 'hello' }])

  const { port } = new URL(gateAddress(home, 'uni', true)!)
  for (const path of ['/other/main/chat', '/uni/chat', '/uni/main/../../../admin', '/uni/main/%2e%2e/admin', 'http://example.com/uni']) {
    const status = await new Promise((resolve, reject) =>
      request({ host: '127.0.0.1', port, path }, (res) => resolve(res.resume().statusCode)).on('error', reject).end(),
    )
    expect(status, path).toBe(404)
  }
  expect(seen).toHaveLength(1)
  expect(gateAddress(home, 'other', true)).toBeUndefined()
  expect(readFileSync(join(home, 'gate.json'), 'utf8')).not.toContain('secret')

  // Agents that are still running find it again after a restart.
  await close()
  await startGate(home, { uni: { url } }).then((again) => cleanup.push(again))
  expect(new URL(gateAddress(home, 'uni', true)!).port).toBe(port)
  await startGate(home, {})
  expect(gateAddress(home, 'uni', true)).toBeUndefined()
})

test('tries again when the provider is busy, and passes on the last answer if it stays busy', async () => {
  const answers: Answer[] = [
    (res) => res.writeHead(429).end('slow down'),
    (res) => res.writeHead(503).end(),
    (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('null'),
    (res) => res.writeHead(200).end('nullable is fine'),
  ]
  const { seen, url } = await upstream((res, n) => (answers[n - 1] ?? answers[2])(res, n, null as never))
  const { call } = await gate({ url, atOnce: 1 })
  expect(await (await call()).text()).toBe('nullable is fine')
  expect(seen).toHaveLength(4)
  const last = await call()
  expect(last.status).toBe(429)
  expect(seen).toHaveLength(9)
})

test('waits as long as Retry-After says, with every request to that provider', async () => {
  const { seen, url } = await upstream((res, n) => (n === 1 ? res.writeHead(429, { 'retry-after': '1' }).end() : res.end('ok')))
  const { call } = await gate({ url, atOnce: 5 })
  const first = call()
  await pause(100)
  await Promise.all([first, call()])
  expect(seen).toHaveLength(3)
  for (const { at } of seen.slice(1)) expect(at - seen[0].at).toBeGreaterThanOrEqual(990)
})

test('never sends a request again once its answer has begun', async () => {
  const { seen, url } = await upstream(async (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: 1\n\n')
    await pause(50)
    res.destroy()
  })
  const { call } = await gate({ url, atOnce: 1 })
  const reply = await call()
  await expect(reply.text()).rejects.toThrow()
  expect(seen).toHaveLength(1)
})

test('streams as it comes', async () => {
  let finish = () => {}
  const { url } = await upstream((res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: 1\n\n')
    finish = () => res.end('data: 2\n\n')
  })
  const { call } = await gate({ url, atOnce: 1 })
  const reader = (await call()).body!.getReader()
  expect(Buffer.from((await reader.read()).value!).toString()).toBe('data: 1\n\n')
  finish()
  expect(Buffer.from((await reader.read()).value!).toString()).toBe('data: 2\n\n')
})

test('keeps two places free for the main agent, and a caller that leaves gives its place back', async () => {
  const open: ServerResponse[] = []
  const { seen, url } = await upstream((res) => void open.push(res))
  const { call } = await gate({ url, atOnce: 4 })
  const leaving = new AbortController()
  const replies = [call('/w1', { signal: leaving.signal }), call('/w2'), call('/w3'), call('/w4')].map((reply) => reply.catch(() => undefined))
  await pause(100)
  expect(seen).toHaveLength(2)
  replies.push(call('/m1', { main: true }), call('/m2', { main: true }), call('/m3', { main: true }))
  await pause(100)
  expect(seen.slice(2).map(({ url }) => url).sort()).toEqual(['/v1/m1', '/v1/m2'])
  leaving.abort()
  await pause(100)
  // The main agent is always next.
  expect(seen[4].url).toBe('/v1/m3')
  while (seen.length < 7 || open.length) {
    open.splice(0).forEach((res) => res.end('ok'))
    await pause(20)
  }
  await Promise.all(replies)
})

test('starts no more than its share in any stretch of a minute, retries included', async () => {
  const { seen, url } = await upstream((res, n) => (n === 2 ? res.writeHead(500).end() : res.end('ok')))
  const { call } = await gate({ url, perMinute: 3 }, { minuteMs: 300 })
  await Promise.all(Array.from({ length: 8 }, (_, i) => call('/', { main: i % 2 === 0 })))
  expect(seen).toHaveLength(9)
  // A little less than the 300, because this measures when they arrived.
  for (let i = 3; i < seen.length; i++) expect(seen[i].at - seen[i - 3].at).toBeGreaterThanOrEqual(280)
})

/** Answers like a model that says hello and has used some tokens. */
const hello: Answer = (res) => {
  const chunk = (rest: object) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm1', ...rest })}\n\n`
  const usage = { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 400 } }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }] }))
  res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }))
  res.end('data: [DONE]\n\n')
}
const busyFirst: Answer = (res, n, req) => (n === 1 ? res.writeHead(429).end() : hello(res, n, req))
const list = {
  cost: async (model: string, { input, output, cacheRead }: Tokens) =>
    model === 'uni/m1' ? input * 100 + output * 10 + cacheRead : undefined,
}

/** The address in the agent's own settings. Nothing answers there, so a request that misses the gate fails. */
const neverUsed = 'http://127.0.0.1:9/v1'
const built = existsSync('dist/opencode/server.js') && existsSync('dist/sandbox/pi-gate.js')

test.runIf(built && !!process.env.DASHES_PI_BINARY)(
  'the real Pi goes through the gate in turns and for titles, and its settings stay as they were',
  async () => {
    const { seen, url } = await upstream(busyFirst)
    await gate({ url, atOnce: 4 })
    const folder = join(home, 'main')
    const agent = join(home, 'agent')
    mkdirSync(folder)
    mkdirSync(agent)
    const own = JSON.stringify({ providers: { uni: { baseUrl: neverUsed, api: 'openai-completions', apiKey: 'own-key', models: [{ id: 'm1' }] } } })
    writeFileSync(join(agent, 'models.json'), own)
    const bridge = join(home, 'bridge.mjs')
    writeFileSync(bridge, 'export default () => {}')
    publishBinding(home, folder, { role: 'main', tools: mainTools, toolSocket: '/tmp/m.sock' })
    const { planLaunch } = (await import(join(process.cwd(), 'dist/sandbox/launcher.js'))) as typeof import('../src/sandbox/launcher.js')

    const say = async (args: string[], env: NodeJS.ProcessEnv) => {
      const plan = planLaunch(home, folder, ['--mode', 'rpc', '--model', 'uni/m1', ...args], {
        PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', ...env,
      })
      const child = spawn(process.env.DASHES_PI_BINARY!, plan.args, { cwd: folder, env: plan.env })
      cleanup.push(() => child.kill('SIGKILL'))
      child.stdin.write('{"id":"1","type":"prompt","message":"hi"}\n')
      await until(child, /"type":"agent_end"/)
      child.kill('SIGKILL')
    }
    const since = Date.now()
    await say(['--session-dir', join(home, 'pi-sessions'), '--extension', bridge], {
      T3_MCP_URL: 'http://127.0.0.1:1/mcp', T3_PI_MCP_EXTENSION_PATH: bridge, T3CODE_THREAD_ID: 'thread-1',
    })
    expect(seen).toHaveLength(2)
    expect(seen[1]).toMatchObject({ url: '/v1/chat/completions', key: 'Bearer own-key' })
    expect(await sessionCost(home, folder, since, list)).toEqual({ dollars: 60_900, listPrice: true, unknown: false })
    await say(['--no-session', '--no-tools'], {})
    expect(seen).toHaveLength(3)
    expect(readFileSync(join(agent, 'models.json'), 'utf8')).toBe(own)
  },
  60_000,
)

test.runIf(built && !!process.env.DASHES_OPENCODE_BINARY)(
  'the real OpenCode goes through the gate, and its settings stay as they were',
  async () => {
    const { seen, url } = await upstream(busyFirst)
    await gate({ url, atOnce: 4 })
    const folder = join(home, 'main')
    const settings = join(home, '.config/opencode')
    mkdirSync(folder)
    mkdirSync(settings, { recursive: true })
    const own = JSON.stringify({
      providers: { uni: { name: 'Uni', package: '@ai-sdk/openai-compatible', settings: { baseURL: neverUsed, apiKey: 'own-key' }, models: { m1: { name: 'M1' } } } },
    })
    writeFileSync(join(settings, 'opencode.json'), own)
    publishBinding(home, folder, { role: 'main', tools: mainTools, toolSocket: '/tmp/m.sock' })
    const { planOpenCode } = (await import(join(process.cwd(), 'dist/opencode/launcher.js'))) as typeof import('../src/opencode/launcher.js')
    const plan = planOpenCode(home, ['serve', '--hostname=127.0.0.1', '--port=0'], { PATH: process.env.PATH, HOME: home, OPENCODE_DISABLE_MODELS_FETCH: '1' })
    const child = spawn(process.env.DASHES_OPENCODE_BINARY!, plan.args, { cwd: folder, env: plan.env })
    cleanup.push(() => new Promise((resolve) => (child.once('exit', resolve), child.kill('SIGKILL'))))
    const said = await until(child, /listening on \S+[\s\S]*password \S+/)
    const authorization = 'Basic ' + Buffer.from(`opencode:${/password (\S+)/.exec(said)![1]}`).toString('base64')
    const call = async (path: string, body: unknown) => {
      const init = { method: 'POST', body: JSON.stringify(body), headers: { authorization, 'content-type': 'application/json' } }
      const response = await fetch(/listening on (\S+)/.exec(said)![1] + path, init)
      expect(response.ok, `${path} ${response.status} ${await response.clone().text()}`).toBe(true)
      return response.status === 204 ? undefined : response.json()
    }
    const since = Date.now()
    const { data } = (await call('/api/session', {
      title: 'Test',
      location: { directory: folder },
      model: { providerID: 'uni', id: 'm1' },
      permissions: [{ action: `${sessionThread('thread-1')}_*`, resource: '*', effect: 'allow' }],
    })) as { data: { id: string } }
    await call(`/api/session/${data.id}/prompt`, { text: 'hi' })
    await call(`/api/experimental/session/${data.id}/wait`, {})
    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(seen[1]).toMatchObject({ url: '/v1/chat/completions', key: 'Bearer own-key' })
    expect(JSON.parse(seen[1].body).tools.map((tool: any) => tool.function.name)).toContain('start_task')
    await pause(300)
    expect(await sessionCost(home, folder, since, list)).toMatchObject({ listPrice: true, unknown: false })
    expect((await sessionCost(home, folder, since, list))!.dollars % 60_900).toBe(0)
    expect(readFileSync(join(settings, 'opencode.json'), 'utf8')).toBe(own)
  },
  60_000,
)

function until(child: ChildProcess, pattern: RegExp): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = ''
    const read = (data: Buffer) => {
      output += data
      if (pattern.test(output)) resolve(output)
    }
    child.stdout!.on('data', read)
    child.stderr!.on('data', read)
    child.once('exit', () => reject(new Error(output)))
    setTimeout(() => reject(new Error('Nothing yet: ' + output)), 40_000).unref()
  })
}
