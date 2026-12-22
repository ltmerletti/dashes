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
  expect(config.policies).toContainEqual({ action: 'tool.use', resource: '*', effect: 'deny' })
  expect(config.plugins.at(-1)).toMatchObject({ options: { home } })
  expect(config.plugins).not.toContain('x')
  for (const argv of [['run', 'hi'], ['serve', '--hostname=0.0.0.0'], ['serve', '--service'], []])
    expect(() => planOpenCode(home, argv, {})).toThrow(/only starts OpenCode for T3/)
})

/** Loads the plugin into a stand-in for OpenCode where the listed sessions belong to T3 threads. */
async function load(sessions: Record<string, string>) {
  const tools = new Map<string, any>([['shell', { id: 'shell' }]])
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const hook = async (name: string, callback: (event: any) => Promise<void>) => void (hooks[name] = callback)
  await plugin.setup({
    options: { home },
    location: { directory: join(home, 'slot') },
    session: {
      get: async ({ sessionID }) => ({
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
  })
  const context = async (sessionID: string) => {
    const event = { sessionID, system: [], tools: Object.fromEntries([...tools.keys(), 't3-code-x_task'].map((n) => [n, {}])) }
    await hooks.context(event)
    return Object.keys(event.tools)
  }
  const call = (name: string, sessionID: string, args: unknown = {}) =>
    tools.get(name).execute(args, { sessionID, signal: new AbortController().signal })
  return { tools, hooks, context, call }
}

test('a session sees and runs only the tools of the run open in its folder', async () => {
  const toolSocket = join(home, 't.sock')
  const seen: string[] = []
  const close = await serveTools(toolSocket, async (name, _args, thread) => (seen.push(thread), `did ${name}`))
  const worker = { role: 'worker', tools: workerTools, toolSocket, workspaceSocket: '/tmp/w.sock' } as const
  const run = publishBinding(home, join(home, 'slot'), worker)
  const { tools, hooks, context, call } = await load({ mine: 'thread-1', other: 'thread-2' })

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

  // The same server stays up when the slot is reused, here for a different role.
  run.remove()
  await expect(call('finish', 'mine')).rejects.toThrow(/no run open/)
  publishBinding(home, join(home, 'slot'), { role: 'main', tools: mainTools, toolSocket })
  expect(await context('mine')).not.toContain('workspace_shell')
  await close()
})

test('a run costs what OpenCode says its session cost, and other sessions do not count', async () => {
  const slot = join(home, 'slot')
  const sockets = { toolSocket: '/tmp/t.sock', workspaceSocket: '/tmp/w.sock' }
  publishBinding(home, slot, { role: 'worker', tools: workerTools, ...sockets })
  const { context } = await load({ mine: 'thread-1' })
  await context('mine')
  const start = Date.now() - 1000
  expect(await sessionCost(home, slot, start)).toBeUndefined()
  usage.emit('data', { sessionID: 'mine', cost: 0.01 })
  usage.emit('data', { sessionID: 'someone-else', cost: 5 })
  usage.emit('data', { sessionID: 'mine', cost: 0.03 })
  await vi.waitFor(async () => expect(await sessionCost(home, slot, start)).toBe(0.03))
  expect(await sessionCost(home, join(home, 'other'), start)).toBeUndefined()
  expect(await sessionCost(home, slot, Date.now() + 60_000)).toBeUndefined()
})
