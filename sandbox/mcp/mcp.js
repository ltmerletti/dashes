#!/usr/bin/env node
// Uses an MCP server from the shell, so its tool descriptions are only read when they are wanted.
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')

const REGISTRY = 'https://registry.modelcontextprotocol.io/v0/servers'
const MAX_TEXT = 48_000
const usage = `mcp search WORDS          find servers in the public registry
mcp SERVER                list its tools
mcp SERVER TOOL           show what one tool takes
mcp SERVER TOOL JSON      call it
SERVER is a URL or a command in quotes, such as "npx -y PACKAGE"`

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
  if (server === 'search' && tool) return search([tool, json, ...rest].filter(Boolean).join(' '))
  if (!server || server === 'search' || server.startsWith('-') || rest.length) return console.log(usage)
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
