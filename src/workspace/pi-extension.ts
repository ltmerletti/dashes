import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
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
  { op: 'list', description: 'List a workspace directory. Use "." to list its root.', fields: ['path'] },
] as const

interface PiTool {
  name: string
  label: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, { type: 'string' }>
    required: string[]
    additionalProperties: false
  }
  execute(
    id: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    content: Array<{ type: 'text'; text: string }>
    details: undefined
    isError: boolean
  }>
}

export const workspaceTools = tools.map(({ op }) => 'workspace_' + op)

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
  for (const { op, description, fields } of tools) {
    const name = 'workspace_' + op
    pi.registerTool({
      name,
      label: name,
      description,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(fields.map((field) => [field, { type: 'string' as const }])),
        required: [...fields],
        additionalProperties: false,
      },
      async execute(_id, args, signal) {
        const operation = workspaceOperation.parse({ ...args, op })
        const result = await callPiWorkspace(socket, operation, signal)
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          details: undefined,
          isError: result.exitCode !== 0,
        }
      },
    })
  }
}
