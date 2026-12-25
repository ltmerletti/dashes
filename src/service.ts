import { join } from 'node:path'
import { startBackups } from './backup.js'
import type { Channel } from './contracts.js'
import { readPrivate, replacePrivate, settings, type Settings } from './config.js'
import { startGate } from './gate.js'
import { Coordinator, menu, type CoordinatorOptions } from './coordinator.js'
import { startHeartbeat } from './ops/health.js'
import { Connector } from './connections/connect.js'
import { Connections } from './connections/index.js'
import { Logins } from './logins.js'
import { leadTools, mainTools, workerTools } from './protocol.js'
import { SandboxRuntime } from './sandbox/runtime.js'
import { Store } from './store.js'
import { T3Detach, T3Runtime } from './t3/index.js'
import { DockerWorkspace } from './workspace/docker-workspace.js'

/** Per run. Installing the packages of a few large repositories takes several gigabytes. */
const DOWNLOAD_BYTES = 10 * 1024 ** 3
/** A Job's files are held in its container's memory, so they can take up to half of it. */
const disk = (memoryMb: number) => Math.min(2048, Math.floor(memoryMb / 2))

/** One page can open a hundred connections and load tens of megabytes. */
export const browserLimits = {
  cpus: 2,
  pidsLimit: 1024,
  openFiles: 8192,
  tmpSizeMb: 512,
  loginSizeMb: 512,
  egress: {
    requestTimeoutMs: 300_000,
    maxConnections: 200,
    maxTotalBytes: DOWNLOAD_BYTES,
    proxyMemoryMb: 256,
    proxyPidsLimit: 256,
  },
}

export function t3Runtime(config: Settings, token: string, projectForJob?: (jobId: string) => string) {
  const model = { instanceId: config.provider, model: config.model }
  return new T3Runtime({
    environment: 'sandboxed',
    driver: config.agent,
    endpoint: config.t3.endpoint,
    expectedEnvironmentId: config.t3.environmentId,
    token,
    main: { projectId: config.mainProject.projectId, model },
    worker: {
      workspace: { kind: 'project', projectId: config.workerProjects[0].projectId },
      model,
      projectForJob,
    },
    limits: { turnTimeoutMs: (config.sandbox.minutes + 10) * 60_000 },
  })
}

export interface Service {
  app: Coordinator
  /** Runs until the channel closes or the signal aborts. */
  serve(firstOffset: number, signal: AbortSignal): Promise<void>
}

/** Puts the parts together. The caller must hold the service lock for `home`. */
export function createService(
  home: string,
  config: Settings,
  token: string,
  store: Store,
  channel: Channel,
  options: CoordinatorOptions = {},
): Service {
  const { sandbox } = config
  const shared = {
    stateDir: join(home, 'workspaces'),
    binary: sandbox.dockerBinary,
    socket: sandbox.dockerSocket,
    // A little longer than the turn, so there is time to save the files of a run that hits the limit.
    runSeconds: sandbox.minutes * 60 + 300,
    requestLimit: 10_000,
    // The same for both, because a Job that is given the browser keeps its files.
    checkpointMaxBytes: 3 * 1024 ** 3,
    timezone: config.timezone,
  }
  // Setups from before workers had room for a repository have 512 here.
  const memoryMb = Math.max(sandbox.memoryMb, 2048)
  const plain = {
    ...shared,
    image: sandbox.image,
    memoryMb,
    workspaceSizeMb: disk(memoryMb),
    cpus: 2,
    pidsLimit: 1024,
    openFiles: 8192,
    tmpSizeMb: 512,
  }
  const workspace = new DockerWorkspace({
    ...plain,
    egress: { requestTimeoutMs: 300_000, maxTotalBytes: DOWNLOAD_BYTES },
  })
  const closedWorkspace = new DockerWorkspace(plain)
  const browserWorkspace = new DockerWorkspace({
    ...shared,
    image: sandbox.browserImage,
    memoryMb: sandbox.browserMemoryMb,
    workspaceSizeMb: disk(sandbox.browserMemoryMb),
    ...browserLimits,
  })
  const logins = new Logins(home)
  const connections = new Connections(home)
  const connector = new Connector(home, connections)
  const slots = [...config.workerProjects, ...(config.spareProject ? [config.spareProject] : [])]
  // Each needs the other: T3 asks which project a Job's run was given, and the sandbox starts T3 turns.
  const t3 = t3Runtime(config, token, (jobId) => runtime.projectForJob(jobId))
  const runtime = new SandboxRuntime(t3, {
    home,
    mainFolder: config.mainProject.folder,
    slots,
    helperSlots: config.helperProjects,
    mainTools,
    workerTools,
    leadTools,
    workspace,
    browserWorkspace,
    closedWorkspace,
    logins,
    connections,
  })
  const app = new Coordinator(store, runtime, channel, {
    maxWorkers: config.workerProjects.length,
    spareWorkers: slots.length - config.workerProjects.length,
    helpers: config.helperProjects.length > 0,
    timezone: config.timezone,
    quietHours: config.quietHours,
    spendingLimits: config.spendingLimits,
    saveSpendingLimits(spendingLimits) {
      // Read again, because the owner may have edited the file since the start.
      const now = settings.parse(JSON.parse(readPrivate(home, 'config.json')))
      replacePrivate(home, 'config.json', JSON.stringify({ ...now, spendingLimits }, null, 2) + '\n')
    },
    turnTimeoutMs: sandbox.minutes * 60_000,
    logins,
    connections,
    connector,
    ...options,
  })
  return {
    app,
    async serve(firstOffset, signal) {
      const stopped = new AbortController()
      const both = AbortSignal.any([signal, stopped.signal])
      await workspace.sweep()
      const closeGate = await startGate(home, config.requestLimits)
      await runtime.start()
      await t3.settleWorkers([...slots, ...config.helperProjects].map(({ projectId }) => projectId), signal)
      app.wipeFiles()
      const backups =
        options.channelName === 'telegram' ? startBackups(home, (text) => app.notice(text)) : undefined
      const stopBeat = startHeartbeat(store)
      try {
        const clock = setInterval(() => {
          try {
            app.tick()
          } catch (error) {
            stopped.abort(error)
          }
        }, 500)
        channel.offer?.(menu, both).catch(() => undefined)
        try {
          await channel.receive(app.offset(firstOffset), async (event) => app.accept(event), both)
        } catch (error) {
          if (!both.aborted) throw error
        } finally {
          clearInterval(clock)
        }
        if (stopped.signal.aborted) throw stopped.signal.reason
      } finally {
        backups?.stop()
        connector.stop()
        stopBeat()
        await app.stop(new T3Detach())
        await runtime.stop()
        await closeGate()
      }
    },
  }
}
