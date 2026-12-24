#!/usr/bin/env node
// Uses an MCP server from the shell, so its tool descriptions are only read when they are wanted.
const { spawnSync } = require('node:child_process')
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { createConnection, createServer } = require('node:net')
const { tmpdir } = require('node:os')
const { extname, join } = require('node:path')
const { createInterface } = require('node:readline')
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')

const REGISTRY = 'https://registry.modelcontextprotocol.io/v0/servers'
const MAX_TEXT = 48_000
/** Where the accounts of the owner are asked about. Dashes keeps the other end. */
const SOCKET = '/tmp/dashes-mcp.sock'
const usage = `mcp search WORDS          find servers in the public registry
mcp SERVER                list its tools
mcp SERVER TOOL           show what one tool takes
mcp SERVER TOOL JSON      call it
mcp SERVER COMMAND WORDS  run a command that an earlier job saved for a connection
mcp SERVER --save         how to save one
SERVER is a URL, a command in quotes, such as "npx -y PACKAGE", or the name of a connection you were given`

const short = (text = '', max = 200) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? line.slice(0, max - 1) + '…' : line
}

async function search(words) {
  const url = `${REGISTRY}?${new URLSearchParams({ search: words, version: 'latest', limit: '100' })}`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`The registry answered HTTP ${response.status}`)
  const { servers } = await response.json()
  // The start of a name shows who published it: com.example/... needs control of example.com.
  for (const { server } of servers) {
    const remote = server.remotes?.find(({ type }) => type === 'streamable-http')?.url
    const pack = server.packages?.find(({ registryType }) => registryType === 'npm')?.identifier
    const how = remote ?? (pack ? `"npx -y ${pack}"` : 'no URL or npm package')
    console.log(`${server.name} | ${how} | ${short(server.description, 120)}`)
  }
  if (!servers.length) console.log('Nothing found. The search only looks at names, so try one word.')
}

/** Passes questions about the owner's connections to Dashes, which started this and holds its input and output. */
function serve() {
  const waiting = new Map()
  let last = 0
  createInterface({ input: process.stdin })
    .on('line', (line) => {
      const { id } = JSON.parse(line)
      waiting.get(id)?.end(line)
      waiting.delete(id)
    })
    .on('close', () => process.exit())
  rmSync(SOCKET, { force: true })
  createServer({ allowHalfOpen: true }, (socket) => {
    const chunks = []
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('error', () => socket.destroy())
    socket.on('end', () => {
      try {
        const id = ++last
        const line = JSON.stringify({ ...JSON.parse(Buffer.concat(chunks)), id })
        waiting.set(id, socket)
        process.stdout.write(line + '\n')
      } catch {
        socket.destroy()
      }
    })
  }).listen(SOCKET)
}

const LANGUAGES = { '.py': ['py', 'python3'], '.js': ['js', 'node'], '.sh': ['sh', 'bash'] }
const saving = (server) => `mcp ${server} --save NAME FILE ABOUT
Saves the script in FILE (.py, .js or .sh) for every later job with ${server}, which runs it as \`mcp ${server} NAME WORDS\`.
ABOUT says what it prints and what WORDS can be, with an example. Saving under the same name replaces it.
\`mcp ${server} --drop NAME\` removes one.

A command does in one call what would take many, one after another. It fetches and the agent that runs it thinks. So a good one
- works for any question about what is in ${server}. WORDS go to its own search as they are
- opens everything the search found, several at the same time, with \`mcp ${server} TOOL JSON\`
- prints it whole, newest first, with dates, names and IDs, and without repeats and technical fields
- then lists other things that could hold a later change, such as those by the same people, one line each
- stays under 40,000 characters, and says so when it leaves something out or finds nothing
- stays quick when there are many thousands of things in there, so it searches for what it needs and never goes through all of it
- stops with the error when a call fails, because that is not the same as finding nothing
- never decides what matters: no scores, no flags and no lists of words, names or senders
- is short, has no options, and holds nothing from the account itself
Try the file on three different questions before you save it. Once it works, stop.`

/** Runs a command from an earlier job. It gets the words as they were typed. */
function runCommand({ language, script }, words) {
  const [ending, [, program]] = Object.entries(LANGUAGES).find(([, [name]]) => name === language)
  const folder = mkdtempSync(join(tmpdir(), 'command-'))
  try {
    const file = join(folder, `command${ending}`)
    writeFileSync(file, script)
    process.exitCode = spawnSync(program, [file, ...words], { stdio: 'inherit' }).status ?? 1
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

async function useConnection(server, tool, words) {
  if (tool === '--help' || tool === '-h') tool = undefined
  if (tool === '--save') {
    const [name, file, ...about] = words
    if (!about.length) return console.log(saving(server))
    const [language] = LANGUAGES[extname(file)] ?? []
    if (!language) throw new Error('The file has to end in .py, .js or .sh.')
    const save = { about: about.join(' '), language, script: readFileSync(file, 'utf8') }
    return console.log((await askDashes({ server, tool: name, save })).text)
  }
  if (tool === '--drop') return console.log((await askDashes({ server, tool: words[0], drop: true })).text)
  const json = words.length === 1 && words[0].trimStart().startsWith('{') ? words[0] : undefined
  const { text, command } = await askDashes({ server, tool, args: json && JSON.parse(json) })
  if (command) return runCommand(command, words)
  if (words.length && !json) throw new Error(`${tool} is a tool, so give it JSON.\n${text}`)
  console.log(text)
}

/** Asks Dashes. What comes back is not cut, so that a script can read it whole. */
async function askDashes(question) {
  const request = JSON.stringify(question)
  const send = () =>
    new Promise((resolve, reject) => {
      const socket = createConnection(SOCKET, () => socket.end(request))
      const chunks = []
      socket.on('data', (chunk) => chunks.push(chunk))
      socket.once('error', reject)
      socket.once('end', () => resolve(Buffer.concat(chunks).toString()))
    })
  for (let tries = 0; ; tries++) {
    try {
      const answer = JSON.parse(await send())
      if (answer.failed) throw Object.assign(new Error(answer.text), { answered: true })
      return answer
    } catch (error) {
      // It starts together with the run.
      if (error.answered) throw error
      if (tries >= (existsSync(SOCKET) ? 1 : 5))
        throw new Error(`There is no connection called ${question.server} here. Say in your report what one would add.`)
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
}

async function connect(server) {
  const client = new Client({ name: 'dashes', version: '1.0.0' })
  const [command, ...args] = server.trim().split(/\s+/)
  const transport = /^https?:\/\//.test(server)
    ? new StreamableHTTPClientTransport(new URL(server))
    : new StdioClientTransport({ command, args, env: process.env, stderr: 'inherit' })
  await client.connect(transport)
  return client
}

async function allTools(client) {
  const tools = []
  let cursor
  do {
    const page = await client.listTools({ cursor })
    tools.push(...page.tools)
    cursor = page.nextCursor
  } while (cursor)
  return tools
}

async function main([server, tool, json, ...rest]) {
  if (server === '--serve') return serve()
  if (server === 'search' && tool) return search([tool, json, ...rest].filter(Boolean).join(' '))
  if (!server || server === 'search' || server.startsWith('-')) return console.log(usage)
  if (/^[a-z][a-z0-9-]*$/.test(server)) return useConnection(server, tool, json === undefined ? [] : [json, ...rest])
  if (rest.length) return console.log(usage)
  const client = await connect(server)
  try {
    if (!tool) {
      for (const { name, description } of await allTools(client)) console.log(`${name}: ${short(description)}`)
      return
    }
    if (json === undefined) {
      const found = (await allTools(client)).find(({ name }) => name === tool)
      if (!found) throw new Error(`${server} has no tool called ${tool}`)
      return console.log(`${found.description ?? ''}\n${JSON.stringify(found.inputSchema)}`)
    }
    const result = await client.callTool({ name: tool, arguments: JSON.parse(json) })
    const text = result.content
      ?.map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
      .join('\n')
    const out = text || JSON.stringify(result.structuredContent ?? result)
    console.log(out.slice(0, MAX_TEXT))
    if (out.length > MAX_TEXT) console.log(`[${out.length - MAX_TEXT} more characters left out]`)
    if (result.isError) process.exitCode = 1
  } finally {
    await client.close()
  }
}

main(process.argv.slice(2)).catch((error) => {
  const refused = error.code === 401 || error.code === 403
  console.error(refused ? 'This server needs an account or key.' : String(error.message ?? error).slice(0, 1000))
  process.exitCode = 1
})
