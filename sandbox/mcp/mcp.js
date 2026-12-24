#!/usr/bin/env node
// Uses an MCP server from the shell, so its tool descriptions are only read when they are wanted.
const { existsSync, rmSync } = require('node:fs')
const { createConnection, createServer } = require('node:net')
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

/** Asks Dashes. What comes back is not cut, so that a script can read it whole. */
async function askDashes(server, tool, json) {
  const request = JSON.stringify({ server, tool, args: json === undefined ? undefined : JSON.parse(json) })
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
      const { text, failed } = JSON.parse(await send())
      if (failed) throw Object.assign(new Error(text), { answered: true })
      return console.log(text)
    } catch (error) {
      // It starts together with the run.
      if (error.answered) throw error
      if (tries >= (existsSync(SOCKET) ? 1 : 5))
        throw new Error(`There is no connection called ${server} here. Say in your report what one would add.`)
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
  if (!server || server === 'search' || server.startsWith('-') || rest.length) return console.log(usage)
  if (/^[a-z][a-z0-9-]*$/.test(server)) return askDashes(server, tool, json)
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
