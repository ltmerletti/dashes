#!/usr/bin/env node
// `handoff.js URL` opens one page and serves it to the owner, so they can tap whatever the site is
// waiting for, such as Cloudflare's box. `browse` starts this and prints the link. `--close` ends it
// gracefully, and `--status` says whether one is running.
const { createServer } = require('node:http')
const { readFileSync, renameSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { open, busy, FOLDER } = require('./open.js')
// `DASHES_OP` belongs to the command that started this, and a timeout of that command would kill it.
delete process.env.DASHES_OP

const STATE = join(FOLDER, 'handoff.json')
const CLEARED = join(FOLDER, 'cleared.json')
const COOKIES = join(FOLDER, 'cookies.json')
/** How long the link keeps working without anyone touching it. */
const IDLE_MS = 20 * 60_000
/** The page is a live view, so it is written again on every turn of the loop. */
const FRAME_MS = 700

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function state() {
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'))
  } catch {
    return undefined
  }
}

/** Whether the process that wrote the state file is still there. */
function alive(entry) {
  try {
    process.kill(entry.pid, 0)
    return true
  } catch {
    return false
  }
}

function put(file, data) {
  writeFileSync(`${file}.new`, JSON.stringify(data))
  renameSync(`${file}.new`, file)
}

const PAGE = `<!doctype html>
<meta name=viewport content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Dashes: a person is needed</title>
<style>
  body { margin: 0; font: 15px system-ui, sans-serif; background: #111; color: #eee; }
  header { padding: 10px 12px; background: #1d1d1d; position: sticky; top: 0; }
  p { margin: 4px 0; }
  .url { color: #9ab; font-size: 12px; word-break: break-all; }
  .wrap { overflow-x: auto; background: #fff; }
  #view { display: block; width: 100%; height: auto; background: #fff; touch-action: manipulation; }
  .zoom #view { width: 1440px; max-width: none; }
  .row { display: flex; gap: 6px; padding: 8px 12px; }
  button { flex: 0 0 auto; font: inherit; padding: 9px 12px; border-radius: 8px; border: 1px solid #444; background: #262626; color: #eee; }
  input { flex: 1 1 auto; font: inherit; padding: 9px; border-radius: 8px; border: 1px solid #444; background: #222; color: #eee; min-width: 4em; }
  #done { background: #1c6b3a; border-color: #2a8c4d; }
  #note { padding: 0 12px 12px; color: #fa6; min-height: 1.4em; }
</style>
<header>
  <p><b>Tap what the page is waiting for.</b> Press Done when it lets you through.</p>
  <p class=url id=url></p>
</header>
<div class=row><button id=reload>Reload</button><button id=back>Back</button><button id=up>&uarr;</button><button id=down>&darr;</button><button id=zoom>Zoom</button></div>
<div class=row><input id=text placeholder="type here, after tapping the field"><button id=send>Send</button><button id=enter>Enter</button><button id=erase>&#9003;</button></div>
<div class=row><button id=done>Done</button></div>
<div class=wrap id=wrap><img id=view alt="the page"></div>
<div id=note></div>
<script>
  const view = document.getElementById('view')
  const note = document.getElementById('note')
  const token = location.pathname.split('/').filter(Boolean)[0]
  let busyFrame = false
  let waiting = false

  async function frame() {
    if (waiting || document.hidden) return
    waiting = true
    try {
      const reply = await fetch('/' + token + '/state')
      const said = await reply.json()
      if (said.done) { note.textContent = 'Done. You can close this.'; return }
      document.getElementById('url').textContent = said.title ? said.title + ' — ' + said.url : said.url
      if (!busyFrame) {
        busyFrame = true
        const picture = new Image()
        picture.onload = picture.onerror = () => (busyFrame = false)
        picture.src = '/' + token + '/shot?t=' + Date.now()
        view.src = picture.src
      }
    } catch {}
    waiting = false
  }
  setInterval(frame, ${FRAME_MS})

  async function act(body) {
    try {
      const reply = await fetch('/' + token + '/act', { method: 'POST', body: JSON.stringify(body) })
      const said = await reply.json()
      note.textContent = said.note || ''
    } catch (error) {
      note.textContent = 'Lost the server: ' + error.message
    }
  }

  let at
  view.addEventListener('pointerdown', (event) => {
    const box = view.getBoundingClientRect()
    at = { x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height }
  })
  view.addEventListener('pointerup', () => at && act({ what: 'tap', ...at, size: view.naturalWidth }))
  document.getElementById('reload').onclick = () => act({ what: 'reload' })
  document.getElementById('back').onclick = () => act({ what: 'back' })
  document.getElementById('zoom').onclick = () => document.getElementById('wrap').classList.toggle('zoom')
  document.getElementById('up').onclick = () => act({ what: 'scroll', by: -600 })
  document.getElementById('down').onclick = () => act({ what: 'scroll', by: 600 })
  document.getElementById('send').onclick = () => {
    const field = document.getElementById('text')
    act({ what: 'text', text: field.value }).then(() => (field.value = ''))
  }
  document.getElementById('enter').onclick = () => act({ what: 'key', key: 'Enter' })
  document.getElementById('erase').onclick = () => act({ what: 'key', key: 'Backspace' })
  document.getElementById('done').onclick = () => act({ what: 'done' })
  frame()
</script>`

/** `token` is the first part of the path; the rest says what to do. */
function parts(url) {
  return new URL(url, 'http://here').pathname.split('/').filter(Boolean)
}

async function main() {
  const args = process.argv.slice(2)
  const entry = state()
  if (args[0] === '--status') {
    console.log(entry && alive(entry) ? JSON.stringify(entry) : '')
    return
  }
  if (args[0] === '--close') {
    if (!entry || !alive(entry)) return
    process.kill(entry.pid, 'SIGTERM')
    // Waiting for it means the saved files are complete by the time the run is saved too.
    for (let i = 0; i < 60 && alive(entry); i++) await sleep(100)
    return
  }
  const target = args[0]
  if (!target) throw new Error('Usage: handoff.js URL, or --status, or --close')
  const link = process.env.DASHES_HANDOFF_LINK
  if (!link) throw new Error('Set DASHES_HANDOFF_LINK to the link the owner opens')
  const port = Number(process.env.DASHES_HANDOFF_PORT ?? 8099)
  const token = new URL(link).pathname.split('/').filter(Boolean)[0]
  // A page that is still open owns the port, so its link is the one to use.
  if (entry && alive(entry)) {
    console.log(entry.link)
    return
  }

  // A browser that is still open gets a copy of the saved files instead, which is why this is only a pause.
  if (busy()) await sleep(500)
  const opened = await open()
  const { browser, context, page } = opened
  const mine = { url: target, link, port, pid: process.pid, at: Date.now() }
  let ending = false
  /** The clearance cookie is written to the files every few seconds, in case this ends badly. */
  const keepCookies = () =>
    context
      .cookies()
      .then(
        (cookies) => {
          const here = new URL(target).hostname
          put(COOKIES, { cookies: cookies.filter(({ domain }) => here.endsWith(domain.replace(/^\./, ''))) })
        },
        () => undefined,
      )
      .catch(() => undefined)
  const finish = async (cleared) => {
    if (ending) return
    ending = true
    // Graceful, so anything still in the browser's memory reaches the files.
    await keepCookies()
    if (cleared) put(CLEARED, { url: page.url(), at: Date.now() })
    await browser.close().catch(() => undefined)
    put(STATE, { ...mine, pid: 0 })
    process.exit(0)
  }
  process.on('SIGTERM', () => void finish(false))
  process.on('SIGINT', () => void finish(false))
  const timer = setInterval(() => void keepCookies(), 5_000)

  let idle = Date.now()
  const server = createServer(async (request, reply) => {
    idle = Date.now()
    const [first, what] = parts(request.url ?? '/')
    const send = (type, body) => {
      reply.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
      reply.end(body)
    }
    if (first !== token) return (reply.writeHead(404), reply.end())
    try {
      if (what === undefined) return send('text/html; charset=utf-8', PAGE)
      if (what === 'shot')
        return send('image/jpeg', await page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => Buffer.alloc(0)))
      if (what === 'state')
        return send(
          'application/json',
          JSON.stringify({
            title: await page.title().catch(() => ''),
            url: page.url(),
            done: ending || state()?.pid === 0,
          }),
        )
      if (what === 'act' && request.method === 'POST') {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        const note = await act(body)
        return send('application/json', JSON.stringify({ note }))
      }
      reply.writeHead(404)
      reply.end()
    } catch (error) {
      reply.writeHead(500, { 'content-type': 'text/plain' })
      reply.end(error.message)
    }
  })
  server.once('error', (error) => {
    console.error(error.message)
    void finish(false)
  })
  // The link is only put in the files once it answers, so `browse` never prints a dead one.
  const listening = Promise.withResolvers()
  server.once('listening', listening.resolve)
  server.listen(port, '0.0.0.0')
  await listening.promise
  put(STATE, mine)
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 })
  } catch (error) {
    console.error(error.message)
  }

  /** Runs what the owner did on the page. Resolves with something to show them. */
  async function act(body) {
    const { width, height } = page.viewportSize() ?? { width: 1440, height: 960 }
    const scale = body.size ? width / body.size : 1
    switch (body.what) {
      case 'tap': {
        const x = Math.round(body.x * width * scale)
        const y = Math.round(body.y * height * scale)
        await page.mouse.move(x, y).catch(() => undefined)
        await page.mouse.down()
        await sleep(60)
        await page.mouse.up()
        await sleep(1200)
        return ''
      }
      case 'scroll':
        await page.mouse.wheel(0, body.by)
        await sleep(400)
        return ''
      case 'text':
        await page.keyboard.insertText(body.text)
        return ''
      case 'key':
        await page.keyboard.press(body.key)
        await sleep(500)
        return ''
      case 'back':
        await page.goBack().catch(() => undefined)
        return ''
      case 'reload':
        await page.reload().catch(() => undefined)
        return ''
      case 'done':
        clearInterval(timer)
        setImmediate(() => void finish(true))
        return 'Saving.'
      default:
        return 'Unknown.'
    }
  }

  const wait = setInterval(() => {
    if (Date.now() - idle < IDLE_MS) return
    clearInterval(wait)
    void finish(false)
  }, 30_000)
  // The server can outlive the browser if it crashes.
  page.on('close', () => void finish(false))
  console.log(link)
}

if (require.main === module)
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
