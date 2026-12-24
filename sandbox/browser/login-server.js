// Signs in for the worker. Dashes starts this as a user of its own and keeps its input and output, which is the
// only way a password gets here. The worker can ask it to sign in, and gets the session but not the password.
const { chmodSync, mkdtempSync, rmSync } = require('node:fs')
const { createServer } = require('node:net')
const { createInterface } = require('node:readline')
const { open } = require('./open.js')
const { visit, settle, verdict } = require('./browse.js')
const { find, within } = require('./login-form.js')
const { read } = require('./session.js')

const REQUEST_BYTES = 20 * 1024 * 1024
/** The worker's command is stopped after two minutes, and it may have looked at an old session first. */
const TIME_MS = 75_000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
/** Asks Dashes, one question at a time. */
async function dashes(question) {
  process.stdout.write(JSON.stringify(question) + '\n')
  const { value, done } = await lines.next()
  if (done) process.exit()
  return JSON.parse(value)
}

const textOf = (page) => page.evaluate(() => document.body?.innerText ?? '').catch(() => '')
const quote = (text) => `"${text.replace(/\s+/g, ' ').trim().slice(0, 400)}"`
const WAITING =
  /check your (phone|email|inbox|device)|approve (the|this|your)|confirm (it'?s|that it'?s|it is) you|verify (it'?s you|your identity)|security question|two.?(factor|step)|sent (you )?a (link|notification)/i

/** Every way the secrets could be written in a session or in what the worker is told. */
const forms = (secret) => [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1), Buffer.from(secret).toString('base64')]

const holds = (text, secrets) => secrets.flatMap(forms).some((form) => text.includes(form))

/** Leaves out what a site stored with the password in it. */
function clean({ cookies, origins }, secrets) {
  const safe = (value) => !holds(JSON.stringify(value), secrets)
  return {
    cookies: cookies.filter(safe),
    origins: origins.map(({ origin, localStorage = [], indexedDB = [] }) => ({
      origin,
      localStorage: localStorage.filter(safe),
      indexedDB: indexedDB.filter(safe),
    })),
  }
}

async function submit(page, { button }, field) {
  const before = page.url() + (await textOf(page))
  if (button) await button.click({ timeout: 10_000 })
  else await field.press('Enter')
  for (let i = 0; i < 24; i++) {
    await sleep(500)
    if (page.url() + (await textOf(page)) !== before) break
  }
  await settle(page)
}

async function work({ site, url, before }, page, context, secrets) {
  const allowed = await dashes({ check: site })
  if (allowed.refused) return { ok: false, text: allowed.refused }
  const at = () => new URL(page.url()).hostname
  const elsewhere = () => ({
    ok: false,
    text: `The sign-in goes to ${at()}, which is not part of ${site}, and the login is only for ${site}. Nothing was filled in there.`,
  })

  // A site knows a visitor it asked for a code before. Only a page that waits for one gets the rest too.
  const own = ({ domain }) => within(`https://${domain.replace(/^\./, '')}`, site)
  const state = { cookies: (before?.state?.cookies ?? []).filter(own), origins: [] }
  const resumes = allowed.code && within(before?.waiting, site)
  if (resumes) state.origins = (before.state.origins ?? []).filter(({ origin }) => within(origin, site))
  if (state.cookies.length || state.origins.length) await context.setStorageState(state).catch(() => {})

  const starts = [url, `https://${site}/`, `https://${site}/login`].filter(Boolean)
  let response = await visit(page, resumes ? before.waiting : starts.shift())
  let login
  /** What has been sent. */
  const sent = {}
  let followed = false
  for (let step = 0; step < 12; step++) {
    if (!within(page.url(), site) && !sent.password) return elsewhere()
    const turned = await verdict(page, Object.keys(sent).length ? undefined : response?.status())
    if (turned !== 'ok') return { ok: false, text: `Not signed in to ${site}.`, state: turned, url: page.url() }

    let form = await find(page, site)
    for (let i = 0; i < 16 && form.person; i++) {
      await sleep(500)
      form = await find(page, site)
    }
    if (form.person)
      return { ok: false, text: `${site} wants to check that a person is there before it lets anyone sign in. That is not for you to do. Say in your report that it asks for this.` }

    const asksCode = form.code.length > 0 && (sent.username || sent.password || resumes)
    if (!asksCode && !form.password && !form.username) {
      if (sent.password || sent.code) break
      if (form.link && !followed) {
        followed = true
        if (form.href) {
          if (!within(form.href, site)) return { ...elsewhere(), text: elsewhere().text.replace(at(), new URL(form.href).hostname) }
          response = await visit(page, form.href)
        } else {
          await form.link.click({ timeout: 10_000 })
          await settle(page)
        }
        continue
      }
      if (!starts.length)
        return { ok: false, text: `There is no sign-in form at ${page.url()}. Find the address of the sign-in page and run: browse --login ${site} URL` }
      followed = false
      response = await visit(page, starts.shift())
      continue
    }

    if (!within(form.target, site) || !within(form.frame.url(), site) || !within(page.url(), site)) return elsewhere()
    if (!login) {
      login = await dashes({ ask: site })
      if (login.refused) return { ok: false, text: login.refused }
      secrets.push(...[login.password, login.username, login.code].filter(Boolean))
    }
    // The fields found belong to the page that was just checked. If it has moved on since, filling them fails.
    if (asksCode) {
      if (!login.code || sent.code) {
        const session = { state: clean(await read(context), [login.password]), waiting: page.url() }
        const again = sent.code ? 'It did not take the code from the owner. ' : ''
        const text = `Not signed in yet. ${again}${site} asks for a code: ${quote(await textOf(page))}\nStop here. Say in your summary that ${site} asks for this code and where it says it sent it, so that the owner can text it.`
        return { ok: false, text, session }
      }
      if (form.code.length > 1) for (const [i, box] of form.code.entries()) await box.fill(login.code[i] ?? '')
      else await form.code[0].fill(login.code)
      sent.code = true
      await submit(page, form, form.code[0])
    } else if (form.password) {
      if (sent.password) {
        await dashes({ wrong: site })
        return { ok: false, text: `${site} did not accept the login. It says: ${quote(form.error || (await textOf(page)))}\nDo not try again. Say in your report that the owner has to check it.` }
      }
      if (form.username) await form.username.fill(login.username)
      await form.password.fill(login.password)
      sent.password = true
      await submit(page, form, form.password)
    } else {
      if (sent.username || sent.password)
        return { ok: false, text: `${site} did not go on after the username. It says: ${quote(form.error || (await textOf(page)))}` }
      await form.username.fill(login.username)
      sent.username = true
      await submit(page, form, form.username)
    }
  }

  const text = await textOf(page)
  const { link } = await find(page, site)
  if (link) return { ok: false, text: `The login was sent, but ${site} still offers to sign in at ${page.url()}. It says: ${quote(text)}` }
  if (text.length < 1500 && WAITING.test(text))
    return { ok: false, text: `Not signed in yet. ${site} wants the owner to do something: ${quote(text)}\nStop here and say in your summary exactly what it asks for.` }
  // A form can put what was typed into the address.
  const landed = within(page.url(), site) && !holds(page.url(), [login.password]) ? page.url() : `https://${site}/`
  return {
    ok: true,
    text: `Signed in to ${site}. It opened ${landed}\nOpen its pages with: browse --as ${site} URL`,
    session: { state: clean(await read(context), [login.password]), page: landed },
  }
}

async function signIn(request) {
  const folder = mkdtempSync('/login/browser-')
  const secrets = []
  let browser
  try {
    const opened = await open({ alone: folder })
    browser = opened.browser
    const late = sleep(TIME_MS).then(() => ({ ok: false, text: `Signing in to ${request.site} took too long.` }))
    const done = work(request, opened.page, opened.context, secrets)
    done.catch(() => {})
    const result = await Promise.race([done, late])
    for (const secret of secrets.flatMap(forms))
      for (const part of ['text', 'url']) result[part] = result[part]?.replaceAll(secret, '[hidden]')
    return result
  } catch (error) {
    // An error can quote what was being filled in.
    const known = /net::ERR_\w+|Timeout \d+ms/.exec(error?.message)?.[0]
    return { ok: false, text: `Signing in to ${request.site} failed${known ? `: ${known}` : ''}.` }
  } finally {
    await browser?.close().catch(() => {})
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  }
}

let last = Promise.resolve()
process.umask(0o077)
const server = createServer({ allowHalfOpen: true }, (socket) => {
  const chunks = []
  let bytes = 0
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    bytes += chunk.length
    if (bytes > REQUEST_BYTES) socket.destroy()
    else chunks.push(chunk)
  })
  socket.once('end', () => {
    last = last
      .then(() => {
        const { site, url, before } = JSON.parse(Buffer.concat(chunks).toString())
        return signIn({ site: String(site), url: url && String(url), before })
      })
      .catch(() => ({ ok: false, text: 'Signing in failed.' }))
      .then((result) => socket.end(JSON.stringify(result)))
  })
})
// The folder is not the worker's, so it can use the socket but not replace it.
server.listen('/login/ask.sock', () => chmodSync('/login/ask.sock', 0o666))
