import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'

const id = z.string().min(1)
const path = z.string().refine(isAbsolute, 'Use a full path')
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 08:00')
const dollars = z.number().positive().max(100_000)
const project = z.strictObject({ projectId: id, folder: path })

export const pairing = z.strictObject({
  userId: z.string().regex(/^\d+$/),
  chatId: z.string().regex(/^\d+$/),
  offset: z.int().nonnegative(),
})

/** Everything `dashes setup` decides. Secrets and Jobs live elsewhere. */
export const settings = z.strictObject({
  t3: z.strictObject({ endpoint: id, environmentId: id }),
  mainProject: project,
  /** One project per worker that may run at the same time. */
  workerProjects: z.array(project).min(1).max(8),
  /** One more, kept free for what the owner asks for while the others are busy. */
  spareProject: project.optional(),
  /** One per helper that may run at the same time, shared by every Job that has them. */
  helperProjects: z.array(project).max(8).default([]),
  /** What runs the agents. */
  agent: z.enum(['pi', 'opencode']).default('pi'),
  /** The real program that the launcher starts. */
  agentBinary: path,
  /** The T3 provider entry whose binary path is the Dashes launcher. */
  provider: id,
  model: id,
  timezone: z.string().refine((name) => {
    try {
      return !!new Intl.DateTimeFormat('en', { timeZone: name })
    } catch {
      return false
    }
  }, 'Use a timezone like America/New_York'),
  /** Dollars a day, over which scheduled agent runs wait for the next day. Null for none. */
  spendingLimits: z.strictObject({ perDay: dollars.nullable(), perJob: dollars.nullable() }).optional(),
  /** By model provider, as Pi or OpenCode calls it. Requests to these go through Dashes. */
  requestLimits: z
    .record(
      id,
      z.strictObject({
        /** The provider's own address, the `baseUrl` or `baseURL` in the agent's settings. */
        url: z.url({ protocol: /^https?$/ }),
        perMinute: z.int().positive().optional(),
        atOnce: z.int().positive().optional(),
      }),
    )
    .default({}),
  quietHours: z.strictObject({ start: clock, end: clock }).nullable().default({ start: '00:00', end: '08:00' }),
  sandbox: z.strictObject({
    image: id,
    browserImage: id.default('dashes-browser:dev'),
    dockerBinary: path,
    dockerSocket: path,
    /** Stops a run that is stuck. Ordinary work should end long before this. */
    minutes: z.int().min(1).max(480).default(60),
    memoryMb: z.int().min(128).max(8192).default(4096),
    browserMemoryMb: z.int().min(512).max(8192).default(2048),
  }),
})
export type Settings = z.infer<typeof settings>

export function privateDir() {
  const root = resolve(process.env.DASHES_HOME ?? join(homedir(), '.local', 'state', 'dashes'))
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const info = lstatSync(root)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) {
    throw new Error('Use a private state directory')
  }
  return root
}
export function savePrivate(root: string, name: string, data: string) {
  writeFileSync(join(root, name), data, { mode: 0o600, flag: 'wx' })
}
export function replacePrivate(root: string, name: string, data: string) {
  const next = `${name}.${process.pid}.new`
  savePrivate(root, next, data)
  renameSync(join(root, next), join(root, name))
}
export function readPrivate(root: string, name: string) {
  const file = join(root, name)
  const info = lstatSync(file)
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error('Unsafe state file')
  return readFileSync(file, 'utf8').trim()
}
