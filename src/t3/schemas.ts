import { z } from 'zod'

/** The fields Dashes reads from T3 v0.1.17 results. T3 may add others. */
export const environment = z.object({ environmentId: z.string(), serverVersion: z.string() })

export const project = z.object({
  id: z.string(),
  workspaceRoot: z.string().min(1),
  archivedAt: z.unknown().optional(),
  deletedAt: z.unknown().optional(),
})
export type Project = z.infer<typeof project>

export const projectPage = z.object({ projects: z.array(project), nextCursor: z.number().nullable() })

export const capabilities = z.object({
  /** The highest mode this sign-in may start. */
  runtimeMode: z.string(),
  providers: z.array(
    z.object({
      providerInstanceId: z.string(),
      driverKind: z.string(),
      displayName: z.string().nullish(),
      models: z.array(z.object({ id: z.string() })),
      runtimeModes: z.array(z.string()).optional(),
    }),
  ),
})

export const launched = z.object({
  threadId: z.string().min(1),
  projectId: z.string(),
  modelSelection: z.object({ instanceId: z.string(), model: z.string() }),
  runId: z.string().min(1).nullable(),
})

export const sent = z.object({
  threadId: z.string(),
  runId: z.string().min(1),
  delivery: z.string(),
})

export const waited = z.object({
  threadId: z.string(),
  runId: z.string().nullable(),
  status: z.string(),
  timedOut: z.boolean(),
})

export const threadRead = z.object({
  thread: z.object({
    threadId: z.string(),
    projectId: z.string(),
    providerInstanceId: z.string(),
    model: z.string(),
    runtimeMode: z.string(),
    readOnly: z.boolean().optional(),
    archived: z.boolean(),
    /** Counts questions and permission requests. */
    pendingRequestCount: z.number(),
  }),
})

export const threadList = z.object({
  threads: z.array(
    z.object({ threadId: z.string(), projectId: z.string(), latestRunId: z.string().nullable() }),
  ),
})

/** Items come oldest first, and the page holds the newest ones before `beforePosition`. */
export const timeline = z.object({
  items: z.array(
    z.object({
      itemId: z.string(),
      sourceThreadId: z.string(),
      runId: z.string().nullable(),
      type: z.string(),
      text: z.string().nullable(),
      textTruncated: z.boolean(),
      nextTextOffset: z.number().nullish(),
    }),
  ),
  /** Absent when nothing is older. */
  earlierPosition: z.number().nullish(),
})

export const interrupted = z.object({ status: z.string() })

/** Arguments the bridge depends on, checked against the advertised tool schemas. */
export const requiredArguments: Record<string, string[]> = {
  t3_environment_read: [],
  t3_project_read: ['projectId'],
  orchestrator_capabilities: ['search'],
  t3_thread_launch: [
    'projectId',
    'scratch',
    'title',
    'modelSelection',
    'runtimeMode',
    'workspaceStrategy',
    'message',
    'clientRequestId',
  ],
  t3_thread_send: ['threadId', 'message', 'mode', 'clientRequestId'],
  t3_thread_list: ['allProjects', 'clientRequestId'],
  t3_thread_read: ['threadId', 'view', 'limit', 'beforePosition', 'itemId', 'textOffset', 'maxCharsPerItem'],
  t3_thread_wait: ['threadId', 'runId', 'timeoutMs'],
  t3_thread_interrupt: ['threadId', 'runId', 'reason'],
}
