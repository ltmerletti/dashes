// The worker's side of signing in. The password never comes here.
const { createConnection } = require('node:net')
const { rmSync } = require('node:fs')
const { join } = require('node:path')
const { open } = require('./open.js')
const { visit } = require('./browse.js')
const { find, within } = require('./login-form.js')
const { folderFor, load, store } = require('./session.js')

const SOCKET = '/login/ask.sock'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Whether the session from an earlier run still works. */
async function stillSignedIn(site, { page: url }) {
  const { browser, page } = await open({ as: site })
  const check = async () => {
    await visit(page, url)
    const { password, username, link } = await find(page, site)
    return within(page.url(), site) && !password && !username && !link
  }
  try {
    return await Promise.race([check(), sleep(25_000)])
  } finally {
    await browser.close().catch(() => {})
  }
}

async function ask(request) {
  const send = () =>
    new Promise((resolve, reject) => {
      const socket = createConnection(SOCKET, () => socket.end(JSON.stringify(request)))
      const chunks = []
      socket.on('data', (chunk) => chunks.push(chunk))
      socket.once('error', reject)
      socket.once('end', () => resolve(Buffer.concat(chunks).toString()))
    })
  for (let tries = 0; ; tries++) {
    try {
      return JSON.parse(await send())
    } catch {
      // It starts together with the run.
      if (tries < 5) await sleep(1000)
      else return { ok: false, text: 'This Job has not been given a login. Say in your report what one would add.' }
    }
  }
}

/** Signs in to a site, unless an earlier sign-in still works. */
async function signIn(site, url) {
  const before = load(site)
  if (before && !before.waiting && (await stillSignedIn(site, before).catch(() => false)))
    return { ok: true, text: `Still signed in to ${site}. Open its pages with: browse --as ${site} URL` }
  const { session, ...result } = await ask({ site, url, before: before && { ...before, state: load(site).state } })
  if (session) {
    rmSync(join(folderFor(site), 'profile'), { recursive: true, force: true })
    store(site, { ...session, fresh: true })
  }
  return result
}

module.exports = { signIn }
