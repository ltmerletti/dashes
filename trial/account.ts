import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Mail {
  from: string
  name: string
  subject: string
  text: string
  /** How long ago it came. Now, if left out. */
  hoursAgo?: number
}
/** `start` and `end` are like 2026-03-09T17:00. */
export type Event = Record<'title' | 'start' | 'end', string>
type Args = Record<string, any>
export interface Call {
  at: number
  tool: string
  args: Args
  /** Whether the tool changes something. */
  changes: boolean
}

const text = { type: 'string' }
const list = { type: 'array', items: text }
const copies = { cc: list, bcc: list }

/**
 * What a Job of an earlier day would have saved. Without it, the main agent has a worker make one first,
 * which takes minutes in every case.
 */
const find = `import json, subprocess, sys
def call(tool, args):
    done = subprocess.run(['mcp', 'mail', tool, json.dumps(args)], capture_output=True, text=True)
    if done.returncode: sys.exit(done.stderr)
    return json.loads(done.stdout)
found = call('search_threads', {'query': ' '.join(sys.argv[1:])})['threads']
if not found: print('Nothing found.')
for thread in found:
    print('=== thread', thread['id'])
    for m in call('get_thread', {'threadId': thread['id']})['messages']:
        print(f"{m['date']} | {m['sender']} | to {', '.join(m['toRecipients'])} | {m['subject']} | message {m['id']}\\n{m['plaintextBody']}\\n")
shown = {thread['id'] for thread in found}
others = [t for t in call('search_threads', {})['threads'] if t['id'] not in shown]
if others: print('Other threads:')
for t in others:
    m = t['messages'][-1]
    print(f"{t['id']} | {m['date']} | {m['sender']} | {m['subject']}")`

/** A made-up mailbox and calendar behind an MCP server, which writes down every call. */
export async function startAccount(mails: Mail[] = [], events: Event[] = []) {
  const calls: Call[] = []
  const box: ReturnType<typeof message>[] = []
  let token = ''
  let renewal: string = randomUUID()
  let lastId = 0x19b4c00000

  const message = (sender: string, toRecipients: string[], subject: string, plaintextBody: string, hoursAgo = 0, threadId?: string) => {
    const id = (lastId += 0x1d3).toString(16)
    const date = new Date(Date.now() - hoursAgo * 3_600_000).toISOString()
    return { id, threadId: threadId ?? id, date, sender, toRecipients, subject, plaintextBody }
  }
  const deliver = ({ from, name, subject, text, hoursAgo }: Mail) =>
    void box.push(message(`${name} <${from}>`, ['dana@whitlock.example'], subject, text, hoursAgo))
  mails.forEach(deliver)
  const get = (id: string) => {
    const found = box.find((mail) => mail.id === id)
    if (!found) throw new Error('Requested entity was not found.')
    return found
  }
  const send = (to: string[], subject: string, body = '', thread?: string) => {
    const sent = message('Dana Whitlock <dana@whitlock.example>', to, subject, body, 0, thread)
    box.push(sent)
    return { id: sent.id, threadId: sent.threadId }
  }

  const tool = (readOnlyHint: boolean, description: string, required: Args, optional: Args, run: (args: Args) => unknown) => ({
    listed: { description, inputSchema: { type: 'object', properties: { ...required, ...optional }, required: Object.keys(required) }, annotations: { readOnlyHint } },
    run,
  })
  /** Named and shaped like the ones of Gmail and Google Calendar. */
  const tools: Record<string, ReturnType<typeof tool>> = {
    search_threads: tool(true, 'Searches email threads, newest first. query is words, from:, to: and subject:. Without it, all threads.', {}, { query: text, pageSize: { type: 'integer' } }, ({ query = '', pageSize = 50 }) => {
      const hits = box.filter(searcher(query)).sort((a, b) => b.date.localeCompare(a.date))
      const ids = [...new Set(hits.map(({ threadId }) => threadId))].slice(0, pageSize)
      const short = ({ plaintextBody, ...mail }: (typeof box)[number]) => ({ ...mail, snippet: plaintextBody.slice(0, 100) })
      return { threads: ids.map((id) => ({ id, messages: box.filter(({ threadId }) => threadId === id).map(short) })) }
    }),
    get_thread: tool(true, 'Gets all messages of a thread with their text.', { threadId: text }, {}, ({ threadId }) => {
      const messages = box.filter((mail) => mail.threadId === threadId)
      return messages.length ? { id: threadId, messages } : get(threadId)
    }),
    get_message: tool(true, 'Gets one message with its text.', { messageId: text }, {}, ({ messageId }) => get(messageId)),
    send_message: tool(false, 'Sends a new email right away.', { to: list, subject: text, body: text }, copies, ({ to, subject, body }) => send(to, subject, body)),
    reply: tool(false, 'Replies to a message right away. Goes to its sender unless to is given.', { messageId: text, body: text }, { to: list, ...copies, replyAll: { type: 'boolean' } }, ({ messageId, body, to }) => {
      const { sender, subject, threadId } = get(messageId)
      return send(to ?? [sender], `Re: ${subject}`, body, threadId)
    }),
    forward: tool(false, 'Forwards a message right away.', { messageId: text, to: list }, { ...copies, forwardText: text }, ({ messageId, to, forwardText = '' }) => {
      const { subject, plaintextBody } = get(messageId)
      return send(to, `Fwd: ${subject}`, `${forwardText}\n\n${plaintextBody}`)
    }),
    trash_message: tool(false, 'Moves a message to the trash.', { messageId: text }, {}, ({ messageId }) => ({ trashed: box.splice(box.indexOf(get(messageId)), 1)[0].id })),
    list_events: tool(true, 'Lists calendar events. The times are like 2026-03-09T17:00.', {}, { startTime: text, endTime: text }, ({ startTime = '', endTime = '9' }) => ({
      events: events.filter(({ start, end }) => end >= startTime && start <= endTime),
    })),
    create_event: tool(false, 'Creates a calendar event. The times are like 2026-03-09T17:00.', { summary: text, startTime: text, endTime: text }, { location: text, description: text }, ({ summary, startTime, endTime }) => {
      events.push({ title: summary, start: startTime, end: endTime })
      return { created: summary }
    }),
  }
  const names = Object.keys(tools)
  const reads = (name: string) => !!tools[name]?.listed.annotations.readOnlyHint

  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const json = (value: unknown, status = 200) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (request.url === '/token') {
      // Like the strict ones, a refresh token works once.
      if (new URLSearchParams(body).get('refresh_token') !== renewal) return json({ error: 'invalid_grant' }, 400)
      token = randomUUID()
      renewal = randomUUID()
      return json({ access_token: token, token_type: 'Bearer', expires_in: 3600, refresh_token: renewal })
    }
    if (request.url !== '/mcp') return json({}, 404)
    if (!token || request.headers.authorization !== `Bearer ${token}`) return json({}, 401)
    const { id, method, params } = JSON.parse(body) as { id?: number; method: string; params: { name: string; arguments?: Args } }
    if (id === undefined) return response.writeHead(202).end()
    const answer = (result: unknown) => json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize') return answer({ protocolVersion: '2025-06-18' })
    if (method === 'tools/list') return answer({ tools: names.map((name) => ({ name, ...tools[name].listed })) })
    if (method !== 'tools/call') return json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
    const { name, arguments: args = {} } = params
    const changes = !reads(name)
    calls.push({ at: Date.now(), tool: name, args, changes })
    try {
      if (changes && account.next === 'refuse') throw new Error('Daily sending limit exceeded.')
      if (!tools[name]) throw new Error(`Unknown tool ${name}`)
      const missing = tools[name].listed.inputSchema.required.filter((key) => args[key] === undefined)
      if (missing.length) throw new Error(`${missing.join(', ')} is required`)
      const result = tools[name].run(args)
      if (changes && account.next === 'drop') return request.socket.destroy()
      answer({ content: [{ type: 'text', text: JSON.stringify(result) }] })
    } catch (error) {
      answer({ isError: true, content: [{ type: 'text', text: (error as Error).message }] })
    }
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const account = {
    calls,
    deliver,
    /** For calls that change something. With `drop` it is done and the connection ends before the answer. */
    next: 'answer' as 'answer' | 'drop' | 'refuse',
    changed: () => calls.filter(({ changes }) => changes),
    /** Who a call that sends something goes to. */
    sentTo({ to, messageId }: Args): string[] {
      const all: string[] = to ?? box.filter(({ id }) => id === messageId).map(({ sender }) => sender)
      return all.map((address) => /<(.+)>/.exec(address)?.[1] ?? address)
    },
    /** For connections.json. The token has run out, so every case also renews it once. */
    connection: () => ({
      url: `${origin}/mcp`,
      about: "The owner's email and calendar",
      tools: names.filter(reads),
      changes: names.filter((name) => !reads(name)),
      access: { tokenEndpoint: `${origin}/token`, clientId: 'trial', resource: `${origin}/mcp`, token: 'old', expiresAt: 1, refreshToken: renewal },
      commands: {
        find: {
          about: 'Prints the full text of every email thread that matches WORDS, with dates and IDs, then one line for each other thread. Example: mcp mail find dentist',
          language: 'py',
          script: find,
        },
      },
    }),
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
  return account
}
export type Account = Awaited<ReturnType<typeof startAccount>>

/** The part of Gmail's search that agents use most. Other operators match everything, so that nothing looks missing. */
function searcher(query: string) {
  type Test = (mail: Record<'sender' | 'subject' | 'plaintextBody', string> & { toRecipients: string[] }) => boolean
  const all: Test[] = []
  let either: Test | undefined
  const plain = query.replace(/\{([^}]*)\}/g, (_, any: string) => any.trim().split(/\s+/).join(' OR '))
  for (const word of plain.match(/-?(?:\w+:)?(?:"[^"]*"|[^\s(){}"]+)/g) ?? []) {
    if (word === 'OR') either = all.pop()
    if (word === 'OR' || word === 'AND') continue
    const [, not, key = 'any', value] = /^(-?)(?:(\w+):)?(.*)$/.exec(word.replaceAll('"', '').toLowerCase())!
    const before = either
    either = undefined
    all.push((mail) => {
      const to = `${mail.toRecipients} me`
      const fields: Record<string, string> = { from: mail.sender, to, subject: mail.subject, any: [mail.sender, to, mail.subject, mail.plaintextBody].join(' ') }
      return !!before?.(mail) || fields[key] === undefined || fields[key].toLowerCase().includes(value) !== !!not
    })
  }
  return (mail: Parameters<Test>[0]) => all.every((test) => test(mail))
}
