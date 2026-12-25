import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'

/**
 * Tells the launcher, or the OpenCode plugin, which profile a T3 project folder has right now. The main folder always gives the
 * main profile. A worker folder is a reusable slot that only works while Dashes has a run open in it.
 */
const socket = z.string().refine(isAbsolute)
const tools = z.array(
  z.strictObject({
    name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    description: z.string(),
    parameters: z.record(z.string(), z.unknown()),
  }),
)
export const binding = z.discriminatedUnion('role', [
  z.strictObject({ role: z.literal('main'), tools, toolSocket: socket }),
  z.strictObject({
    role: z.literal('worker'),
    tools,
    toolSocket: socket,
    workspaceSocket: socket,
    /** Whether it may search the web with the agent's own tool, which runs outside the sandbox. */
    search: z.boolean(),
  }),
])
export type Binding = z.infer<typeof binding>

/**
 * How an OpenCode session shows which T3 thread it belongs to. T3 names its server in that session after
 * a hash of the thread ID, and the ID itself is never there. Taken from T3 0.1.17.
 */
export const sessionThread = (threadId: string) =>
  't3-code-' + createHash('sha256').update(threadId).digest('hex').slice(0, 16)
export const isThread = (seen: string | undefined, threadId: string | undefined) =>
  seen !== undefined && threadId !== undefined && (seen === threadId || seen === sessionThread(threadId))

const directory = (home: string) => join(home, 'bindings')
const fileFor = (home: string, folder: string) =>
  join(directory(home), createHash('sha256').update(realpathSync(folder)).digest('hex') + '.json')

/** Forget every binding. A new service owns none of the sandboxes an old one opened. */
export function resetBindings(home: string) {
  rmSync(directory(home), { recursive: true, force: true })
  mkdirSync(directory(home), { mode: 0o700 })
}

export interface Published {
  /** The T3 thread that attached to this binding, if one has. */
  thread(): string | undefined
  remove(): void
}

export function publishBinding(home: string, folder: string, value: Binding): Published {
  const file = fileFor(home, folder)
  const owner = file + '.thread'
  rmSync(owner, { force: true })
  writeFileSync(file + '.new', JSON.stringify(binding.parse(value)), { mode: 0o600 })
  renameSync(file + '.new', file)
  return {
    thread: () => readOwner(owner),
    remove() {
      rmSync(file, { force: true })
      rmSync(owner, { force: true })
    },
  }
}

function readOwner(file: string) {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Called where the agent runs. The first thread to arrive owns a worker binding. Only that thread can attach
 * again, so an old thread reopened in a reused slot cannot enter the current run's sandbox.
 */
export function claimBinding(home: string, folder: string, threadId: string): Binding {
  const file = fileFor(home, folder)
  let value: Binding
  try {
    value = binding.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('Dashes has no run open in this folder')
    throw new Error('Dashes could not read the binding for this folder')
  }
  if (value.role === 'main') return value
  const owner = file + '.thread'
  const mine = `${owner}.${process.pid}`
  writeFileSync(mine, threadId, { mode: 0o600 })
  try {
    linkSync(mine, owner)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (readOwner(owner) !== threadId) throw new Error('Another thread owns the run in this folder')
  } finally {
    rmSync(mine, { force: true })
  }
  return value
}
