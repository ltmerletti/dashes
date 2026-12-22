import { z } from 'zod'

const id = z.string().trim().min(1).max(512)
const milliseconds = z.int().positive()

const model = z.strictObject({
  /** Provider instance from `orchestrator_capabilities`. The probe checks that it runs `driver`. */
  instanceId: id,
  model: id,
  options: z.record(id, z.union([id, z.boolean()])).optional(),
})
/** Pi treats `auto` as `approval-required`, so it is left out. */
const runtimeMode = z.enum(['approval-required', 'auto-accept-edits', 'full-access']).optional()

export const endpoint = z.url().refine((value) => {
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  return (
    (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) &&
    url.pathname === '/mcp' &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
  )
}, 'Use https://<host>/mcp, or http:// on loopback, without credentials or a query')

const configSchema = z
  .strictObject({
    /**
     * - `sandboxed`: the provider entry points at the Dashes launcher, which confines the agent. The
     *   permission mode then defaults to `full-access`.
     * - `disposable-test`: this T3 installation holds no personal files, accounts or credentials.
     *   The permission mode defaults to `approval-required`.
     */
    environment: z.enum(['sandboxed', 'disposable-test']),
    /** `environmentId` from `t3_environment_read`. A different environment is refused. */
    expectedEnvironmentId: id,
    driver: z.enum(['pi', 'opencode']).default('pi'),
    endpoint,
    /** Access token from T3's MCP sign-in. T3 ties request IDs to this sign-in. */
    token: z.string().trim().min(1),
    main: z.strictObject({ projectId: id, model, runtimeMode }),
    worker: z.strictObject({
      /** `scratch` gives every worker thread a new T3 folder. `project` shares one folder. */
      workspace: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('scratch') }),
        z.strictObject({ kind: z.literal('project'), projectId: id }),
      ]),
      model,
      runtimeMode,
      /**
       * Returns the T3 project for this run of a Job, or undefined to use `workspace`. Called for
       * every run, so a Job may use a different project each time.
       */
      projectForJob: z
        .custom<(jobId: string) => string | undefined>((value) => typeof value === 'function')
        .optional(),
    }),
    /** Refuse any other T3 version. By default the probe only checks the tools and their arguments. */
    serverVersions: z.array(id).min(1).optional(),
    limits: z
      .strictObject({
        requestTimeoutMs: milliseconds.default(30_000),
        /** Total sends of one submission when T3 gives no usable reply. */
        submitAttempts: z.int().min(1).max(10).default(3),
        /** Consecutive unanswered status calls before the run is reported as unavailable. */
        followAttempts: z.int().min(1).max(100).default(10),
        retryDelayMs: milliseconds.default(1_000),
        /** T3 allows 45 seconds at most. Pending questions are checked after each slice. */
        waitSliceMs: milliseconds.max(45_000).default(15_000),
        turnTimeoutMs: milliseconds.default(30 * 60_000),
      })
      .prefault({}),
  })
  .refine(
    ({ main, worker }) =>
      worker.workspace.kind !== 'project' || worker.workspace.projectId !== main.projectId,
    'The main agent and workers need different T3 projects',
  )
  .transform(({ main, worker, ...rest }) => {
    const mode = rest.environment === 'sandboxed' ? ('full-access' as const) : ('approval-required' as const)
    return {
      ...rest,
      main: { ...main, runtimeMode: main.runtimeMode ?? mode },
      worker: { ...worker, runtimeMode: worker.runtimeMode ?? mode },
    }
  })

export type T3RuntimeConfig = z.input<typeof configSchema>
export type ResolvedConfig = z.output<typeof configSchema>
export type RoleConfig = Pick<ResolvedConfig['main'], 'model' | 'runtimeMode'>

export function resolveConfig(config: T3RuntimeConfig): ResolvedConfig {
  const parsed = configSchema.safeParse(config)
  if (!parsed.success) throw new Error(`Invalid T3 configuration\n${z.prettifyError(parsed.error)}`)
  return parsed.data
}
