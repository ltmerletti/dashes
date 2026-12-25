#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { ZodError, z } from 'zod'
import { backup, restore } from './backup.js'
import { pairing, privateDir, readPrivate, replacePrivate, savePrivate, settings } from './config.js'
import { demo } from './demo.js'
import { health } from './ops/health.js'
import { serviceCommand } from './ops/service.js'
import { update } from './ops/update.js'
import { createService, t3Runtime } from './service.js'
import { connectionName, Connections, reads, type Connection } from './connections/index.js'
import { known } from './connections/known.js'
import { isSafe, signInTo } from './connections/sign-in.js'
import { Logins, siteName } from './logins.js'
import { McpClient } from './mcp.js'
import { configure, findOnPath } from './setup.js'
import { Store } from './store.js'
import { T3LoginError, T3RuntimeError, loginToT3 } from './t3/index.js'
import { TelegramChannel, TelegramPairingError, pairTelegram } from './telegram/index.js'
import { TerminalChannel } from './terminal.js'

/** Its message is safe to print. */
class Usage extends Error {}
const help = `Dashes · one assistant you can text

  setup      Connect T3, create the projects and pick a model
  check      Test the T3 connection, model and projects
  chat       Talk to Dashes in this terminal
  pair       Connect a Telegram bot
  run        Start the service on Telegram
  service    Install, remove or check the background service
  health     Check Dashes, Docker, T3 and disk space
  update     Pull and build the latest version
  login      Sign in to T3 again
  connections  List connected accounts and apps. Also: connections add NAME [URL], connections remove NAME
  logins     List saved logins for sites. Also: logins add SITE, logins remove SITE
  inspect    Show recent turns and messages
  backup     Save state to the backups folder, or a chosen folder
  restore    Put a backup back, with Dashes stopped
  demo       Watch a scripted example, offline

State lives in ~/.local/state/dashes. Set DASHES_HOME to use another folder.`

async function ask(
  prompt: string,
  { hidden = false, fallback = '', signal }: { hidden?: boolean; fallback?: string; signal?: AbortSignal } = {},
) {
  if (!stdin.isTTY) throw new Usage('This needs an interactive terminal.')
  const mute = new Writable({ write: (_data, _encoding, done) => done() })
  const rl = createInterface({ input: stdin, output: hidden ? mute : stdout, terminal: true })
  const interrupt = new AbortController()
  rl.on('SIGINT', () => interrupt.abort())
  const shown = fallback ? `${prompt} [${fallback}] ` : `${prompt} `
  try {
    if (hidden) stdout.write(shown)
    return (await rl.question(hidden ? '' : shown, {
      signal: signal ? AbortSignal.any([signal, interrupt.signal]) : interrupt.signal,
    })).trim() || fallback
  } finally {
    rl.close()
    if (hidden) stdout.write('\n')
  }
}
async function pick<T>(title: string, items: T[], label: (item: T) => string): Promise<T> {
  console.log(`\n${title}`)
  items.forEach((item, index) => console.log(`  ${index + 1}. ${label(item)}`))
  for (;;) {
    const item = items[Number(await ask('Number:')) - 1]
    if (item !== undefined) return item
  }
}

const signIn = z.strictObject({ token: z.string().min(1), expiresAt: z.iso.datetime() })

async function login(home: string, endpoint: string, signal: AbortSignal) {
  const signedIn = new AbortController()
  const result = await loginToT3({
    endpoint,
    signal,
    async onUrl(url) {
      console.log(`\nOpen this link, choose "Full access" and approve:\n\n${url}\n`)
      if (!stdin.isTTY) return
      console.log('If your browser is on another machine, it ends on a page that will not load.')
      return ask("Paste that page's address here:", { signal: signedIn.signal })
    },
  }).finally(() => signedIn.abort())
  if (result.access !== 'full-access' && result.access !== 'unknown')
    throw new Usage('Dashes needs Full access in T3 to start agents. Run this again and choose it.')
  const saved = { token: result.token, expiresAt: result.expiresAt.toISOString() }
  replacePrivate(home, 't3.json', JSON.stringify(saved))
  const file = join(home, 'state.sqlite')
  if (existsSync(file)) {
    const store = new Store(file)
    store.newSignIn()
    store.close()
  }
  console.log('Signed in to T3.')
  return saved
}

const NAMES = { pi: 'Pi', opencode: 'OpenCode' }

function earlierSettings(home: string) {
  if (!existsSync(join(home, 'config.json'))) return undefined
  return settings.safeParse(JSON.parse(readPrivate(home, 'config.json'))).data
}

/** Null for none. */
async function askNumber(question: string, fallback: number | null, valid: z.ZodType<number>) {
  for (;;) {
    const answer = (await ask(question, { fallback: String(fallback ?? 'none') })).replace(/^\$/, '')
    if (answer.toLowerCase() === 'none') return null
    const number = valid.safeParse(Number(answer))
    if (number.success) return number.data
    console.log('Write a number like 5, or none.')
  }
}

async function askSpendingLimits(home: string) {
  const { perDay, perJob } = earlierSettings(home)?.spendingLimits ?? { perDay: 5, perJob: 2 }
  const amount = z.number().positive().max(100_000)
  return {
    perDay: await askNumber('How many dollars may Dashes spend a day before scheduled jobs wait? "none" for no limit:', perDay, amount),
    perJob: await askNumber('And any one job?', perJob, amount),
  }
}

/** Some providers, such as a university, allow only so many requests. */
async function askRequestLimits(home: string, agent: keyof typeof NAMES, model: string) {
  const provider = model.split('/')[0]
  const { [provider]: before, ...others } = earlierSettings(home)?.requestLimits ?? {}
  const count = z.int().positive()
  const perMinute = await askNumber(`How many requests a minute does ${provider} allow?`, before?.perMinute ?? null, count)
  const atOnce = await askNumber('And how many at the same time?', before?.atOnce ?? null, count)
  if (perMinute === null && atOnce === null) return others
  for (;;) {
    const field = agent === 'pi' ? 'baseUrl in ~/.pi/agent/models.json' : 'baseURL in your OpenCode settings'
    const url = await ask(`What is the address of ${provider}? It is the ${field}:`, { fallback: before?.url })
    const limits = settings.shape.requestLimits.safeParse({
      ...others,
      [provider]: { url, perMinute: perMinute ?? undefined, atOnce: atOnce ?? undefined },
    })
    if (limits.success) return limits.data
    console.log('Write it like https://example.edu/v1.')
  }
}

/** News that comes up in these hours waits for the end of them. */
async function askQuietHours(home: string) {
  const before = earlierSettings(home)
  const now = before ? before.quietHours : { start: '00:00', end: '08:00' }
  for (;;) {
    const answer = await ask('When should news wait until later, such as at night? "none" for never:', {
      fallback: now ? `${now.start}-${now.end}` : 'none',
    })
    if (answer === 'none') return null
    const [start, end] = answer.split('-').map((time) => time.trim())
    const hours = settings.shape.quietHours.safeParse({ start, end })
    if (hours.success) return hours.data
    console.log('Write it like 23:00-07:30.')
  }
}

async function setup(home: string, signal: AbortSignal) {
  console.log('In T3, open Settings → Sharing & access and copy the MCP URL.')
  console.log('If T3 is on a server, use its https:// address, so the sign-in page opens on your own computer.')
  const endpoint = await ask('MCP URL:', { fallback: 'http://127.0.0.1:3773/mcp' })
  const { token } = await login(home, endpoint, signal)
  const agent = await pick('What should run the agents?', ['pi', 'opencode'] as const, (name) => NAMES[name])
  const config = await configure(
    home,
    {
      endpoint,
      token,
      agent,
      agentBinary: await ask(`Full path to ${NAMES[agent]}:`, { fallback: findOnPath(agent) }),
      timezone: await ask('Your timezone:', { fallback: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      quietHours: await askQuietHours(home),
      spendingLimits: await askSpendingLimits(home),
      async chooseProvider(launcher, sessions, list) {
        if (agent === 'opencode') {
          console.log('\nDashes keeps its OpenCode sessions apart from yours, so sign in for it once.')
          await ask(`In another terminal, run this, then press Enter here:\n\n  ${launcher} auth login\n`)
        }
        console.log(`\nIn T3, open Settings → Providers and add another ${NAMES[agent]} entry called "Dashes".`)
        console.log(`Set its binary path to:\n\n  ${launcher}\n`)
        if (agent === 'pi') {
          console.log(`Add this environment variable:\n\n  PI_CODING_AGENT_SESSION_DIR=${sessions}\n`)
          console.log("Then turn on Usage access for it, so T3's Usage page shows what Dashes costs.\n")
        }
        await ask('Press Enter when it says it is ready.')
        const found = await list()
        if (!found.length) throw new Usage('T3 lists no working entries for that. Check the new one, then run setup again.')
        const provider = await pick('Which entry did you just add?', found, ({ name }) => name)
        const model = await pick('Which model should Dashes use?', provider.models, (name) => name)
        return { provider: provider.id, model, requestLimits: await askRequestLimits(home, agent, model) }
      },
    },
    signal,
  )
  console.log(await t3Runtime(config, token).probe(signal))
  console.log('\nReady. Try `dashes chat`, or `dashes pair` to use Telegram.')
}

function inspect(home: string) {
  const store = new Store(join(home, 'state.sqlite'))
  try {
    console.table(
      store.rows(
        'SELECT id,kind,status,job,finished-started AS ms,thread_id FROM turns ORDER BY id DESC LIMIT 20',
      ),
    )
    console.table(
      store.rows('SELECT id,status,job,substr(body,1,60) AS body FROM outbox ORDER BY id DESC LIMIT 20'),
    )
  } finally {
    store.close()
  }
}

function show(report: { ok: boolean; lines: string[] }) {
  if (report.lines.length) console.log(report.lines.join('\n'))
  if (!report.ok) process.exitCode = 1
}

async function manageConnections(home: string, args: string[], signal: AbortSignal) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { key: { type: 'boolean', default: false }, change: { type: 'boolean', default: false }, tools: { type: 'string' } },
  })
  const [action, name, address, ...rest] = positionals
  const connections = new Connections(home)
  if (!action) {
    const mine = Object.entries(connections.list()).map(([name, about]) => {
      const made = Object.entries(connections.commands(name)).map(([command, does]) => `\n  ${command}: ${does}`)
      return `${name}: ${about}${made.length ? `\n  Commands its jobs made:${made.join('')}` : ''}`
    })
    console.log(mine.join('\n') || 'Nothing is connected yet.')
    return console.log(`\nYou can add ${known.map(({ name }) => name).join(', ')}, or any MCP server with \`dashes connections add NAME URL\`.`)
  }
  if (!['add', 'remove'].includes(action) || !name || rest.length || !connectionName.safeParse(name).success)
    throw new Usage('Use `dashes connections`, `dashes connections add gmail`, `dashes connections add NAME URL` or `dashes connections remove NAME`.')
  if (action === 'remove') {
    if (!connections.remove(name)) throw new Usage(`There is no connection called ${name}.`)
    return console.log(`Removed ${name}. To end the sign-in on their side too, remove Dashes in the settings of that account.`)
  }
  const listed = known.find((server) => server.name === name)
  const url = address ?? listed?.url
  if (!url) throw new Usage(`${name} is not on the list. Give its address too, like \`dashes connections add ${name} https://example.com/mcp\`.`)
  if (!isSafe(url)) throw new Usage('The address has to start with https://.')
  const server = listed?.url === url ? listed : undefined
  if (!server)
    console.log(`Nobody has checked ${new URL(url).host} for Dashes. Only go on if it belongs to the company whose account you want to connect.`)

  const about = server?.about ?? (await ask('What is it for, in a few words?', { signal, fallback: name }))

  if (values.change && server?.scope && !server.change) throw new Usage(`Dashes can only read in ${name}.`)
  let access: Connection['access']
  if (values.key) access = await ask('Key:', { hidden: true, signal })
  else {
    const signedIn = new AbortController()
    const given = await signInTo({
      url,
      name,
      scope: (values.change && server?.change) || server?.scope,
      params: server?.params,
      signal: AbortSignal.any([signal, AbortSignal.timeout(20 * 60_000)]),
      async askClient() {
        console.log(server?.client?.() ?? `${name} wants an ID that you make in its developer settings. If it gives out keys instead, use --key.`)
        const id = await ask('Client ID:', { signal })
        return { id, secret: (await ask('Client secret, if there is one:', { hidden: true, signal })) || undefined }
      },
      async onUrl(url) {
        console.log(`\nOpen this address and sign in:\n\n${url}\n`)
        if (!stdin.isTTY) return undefined
        const prompt = 'If the page at the end does not load, paste its address here. Otherwise wait:'
        return ask(prompt, { signal: AbortSignal.any([signal, signedIn.signal]) }).catch(() => undefined)
      },
    }).finally(() => signedIn.abort())
    access = given ?? null
  }
  const token = access && typeof access === 'object' ? access.token : (access ?? undefined)
  const tools = await new McpClient(url, async () => token, name).listTools({ timeoutMs: 30_000, signal })
  const wanted = values.tools?.split(',').map((tool) => tool.trim())
  const missing = wanted?.find((tool) => !tools.some(({ name }) => name === tool))
  if (missing) throw new Usage(`${name} has no tool ${missing}. It has ${tools.map(({ name }) => name).join(', ')}.`)
  // Some servers do not say what their tools do. Then the owner can, but not against what the server says.
  const allowed = tools.filter((tool) => (wanted ? wanted.includes(tool.name) && tool.annotations?.readOnlyHint !== false : reads(tool))).map(({ name }) => name)
  const may = values.change || values.key || !server?.scope
  const changes = tools.filter(({ name }) => !allowed.includes(name) && (wanted?.includes(name) ?? may)).map(({ name }) => name)
  if (!allowed.length)
    throw new Usage(`${name} does not say which of its tools only read, so choose some with --tools: ${tools.map(({ name }) => name).join(', ')}`)
  connections.save(name, { url, about, tools: allowed, ...(changes.length && { changes }), access })
  console.log(`\nConnected. Jobs that need ${name} can use ${allowed.join(', ')}.`)
  if (changes.length) console.log(`Dashes asks you each time before it uses ${changes.join(', ')}.`)
  else if (!wanted && allowed.length < tools.length) console.log(`It can only read there. To let it send or change things too, run this again with --change.`)
  console.log('What a job reads there goes to the model you use.')
}

async function manageLogins(home: string, [action, name, ...rest]: string[]) {
  const logins = new Logins(home)
  if (!action) return console.log(logins.sites().join('\n') || 'No logins saved. Add one with `dashes logins add example.com`.')
  if (!['add', 'remove'].includes(action) || !name || rest.length)
    throw new Usage('Use `dashes logins`, `dashes logins add example.com` or `dashes logins remove example.com`.')
  const site = siteName(name)
  if (!site) throw new Usage(`${name} is not a site. Write it like example.com.`)
  if (action === 'remove') {
    if (!logins.remove(site)) throw new Usage(`There is no login for ${site}.`)
    return console.log(`Removed ${site}. A job that is signed in there stays so until the site ends that. To end it now, sign out everywhere on the site.`)
  }
  const username = await ask(`Username or email for ${site}:`)
  const password = await ask('Password:', { hidden: true })
  if (!username || !password) throw new Usage('Nothing was saved, because one of them was empty.')
  logins.save(site, username, password)
  console.log(`Saved. Jobs you ask for something that needs ${site} can now sign in there.`)
}

async function serve(home: string, command: 'chat' | 'run', signal: AbortSignal) {
  const config = settings.parse(JSON.parse(readPrivate(home, 'config.json')))
  const { token, expiresAt } = signIn.parse(JSON.parse(readPrivate(home, 't3.json')))
  let firstOffset = 0
  let channel
  if (command === 'chat') channel = new TerminalChannel()
  else {
    if (!existsSync(join(home, 'pair.json'))) throw new Usage('Run `dashes pair` first.')
    const owner = pairing.parse(JSON.parse(readPrivate(home, 'pair.json')))
    firstOffset = owner.offset
    channel = new TelegramChannel({
      ...owner,
      token: readPrivate(home, 'telegram.token'),
      onPollError: () => console.error('Telegram did not answer. Trying again.'),
    })
  }
  const store = new Store(join(home, 'state.sqlite'))
  let reminder: NodeJS.Timeout | undefined
  try {
    const service = createService(home, config, token, store, channel, {
      channelName: command === 'chat' ? 'terminal' : 'telegram',
    })
    const warn = () => {
      const days = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 86_400_000))
      if (days < 5)
        service.app.notice(`My T3 sign-in runs out in ${days} days. Run "dashes login" on the server.`)
    }
    warn()
    reminder = setInterval(warn, 86_400_000)
    console.log(command === 'chat' ? 'Say something. Ctrl-C to leave.' : 'Dashes is running. Ctrl-C to stop.')
    await service.serve(firstOffset, signal)
  } finally {
    clearInterval(reminder)
    store.close()
  }
}

async function main([command, ...rest]: string[]) {
  process.umask(0o077)
  if (!command || command === '--help' || command === 'help') return console.log(help)
  if (command === 'logins') return manageLogins(privateDir(), rest)
  if (command === 'connections') return manageConnections(privateDir(), rest, new AbortController().signal)
  const commands = ['setup', 'check', 'chat', 'pair', 'run', 'service', 'health', 'update', 'login', 'inspect', 'backup', 'restore', 'demo']
  const [least, most] = { service: [1, 1], restore: [1, 1], backup: [0, 1] }[command] ?? [0, 0]
  if (!commands.includes(command) || rest.length < least! || rest.length > most!)
    throw new Usage(help)
  if (command === 'demo') return demo()
  const home = privateDir()
  if (command === 'backup')
    return console.log((await backup(home, { folder: rest[0] && resolve(rest[0]) })).message)
  if (command === 'inspect') return inspect(home)
  const report =
    command === 'service'
      ? await serviceCommand(home, rest[0])
      : command === 'health'
        ? await health(home)
        : command === 'update'
          ? await update(home)
          : undefined
  if (report) return show(report)
  if (['check', 'chat', 'run', 'login'].includes(command) && !existsSync(join(home, 'config.json')))
    throw new Usage('Run `dashes setup` first.')

  const shutdown = new AbortController()
  process.once('SIGTERM', () => shutdown.abort())
  process.once('SIGINT', () => shutdown.abort())
  const lock = join(home, 'service.lock')
  if (existsSync(lock)) {
    const pid = Number(readPrivate(home, 'service.lock'))
    // After a reboot the number may belong to another program, so look at what it runs.
    const { stdout } = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
    if (Number.isInteger(pid) && pid > 0 && /(cli\.js|\bdashes) (setup|check|chat|pair|run|login)\b/.test(stdout ?? '')) throw new Usage(`Dashes is already running here (process ${pid}).`)
    unlinkSync(lock)
  }
  savePrivate(home, 'service.lock', String(process.pid))
  try {
    if (command === 'setup') return await setup(home, shutdown.signal)
    if (command === 'pair') {
      console.log('If you have no bot yet, open a chat with @BotFather in Telegram, send /newbot and pick a name.')
      const token = await ask('The token @BotFather gave you:', { hidden: true })
      const identity = await pairTelegram(
        token,
        (url) => console.log(`\nOpen this link on your phone and press Start:\n\n${url}\n`),
        async (_, name) => (await ask(`Is ${name} you? Type yes:`)).toLowerCase() === 'yes',
        shutdown.signal,
      )
      replacePrivate(home, 'telegram.token', token)
      replacePrivate(home, 'pair.json', JSON.stringify(identity))
      // Another bot counts its messages from another number.
      const store = new Store(join(home, 'state.sqlite'))
      store.setOffset('offset:telegram', identity.offset, Date.now())
      store.close()
      await new TelegramChannel({ ...identity, token })
        .send("We're connected. Text me what you need.", AbortSignal.timeout(15_000))
        .catch(() => undefined)
      return console.log('Paired. Telegram can read bot chats, so keep anything sensitive out of them.')
    }
    if (command === 'restore') return console.log((await restore(home, rest[0])).message)
    if (command === 'chat' || command === 'run') return await serve(home, command, shutdown.signal)
    const config = settings.parse(JSON.parse(readPrivate(home, 'config.json')))
    if (command === 'login') return void (await login(home, config.t3.endpoint, shutdown.signal))
    const { token } = signIn.parse(JSON.parse(readPrivate(home, 't3.json')))
    console.log(await t3Runtime(config, token).probe(shutdown.signal))
    if (!config.helperProjects.length || !config.spareProject)
      console.log('This was set up by an older Dashes. Rebuild the images and run setup again to get everything.')
  } finally {
    unlinkSync(lock)
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof ZodError)
    console.error('Check these settings:', error.issues.map((issue) => issue.path.join('.')).join(', '))
  else if (error instanceof T3RuntimeError) console.error(`T3: ${error.message} (${error.code})`)
  else if (error instanceof T3LoginError) console.error(`Sign-in: ${error.message}`)
  else if (error instanceof TelegramPairingError) console.error('Pairing failed:', error.reason)
  else console.error(error instanceof Error ? error.message : 'Something went wrong.')
  process.exitCode = 1
})
