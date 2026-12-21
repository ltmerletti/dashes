import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { inspect } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { TurnInput } from '../src/contracts.js'
import { T3Detach, T3Runtime, T3RuntimeError, T3Setup, type T3RuntimeConfig } from '../src/t3/index.js'
import { requiredArguments } from '../src/t3/schemas.js'

const TOKEN = 'synthetic-token'
const PI = { instanceId: 'pi-test', model: 'provider/test-model' }

type Json = Record<string, unknown>
interface FakeItem {
  itemId: string
  type: string
  text: string
  runId: string
}
interface FakeRun {
  id: string
  status: string
  thread: FakeThread
}
interface FakeThread {
  id: string
  projectId: string
  runs: FakeRun[]
  items: FakeItem[]
  pending: number
  model: string
  runtimeMode: string
}
/** `lost`: T3 accepts the call but its reply never arrives. */
type Fault = 'lost' | 'http500' | 'expired' | 'hang'

/** Follows the request rules and result shapes seen on a live T3 0.1.17. */
class FakeT3 {
  calls: { tool: string; args: Json }[] = []
  threads = new Map<string, FakeThread>()
  replays = new Map<string, unknown>()
  launches = new Map<string, FakeThread>()
  sessions = new Set<string>()
  faults = new Map<string, Fault[]>()
  tools = structuredClone(requiredArguments)
  environmentId = 'env-test'
  serverVersion = '0.1.17'
  archived = new Set<string>()
  settled: string[] = []
  modeLimit = 'full-access'
  driverKind = 'pi'
  roots: Record<string, string> = {
    main: '/srv/main',
    work: '/srv/work',
    job: '/srv/job',
    nested: '/srv/main/nested',
  }
  sse = false
  pageChars = 20_000
  sendResult: Json = {}
  launchResult: Json = {}
  waitResult: Json = {}
  /** Runs when a turn starts. The default submits a result at once. */
  onRun: (run: FakeRun, thread: FakeThread, args: Json) => void = (run) => complete(run, 'done')
  #server = createServer((request, response) => void this.#handle(request, response))
  #ids = 0

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject)
      this.#server.listen(0, '127.0.0.1', resolve)
    })
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/mcp`
  }

  async stop(): Promise<void> {
    if (!this.#server.listening) return
    this.#server.closeAllConnections()
    await new Promise((resolve) => this.#server.close(resolve))
  }

  fail(tool: string, ...faults: Fault[]) {
    this.faults.set(tool, faults)
  }

  args(tool: string): Json[] {
    return this.calls.filter((call) => call.tool === tool).map((call) => call.args)
  }

  async #handle(request: IncomingMessage, response: ServerResponse) {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return response.writeHead(401).end('{}')
    const message = JSON.parse(body) as { id?: number; method: string; params: Json }
    if (message.method === 'initialize') {
      const session = `session-${++this.#ids}`
      this.sessions.add(session)
      response.setHeader('mcp-session-id', session)
      return this.#reply(response, message.id, {
        protocolVersion: '2025-06-18',
        capabilities: {},
        serverInfo: {},
      })
    }
    if (!this.sessions.has(String(request.headers['mcp-session-id']))) return response.writeHead(404).end()
    if (message.id === undefined) return response.writeHead(202).end()
    if (message.method === 'tools/list') {
      return this.#reply(response, message.id, {
        tools: Object.entries(this.tools).map(([name, args]) => ({
          name,
          inputSchema: { type: 'object', properties: Object.fromEntries(args.map((arg) => [arg, {}])) },
        })),
      })
    }

    const { name: tool, arguments: args } = message.params as { name: string; arguments: Json }
    const fault = this.faults.get(tool)?.shift()
    if (fault === 'http500') return response.writeHead(500).end()
    if (fault === 'hang') return undefined
    if (fault === 'expired') {
      this.sessions.clear()
      return response.writeHead(404).end()
    }
    this.calls.push({ tool, args })
    let result: Json
    try {
      const value = this.#call(tool, args)
      result = {
        isError: false,
        structuredContent: value,
        content: [{ type: 'text', text: JSON.stringify(value) }],
      }
    } catch (error) {
      const failure = {
        _tag: 'OrchestratorMcpFailure',
        code: 'invalid_request',
        message: (error as Error).message,
      }
      result = { isError: true, content: [{ type: 'text', text: JSON.stringify(failure) }] }
    }
    if (fault === 'lost') return response.destroy()
    return this.#reply(response, message.id, result)
  }

  #reply(response: ServerResponse, id: number | undefined, result: unknown) {
    const text = JSON.stringify({ jsonrpc: '2.0', id, result })
    if (!this.sse) return response.writeHead(200, { 'content-type': 'application/json' }).end(text)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(
      'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\r\n\r\n',
    )
    // Left open to prove that the client stops at its own reply.
    return response.write(`event: message\r\ndata: ${text}\r\n\r\n`)
  }

  #call(tool: string, args: Json): unknown {
    switch (tool) {
      case 't3_environment_read':
        return { environmentId: this.environmentId, serverVersion: this.serverVersion, label: 'Test' }
      case 't3_project_read': {
        const id = String(args.projectId)
        if (this.roots[id] === undefined) throw new Error('The project was not found.')
        return this.#project(id)
      }
      case 't3_project_list': {
        const cursor = Number(args.cursor)
        const ids = Object.keys(this.roots)
        return {
          projects: ids.slice(cursor, cursor + 2).map((id) => this.#project(id)),
          nextCursor: cursor + 2 < ids.length ? cursor + 2 : null,
        }
      }
      case 't3_project_create': {
        const id = `project-${++this.#ids}`
        this.roots[id] = String(args.workspaceRoot)
        return this.#project(id)
      }
      case 't3_project_update':
        if (args.archived === false) this.archived.delete(String(args.projectId))
        return this.#project(String(args.projectId))
      case 'orchestrator_capabilities':
        return {
          runtimeMode: this.modeLimit,
          providers: [
            {
              providerInstanceId: PI.instanceId,
              driverKind: this.driverKind,
              models: [{ id: PI.model }],
              runtimeModes: ['approval-required', 'auto-accept-edits', 'full-access'],
            },
          ],
        }
      case 't3_thread_list': {
        if (args.projectId !== undefined) {
          const open = [...this.threads.values()].filter(
            (thread) => thread.projectId === args.projectId && !this.settled.includes(thread.id),
          )
          return {
            threads: open.map((thread) => ({
              threadId: thread.id,
              projectId: thread.projectId,
              latestRunId: thread.runs.at(-1)?.id ?? null,
            })),
          }
        }
        const thread = this.launches.get(String(args.clientRequestId))
        return {
          threads: thread
            ? [{ threadId: thread.id, projectId: thread.projectId, latestRunId: thread.runs.at(-1)!.id }]
            : [],
        }
      }
      case 't3_thread_launch': {
        const original = this.launches.get(String(args.clientRequestId))
        if (original && args.projectId !== undefined && original.projectId !== args.projectId)
          throw new Error('A launch retry must use the original project.')
        return this.#once(tool, args, () => {
          const thread = this.addThread(
            args.scratch === true ? 'scratch' : String(args.projectId),
            String(args.runtimeMode),
          )
          this.launches.set(String(args.clientRequestId), thread)
          const run = this.#startRun(thread, args)
          return {
            threadId: thread.id,
            projectId: thread.projectId,
            modelSelection: args.modelSelection,
            runId: run.id,
            status: run.status,
            ...this.launchResult,
          }
        })
      }
      case 't3_thread_send':
        return this.#once(tool, args, () => {
          const thread = this.#thread(args)
          const delivery = thread.runs.some((run) => run.status === 'running') ? 'queued' : 'started'
          return {
            threadId: thread.id,
            messageId: 'message',
            runId: this.#startRun(thread, args).id,
            status: delivery,
            delivery,
            ...this.sendResult,
          }
        })
      case 't3_thread_read': {
        const thread = this.#thread(args)
        return {
          thread: {
            threadId: thread.id,
            projectId: thread.projectId,
            providerInstanceId: PI.instanceId,
            model: thread.model,
            runtimeMode: thread.runtimeMode,
            archived: false,
            pendingRequestCount: thread.pending,
          },
          recentRuns: [],
          ...this.#timeline(thread, args),
        }
      }
      case 't3_thread_wait': {
        const run = this.#run(args)
        const timedOut = run.status === 'running'
        return {
          threadId: args.threadId,
          runId: run.id,
          status: run.status,
          timedOut,
          ...this.waitResult,
        }
      }
      case 't3_thread_interrupt': {
        const run = this.#run(args)
        if (run.status !== 'running') return { threadId: args.threadId, runId: run.id, status: run.status }
        run.status = 'interrupted'
        return { threadId: args.threadId, runId: run.id, status: 'interrupt_requested' }
      }
      case 't3_thread_organize':
        this.settled.push(String(args.threadId))
        return { sequence: 1 }
      default:
        throw new Error(`Unexpected tool ${tool}`)
    }
  }

  #project(id: string) {
    const archivedAt = this.archived.has(id) ? '2026-01-01T00:00:00.000Z' : null
    return { id, workspaceRoot: this.roots[id], archivedAt, deletedAt: null }
  }

  /** Newest items before `beforePosition`, oldest first, or one item from `textOffset`. */
  #timeline(thread: FakeThread, args: Json) {
    const end = Math.min(Number(args.beforePosition ?? Infinity), thread.items.length)
    const start = Math.max(0, end - Number(args.limit ?? 10))
    const positions = thread.items
      .map((_item, position) => position)
      .filter((position) =>
        args.itemId === undefined
          ? position >= start && position < end
          : thread.items[position]!.itemId === args.itemId,
      )
    // T3 also cuts text to fit a page budget below the requested length.
    const size = Math.min(Number(args.maxCharsPerItem ?? 500), this.pageChars)
    const items = positions.map((position) => {
      const { text, ...item } = thread.items[position]!
      const from = Number(args.textOffset ?? 0)
      const textTruncated = text.length > from + size
      return {
        ...item,
        position,
        sourceThreadId: thread.id,
        text: text.slice(from, from + size),
        textTruncated,
        ...(textTruncated ? { nextTextOffset: from + size } : {}),
      }
    })
    return { items, ...(args.itemId === undefined && start > 0 ? { earlierPosition: start } : {}) }
  }

  /** T3 replays a known clientRequestId without comparing the prompt. */
  #once(tool: string, args: Json, act: () => unknown): unknown {
    const key = `${tool}:${String(args.clientRequestId)}`
    if (!this.replays.has(key)) this.replays.set(key, act())
    return this.replays.get(key)
  }

  addThread(projectId = 'main', runtimeMode = 'approval-required'): FakeThread {
    const thread: FakeThread = {
      id: `thread-${++this.#ids}`,
      projectId,
      runs: [],
      items: [],
      pending: 0,
      model: PI.model,
      runtimeMode,
    }
    this.threads.set(thread.id, thread)
    return thread
  }

  #startRun(thread: FakeThread, args: Json): FakeRun {
    const run: FakeRun = { id: `run-${++this.#ids}`, status: 'running', thread }
    thread.runs.push(run)
    add(run, 'user_message', String(args.message))
    add(run, 'command_execution', '$ Preparing workspace')
    this.onRun(run, thread, args)
    return run
  }

  #thread(args: Json): FakeThread {
    const thread = this.threads.get(String(args.threadId))
    if (thread === undefined) throw new Error('Thread not found')
    return thread
  }

  #run(args: Json): FakeRun {
    const run = this.#thread(args).runs.find((candidate) => candidate.id === args.runId)
    if (run === undefined) throw new Error('Run not found')
    return run
  }
}

function add(run: FakeRun, type: string, text: string, itemId = `${run.id}:i${run.thread.items.length}`) {
  run.thread.items.push({ itemId, type, text, runId: run.id })
}

function complete(run: FakeRun, text?: string) {
  if (text !== undefined) add(run, 'assistant_message', text)
  add(run, 'checkpoint', '[]')
  run.status = 'completed'
}

const running: FakeT3[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.stop()))
})

async function setup(overrides: Partial<T3RuntimeConfig> = {}) {
  const t3 = new FakeT3()
  running.push(t3)
  const config: T3RuntimeConfig = {
    environment: 'disposable-test',
    expectedEnvironmentId: 'env-test',
    endpoint: await t3.start(),
    token: TOKEN,
    main: { projectId: 'main', model: PI },
    worker: { workspace: { kind: 'scratch' }, model: PI },
    ...overrides,
    limits: {
      requestTimeoutMs: 500,
      retryDelayMs: 1,
      waitSliceMs: 5,
      followAttempts: 3,
      ...overrides.limits,
    },
  }
  return { t3, config, runtime: new T3Runtime(config) }
}

const turn = (input: Partial<TurnInput> = {}): TurnInput => ({
  role: 'worker',
  requestId: 'op-1',
  prompt: 'Compare the fixtures',
  ...input,
})
const idle = () => new AbortController().signal

async function failure(work: Promise<unknown>): Promise<T3RuntimeError> {
  const error = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(T3RuntimeError)
  return error as T3RuntimeError
}

describe('probe', () => {
  it('reads only and reports what it found', async () => {
    const { t3, runtime } = await setup()
    expect(await runtime.probe()).toEqual({
      environmentId: 'env-test',
      serverVersion: '0.1.17',
      runtimeModeLimit: 'full-access',
    })
    expect(new Set(t3.calls.map((call) => call.tool))).toEqual(
      new Set(['t3_environment_read', 'orchestrator_capabilities', 't3_project_read']),
    )
  })

  it.each<[string, (t3: FakeT3) => void]>([
    [
      'another environment',
      (t3) => {
        t3.environmentId = 'owner'
      },
    ],
    [
      'another environment',
      (t3) => {
        t3.environmentId = 'env-other'
      },
    ],
    [
      'a provider other than Pi',
      (t3) => {
        t3.driverKind = 'codex'
      },
    ],
    [
      'a missing tool',
      (t3) => {
        delete t3.tools.t3_thread_wait
      },
    ],
    [
      'a missing argument',
      (t3) => {
        t3.tools.t3_thread_send = ['threadId', 'message', 'mode']
      },
    ],
    [
      'an unknown main project',
      (t3) => {
        delete t3.roots.main
      },
    ],
  ])('blocks submission for %s', async (_name, change) => {
    const { t3, runtime } = await setup()
    change(t3)
    const error = await failure(runtime.run(turn(), idle()))
    expect(['probe_failed', 'rejected']).toContain(error.code)
    expect(error.submission).toBe('not_submitted')
    expect(t3.args('t3_thread_launch')).toEqual([])
  })

  it('blocks a mode above the sign-in limit', async () => {
    const { t3, runtime } = await setup({
      worker: { workspace: { kind: 'scratch' }, model: PI, runtimeMode: 'full-access' },
    })
    t3.modeLimit = 'approval-required'
    expect((await failure(runtime.probe())).code).toBe('probe_failed')
  })

  it('blocks a worker project inside the main project', async () => {
    const { runtime } = await setup({
      worker: { workspace: { kind: 'project', projectId: 'nested' }, model: PI },
    })
    expect((await failure(runtime.probe())).message).toContain('overlaps')
  })

  it('reports a refused token without exposing it', async () => {
    const { config } = await setup()
    const runtime = new T3Runtime({ ...config, token: 'wrong-token' })
    const error = await failure(runtime.probe())
    expect(error.code).toBe('unauthorized')
    expect(inspect([error, runtime], { depth: 10, showHidden: true })).not.toContain('wrong-token')
  })
})

describe('configuration', () => {
  it.each([
    ['plain HTTP on a remote host', { endpoint: 'http://t3.example/mcp' }],
    ['credentials in the address', { endpoint: 'https://user:pass@t3.example/mcp' }],
    ['an unconfirmed environment', { environment: 'production' as 'disposable-test' }],
    [
      'one project for both roles',
      { worker: { workspace: { kind: 'project' as const, projectId: 'main' }, model: PI } },
    ],
  ])('refuses %s', async (_name, change) => {
    const { config } = await setup()
    expect(() => new T3Runtime({ ...config, ...change })).toThrow('Invalid T3 configuration')
  })
})

it('gives sandboxed roles full access unless told otherwise', async () => {
  const { t3, runtime } = await setup({
    environment: 'sandboxed',
    worker: { workspace: { kind: 'scratch' }, model: PI, runtimeMode: 'auto-accept-edits' },
  })
  await runtime.run(turn({ role: 'main' }), idle())
  await runtime.run(turn(), idle())
  expect(t3.args('t3_thread_launch').map((args) => args.runtimeMode)).toEqual([
    'full-access',
    'auto-accept-edits',
  ])
})

describe('setup', () => {
  it('adds a project once per folder and restores an archived one', async () => {
    const { t3, config } = await setup()
    const setupClient = new T3Setup(config.endpoint, TOKEN)
    expect(await setupClient.environment()).toEqual({ environmentId: 'env-test', serverVersion: '0.1.17' })
    const id = await setupClient.ensureProject('/srv/new', 'New')
    expect(await setupClient.ensureProject('/srv/new/', 'Other title')).toBe(id)
    expect(await setupClient.ensureProject('/srv/job', 'Job')).toBe('job')
    expect(t3.args('t3_project_create')).toEqual([
      { title: 'New', workspaceRoot: '/srv/new', createWorkspaceRootIfMissing: false },
    ])
    t3.archived.add(id)
    expect(await setupClient.ensureProject('/srv/new', 'New')).toBe(id)
    expect(t3.archived.size).toBe(0)
  })

  it('refuses a relative folder', async () => {
    const { t3, config } = await setup()
    const error = await failure(new T3Setup(config.endpoint, TOKEN).ensureProject('new', 'New'))
    expect(error.code).toBe('invalid_input')
    expect(t3.calls).toEqual([])
  })
})

describe('workers', () => {
  it('start in separate supervised scratch threads and run at the same time', async () => {
    const { t3, runtime } = await setup()
    const runs: FakeRun[] = []
    t3.onRun = (run) => {
      runs.push(run)
      if (runs.length === 2) runs.forEach((each, index) => complete(each, `result ${index}`))
    }
    const results = await Promise.all([
      runtime.run(turn({ requestId: 'a' }), idle()),
      runtime.run(turn({ requestId: 'b', jobId: 'job-7' }), idle()),
    ])
    expect(new Set(results.map((result) => result.threadId)).size).toBe(2)
    expect(new Set(results.map((result) => result.text))).toEqual(new Set(['result 0', 'result 1']))
    for (const args of t3.args('t3_thread_launch')) {
      expect(args).toMatchObject({
        scratch: true,
        runtimeMode: 'approval-required',
        modelSelection: PI,
        message: 'Compare the fixtures',
      })
      expect(args).not.toHaveProperty('projectId')
    }
  })

  it('use a Job project with fresh context on every wake', async () => {
    const { t3, runtime } = await setup({
      worker: {
        workspace: { kind: 'scratch' },
        model: PI,
        projectForJob: (id) => (id === 'job-7' ? 'job' : undefined),
      },
    })
    const first = await runtime.run(turn({ requestId: 'tick-1', jobId: 'job-7' }), idle())
    const second = await runtime.run(turn({ requestId: 'tick-2', jobId: 'job-7' }), idle())
    expect(first.threadId).not.toBe(second.threadId)
    expect(t3.args('t3_thread_launch')).toMatchObject([
      { projectId: 'job', workspaceStrategy: { type: 'root' } },
      { projectId: 'job', workspaceStrategy: { type: 'root' } },
    ])
  })

  it('may use another pool project on every run, but name the first one on a retry', async () => {
    const { t3, config } = await setup()
    let project = 'job'
    const runtime = new T3Runtime({
      ...config,
      worker: { workspace: { kind: 'scratch' }, model: PI, projectForJob: () => project },
    })
    const first = await runtime.run(turn({ jobId: '7' }), idle())
    project = 'work'
    expect(await failure(runtime.run(turn({ jobId: '7' }), idle()))).toMatchObject({
      code: 'project_mismatch',
      submission: 'submitted',
      projectId: 'job',
      threadId: first.threadId,
      runId: first.runId,
    })
    expect(t3.args('t3_thread_interrupt')).toEqual([])
    await runtime.run(turn({ jobId: '7', requestId: 'op-2' }), idle())
    project = 'job'
    expect(await runtime.run(turn({ jobId: '7' }), idle())).toEqual(first)
    expect([...t3.threads.values()].map((thread) => thread.projectId)).toEqual(['job', 'work'])
  })

  it('are settled once finished or failed, which ends their Pi process', async () => {
    const { t3, runtime } = await setup()
    const done = await runtime.run(turn({ requestId: 'a' }), idle())
    expect(t3.settled).toEqual([done.threadId])
    t3.onRun = (run) => {
      run.status = 'failed'
    }
    const failed = await failure(runtime.run(turn({ requestId: 'b' }), idle()))
    expect(t3.settled).toEqual([done.threadId, failed.threadId])
  })

  it('still report a result when settling fails', async () => {
    const { t3, runtime } = await setup()
    await runtime.probe()
    t3.fail('t3_thread_organize', 'http500', 'http500', 'http500', 'http500', 'http500')
    expect((await runtime.run(turn(), idle())).text).not.toBe('')
  })

  it('left open by an earlier service are settled, but only in the given projects', async () => {
    const { t3, runtime } = await setup()
    const old = t3.addThread('job', 'full-access')
    t3.addThread('main', 'full-access')
    await runtime.settleWorkers(['job'])
    expect(t3.settled).toEqual([old.id])
  })

  it('refuse a Job project that overlaps the main project', async () => {
    const { t3, runtime } = await setup({
      worker: { workspace: { kind: 'scratch' }, model: PI, projectForJob: () => 'nested' },
    })
    expect((await failure(runtime.run(turn({ jobId: 'job-7' }), idle()))).code).toBe('probe_failed')
    expect(t3.args('t3_thread_launch')).toEqual([])
  })

  it('refuse an existing thread', async () => {
    const { t3, runtime } = await setup()
    expect((await failure(runtime.run(turn({ threadId: 'thread-1' }), idle()))).code).toBe('invalid_input')
    expect(t3.calls).toEqual([])
  })

  it('stop when T3 used another model', async () => {
    const { t3, runtime } = await setup()
    t3.onRun = () => undefined
    t3.launchResult = { modelSelection: { ...PI, model: 'other/model' } }
    expect(await failure(runtime.run(turn(), idle()))).toMatchObject({
      code: 'policy_mismatch',
      submission: 'submitted',
      interruptRequested: true,
    })
  })
})

describe('main thread', () => {
  const main = (input: Partial<TurnInput> = {}) => turn({ role: 'main', ...input })

  it('is never settled', async () => {
    const { t3, runtime } = await setup()
    await runtime.run(main(), idle())
    expect(t3.settled).toEqual([])
  })

  it('launches once, then queues later turns explicitly', async () => {
    const { t3, runtime } = await setup()
    const first = await runtime.run(main(), idle())
    const second = await runtime.run(main({ requestId: 'op-2', threadId: first.threadId }), idle())
    expect(second.threadId).toBe(first.threadId)
    expect(second.runId).not.toBe(first.runId)
    expect(t3.args('t3_thread_launch')).toHaveLength(1)
    expect(t3.args('t3_thread_send')).toMatchObject([{ mode: 'queue', clientRequestId: 'dashes:main:op-2' }])
  })

  it('does not submit while a question or approval is pending', async () => {
    const { t3, runtime } = await setup()
    const thread = t3.addThread()
    thread.pending = 1
    expect(await failure(runtime.run(main({ threadId: thread.id }), idle()))).toMatchObject({
      code: 'needs_input',
      submission: 'not_submitted',
      threadId: thread.id,
    })
    expect(t3.args('t3_thread_send')).toEqual([])
  })

  it('leaves a question that appears during submission alone, then reattaches', async () => {
    const { t3, runtime } = await setup()
    const thread = t3.addThread()
    t3.onRun = () => {
      thread.pending = 1
    }
    const input = main({ threadId: thread.id })
    const error = await failure(runtime.run(input, idle()))
    expect(error).toMatchObject({
      code: 'needs_input',
      submission: 'submitted',
      threadId: thread.id,
      runId: thread.runs[0]!.id,
    })
    expect(t3.args('t3_thread_interrupt')).toEqual([])

    // The owner answers in T3 and the same turn finishes.
    thread.pending = 0
    complete(thread.runs[0]!, 'done')
    expect(await runtime.run(input, idle())).toEqual({
      threadId: thread.id,
      runId: error.runId,
      text: 'done',
    })
    expect(thread.runs).toHaveLength(1)
  })

  it('refuses a thread whose model or permissions changed', async () => {
    const { t3, runtime } = await setup()
    const thread = t3.addThread('main', 'full-access')
    thread.model = 'other/model'
    const error = await failure(runtime.run(main({ threadId: thread.id }), idle()))
    expect(error.code).toBe('policy_mismatch')
    expect(error.message).toContain('model, permission mode')
  })

  it('rejects a turn that T3 merged into another one', async () => {
    const { t3, runtime } = await setup()
    t3.sendResult = { delivery: 'steered' }
    expect((await failure(runtime.run(main({ threadId: t3.addThread().id }), idle()))).code).toBe(
      'correlation',
    )
    expect(t3.args('t3_thread_interrupt')).toEqual([])
  })
})

describe('request correlation', () => {
  it('replays a launch whose reply was lost instead of starting another worker', async () => {
    const { t3, runtime } = await setup()
    t3.fail('t3_thread_launch', 'lost', 'http500')
    expect((await runtime.run(turn(), idle())).text).toBe('done')
    expect(t3.threads.size).toBe(1)
    expect(new Set(t3.args('t3_thread_launch').map((args) => args.clientRequestId))).toEqual(
      new Set(['dashes:worker:op-1']),
    )
  })

  it('reports an unknown outcome, and a new process can recover it', async () => {
    const { t3, config, runtime } = await setup()
    t3.fail('t3_thread_launch', 'lost', 'lost', 'lost')
    expect(await failure(runtime.run(turn(), idle()))).toMatchObject({
      code: 'unavailable',
      submission: 'unknown',
    })
    expect((await new T3Runtime(config).run(turn(), idle())).text).toBe('done')
    expect(t3.threads.size).toBe(1)
  })

  it('treats a tool failure during submission as unknown', async () => {
    const { t3, runtime } = await setup()
    t3.onRun = () => {
      throw new Error('Tool execution failed')
    }
    expect(await failure(runtime.run(turn(), idle()))).toMatchObject({
      code: 'rejected',
      submission: 'unknown',
    })
    expect(t3.args('t3_thread_launch')).toHaveLength(1)
  })

  it('opens a new session and probes again after T3 restarts', async () => {
    const { t3, runtime } = await setup()
    await runtime.run(turn(), idle())
    t3.fail('t3_thread_launch', 'expired')
    await runtime.run(turn({ requestId: 'op-2' }), idle())
    t3.environmentId = 'env-other'
    expect((await failure(runtime.run(turn({ requestId: 'op-3' }), idle()))).code).toBe('probe_failed')
  })

  it('rejects a result from another run', async () => {
    const { t3, runtime } = await setup()
    t3.waitResult = { runId: 'run-other' }
    expect(await failure(runtime.run(turn(), idle()))).toMatchObject({
      code: 'correlation',
      submission: 'submitted',
    })
  })

  it('refuses the same request twice at once', async () => {
    const { t3, runtime } = await setup()
    let finishRun = () => {}
    t3.onRun = (run) => {
      finishRun = () => complete(run, 'one')
    }
    const first = runtime.run(turn(), idle())
    expect((await failure(runtime.run(turn(), idle()))).code).toBe('duplicate_request')
    await expect.poll(() => t3.threads.size).toBe(1)
    finishRun()
    expect((await first).text).toBe('one')
  })
})

describe('results', () => {
  it('reads event streams that stay open', async () => {
    const { t3, runtime } = await setup()
    t3.sse = true
    expect((await runtime.run(turn(), idle())).text).toBe('done')
  })

  it.each<[string, string, (run: FakeRun) => void]>([
    ['a run that said nothing', '', (run) => complete(run)],
    ['a run that sent an empty message', '', (run) => complete(run, '')],
    [
      'a message followed by a tool call',
      '',
      (run) => {
        add(run, 'assistant_message', 'I will look.')
        add(run, 'dynamic_tool', '{}')
        complete(run)
      },
    ],
    [
      'messages between tool calls',
      'Row 11 changed.',
      (run) => {
        add(run, 'assistant_message', 'I will look.')
        add(run, 'command_execution', '$ diff')
        add(run, 'reasoning', 'Hm')
        complete(run, 'Row 11 changed.')
      },
    ],
    [
      'one message in two text blocks after an earlier message',
      'First part.\n\nSecond part.',
      (run) => {
        add(run, 'assistant_message', 'Cut off by a lost conn', `${run.id}%3Am1%3Ac0`)
        add(run, 'assistant_message', 'First part.', `${run.id}%3Am2%3Ac0`)
        add(run, 'reasoning', 'Hm', `${run.id}%3Am2%3Ac1`)
        add(run, 'assistant_message', 'Second part.', `${run.id}%3Am2%3Ac2`)
        complete(run)
      },
    ],
  ])('returns only the last message of %s', async (_name, text, act) => {
    const { t3, runtime } = await setup()
    t3.onRun = act
    expect((await runtime.run(turn(), idle())).text).toBe(text)
  })

  it('returns a long message whole', async () => {
    const { t3, runtime } = await setup()
    const long = Array.from({ length: 9_000 }, (_, index) => `${index} é😀`).join('\n')
    t3.pageChars = 7_001
    t3.onRun = (run) => complete(run, long)
    expect((await runtime.run(turn(), idle())).text).toBe(long)
  })

  it('finds its own message behind a long later run', async () => {
    const { t3, runtime } = await setup()
    t3.onRun = (run) => {
      complete(run, 'mine')
      const later = { ...run, id: 'run-later' }
      for (let index = 0; index < 120; index += 1) add(later, 'assistant_message', 'not mine')
    }
    expect((await runtime.run(turn(), idle())).text).toBe('mine')
  })

  it('reads the message again after a dropped connection', async () => {
    const { t3, runtime } = await setup()
    t3.fail('t3_thread_read', 'lost', 'http500')
    expect((await runtime.run(turn(), idle())).text).toBe('done')
  })

  it('does not return the text of a failed run', async () => {
    const { t3, runtime } = await setup()
    t3.onRun = (run) => {
      complete(run, 'partial')
      run.status = 'failed'
    }
    expect(await failure(runtime.run(turn(), idle()))).toMatchObject({
      code: 'run_failed',
      runStatus: 'failed',
    })
  })

  it('keeps following through short outages and gives up with the run ID', async () => {
    const { t3, runtime } = await setup()
    t3.fail('t3_thread_wait', 'lost', 'http500')
    expect((await runtime.run(turn(), idle())).text).toBe('done')
    t3.fail('t3_thread_wait', 'lost', 'http500', 'lost')
    const error = await failure(runtime.run(turn({ requestId: 'op-2' }), idle()))
    expect(error).toMatchObject({ code: 'unavailable', submission: 'submitted' })
    expect(error.runId).toBeDefined()
  })
})

describe('stopping', () => {
  it('interrupts only its own run', async () => {
    const { t3, runtime } = await setup()
    t3.onRun = () => undefined
    const stop = new AbortController()
    const stopped = failure(runtime.run(turn({ requestId: 'a' }), stop.signal))
    const other = runtime.run(turn({ requestId: 'b' }), idle())
    await expect.poll(() => t3.args('t3_thread_wait').length).toBeGreaterThan(2)
    stop.abort()
    const error = await stopped
    expect(error).toMatchObject({ code: 'aborted', submission: 'submitted', interruptRequested: true })
    expect(t3.args('t3_thread_interrupt')).toMatchObject([{ threadId: error.threadId, runId: error.runId }])
    const rest = [...t3.threads.values()]
      .flatMap((thread) => thread.runs)
      .filter((run) => run.status === 'running')
    expect(rest).toHaveLength(1)
    complete(rest[0]!, 'unaffected')
    expect((await other).text).toBe('unaffected')
  })

  it('finishes an ambiguous submission before interrupting it', async () => {
    const { t3, runtime } = await setup()
    const stop = new AbortController()
    t3.onRun = () => stop.abort()
    t3.fail('t3_thread_launch', 'lost')
    expect(await failure(runtime.run(turn(), stop.signal))).toMatchObject({
      code: 'aborted',
      interruptRequested: true,
    })
    expect(t3.threads.size).toBe(1)
  })

  it('submits nothing when already aborted', async () => {
    const { t3, runtime } = await setup()
    expect(await failure(runtime.run(turn(), AbortSignal.abort()))).toMatchObject({
      code: 'aborted',
      submission: 'not_submitted',
    })
    expect(t3.calls).toEqual([])
  })

  it('detaches without interrupting, and the run can be picked up again', async () => {
    const { t3, config, runtime } = await setup()
    let started: FakeRun | undefined
    t3.onRun = (run) => {
      started = run
    }
    const stop = new AbortController()
    const detached = failure(runtime.run(turn(), stop.signal))
    await expect.poll(() => t3.args('t3_thread_wait').length).toBeGreaterThan(0)
    stop.abort(new T3Detach())
    expect(await detached).toMatchObject({ code: 'aborted', submission: 'submitted', runId: started!.id })
    expect(t3.args('t3_thread_interrupt')).toEqual([])
    complete(started!, 'later')
    expect(await new T3Runtime(config).run(turn(), idle())).toMatchObject({
      runId: started!.id,
      text: 'later',
    })
  })

  it('detaches at once from a submission that gets no reply', async () => {
    const { t3, runtime } = await setup({ limits: { requestTimeoutMs: 5_000, submitAttempts: 1 } })
    await runtime.probe()
    t3.fail('t3_thread_launch', 'hang')
    const stop = new AbortController()
    const detached = failure(runtime.run(turn(), stop.signal))
    await expect.poll(() => t3.faults.get('t3_thread_launch')).toEqual([])
    stop.abort(new T3Detach())
    expect(await detached).toMatchObject({ code: 'aborted', submission: 'unknown' })
  })

  it('interrupts a turn that runs too long', async () => {
    const { t3, runtime } = await setup({ limits: { turnTimeoutMs: 30 } })
    t3.onRun = () => undefined
    expect(await failure(runtime.run(turn(), idle()))).toMatchObject({
      code: 'timeout',
      interruptRequested: true,
    })
  })
})
