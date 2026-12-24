import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { readPrivate, replacePrivate, settings, type Settings } from './config.js'
import { HELPERS } from './protocol.js'
import { installLauncher, sessionsFolder } from './sandbox/launcher.js'
import { T3Setup, type AgentProvider } from './t3/index.js'

const run = promisify(execFile)
export const WORKER_IMAGE = 'dashes-worker:dev'
export const BROWSER_IMAGE = 'dashes-browser:dev'

export function findOnPath(name: string) {
  const folder = (process.env.PATH ?? '').split(delimiter).find((dir) => dir && existsSync(join(dir, name)))
  return folder && join(folder, name)
}

/** Finds the local Docker engine and checks that the images for workers have been built. */
export async function findDocker(image = WORKER_IMAGE, browserImage = BROWSER_IMAGE) {
  const dockerBinary = findOnPath('docker')
  if (!dockerBinary) throw new Error('Docker is not installed or not on PATH.')
  const context = ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']
  const host = process.env.DOCKER_HOST ?? (await run(dockerBinary, context)).stdout.trim()
  if (!host.startsWith('unix://')) throw new Error('Dashes needs Docker running on this machine.')
  const dockerSocket = realpathSync(host.slice('unix://'.length))
  try {
    await run(dockerBinary, ['image', 'inspect', image, browserImage])
  } catch {
    throw new Error(
      `Build the images for workers first:
  docker build -t ${image} -f sandbox/worker.Dockerfile sandbox
  docker build -t ${browserImage} -f sandbox/browser.Dockerfile sandbox`,
    )
  }
  return { image, browserImage, dockerBinary, dockerSocket }
}

export interface SetupChoices {
  endpoint: string
  token: string
  agent: Settings['agent']
  /** The real Pi or OpenCode. */
  agentBinary: string
  timezone: string
  /** Null for none. Left out, it stays as it was. */
  quietHours?: Settings['quietHours']
  spendingLimits?: Settings['spendingLimits']
  workers?: number
  /** Called once the launcher and the folder for Pi's sessions exist. Returns the T3 provider entry that uses them, and a model. */
  chooseProvider(
    launcher: string,
    sessions: string,
    list: () => Promise<AgentProvider[]>,
  ): Promise<{ provider: string; model: string; requestLimits?: Settings['requestLimits'] }>
}

/** Creates the launcher, the T3 projects and the configuration. Running it again keeps edited settings. */
export async function configure(home: string, choices: SetupChoices, signal?: AbortSignal): Promise<Settings> {
  const sandbox = await findDocker()
  const t3 = new T3Setup(choices.endpoint, choices.token)
  const { environmentId } = await t3.environment(signal)
  const launcher = installLauncher(home, choices.agent, choices.agentBinary)
  const sessions = sessionsFolder(home)
  mkdirSync(sessions, { recursive: true, mode: 0o700 })
  const project = async (name: string, title: string) => {
    const path = join(home, 'projects', name)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    // The launcher and T3 must agree on one spelling of the path.
    const folder = realpathSync(path)
    return { folder, projectId: await t3.ensureProject(folder, title, signal) }
  }
  const mainProject = await project('main', 'Dashes')
  const workerProjects = []
  for (let n = 1; n <= (choices.workers ?? 2); n++)
    workerProjects.push(await project(`worker-${n}`, `Dashes worker ${n}`))
  const spareProject = await project('worker-spare', 'Dashes worker for you')
  const helperProjects = []
  for (let n = 1; n <= HELPERS; n++) helperProjects.push(await project(`helper-${n}`, `Dashes helper ${n}`))
  const before = existsSync(join(home, 'config.json'))
    ? settings.safeParse(JSON.parse(readPrivate(home, 'config.json'))).data
    : undefined
  const chosen = await choices.chooseProvider(launcher, sessions, () => t3.providers(choices.agent, signal))
  const config = settings.parse({
    t3: { endpoint: choices.endpoint, environmentId },
    mainProject,
    workerProjects,
    spareProject,
    helperProjects,
    agent: choices.agent,
    agentBinary: choices.agentBinary,
    timezone: choices.timezone,
    ...(before && { quietHours: before.quietHours, requestLimits: before.requestLimits }),
    spendingLimits: choices.spendingLimits ?? before?.spendingLimits,
    ...(choices.quietHours !== undefined && { quietHours: choices.quietHours }),
    ...chosen,
    sandbox: { ...before?.sandbox, ...sandbox },
  })
  replacePrivate(home, 'config.json', JSON.stringify(config, null, 2) + '\n')
  return config
}
