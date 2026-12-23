import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ToolSpec } from '../contracts.js'
import { pictureType, type Picture } from '../picture.js'
import { workspaceOperation } from './docker-workspace.js'
import { callPiWorkspace } from './pi-binding.js'

const tools = [
  {
    op: 'shell',
    description: 'Run a shell command with /workspace as the working directory.',
    fields: ['command'],
  },
  { op: 'read', description: 'Read a UTF-8 file inside the workspace.', fields: ['path'] },
  {
    op: 'write',
    description: 'Write a UTF-8 file inside the workspace. Its parent directory must exist.',
    fields: ['path', 'content'],
  },
  {
    op: 'look',
    description: 'Look at a picture inside the workspace, such as a JPEG or PNG file. You see the picture itself.',
    fields: ['path'],
  },
  { op: 'list', description: 'List a workspace directory. Use "." to list its root.', fields: ['path'] },
] as const

interface PiTool extends ToolSpec {
  label: string
  execute(
    id: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
    details: undefined
    isError: boolean
  }>
}

export const workspaceSpecs: ToolSpec[] = tools.map(({ op, description, fields }) => ({
  name: 'workspace_' + op,
  description,
  parameters: {
    type: 'object',
    properties: Object.fromEntries(fields.map((field) => [field, { type: 'string' }])),
    required: [...fields],
    additionalProperties: false,
  },
}))
export const workspaceTools = workspaceSpecs.map(({ name }) => name)

/** Runs a `workspace_` tool in the sandbox behind `socket`. */
export async function callWorkspaceTool(socket: string, name: string, args: unknown, signal?: AbortSignal) {
  const op = name.replace('workspace_', '')
  const result = await callPiWorkspace(socket, workspaceOperation.parse({ ...(args as object), op }), signal)
  return op === 'look' && result.exitCode === 0 ? seen(result.stdout) : result
}

/** Turns what `look` read into a picture. */
export function seen(data: string): Picture {
  const type = pictureType(Buffer.from(data.slice(0, 64), 'base64'))
  if (!type) throw new Error('That is not a JPEG, PNG, GIF or WebP picture')
  return { type, data }
}

export function piWorkspaceArgs(agentDir: string): string[] {
  if (!isAbsolute(agentDir)) throw new Error('Pi requires a trusted absolute agent directory')
  return [
    '--agent-dir',
    agentDir,
    '--no-approve',
    '--no-session',
    '--no-builtin-tools',
    '--no-extensions',
    '--no-mcp',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
    '--extension',
    fileURLToPath(import.meta.url),
    '--tools',
    workspaceTools.join(','),
  ]
}

/** Extension entry point. The model supplies only tool arguments, never the bound socket path. */
export default function workspaceExtension(pi: { registerTool(tool: PiTool): void }) {
  const socket = process.env.DASHES_PI_WORKSPACE_SOCKET
  if (!socket || !isAbsolute(socket)) throw new Error('Pi workspace connection is missing')
  for (const spec of workspaceSpecs) {
    pi.registerTool({
      ...spec,
      label: spec.name,
      async execute(_id, args, signal) {
        const result = await callWorkspaceTool(socket, spec.name, args, signal)
        if ('data' in result) {
          const content = [{ type: 'image' as const, data: result.data, mimeType: result.type }]
          return { content, details: undefined, isError: false }
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          details: undefined,
          isError: result.exitCode !== 0,
        }
      },
    })
  }
}
