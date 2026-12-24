import { posix } from 'node:path'
import { endpoint as endpointSchema } from './config.js'
import { T3RuntimeError, toRuntimeError } from './errors.js'
import { McpClient } from '../mcp.js'
import * as shape from './schemas.js'

const REQUEST_TIMEOUT_MS = 30_000

export interface AgentProvider {
  id: string
  name: string
  models: string[]
}

/** What Dashes needs from T3 before it has a configuration to give `T3Runtime`. */
export class T3Setup {
  readonly #mcp: McpClient

  constructor(endpoint: string, token: string) {
    if (!endpointSchema.safeParse(endpoint).success || token.trim() === '') {
      throw new T3RuntimeError('invalid_input', 'Setup needs a T3 /mcp address and a token')
    }
    this.#mcp = new McpClient(endpoint, token.trim())
  }

  environment(signal?: AbortSignal): Promise<{ environmentId: string; serverVersion: string }> {
    return this.#call((options) => this.#mcp.call(shape.environment, 't3_environment_read', {}, options), signal)
  }

  /**
   * Returns the ID of the T3 project for an existing folder, adding the project if T3 has none.
   * T3 compares paths as text, so pass the same spelling each time. The title applies to a new
   * project only. An archived project is restored.
   */
  ensureProject(folder: string, title: string, signal?: AbortSignal): Promise<string> {
    return this.#call(async (options) => {
      if (!posix.isAbsolute(folder)) throw new T3RuntimeError('invalid_input', 'Use an absolute project folder')
      const workspaceRoot = posix.resolve(folder)
      const existing = await this.#findProject(workspaceRoot, options)
      if (existing === undefined) {
        const args = { title, workspaceRoot, createWorkspaceRootIfMissing: false }
        return (await this.#mcp.call(shape.project, 't3_project_create', args, options)).id
      }
      if (existing.archivedAt != null) {
        const args = { projectId: existing.id, archived: false }
        await this.#mcp.call(shape.project, 't3_project_update', args, options)
      }
      return existing.id
    }, signal)
  }

  /** Provider entries for this agent that are working and list at least one model. */
  providers(driver: string, signal?: AbortSignal): Promise<AgentProvider[]> {
    return this.#call(async (options) => {
      const { providers } = await this.#mcp.call(shape.capabilities, 'orchestrator_capabilities', {}, options)
      return providers
        .filter(({ driverKind, models }) => driverKind === driver && models.length > 0)
        .map(({ providerInstanceId, displayName, models }) => ({
          id: providerInstanceId,
          name: displayName ?? providerInstanceId,
          models: models.map(({ id }) => id),
        }))
    }, signal)
  }

  async #findProject(workspaceRoot: string, options: { timeoutMs: number; signal?: AbortSignal }) {
    let cursor: number | null = 0
    while (cursor !== null) {
      const page: { projects: shape.Project[]; nextCursor: number | null } = await this.#mcp.call(
        shape.projectPage,
        't3_project_list',
        { cursor, limit: 100 },
        options,
      )
      const found = page.projects.find(
        (project) => project.deletedAt == null && posix.resolve('/', project.workspaceRoot) === workspaceRoot,
      )
      if (found !== undefined) return found
      cursor = page.nextCursor !== null && page.nextCursor > cursor ? page.nextCursor : null
    }
    return undefined
  }

  async #call<T>(
    work: (options: { timeoutMs: number; signal?: AbortSignal }) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      signal?.throwIfAborted()
      return await work({ timeoutMs: REQUEST_TIMEOUT_MS, signal })
    } catch (cause) {
      if (signal?.aborted) throw new T3RuntimeError('aborted', 'Aborted during T3 setup', { cause: signal.reason })
      throw toRuntimeError(cause)
    }
  }
}
