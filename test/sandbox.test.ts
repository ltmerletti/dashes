import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { ToolSpec, TurnInput } from '../src/contracts.js'
import { type Binding, claimBinding, publishBinding, resetBindings } from '../src/sandbox/bindings.js'
import { sessionCost } from '../src/sandbox/cost.js'
import { extensionPath, installLauncher, planLaunch, sessionsFolder } from '../src/sandbox/launcher.js'
import { SandboxRuntime, type AgentStarter, type SandboxOptions } from '../src/sandbox/runtime.js'
import { callTool, serveTools } from '../src/sandbox/tool-socket.js'
import { T3Detach } from '../src/t3/index.js'
import { callPiWorkspace } from '../src/workspace/pi-binding.js'
import type { WorkspaceRun } from '../src/workspace/docker-workspace.js'

const spec = (name: string): ToolSpec => ({
  name,
  description: name,
  parameters: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
})
let home: string
let main: string
let slotA: string
let slotB: string
let slotH: string

beforeEach(() => {
  // Unix socket paths are short, so avoid the long macOS temporary folder.
  home = realpathSync(mkdtempSync('/tmp/dashes-test-'))
  ;[main, slotA, slotB, slotH] = ['main', 'a', 'b', 'h'].map((name) => {
    mkdirSync(join(home, name))
    return join(home, name)
  })
  resetBindings(home)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const worker = (workspaceSocket = '/tmp/w.sock'): Binding => ({
  role: 'worker',
  tools: [spec('finish')],
  toolSocket: '/tmp/t.sock',
  workspaceSocket,
  search: true,
})
const t3Env = {
  PATH: '/bin',
  T3_MCP_URL: 'http://127.0.0.1:1/mcp',
  T3_MCP_BEARER_TOKEN: 'secret-token',
  T3_PI_MCP_EXTENSION_PATH: '/t3/ext.ts',
  T3CODE_THREAD_ID: 'thread-1',
}
const turnArgs = ['--mode', 'rpc', '--session', '/s.jsonl', '--extension', '/t3/ext.ts']

test('a worker gets only its own tools and never sees the T3 credential', () => {
  publishBinding(home, slotA, worker('/tmp/slot-a.sock'))
  const { args, env } = planLaunch(home, slotA, turnArgs, t3Env)
  expect(args[args.indexOf('--tools') + 1].split(',')).toEqual([
    'finish',
    'workspace_shell',
    'workspace_read',
    'workspace_write',
    'workspace_look',
    'workspace_list',
    'mcp__none',
  ])
  expect(args).toEqual(expect.arrayContaining(['--no-builtin-tools', '--no-extensions', '--no-mcp', '--no-approve']))
  expect(args.lastIndexOf(extensionPath)).toBeGreaterThan(args.indexOf('/t3/ext.ts'))
  expect(env.DASHES_PI_WORKSPACE_SOCKET).toBe('/tmp/slot-a.sock')
  expect(JSON.stringify([args, env])).not.toContain('secret-token')
  expect(env).not.toHaveProperty('T3_MCP_URL')
})

test('the main agent gets no shell or files', () => {
  publishBinding(home, main, { role: 'main', tools: [spec('start_task')], toolSocket: '/tmp/m.sock' })
  const { args, env } = planLaunch(home, main, turnArgs, {
    ...t3Env,
    DASHES_PI_WORKSPACE_SOCKET: '/tmp/inherited.sock',
  })
  expect(args[args.indexOf('--tools') + 1]).toBe('start_task,mcp__none')
  expect(env).not.toHaveProperty('DASHES_PI_WORKSPACE_SOCKET')
})

test('model discovery and title writing get no tools, in any folder', () => {
  const { T3_MCP_URL: _url, ...env } = t3Env
  const plan = planLaunch(home, home, ['--mode', 'rpc', '--no-session', '--offline', '--no-tools'], env)
  expect(plan.args).toContain('--no-tools')
  expect(plan.args).not.toContain('--tools')
  expect(plan.env).not.toHaveProperty('T3_MCP_BEARER_TOKEN')
})

test.each([
  ['an unbound folder', () => ({ folder: slotB }), /no run open/],
  ['an extra extension', () => ({ args: [...turnArgs, '--extension', '/evil.ts'] }), /only the T3 extension/],
  ['a different extension', () => ({ args: ['--mode', 'rpc', '--extension', '/evil.ts'] }), /only the T3 extension/],
  ['a tool override', () => ({ args: [...turnArgs, '--tools', 'bash'] }), /does not pass --tools/],
  ['project trust', () => ({ args: [...turnArgs, '--approve'] }), /does not pass --approve/],
  ['an interactive start', () => ({ args: ['--session', 'x'] }), /only starts Pi for T3/],
  ['an update', () => ({ args: ['update', '--self'] }), /does not pass update/],
  ['a missing thread', () => ({ env: { ...t3Env, T3CODE_THREAD_ID: undefined } }), /which thread/],
])('refuses %s', (_name, change, message) => {
  publishBinding(home, slotA, worker())
  const { folder = slotA, args = turnArgs, env = t3Env } = change() as {
    folder?: string
    args?: string[]
    env?: NodeJS.ProcessEnv
  }
  expect(() => planLaunch(home, folder, args, env)).toThrow(message)
})

test('only the first thread can use a reused slot', () => {
  const first = publishBinding(home, slotA, worker('/tmp/1.sock'))
  claimBinding(home, slotA, 'old')
  expect(claimBinding(home, slotA, 'old')).toMatchObject({ workspaceSocket: '/tmp/1.sock' })
  expect(() => claimBinding(home, slotA, 'new')).toThrow(/Another thread/)
  expect(first.thread()).toBe('old')
  first.remove()

  publishBinding(home, slotA, worker('/tmp/2.sock'))
  claimBinding(home, slotA, 'new')
  expect(() => claimBinding(home, slotA, 'old')).toThrow(/Another thread/)
})

test('tool calls return receipts and readable refusals', async () => {
  const path = join(home, 't.sock')
  const close = await serveTools(path, async (name, args) => {
    if (name !== 'start_task') throw new Error('No such tool')
    return `Started ${(args as { note: string }).note}`
  })
  expect(await callTool(path, 'thread-1', 'start_task', { note: 'x' })).toBe('Started x')
  await expect(callTool(path, 'thread-1', 'other', {})).rejects.toThrow('No such tool')
  await expect(callTool(path, 'thread-1', 'start_task', 'a'.repeat(300_000))).rejects.toThrow()
  await close()
  await expect(callTool(path, 'thread-1', 'start_task', {})).rejects.toThrow()
})

function harness(inner: AgentStarter['run'], files: Record<string, string> = {}) {
  const runs: Array<{
    job: string
    image: string
    checkpoint: ReturnType<typeof vi.fn>
    cancel: ReturnType<typeof vi.fn>
    answer?: (line: string) => Promise<string>
  }> = []
  const sandbox = (image: string): SandboxOptions['workspace'] => ({
    forget: async () => {},
    async open(job) {
      const aborter = new AbortController()
      const checkpoint = vi.fn(async () => aborter.abort())
      const cancel = vi.fn(async () => aborter.abort())
      const opened: (typeof runs)[number] = { job, image, checkpoint, cancel }
      runs.push(opened)
      return {
        signal: aborter.signal,
        checkpoint,
        cancel,
        serveLogins: (answer) => (opened.answer = answer),
        execute: async (op) => {
          if (op.op === 'put') files[op.path] = op.content
          if (op.op === 'look' || op.op === 'take') {
            const data = files[op.path.replace('/workspace/', '')]
            return data !== undefined ? { exitCode: 0, stdout: data, stderr: '' } : { exitCode: 1, stdout: '', stderr: 'no such file' }
          }
          return { exitCode: op.op === 'shell' && op.command === 'false' ? 1 : 0, stdout: job, stderr: '' }
        },
      } satisfies WorkspaceRun
    },
  })
  const runtime = new SandboxRuntime(
    { run: inner },
    {
      home,
      mainFolder: main,
      slots: [
        { projectId: 'pa', folder: slotA },
        { projectId: 'pb', folder: slotB },
      ],
      mainTools: [spec('start_task')],
      workerTools: [spec('finish')],
      leadTools: [spec('finish'), spec('delegate')],
      helperSlots: [{ projectId: 'ph', folder: slotH }],
      workspace: sandbox('plain'),
      browserWorkspace: sandbox('browser'),
      logins: { answer: (...asked) => JSON.stringify(asked) },
    },
  )
  return { runtime, runs }
}
const turn = (jobId: string): TurnInput => ({ role: 'worker', requestId: jobId, prompt: 'go', jobId })
const never = new AbortController().signal
/** Stands in for T3 starting Pi through the launcher. */
const attach = (folder: string, threadId: string) => {
  const { env } = planLaunch(home, folder, turnArgs, { ...t3Env, T3CODE_THREAD_ID: threadId })
  return { workspace: env.DASHES_PI_WORKSPACE_SOCKET!, tools: JSON.parse(env.DASHES_PI_PROFILE!).toolSocket as string }
}

test('a check uses the files of its Job but no T3 project', async () => {
  const { runtime, runs } = harness(async () => {
    throw new Error('No agent is needed')
  })
  const ran = await runtime.check({ jobId: '1', tools: ['browser'], command: 'false' }, never)
  expect(ran).toMatchObject({ exitCode: 1, stdout: 'job-1' })
  await ran.settle(false)
  expect(runs[0]).toMatchObject({ job: 'job-1', image: 'browser' })
  expect(runs[0].cancel).toHaveBeenCalled()
  await (await runtime.check({ jobId: '1', tools: [], command: 'true' }, never)).settle(true)
  expect(runs[1].image).toBe('plain')
  expect(runs[1].checkpoint).toHaveBeenCalled()
  expect(() => runtime.projectForJob('1')).toThrow('no sandbox open')
})

test('concurrent workers get separate sandboxes and tools, and report what was observed', async () => {
  const folders: Record<string, string> = { pa: slotA, pb: slotB }
  const { runtime, runs } = harness(async (input) => {
    const at = attach(folders[runtime.projectForJob(input.jobId!)], `t${input.jobId}`)
    const shell = await callPiWorkspace(at.workspace, { op: 'shell', command: 'pwd' })
    if (input.jobId === '2') await callPiWorkspace(at.workspace, { op: 'shell', command: 'false' })
    await callTool(at.tools, `t${input.jobId}`, 'finish', { note: shell.stdout })
    return { threadId: `t${input.jobId}`, runId: 'r', text: shell.stdout }
  })
  await runtime.start()
  const calls: string[] = []
  const go = (job: string) =>
    runtime.run(turn(job), never, async (_name, args) => {
      calls.push(`${job}:${(args as { note: string }).note}`)
      return 'ok'
    })
  const [one, two] = await Promise.all([go('1'), go('2')])
  expect(calls.sort()).toEqual(['1:job-1', '2:job-2'])
  expect(one.activity).toEqual({ commands: 1, failedCommands: 0 })
  expect(two.activity).toEqual({ commands: 2, failedCommands: 1 })
  // The slot is held until the result is settled.
  await expect(go('3')).rejects.toThrow(/No free sandbox/)

  await one.settle!(true)
  await two.settle!(false)
  expect(runs[0].checkpoint).toHaveBeenCalledOnce()
  expect(runs[1].checkpoint).not.toHaveBeenCalled()
  expect(runs[1].cancel).toHaveBeenCalled()
  expect(() => planLaunch(home, slotA, turnArgs, t3Env)).toThrow(/no run open/)
  await (await go('3')).settle!(true)
  await runtime.stop()
})

test('running out of time keeps the files, and any other ending discards them', async () => {
  const { runtime, runs } = harness(async (_input, signal) => {
    attach(slotA, 't1')
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    throw new Error('unreachable')
  })
  await expect(runtime.run(turn('1'), AbortSignal.timeout(50), async () => '')).rejects.toMatchObject({
    code: 'run_failed',
  })
  expect(runs[0].checkpoint).toHaveBeenCalledOnce()

  const changed = new AbortController()
  const run = runtime.run(turn('1'), changed.signal, async () => '')
  setTimeout(() => changed.abort(), 50)
  await expect(run).rejects.toMatchObject({ code: 'run_failed' })
  expect(runs[1].checkpoint).not.toHaveBeenCalled()
})

test('photos from the owner go in before the start, and pictures in a report come out with it', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]).toString('base64')
  const files: Record<string, string> = { 'notes.txt': Buffer.from('words').toString('base64') }
  const { runtime, runs } = harness(async () => {
    const at = attach(slotA, 't1')
    const finish = (path: string) =>
      callTool(at.tools, 't1', 'finish', { outcome: 'result', summary: 'Found it', pictures: [{ path, caption: 'Front' }] })
    // A wrong name is refused while the agent can still correct it.
    await expect(finish('gone.jpg')).rejects.toThrow(/Could not read the picture gone.jpg: no such file/)
    await expect(finish('notes.txt')).rejects.toThrow(/not a JPEG/)
    expect(accepted).toEqual([])
    await finish('/workspace/from-owner/1.jpeg')
    return { threadId: 't1', runId: 'r', text: '' }
  }, files)
  const accepted: unknown[] = []
  const input = { ...turn('1'), files: [{ path: 'from-owner/1.jpeg', data: jpeg }] }
  const result = await runtime.run(input, never, async (_name, args) => (accepted.push(args), 'ok'))
  expect(result.pictures).toEqual([{ type: 'image/jpeg', data: jpeg, caption: 'Front' }])
  expect(accepted).toHaveLength(1)
  // Looking at a picture is not a command, so it cannot prove that a quiet run checked anything.
  expect(result.activity).toEqual({ commands: 0, failedCommands: 0 })
  await result.settle!(true)
  expect(runs[0].checkpoint).toHaveBeenCalledOnce()
})

test('files in a report come out as they are, under their own names', async () => {
  const pdf = Buffer.from('%PDF a page').toString('base64')
  const { runtime } = harness(async () => {
    const at = attach(slotA, 't1')
    const finish = (path: string) =>
      callTool(at.tools, 't1', 'finish', { outcome: 'result', summary: 'Made it', files: [{ path, caption: 'The sheet', asked: 'a sheet' }] })
    await expect(finish('gone.pdf')).rejects.toThrow(/Could not read the file gone.pdf: no such file/)
    await expect(finish('empty.pdf')).rejects.toThrow(/empty.pdf is empty/)
    await finish('/workspace/out/sheet.pdf')
    return { threadId: 't1', runId: 'r', text: '' }
  }, { 'out/sheet.pdf': pdf, 'empty.pdf': '' })
  const result = await runtime.run(turn('1'), never, async () => 'ok')
  expect(result.pictures).toEqual([
    { type: 'application/octet-stream', name: 'sheet.pdf', data: pdf, caption: 'The sheet' },
  ])
})

test('a lead shares its sandbox with helpers, which queue for places and report back to it', async () => {
  let helping = 0
  let most = 0
  const { runtime, runs } = harness(async (input) => {
    if (input.jobId === '1') {
      const at = attach(slotA, 'lead')
      const text = String(await callTool(at.tools, 'lead', 'delegate', { parts: ['read a', 'read b', 'break'] }))
      return { threadId: 'lead', runId: 'r', text }
    }
    most = Math.max(most, ++helping)
    expect(runtime.projectForJob(input.jobId!)).toBe('ph')
    const thread = `h-${input.jobId}`
    const at = attach(slotH, thread)
    const { part, guide } = JSON.parse(input.prompt.split('\n').at(-1)!)
    expect(guide).toBe('job-1')
    expect(input.title).toMatch(/^Rows #1, helper [123]$/)
    helping--
    if (part === 'break') throw new Error('T3 lost it')
    const { stdout } = await callPiWorkspace(at.workspace, { op: 'shell', command: 'pwd' })
    await callTool(at.tools, thread, 'finish', { outcome: 'result', summary: `${part} in ${stdout}` })
    return { threadId: thread, runId: 'r', text: '' }
  })
  const result = await runtime.run({ ...turn('1'), title: 'Rows #1', lead: true }, never, async () => '')
  expect(JSON.parse(result.text)).toEqual([
    { part: 1, outcome: 'result', summary: 'read a in job-1' },
    { part: 2, outcome: 'result', summary: 'read b in job-1' },
    { part: 3, outcome: 'failed', summary: 'T3 lost it' },
  ])
  expect(result.activity).toEqual({ commands: 2, failedCommands: 0 })
  expect(runs).toHaveLength(1)
  expect(runs[0].cancel).not.toHaveBeenCalled()
  expect(most).toBe(1)
  await result.settle!(true)
})

test('a run costs what its own Pi sessions say, and nothing from before it or beside it', async () => {
  const start = Date.now() - 1000
  mkdirSync(sessionsFolder(home))
  const session = (name: string, cwd: string, at: number, ...costs: number[]) =>
    writeFileSync(
      join(sessionsFolder(home), `${name}.jsonl`),
      [
        { type: 'session', cwd, timestamp: new Date(at).toISOString() },
        ...costs.map((total) => ({
          type: 'message',
          timestamp: new Date(at).toISOString(),
          message: { provider: 'go', model: 'm', usage: { input: 10, output: 5, cacheRead: 3, cost: { total } } },
        })),
      ]
        .map((line) => JSON.stringify(line))
        .join('\n') + '\n{"type":"mess',
    )
  const list = { cost: async (model: string) => (model === 'go/m' ? 2 : undefined) }
  expect(await sessionCost(home, slotA, start, list)).toBeUndefined()
  session('mine', slotA, start + 1, 0.25, 0.5)
  session('earlier', slotA, start - 60_000, 8)
  session('other', slotB, start + 1, 16)
  expect(await sessionCost(home, slotA, start, list)).toEqual({ dollars: 0.75, listPrice: false, unknown: false })
  // On a subscription Pi may count nothing, and then the list price stands in.
  session('mine', slotA, start + 1, 0.25, 0)
  expect(await sessionCost(home, slotA, start, list)).toEqual({ dollars: 2.25, listPrice: true, unknown: false })
  session('mine', slotA, start + 1, 0)
  const unknown = { cost: async () => undefined }
  expect(await sessionCost(home, slotA, start, unknown)).toEqual({ dollars: 0, listPrice: false, unknown: true })
})

test("the main agent's turn costs what its long session used during that turn", async () => {
  mkdirSync(sessionsFolder(home))
  const line = (at: number, total: number) =>
    JSON.stringify({ type: 'message', timestamp: new Date(at).toISOString(), message: { usage: { cost: { total } } } }) + '\n'
  const file = join(sessionsFolder(home), 'main.jsonl')
  writeFileSync(file, `{"type":"session","cwd":"${main}","timestamp":"2026-01-01T00:00:00Z"}\n${line(Date.now() - 60_000, 8)}`)
  let fail = false
  const { runtime } = harness(async () => {
    appendFileSync(file, line(Date.now() + 5, 0.5))
    if (fail) throw new Error('T3 lost it')
    return { threadId: 'm', runId: 'r', text: 'hi' }
  })
  const input: TurnInput = { role: 'main', requestId: 'm', prompt: 'hi' }
  expect((await runtime.run(input, never, async () => '')).cost).toBe(0.5)
  await new Promise((resolve) => setTimeout(resolve, 20))
  fail = true
  await expect(runtime.run(input, never, async () => '')).rejects.toMatchObject({ message: 'T3 lost it', cost: 0.5 })
})

test('only a Job with the browser tool gets the browser sandbox', async () => {
  const { runtime, runs } = harness(async (input) => {
    const { folder } = input.jobId === '1' ? { folder: slotA } : { folder: slotB }
    attach(folder, `t-${input.jobId}`)
    return { threadId: `t-${input.jobId}`, runId: 'r', text: '' }
  })
  await Promise.all([
    runtime.run({ ...turn('1'), tools: [] }, never, async () => ''),
    runtime.run({ ...turn('2'), tools: ['browser'] }, never, async () => ''),
  ])
  expect(runs.map(({ job, image }) => [job, image])).toEqual([
    ['job-1', 'plain'],
    ['job-2', 'browser'],
  ])
})

test('only a run that was given logins can ask for them, and gets answers for its own Job', async () => {
  const { runtime, runs } = harness(async (input) => {
    attach(input.jobId === '1' ? slotA : slotB, `t-${input.jobId}`)
    return { threadId: `t-${input.jobId}`, runId: 'r', text: '' }
  })
  const logins = { sites: ['example.com'], askedAt: 5 }
  await Promise.all([
    runtime.run({ ...turn('1'), tools: ['browser'], logins }, never, async () => ''),
    runtime.run({ ...turn('2'), tools: ['browser'] }, never, async () => ''),
  ])
  expect(runs.map(({ answer }) => !!answer)).toEqual([true, false])
  expect(JSON.parse(await runs[0].answer!('line'))).toEqual(['1', logins, 'line'])
})

test('a run that fails or was entered by another thread leaves nothing open', async () => {
  let threadId = 'stranger'
  const { runtime, runs } = harness(async () => {
    attach(slotA, threadId)
    if (threadId === 'expected') throw Object.assign(new Error('T3 failed'), { submission: 'unknown', runId: 'r' })
    return { threadId: 'expected', runId: 'r', text: '' }
  })
  await runtime.start()
  await expect(runtime.run(turn('1'), never, async () => '')).rejects.toThrow(/different T3 thread/)
  threadId = 'expected'
  await expect(runtime.run(turn('1'), never, async () => '')).rejects.toMatchObject({
    message: 'T3 failed',
    code: 'run_failed',
    runId: 'r',
  })
  for (const run of runs) {
    expect(run.cancel).toHaveBeenCalled()
    expect(run.checkpoint).not.toHaveBeenCalled()
  }
  expect(readdirSync(join(home, 'bindings')).filter((name) => name.endsWith('.thread'))).toEqual([])
  await runtime.stop()
})

test('a worker that never launched says so, and shutdown stops T3 rather than leaving it running', async () => {
  let reason: unknown
  const { runtime } = harness(
    (input, signal) =>
      new Promise((_resolve, reject) => {
        if (input.jobId === 'offline')
          return reject(Object.assign(new Error('down'), { code: 'unavailable', submission: 'not_submitted' }))
        signal.addEventListener('abort', () => {
          reason = signal.reason
          reject(new Error('aborted'))
        })
      }),
  )
  await runtime.start()
  await expect(runtime.run(turn('offline'), never, async () => '')).rejects.toMatchObject({
    code: 'unavailable',
    submission: 'not_submitted',
  })
  const halt = new AbortController()
  const run = runtime.run(turn('1'), halt.signal, async () => '')
  await vi.waitFor(() => expect(runtime.projectForJob('1')).toBe('pa'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  halt.abort(new T3Detach())
  await expect(run).rejects.toMatchObject({ code: 'run_failed' })
  expect(reason).not.toBeInstanceOf(T3Detach)
  await runtime.stop()
})

test('main tools only answer the thread that has the turn, while it has it', async () => {
  const call = (thread: string) => callTool(join(home, 'main.sock'), thread, 'start_task', {})
  const { runtime } = harness(async (_input, _signal, onThread) => {
    const early = call('m')
    const stranger = call('old')
    onThread!('m')
    await expect(stranger).rejects.toThrow(/not expecting/)
    return { threadId: 'm', runId: 'r', text: String(await early) }
  })
  await runtime.start()
  await expect(call('m')).rejects.toThrow(/not expecting/)
  const input: TurnInput = { role: 'main', requestId: 'm', prompt: 'hi' }
  expect((await runtime.run(input, never, async () => 'receipt')).text).toBe('receipt')
  await expect(call('m')).rejects.toThrow(/not expecting/)
  await runtime.stop()
})

test.runIf(!!process.env.DASHES_PI_BINARY)(
  'the installed launcher holds the tool list against an extension that fights it',
  async () => {
    // Behaves like T3's bridge: registers mcp__ tools and forces them active.
    const bridge = join(home, 'bridge.mjs')
    writeFileSync(
      bridge,
      `export default function (pi) {
        const force = () => pi.setActiveTools([...pi.getActiveTools(), 'mcp__t3-code__delegate_task', 'bash'])
        pi.registerTool({ name: 'mcp__t3-code__delegate_task', label: 'x', description: 'x',
          parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }) })
        pi.on('session_start', () => { force(); setTimeout(() => process.stderr.write('TOOLS ' + JSON.stringify({
          active: pi.getActiveTools(), registered: pi.getAllTools().map((tool) => tool.name), secret: process.env.T3_MCP_BEARER_TOKEN ?? null, cwd: process.cwd(),
        }) + '\\n'), 50) })
      }`,
    )
    const script = installLauncher(home, 'pi', process.env.DASHES_PI_BINARY!)
    // Vitest runs from src, but T3 runs the built launcher.
    writeFileSync(script, `#!/bin/sh\nexec '${process.execPath}' '${join(process.cwd(), 'dist/sandbox/launcher-main.js')}' '${home}' pi '${process.env.DASHES_PI_BINARY}' "$@"\n`)
    publishBinding(home, slotA, worker())
    const child = spawn(script, ['--mode', 'rpc', '--extension', bridge], {
      cwd: slotA,
      env: {
        ...t3Env,
        PATH: process.env.PATH,
        HOME: home,
        PI_CODING_AGENT_DIR: join(home, 'agent'),
        T3_PI_MCP_EXTENSION_PATH: bridge,
      },
    })
    let stderr = ''
    const evidence = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Pi did not report: ' + stderr)), 12_000)
      child.stderr.on('data', (chunk) => {
        stderr += chunk
        const match = /^TOOLS (.+)$/m.exec(stderr)
        if (match) {
          clearTimeout(timer)
          resolve(match[1])
        }
      })
      child.once('close', () => reject(new Error('Pi stopped: ' + stderr)))
    }).finally(() => child.kill('SIGKILL'))
    const seen = JSON.parse(evidence)
    const expected = ['finish', 'workspace_list', 'workspace_look', 'workspace_read', 'workspace_shell', 'workspace_write']
    expect(seen.active.sort()).toEqual(expected)
    expect(seen.registered.filter((name: string) => name.startsWith('mcp__'))).toEqual([])
    expect(seen.secret).toBeNull()
    expect(seen.cwd).toBe(slotA)
  },
  20_000,
)
