import workspaceExtension, { workspaceTools } from '../workspace/pi-extension.js'
import { binding } from './bindings.js'
import { callTool } from './tool-socket.js'

interface PiHost {
  registerTool(tool: unknown): void
  on(event: 'tool_call', handler: (event: { toolName: string }) => unknown): void
  on(
    event: 'before_agent_start',
    handler: (event: { systemPromptOptions?: { sections?: Record<string, unknown> } }) => unknown,
  ): void
}

/** Pi loads this for every turn Dashes starts. The launcher sets the profile, the model cannot change it. */
export default function dashesProfile(pi: PiHost) {
  const profile = binding.parse(JSON.parse(process.env.DASHES_PI_PROFILE ?? 'null'))
  const thread = process.env.T3CODE_THREAD_ID ?? ''
  const allowed = new Set(profile.tools.map(({ name }) => name))
  for (const { name, description, parameters } of profile.tools) {
    pi.registerTool({
      name,
      label: name,
      description,
      parameters,
      // Pi turns a rejection into an error the model can read and correct.
      async execute(_id: string, args: unknown, signal?: AbortSignal) {
        const reply = await callTool(profile.toolSocket, thread, name, args, signal)
        const content =
          typeof reply === 'string'
            ? { type: 'text', text: reply }
            : { type: 'image', data: reply.data, mimeType: reply.type }
        return { content: [content], details: undefined }
      },
    })
  }
  if (profile.role === 'worker') {
    workspaceExtension(pi)
    for (const name of workspaceTools) allowed.add(name)
  }
  // A second check behind Pi's allowlist, in case another extension turns something on.
  pi.on('tool_call', ({ toolName }) =>
    allowed.has(toolName) ? undefined : { block: true, reason: `${toolName} is not available here.` },
  )
  // T3 tells every agent how to use its delegation tools. These agents do not have them.
  pi.on('before_agent_start', (event) => {
    delete event.systemPromptOptions?.sections?.t3_code_orchestration
  })
}
