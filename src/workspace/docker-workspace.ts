import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { ownerPageLink, reservedPort } from './address.js'
import { containerFiles } from './container-files.js'
import { PICTURE_BYTES } from '../picture.js'
import { dockerCli, DockerInterrupted, type DockerRequest, type DockerResult } from './docker-cli.js'
import {
  egressProxySource,
  resolveEgressOptions,
  type EgressOptions,
  type ResolvedEgressOptions,
} from './egress-proxy.js'

export const TOOL_BYTES = 65_536
/** A picture as base64. */
const PICTURE_TEXT = Math.ceil(PICTURE_BYTES / 3) * 4
const PROXY_PORT = 3128
/** Where `handoff` listens inside a container. The host side is a different, free port. */
export const PAGE_PORT = 8099
const MANAGEMENT = { timeoutMs: 12_000, outputBytes: 64 * 1024 }
const CHECKPOINT_TIMEOUT_MS = 300_000
const WORKER_USER = '1000:1000'
const jobSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/)
const text = (bytes: number) => z.string().refine((value) => Buffer.byteLength(value) <= bytes)
/** Agents write /workspace/notes.md as often as notes.md. Both mean the same file. */
const inWorkspace = (value: string) => value.replace(/^\/workspace(\/|$)/, '').replace(/^\.\//, '')
const relativePath = text(1024)
  .transform(inWorkspace)
  .refine(
    (value) =>
      value
        .split('/')
        .every((part) => part.length > 0 && part !== '..' && part !== '.' && !/[\x00-\x1f\x7f\\]/.test(part)),
    'Use a path inside /workspace with no .. in it. For other files use the shell',
  )

export const workspaceOperation = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('shell'),
    command: text(16_384).refine((value) => value.length > 0 && !value.includes('\0')),
  }),
  z.strictObject({ op: z.literal('read'), path: relativePath }),
  z.strictObject({ op: z.literal('write'), path: relativePath, content: text(TOOL_BYTES) }),
  /** Reads a picture, as base64. */
  z.strictObject({ op: z.literal('look'), path: relativePath }),
  /** Writes a picture given as base64, and the folders it needs. */
  z.strictObject({ op: z.literal('put'), path: relativePath, content: z.base64().max(PICTURE_TEXT) }),
  z.strictObject({ op: z.literal('list'), path: z.union([z.enum(['.', '/workspace', '/workspace/']).transform(() => '.'), relativePath]) }),
])

export type WorkspaceOperation = z.infer<typeof workspaceOperation>

export const workspaceResult = z.strictObject({
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
})

export type WorkspaceResult = z.infer<typeof workspaceResult>

export interface WorkspaceRun {
  readonly signal: AbortSignal
  /** The link a person opens when this run's site wants one, if the run was given a page. */
  readonly page?: string
  execute(input: WorkspaceOperation, signal?: AbortSignal): Promise<WorkspaceResult>
  /** Trusted controller only. Promote this run after its result and Job revision are accepted. */
  checkpoint(): Promise<void>
  cancel(): Promise<void>
}

export interface DockerWorkspaceOptions {
  stateDir: string
  image?: string
  binary?: string
  socket?: string
  runSeconds?: number
  commandTimeoutMs?: number
  requestLimit?: number
  memoryMb?: number
  cpus?: number
  pidsLimit?: number
  workspaceSizeMb?: number
  tmpSizeMb?: number
  openFiles?: number
  checkpointMaxBytes?: number
  egress?: boolean | EgressOptions
  /** IANA name for the container's clock. */
  timezone?: string
  /** Publishes a port for the page a person taps on when a site wants one. */
  page?: boolean
}

interface ResolvedWorkspaceConfig {
  stateDir: string
  image: string
  binary: string
  socket: string
  runSeconds: number
  commandTimeoutMs: number
  requestLimit: number
  memoryMb: number
  cpus: number
  pidsLimit: number
  workspaceSizeMb: number
  tmpSizeMb: number
  openFiles: number
  checkpointMaxBytes: number
  egress: ResolvedEgressOptions
  timezone: string
  page: boolean
}

const optionsSchema = z.strictObject({
  stateDir: z.string().refine(isAbsolute),
  image: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9:./_@-]{0,254}$/)
    .default('python:3.13-alpine'),
  binary: z.string().refine(isAbsolute).default('/usr/local/bin/docker'),
  socket: z.string().refine(isAbsolute).default('/var/run/docker.sock'),
  runSeconds: z.number().int().min(5).max(32_400).default(900),
  commandTimeoutMs: z.number().int().min(100).max(300_000).default(120_000),
  requestLimit: z.number().int().min(1).max(10_000).default(200),
  memoryMb: z.number().int().min(64).max(8192).default(512),
  cpus: z.number().min(0.1).max(8).default(1),
  pidsLimit: z.number().int().min(16).max(4096).default(256),
  workspaceSizeMb: z.number().int().min(4).max(2048).default(128),
  tmpSizeMb: z.number().int().min(4).max(1024).default(64),
  openFiles: z.number().int().min(64).max(65_536).default(512),
  checkpointMaxBytes: z
    .number()
    .int()
    .min(1024 * 1024)
    .max(4 * 1024 ** 3)
    .optional(),
  egress: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
  timezone: z.string().regex(/^[A-Za-z0-9_+\/-]{1,64}$/).default('UTC'),
  page: z.boolean().default(false),
})

const networkInspectSchema = z.object({
  IPAM: z
    .object({
      Config: z
        .array(
          z.object({
            Subnet: z.string().optional(),
            Gateway: z.string().optional(),
          }),
        )
        .nullable()
        .optional(),
    })
    .optional(),
  Containers: z
    .record(
      z.string(),
      z.object({
        Name: z.string().optional(),
        IPv4Address: z.string().optional(),
      }),
    )
    .nullable()
    .optional(),
})

function checked(result: DockerResult, purpose: string): DockerResult {
  if (result.code !== 0) throw new Error(`${purpose} failed: ${result.stderr.toString('utf8').trim()}`)
  return result
}

async function removeContainer(docker: DockerRequest, name: string, allowMissing: boolean) {
  const result = await docker(['rm', '--force', name], MANAGEMENT)
  const stderr = result.stderr.toString()
  if (allowMissing && stderr.includes(name) && /no such container/i.test(stderr)) return
  checked(result, 'Remove workspace container')
}

async function removeNetwork(docker: DockerRequest, name: string, allowMissing: boolean) {
  const result = await docker(['network', 'rm', name], MANAGEMENT)
  const stderr = result.stderr.toString().trim()
  if (allowMissing && stderr.includes(name) && /not found/i.test(stderr)) return
  checked(result, 'Remove workspace network')
}

async function inspectNetwork(docker: DockerRequest, name: string, signal?: AbortSignal) {
  const raw = checked(
    await docker(['network', 'inspect', '--format', '{{json .}}', name], { ...MANAGEMENT, signal }),
    `Inspect Docker network ${name}`,
  )
    .stdout.toString('utf8')
    .trim()
  return networkInspectSchema.parse(JSON.parse(raw))
}

async function hasCheckpoint(path: string, maxBytes: number): Promise<boolean> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return false
  if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid workspace checkpoint')
  return true
}

function workerExec(name: string, command: readonly string[], input = false, opId?: string) {
  return [
    'exec',
    ...(input ? ['--interactive'] : []),
    '--user',
    WORKER_USER,
    '--workdir',
    '/workspace',
    ...(opId === undefined ? [] : ['--env', `DASHES_OP=${opId}`]),
    name,
    ...command,
  ]
}

const python = ['/usr/local/bin/python3', '-I', '-S', '-B', '-c', containerFiles]

/**
 * Carries the owner's page from the published port on the proxy to the container. The workspace network is
 * internal, so its published ports do not work, but the proxy also sits on the outbound network.
 */
const PAGE_FORWARD = String.raw`
import asyncio, sys
target = sys.argv[1], int(sys.argv[2])
async def carry(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except OSError:
        pass
    finally:
        writer.close()
async def handle(reader, writer):
    try:
        other = await asyncio.open_connection(*target)
    except OSError:
        writer.close()
        return
    await asyncio.gather(carry(reader, other[1]), carry(other[0], writer))
async def main():
    server = await asyncio.start_server(handle, '0.0.0.0', int(sys.argv[2]))
    async with server:
        await server.serve_forever()
asyncio.run(main())
`

const waitForProxyScript = String.raw`
import socket, sys, time
host, port = sys.argv[1], int(sys.argv[2])
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    try:
        with socket.create_connection((host, port), timeout=0.5):
            sys.exit(0)
    except OSError:
        time.sleep(0.05)
sys.exit("egress proxy did not become ready")
`

/** Jobs with a run open in this process. A lock file for any other Job is left over from a failed cleanup. */
const openLocks = new Set<string>()

export class DockerWorkspace {
  private readonly config: ResolvedWorkspaceConfig

  constructor(
    options: DockerWorkspaceOptions,
    private readonly request?: DockerRequest,
  ) {
    const parsed = optionsSchema.parse(options)
    const egress = resolveEgressOptions(options.egress)
    // An archive of many small files is a little bigger than the files.
    const defaultCheckpointBytes = Math.max(160, parsed.workspaceSizeMb * 1.5) * 1024 * 1024
    this.config = {
      stateDir: parsed.stateDir,
      image: parsed.image,
      binary: parsed.binary,
      socket: parsed.socket,
      runSeconds: parsed.runSeconds,
      commandTimeoutMs: parsed.commandTimeoutMs,
      requestLimit: parsed.requestLimit,
      memoryMb: parsed.memoryMb,
      cpus: parsed.cpus,
      pidsLimit: parsed.pidsLimit,
      workspaceSizeMb: parsed.workspaceSizeMb,
      tmpSizeMb: parsed.tmpSizeMb,
      openFiles: parsed.openFiles,
      checkpointMaxBytes: parsed.checkpointMaxBytes ?? defaultCheckpointBytes,
      egress,
      timezone: parsed.timezone,
      page: parsed.page,
    }
  }

  /**
   * Removes what a crashed service left behind, using the names recorded in its lock files. Saved files
   * are kept. Call only at startup, while no other service uses this state folder.
   */
  async sweep(): Promise<void> {
    const { stateDir, binary, socket } = this.config
    const files = await readdir(stateDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const clientConfig = join(stateDir, 'docker-client')
    const docker = this.request ?? dockerCli(binary, socket, clientConfig)
    for (const file of files) {
      if (file.endsWith('.pending')) await unlink(join(stateDir, file))
      if (file.endsWith('.lock')) await this.clear(docker, join(stateDir, file))
    }
  }

  /** Removes what a lock file lists, then the lock. */
  private async clear(docker: DockerRequest, lock: string) {
    const names = (await readFile(lock, 'utf8')).match(/\bdashes-(?:worker|proxy|net)-[0-9a-f-]{36}\b/g) ?? []
    for (const name of names) {
      if (name.startsWith('dashes-net-')) await removeNetwork(docker, name, true)
      else await removeContainer(docker, name, true)
    }
    await unlink(lock)
  }

  async open(job: string, signal?: AbortSignal): Promise<WorkspaceRun> {
    jobSchema.parse(job)
    signal?.throwIfAborted()
    const config = this.config
    await mkdir(config.stateDir, { recursive: true, mode: 0o700 })
    const state = await lstat(config.stateDir)
    if (!state.isDirectory() || state.mode & 0o077 || state.uid !== process.getuid?.()) {
      throw new Error('Workspace state must be a private directory owned by the controller')
    }
    const clientConfig = join(config.stateDir, 'docker-client')
    await mkdir(clientConfig, { recursive: true, mode: 0o700 })
    const docker = this.request ?? dockerCli(config.binary, config.socket, clientConfig)
    const inspected = checked(
      await docker(
        [
          'image',
          'inspect',
          '--format',
          '{{.Id}} {{.Os}} {{with index .Config "Volumes"}}{{len .}}{{else}}0{{end}}',
          config.image,
        ],
        { ...MANAGEMENT, signal },
      ),
      'Inspect local workspace image',
    )
      .stdout.toString()
      .trim()
    const match = /^(sha256:[0-9a-f]{64}) linux 0$/.exec(inspected)
    if (!match) throw new Error('Workspace image must be a local Linux image without declared volumes')
    const imageId = match[1]

    const runId = randomUUID()
    const name = 'dashes-worker-' + runId
    const proxyName = config.egress.enabled ? 'dashes-proxy-' + runId : undefined
    const networkName = config.egress.enabled ? 'dashes-net-' + runId : undefined
    // The page needs the proxy, because the workspace network is internal and publishes nothing by itself.
    const pagePort = config.page && config.egress.enabled ? await reservedPort() : undefined
    const page = pagePort === undefined ? undefined : ownerPageLink(pagePort)
    const lock = join(config.stateDir, job + '.lock')
    const checkpoint = join(config.stateDir, job + '.tar')
    const lockBody = [
      name,
      ...(proxyName ? [`proxy=${proxyName}`] : []),
      ...(networkName ? [`network=${networkName}`] : []),
      '',
    ].join('\n')
    if (openLocks.has(lock)) throw new Error('Workspace already has a run')
    openLocks.add(lock)
    try {
      if (existsSync(lock)) await this.clear(docker, lock)
      await writeFile(lock, lockBody, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      openLocks.delete(lock)
      throw error
    }

    let networkCreateAttempted = false
    let networkCreated = false
    let proxyCreateAttempted = false
    let proxyCreated = false
    let createAttempted = false
    let created = false
    try {
      const saved = await hasCheckpoint(checkpoint, config.checkpointMaxBytes)
      signal?.throwIfAborted()

      let proxyEnv: string[] = []
      let proxyIp: string | undefined
      if (config.egress.enabled && proxyName && networkName) {
        const outboundInfo = await inspectNetwork(docker, config.egress.outboundNetwork, signal)
        const blockedIps = new Set<string>()
        for (const entry of outboundInfo.IPAM?.Config ?? []) {
          if (entry.Gateway) blockedIps.add(entry.Gateway)
        }

        networkCreateAttempted = true
        checked(
          await docker(
            [
              'network',
              'create',
              '--internal',
              // --internal alone still lets a container reach services on the Docker host through the gateway.
              '--opt=com.docker.network.bridge.gateway_mode_ipv4=isolated',
              '--label',
              'dashes.workspace=true',
              networkName,
            ],
            // Like the creates below, not cut short: afterwards it must be clear what exists.
            MANAGEMENT,
          ),
          'Create internal workspace network',
        )
        networkCreated = true
        signal?.throwIfAborted()

        const internalInfo = await inspectNetwork(docker, networkName, signal)
        let allowedSubnet: string | undefined
        for (const entry of internalInfo.IPAM?.Config ?? []) {
          if (entry.Gateway) blockedIps.add(entry.Gateway)
          if (entry.Subnet && !entry.Subnet.includes(':')) allowedSubnet = entry.Subnet
        }
        if (!allowedSubnet) {
          throw new Error('Internal workspace network is missing an IPv4 subnet')
        }

        const proxyFiles = Math.max(256, config.egress.maxConnections * 4)
        proxyCreateAttempted = true
        checked(
          await docker(
            [
              'create',
              '--pull=never',
              '--name',
              proxyName,
              '--label',
              'dashes.workspace=true',
              `--network=${networkName}`,
              '--ipc=none',
              '--read-only',
              '--init',
              '--no-healthcheck',
              '--log-driver=json-file',
              '--log-opt=max-size=1m',
              '--log-opt=max-file=1',
              ...(pagePort === undefined ? [] : [`--publish=0.0.0.0:${pagePort}:${PAGE_PORT}`]),
              '--cap-drop=ALL',
              '--security-opt=no-new-privileges=true',
              `--user=${WORKER_USER}`,
              `--pids-limit=${config.egress.proxyPidsLimit}`,
              `--memory=${config.egress.proxyMemoryMb}m`,
              `--memory-swap=${config.egress.proxyMemoryMb}m`,
              '--cpus=0.5',
              // Each connection has two ends.
              `--ulimit=nofile=${proxyFiles}:${proxyFiles}`,
              '--env=LANG=C.UTF-8',
              '--workdir=/',
              '--entrypoint=/usr/local/bin/python3',
              imageId,
              '-I',
              '-S',
              '-B',
              '-c',
              egressProxySource,
              '--port',
              String(PROXY_PORT),
              '--allowed-client-subnet',
              allowedSubnet,
              '--blocked-ips',
              [...blockedIps].join(','),
              '--max-connections',
              String(config.egress.maxConnections),
              '--connect-timeout-ms',
              String(config.egress.connectTimeoutMs),
              '--request-timeout-ms',
              String(config.egress.requestTimeoutMs),
              '--max-total-bytes',
              String(config.egress.maxTotalBytes),
            ],
            MANAGEMENT,
          ),
          'Create egress proxy container',
        )
        proxyCreated = true
        signal?.throwIfAborted()

        checked(
          await docker(['network', 'connect', config.egress.outboundNetwork, proxyName], {
            ...MANAGEMENT,
            signal,
          }),
          'Connect egress proxy to outbound network',
        )
        signal?.throwIfAborted()

        checked(await docker(['start', proxyName], { ...MANAGEMENT, signal }), 'Start egress proxy container')
        signal?.throwIfAborted()

        const attached = await inspectNetwork(docker, networkName, signal)
        const proxyEntry = Object.values(attached.Containers ?? {}).find((item) => item.Name === proxyName)
        const rawIp = proxyEntry?.IPv4Address?.split('/')[0]
        if (!rawIp) throw new Error('Could not determine egress proxy IP address on internal network')
        proxyIp = rawIp
        const proxyUrl = `http://${proxyIp}:${PROXY_PORT}`
        proxyEnv = [
          `--env=HTTP_PROXY=${proxyUrl}`,
          `--env=HTTPS_PROXY=${proxyUrl}`,
          `--env=http_proxy=${proxyUrl}`,
          `--env=https_proxy=${proxyUrl}`,
          // Node ignores the settings above without this.
          '--env=NODE_USE_ENV_PROXY=1',
          '--env=NO_PROXY=127.0.0.1,localhost',
          '--env=no_proxy=127.0.0.1,localhost',
        ]
      }

      const workspaceInodes = Math.max(4096, Math.min(262_144, config.workspaceSizeMb * 256))
      const tmpInodes = Math.max(2048, Math.min(131_072, config.tmpSizeMb * 128))
      const fsizeBytes = Math.max(config.workspaceSizeMb, config.tmpSizeMb) * 1024 * 1024

      createAttempted = true
      checked(
        await docker(
          [
            'create',
            '--pull=never',
            '--name',
            name,
            '--label',
            'dashes.workspace=true',
            networkName ? `--network=${networkName}` : '--network=none',
            '--ipc=none',
            '--read-only',
            '--init',
            '--no-healthcheck',
            '--log-driver=none',
            '--cap-drop=ALL',
            '--security-opt=no-new-privileges=true',
            '--user=0:0',
            `--pids-limit=${config.pidsLimit}`,
            `--memory=${config.memoryMb}m`,
            `--memory-swap=${config.memoryMb}m`,
            `--cpus=${config.cpus}`,
            `--ulimit=nofile=${config.openFiles}:${config.openFiles}`,
            `--ulimit=fsize=${fsizeBytes}:${fsizeBytes}`,
            `--tmpfs=/workspace:rw,nosuid,nodev,exec,size=${config.workspaceSizeMb}m,nr_inodes=${workspaceInodes},uid=1000,gid=1000,mode=0700`,
            `--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=${config.tmpSizeMb}m,nr_inodes=${tmpInodes},uid=1000,gid=1000,mode=0700`,
            ...(page
              ? [`--env=DASHES_HANDOFF_LINK=${page}`, `--env=DASHES_HANDOFF_PORT=${PAGE_PORT}`]
              : []),
            '--env=HOME=/workspace',
            '--env=TMPDIR=/tmp',
            '--env=LANG=C.UTF-8',
            `--env=TZ=${config.timezone}`,
            ...proxyEnv,
            '--workdir=/',
            '--entrypoint=/bin/sleep',
            imageId,
            String(config.runSeconds),
          ],
          MANAGEMENT,
        ),
        'Create workspace container',
      )
      created = true
      signal?.throwIfAborted()
      checked(await docker(['start', name], { ...MANAGEMENT, signal }), 'Start workspace container')
      if (page && proxyName && networkName) {
        const attachedNow = await inspectNetwork(docker, networkName, signal)
        const workerIp = Object.values(attachedNow.Containers ?? {})
          .find((item) => item.Name === name)
          ?.IPv4Address?.split('/')[0]
        if (!workerIp) throw new Error('Could not find the workspace address for the owner page')
        checked(
          await docker(
            [
              'exec',
              '-d',
              '--user',
              WORKER_USER,
              '--workdir',
              '/tmp',
              proxyName,
              '/usr/local/bin/python3',
              '-I',
              '-S',
              '-B',
              '-c',
              PAGE_FORWARD,
              workerIp,
              String(PAGE_PORT),
            ],
            { ...MANAGEMENT, signal },
          ),
          'Start the owner page forwarder',
        )
      }
      if (proxyIp !== undefined) {
        checked(
          await docker(
            workerExec(name, [
              '/usr/local/bin/python3',
              '-I',
              '-S',
              '-B',
              '-c',
              waitForProxyScript,
              proxyIp,
              String(PROXY_PORT),
            ]),
            { ...MANAGEMENT, signal },
          ),
          'Wait for egress proxy readiness',
        )
      }
      if (saved) {
        checked(
          await docker(workerExec(name, [...python, 'restore'], true), {
            timeoutMs: CHECKPOINT_TIMEOUT_MS,
            outputBytes: MANAGEMENT.outputBytes,
            inputFile: checkpoint,
            signal,
          }),
          'Restore workspace checkpoint',
        )
      }
      signal?.throwIfAborted()
      return new DockerRun(docker, name, proxyName, networkName, lock, checkpoint, config, page, signal)
    } catch (error) {
      openLocks.delete(lock)
      const cleanupErrors: unknown[] = []
      const interrupted = error instanceof DockerInterrupted
      const ambiguous =
        (createAttempted && !created && interrupted) ||
        (proxyCreateAttempted && !proxyCreated && interrupted) ||
        (networkCreateAttempted && !networkCreated && interrupted)
      if (createAttempted) {
        try {
          await removeContainer(docker, name, !created)
        } catch (cleanup) {
          cleanupErrors.push(cleanup)
        }
      }
      if (proxyCreateAttempted && proxyName) {
        try {
          await removeContainer(docker, proxyName, !proxyCreated)
        } catch (cleanup) {
          cleanupErrors.push(cleanup)
        }
      }
      if (networkCreateAttempted && networkName) {
        try {
          await removeNetwork(docker, networkName, !networkCreated)
        } catch (cleanup) {
          cleanupErrors.push(cleanup)
        }
      }
      if (cleanupErrors.length === 0 && !ambiguous) {
        try {
          await unlink(lock)
        } catch (cleanup) {
          cleanupErrors.push(cleanup)
        }
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([error, ...cleanupErrors], 'Workspace provisioning and cleanup failed')
      }
      throw error
    }
  }
}

class DockerRun implements WorkspaceRun {
  private readonly aborter = new AbortController()
  private readonly timer: NodeJS.Timeout
  private readonly onAbort = () => {
    void this.cancel().catch(() => undefined)
  }
  private active?: Promise<DockerResult>
  private closing?: Promise<void>
  private requests = 0

  constructor(
    private readonly docker: DockerRequest,
    private readonly name: string,
    private readonly proxyName: string | undefined,
    private readonly networkName: string | undefined,
    private readonly lock: string,
    private readonly saved: string,
    private readonly config: ResolvedWorkspaceConfig,
    readonly page: string | undefined,
    private readonly parent?: AbortSignal,
  ) {
    this.timer = setTimeout(this.onAbort, config.runSeconds * 1000)
    this.timer.unref()
    parent?.addEventListener('abort', this.onAbort, { once: true })
    if (parent?.aborted) this.onAbort()
  }

  get signal(): AbortSignal {
    return this.aborter.signal
  }

  async execute(input: WorkspaceOperation, signal?: AbortSignal): Promise<WorkspaceResult> {
    const operation = workspaceOperation.parse(input)
    if (this.closing) throw new Error('Workspace run is closed')
    if (this.active) throw new Error('Workspace already has an active operation')
    this.signal.throwIfAborted()
    signal?.throwIfAborted()
    if (this.requests >= this.config.requestLimit) throw new Error('Workspace operation limit exhausted')
    this.requests++

    const opId = randomUUID()
    const command =
      operation.op === 'shell'
        ? ['/bin/sh', '-c', 'umask 077\n' + operation.command]
        : [...python, operation.op, operation.path]
    const stdin =
      operation.op === 'write' || operation.op === 'put'
        ? Buffer.from(operation.content, operation.op === 'put' ? 'base64' : 'utf8')
        : undefined
    this.active = this.docker(workerExec(this.name, command, stdin !== undefined, opId), {
      timeoutMs: this.config.commandTimeoutMs,
      outputBytes: operation.op === 'look' ? PICTURE_TEXT + 1024 : TOOL_BYTES,
      signal: signal ? AbortSignal.any([this.signal, signal]) : this.signal,
      input: stdin,
    })
    try {
      const result = await this.active
      return {
        exitCode: result.code,
        stdout: result.stdout.toString('utf8'),
        stderr: result.stderr.toString('utf8'),
      }
    } catch (error) {
      const recoverable =
        error instanceof DockerInterrupted &&
        (error.reason === 'timeout' || error.reason === 'output') &&
        !this.signal.aborted &&
        !signal?.aborted
      if (recoverable) {
        try {
          checked(
            await this.docker(workerExec(this.name, [...python, 'kill', opId]), {
              ...MANAGEMENT,
              signal: this.signal,
            }),
            'Kill timed-out workspace command processes',
          )
        } catch (killError) {
          const cleanup = this.cancel()
          this.active = undefined
          try {
            await cleanup
          } catch (failure) {
            throw new AggregateError([error, killError, failure], 'Workspace recovery and cleanup failed')
          }
          throw new AggregateError([error, killError], 'Workspace command recovery failed')
        }
        if (error.reason === 'timeout') {
          return {
            exitCode: 124,
            stdout: '',
            stderr: `Command timed out after ${this.config.commandTimeoutMs}ms and its processes were killed.\n`,
          }
        }
        return {
          exitCode: 125,
          stdout: '',
          stderr: `Command exceeded the ${TOOL_BYTES}-byte combined output limit and its processes were killed. Redirect large output to a file in /workspace and inspect it in pieces.\n`,
        }
      }

      const cleanup = this.cancel()
      this.active = undefined
      try {
        await cleanup
      } catch (failure) {
        throw new AggregateError([error, failure], 'Workspace operation and cleanup failed')
      }
      throw error
    } finally {
      this.active = undefined
    }
  }

  checkpoint(): Promise<void> {
    if (this.closing) return Promise.reject(new Error('Workspace run is closed'))
    if (this.active) return Promise.reject(new Error('Workspace operation still active'))
    this.closing = this.finish(true)
    return this.closing
  }

  cancel(): Promise<void> {
    this.aborter.abort(new Error('Workspace run closed'))
    this.closing ??= this.finish(false)
    return this.closing
  }

  private async finish(promote: boolean): Promise<void> {
    const pending = this.saved + '.' + this.name + '.pending'
    let staged = false
    let snapshotFailed = false
    let snapshotError: unknown
    try {
      if (promote) {
        try {
          const file = await open(pending, 'wx', 0o600)
          staged = true
          try {
            const snapshot = checked(
              await this.docker(workerExec(this.name, [...python, 'snapshot']), {
                timeoutMs: CHECKPOINT_TIMEOUT_MS,
                outputBytes: this.config.checkpointMaxBytes,
                outputFile: file,
                signal: this.signal,
              }),
              'Snapshot workspace',
            )
            const warning = snapshot.stderr.toString('utf8').trim()
            if (warning) console.warn(warning)
            this.signal.throwIfAborted()
            // The work is done, so running out of time while tidying up must not throw it away.
            clearTimeout(this.timer)
            this.parent?.removeEventListener('abort', this.onAbort)
            await file.sync()
          } finally {
            await file.close()
          }
        } catch (error) {
          snapshotFailed = true
          snapshotError = error
        }
      }
      const cleanupErrors: unknown[] = []
      try {
        await removeContainer(this.docker, this.name, false)
      } catch (error) {
        cleanupErrors.push(error)
      }
      if (this.proxyName) {
        try {
          await removeContainer(this.docker, this.proxyName, false)
        } catch (error) {
          cleanupErrors.push(error)
        }
      }
      if (this.networkName) {
        try {
          await removeNetwork(this.docker, this.networkName, false)
        } catch (error) {
          cleanupErrors.push(error)
        }
      }
      if (this.active) await this.active.catch(() => undefined)
      if (cleanupErrors.length > 0) {
        throw cleanupErrors.length === 1
          ? cleanupErrors[0]
          : new AggregateError(cleanupErrors, 'Workspace cleanup failed')
      }
      try {
        if (snapshotFailed) throw snapshotError
        if (promote) {
          this.signal.throwIfAborted()
          await rename(pending, this.saved)
          staged = false
        }
      } finally {
        await unlink(this.lock)
      }
    } finally {
      openLocks.delete(this.lock)
      this.aborter.abort(new Error('Workspace run closed'))
      this.parent?.removeEventListener('abort', this.onAbort)
      clearTimeout(this.timer)
      if (staged) await unlink(pending)
    }
  }
}
