import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { EventEmitter, on } from 'node:events'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { planOpenCode } from '../src/opencode/launcher.js'
import plugin from '../src/opencode/server.js'
import { mainTools, workerTools } from '../src/protocol.js'
import { isThread, publishBinding, resetBindings, sessionThread } from '../src/sandbox/bindings.js'
import { sessionCost } from '../src/sandbox/cost.js'
import { serveTools } from '../src/sandbox/tool-socket.js'

let home: string
const usage = new EventEmitter()
beforeEach(() => {
  home = realpathSync(mkdtempSync('/tmp/dashes-test-'))
  mkdirSync(join(home, 'slot'))
  resetBindings(home)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

test('the launcher only serves T3, blocks every OpenCode tool and loads only our plugin', () => {
  const env = { OPENCODE_CONFIG_CONTENT: '{"compaction":{"background":false},"plugins":["x"],"policies":[]}' }
  const plan = planOpenCode(home, ['serve', '--hostname=127.0.0.1', '--port=4096'], env)
  const config = JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT!)
  expect(config.compaction).toEqual({ background: false })
  const policies = config.policies.filter(({ action }: { action: string }) => action === 'tool.use')
  expect(policies).toEqual([{ action: 'tool.use', resource: '*', effect: 'deny' }, { action: 'tool.use', resource: 'websearch:*', effect: 'allow' }])
  expect(config.plugins.at(-1)).toMatchObject({ options: { home } })
  expect(config.plugins).not.toContain('x')
  for (const argv of [['run', 'hi'], ['serve', '--hostname=0.0.0.0'], ['serve', '--service'], []])
    expect(() => planOpenCode(home, argv, {})).toThrow(/only starts OpenCode for T3/)
})

test('OpenCode gets a database of its own, and the owner can sign in to it', () => {
  const serve = ['serve', '--hostname=127.0.0.1', '--port=4096']
  expect(planOpenCode(home, serve, {}).env.OPENCODE_DB).toBe('opencode-dashes.db')
  expect(planOpenCode(home, serve, { OPENCODE_DB: '/t/test.db' }).env.OPENCODE_DB).toBe('/t/test.db')
  const login = planOpenCode(home, ['auth', 'login'], {})
  expect(login).toMatchObject({ args: ['auth', 'login', '--standalone'], env: { OPENCODE_DB: 'opencode-dashes.db' } })
  // This one prints the keys.
  expect(() => planOpenCode(home, ['auth', 'export'], {})).toThrow(/only starts OpenCode for T3/)
})

test.runIf(!!process.env.DASHES_OPENCODE_BINARY)(
  "the owner's own OpenCode cannot see the sessions of Dashes",
  async () => {
    const binary = process.env.DASHES_OPENCODE_BINARY!
    // Both use one data folder, as they do on a real machine.
    const shared = { PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: join(home, 'data'), OPENCODE_DISABLE_MODELS_FETCH: '1' }
    const server = async (args: string[], env: NodeJS.ProcessEnv) => {
      const child = spawn(binary, args, { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
      const said = await new Promise<string>((resolve, reject) => {
        let output = ''
        const read = (data: Buffer) => {
          output += data
          if (/listening on \S+[\s\S]*password \S+/.test(output)) resolve(output)
        }
        child.stdout.on('data', read)
        child.stderr.on('data', read)
        child.once('exit', () => reject(new Error(output)))
      })
      const url = /listening on (\S+)/.exec(said)![1]
      const authorization = 'Basic ' + Buffer.from(`opencode:${/password (\S+)/.exec(said)![1]}`).toString('base64')
      const call = async (path: string, init: RequestInit = {}) => {
        const response = await fetch(url + path, { ...init, headers: { authorization, 'content-type': 'application/json' } })
        expect(response.ok, `${path} ${response.status}`).toBe(true)
        return response.json()
      }
      return { call, stop: () => child.kill() }
    }
    const args = ['serve', '--hostname=127.0.0.1', '--port=0']
    const plan = planOpenCode(home, args, shared)
    const dashes = await server(plan.args, plan.env)
    try {
      await dashes.call('/api/session', { method: 'POST', body: '{}' })
      expect((await dashes.call('/api/session')).data).toHaveLength(1)
      const owner = await server(args, shared)
      expect((await owner.call('/api/session').finally(owner.stop)).data).toHaveLength(0)
    } finally {
      dashes.stop()
    }
  },
  60_000,
)

const tokens = (input: number, output = 0) => ({ input, output, reasoning: output, cache: { read: input, write: 0 } })

/** Loads the plugin into a stand-in for OpenCode where the listed sessions belong to T3 threads. */
async function load(sessions: Record<string, string>) {
  const tools = new Map<string, any>([['shell', { id: 'shell' }], ['websearch', { id: 'websearch' }]])
  const search: { provider?: string | false } = {}
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const hook = async (name: string, callback: (event: any) => Promise<void>) => void (hooks[name] = callback)
  await plugin.setup({
    options: { home },
    location: { directory: join(home, 'slot') },
    session: {
      get: async ({ sessionID }) => ({
        cost: 1,
        tokens: tokens(1000),
        permissions: [
          { action: '*', effect: 'allow' },
          { action: 't3-code-*', effect: 'deny' },
          ...(sessions[sessionID] ? [{ action: `${sessionThread(sessions[sessionID])}_*`, effect: 'allow' }] : []),
        ],
      }),
      hook,
    },
    event: {
      async *subscribe() {
        for await (const [data] of on(usage, 'data')) yield { data }
      },
    },
    tool: {
      transform: async (edit) =>
        edit({
          list: () => [...tools.values()],
          remove: (id) => void tools.delete(id),
          add: (tool) => void tools.set(tool.name, { id: tool.name, ...tool }),
        }),
      hook,
    },
    websearch: { transform: async (edit) => edit({ default: { get: () => search.provider, set: (id) => (search.provider = id) } }) },
  })
  const context = async (sessionID: string) => {
    const event = { sessionID, model: { providerID: 'opencode-go', id: 'hy4-flash' }, system: [], tools: Object.fromEntries([...tools.keys(), 't3-code-x_task'].map((n) => [n, {}])) }
    await hooks.context(event)
    return Object.keys(event.tools)
  }
  const call = (name: string, sessionID: string, args: unknown = {}) =>
    tools.get(name).execute(args, { sessionID, signal: new AbortController().signal })
  return { tools, hooks, context, call, search }
}

test('a session sees and runs only the tools of the run open in its folder', async () => {
  const toolSocket = join(home, 't.sock')
  const seen: string[] = []
  const close = await serveTools(toolSocket, async (name, _args, thread) => {
    seen.push(thread)
    return name === 'finish' ? 'did finish' : { type: 'image/png', data: 'cGljdHVyZQ==' }
  })
  const worker = { role: 'worker', tools: workerTools, toolSocket, workspaceSocket: '/tmp/w.sock', search: true } as const
  const run = publishBinding(home, join(home, 'slot'), worker)
  const { tools, hooks, context, call, search } = await load({ mine: 'thread-1', other: 'thread-2' })
  expect(search.provider).toBe('random')

  expect(tools.has('shell')).toBe(false)
  // A title session belongs to no thread. It must not take the run from the thread that needs it.
  expect(await context('title')).toEqual([])
  const names = await context('mine')
  expect(names).toContain('finish')
  expect(names).toContain('workspace_shell')
  expect(names).not.toContain('start_task')
  expect(names).not.toContain('t3-code-x_task')
  expect(isThread(run.thread(), 'thread-1')).toBe(true)
  expect(await context('other')).toEqual([])

  expect(await call('finish', 'mine')).toEqual({ content: 'did finish' })
  expect(isThread(seen[0], 'thread-1')).toBe(true)
  await expect(call('finish', 'other')).rejects.toThrow(/Another thread/)
  await expect(call('start_task', 'mine')).rejects.toThrow(/not available/)
  await expect(hooks['execute.before']({ tool: 'shell', sessionID: 'mine' })).rejects.toThrow(/not available/)

  // OpenCode's own search is there only for a run that may use the web.
  expect(tools.has('websearch')).toBe(true)
  expect(names).toContain('websearch')
  await hooks['execute.before']({ tool: 'websearch', sessionID: 'mine' })
  run.remove()
  publishBinding(home, join(home, 'slot'), { ...worker, search: false })
  expect(await context('mine')).not.toContain('websearch')
  await expect(hooks['execute.before']({ tool: 'websearch', sessionID: 'mine' })).rejects.toThrow(/not available/)

  // The same server stays up when the slot is reused, here for a different role.
  run.remove()
  await expect(call('finish', 'mine')).rejects.toThrow(/no run open/)
  publishBinding(home, join(home, 'slot'), { role: 'main', tools: mainTools, toolSocket })
  expect(await context('mine')).not.toContain('workspace_shell')
  expect(await context('mine')).not.toContain('websearch')
  // A picture reaches the model as a picture and not as text.
  const shown = { type: 'file', mime: 'image/png', uri: 'data:image/png;base64,cGljdHVyZQ==' }
  expect(await call('look_at', 'mine', { picture: 1 })).toEqual({ content: [shown] })
  await close()
})

test('a run costs what its own session used, by the list price if OpenCode counts nothing', async () => {
  const slot = join(home, 'slot')
  const sockets = { toolSocket: '/tmp/t.sock', workspaceSocket: '/tmp/w.sock', search: false }
  publishBinding(home, slot, { role: 'worker', tools: workerTools, ...sockets })
  const { context } = await load({ mine: 'thread-1' })
  await context('mine')
  const start = Date.now() - 1000
  const asked: unknown[] = []
  const list = {
    cost: async (...call: unknown[]) => {
      asked.push(call)
      return 0.5
    },
  }
  const cost = (folder = slot, since = start) => sessionCost(home, folder, since, list)
  expect(await cost()).toBeUndefined()
  // The session had used $1 and 1000 tokens before this server started.
  usage.emit('data', { sessionID: 'mine', cost: 1.25, tokens: tokens(1500) })
  usage.emit('data', { sessionID: 'someone-else', cost: 5, tokens: tokens(9) })
  await vi.waitFor(async () => expect(await cost()).toEqual({ dollars: 0.25, listPrice: false, unknown: false }))
  usage.emit('data', { sessionID: 'mine', cost: 1.25, tokens: tokens(1700, 10) })
  await vi.waitFor(async () => expect(await cost()).toEqual({ dollars: 0.75, listPrice: true, unknown: false }))
  expect(asked[0]).toEqual(['opencode-go/hy4-flash', { input: 200, output: 20, cacheRead: 200, cacheWrite: 0 }])
  expect(await cost(join(home, 'other'))).toBeUndefined()
  expect(await cost(slot, Date.now() + 60_000)).toBeUndefined()
})
