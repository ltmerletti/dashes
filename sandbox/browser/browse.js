#!/usr/bin/env node
// `browse URL` prints a page as text. Scripts can `require('browser')` for a Playwright page instead.
const { spawn } = require('node:child_process')
const { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { open, FOLDER } = require('./open.js')

const MAX_TEXT = 24_000
const MAX_LINKS = 150
/** The sites it has been to, and which to leave alone until when. */
const SITES = join(FOLDER, 'sites.json')
const REST_MS = 30 * 60_000
const FORBIDDEN_MS = 30 * 24 * 60 * 60_000
/** A command is stopped after two minutes and its output is lost, so stop opening pages before that. */
const TIME_MS = 90_000
const PICTURES = 8
/** The page a person taps on, while it is open. */
const HANDOFF = join(FOLDER, 'handoff.json')
/** A page a person got the browser through, waiting to be opened again. */
const CLEARED = join(FOLDER, 'cleared.json')
/** Two handoffs for one part of a site this close together would be two links to watch. */
const HANDOFF_MS = 30 * 60_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const between = (low, high) => low + Math.random() * (high - low)

const textOf = (page) => page.evaluate(() => document.body?.innerText ?? '').catch(() => '')

/** Waits until the page's text stops changing. */
async function settle(page) {
  let before = -1
  for (let i = 0; i < 16; i++) {
    const size = (await textOf(page)).length
    if (size > 0 && size === before) break
    before = size
    await sleep(500)
  }
}

/** Some sites watch for a visitor who never touches the mouse. */
const move = (page) =>
  page.mouse.move(between(200, 1100), between(150, 700), { steps: Math.round(between(12, 30)) }).catch(() => {})

const CHECKING =
  /^(just a moment|attention required|checking your browser|verifying you are human|security check|one more step)/i
const REFUSING =
  /access denied|access to this page has been denied|you have been blocked|pardon our interruption|robot or human|verify (that )?you are (a )?human|are you a robot|not a robot|unusual traffic|enter the characters you see|request blocked|press (&|and) hold/i

/** A site that says this has been asked and has answered, so there is nothing to work around. */
const FORBIDDING =
  /unauthori[sz]ed (ai|automated|bot)|(ai agents?|bots|automated (access|tools|queries)).{0,80}(violat|prohibit|forbidden|not (allowed|permitted|authori[sz]ed))/i

/** Whether a page is there to turn the visitor away, or to check on them first. */
async function verdict(page, status) {
  const title = await page.title().catch(() => '')
  if (CHECKING.test(title)) return 'checking'
  // Ordinary pages can mention these words or come with an odd status, but they say much more.
  const text = await textOf(page)
  // The workspace's own filter answers for addresses that are off limits, and its words say why.
  if (text.length > 2500 || text.startsWith('dashes-proxy:')) return 'ok'
  if (FORBIDDING.test(text)) return 'forbidden'
  return [401, 403, 429, 503].includes(status) || REFUSING.test(`${title}\n${text}`) ? 'refused' : 'ok'
}

/** Loads a page and waits until it is there. A check that a site runs on its visitors is given time to pass. */
async function visit(page, url, options = {}) {
  let response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000, ...options })
  const follow = (next) => {
    if (next.request().isNavigationRequest() && next.frame() === page.mainFrame()) response = next
  }
  page.on('response', follow)
  try {
    await settle(page)
    await move(page)
    let waited = 0
    while (waited < 25 && (await verdict(page, response?.status())) === 'checking') {
      await sleep(1000)
      if (waited++ % 4 === 0) await move(page)
    }
    if (waited) await settle(page)
  } finally {
    page.off('response', follow)
  }
  return response
}

/** What a person would see on the page, and where its links go. */
function read(page) {
  return page.evaluate(() => {
    const links = new Map()
    for (const link of document.querySelectorAll('a[href^="http"], a[href^="/"]')) {
      const words = (link.innerText || link.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
      if (words && !links.has(link.href)) links.set(link.href, words.slice(0, 200))
    }
    return {
      title: document.title,
      url: location.href,
      // Lines without a letter or digit are bullets and spacers.
      text: document.body.innerText
        .split('\n')
        .filter((line) => /[\p{L}\p{N}]/u.test(line))
        .join('\n'),
      links: [...links].map(([url, words]) => ({ url, words })),
    }
  })
}

/** Saves pictures as JPEG files that any model and any messaging app can open. */
async function convert(context, images, folder) {
  const page = await context.newPage()
  const saved = []
  try {
    for (const { name, bytes, type, about } of images) {
      const made = await page
        .evaluate(
          async ([data, type]) => {
            const blob = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type })
            const image = await createImageBitmap(blob)
            const scale = Math.min(1, 1600 / Math.max(image.width, image.height))
            const canvas = document.createElement('canvas')
            canvas.width = Math.round(image.width * scale)
            canvas.height = Math.round(image.height * scale)
            const pen = canvas.getContext('2d')
            pen.fillStyle = 'white'
            pen.fillRect(0, 0, canvas.width, canvas.height)
            pen.drawImage(image, 0, 0, canvas.width, canvas.height)
            return { size: `${canvas.width}x${canvas.height}`, data: canvas.toDataURL('image/jpeg', 0.82).split(',')[1] }
          },
          [bytes.toString('base64'), type],
        )
        .catch(() => undefined)
      if (!made) continue
      const file = join(folder, `${name}.jpg`)
      writeFileSync(file, Buffer.from(made.data, 'base64'))
      saved.push(`${file} | ${made.size} | ${about}`)
    }
  } finally {
    await page.close()
  }
  return saved
}

/** Saves what the page looks like and its largest pictures. It asks the site for nothing the page did not load. */
async function savePictures(page, seen, folder, name) {
  mkdirSync(folder, { recursive: true })
  const shown = await page.evaluate(() =>
    [...document.images]
      .map((image) => ({
        url: image.currentSrc || image.src,
        about: image.alt.replace(/\s+/g, ' ').trim().slice(0, 120),
        area: image.naturalWidth * image.naturalHeight,
        side: Math.min(image.naturalWidth, image.naturalHeight),
      }))
      .filter(({ side }) => side >= 200)
      .sort((a, b) => b.area - a.area),
  )
  const screenshot = await page.screenshot({ type: 'jpeg', quality: 80 })
  const images = [{ name: `${name}-page`, bytes: screenshot, type: 'image/jpeg', about: 'the page as it looks' }]
  const taken = new Set()
  for (const { url, about } of shown) {
    if (images.length > PICTURES) break
    const response = seen.get(url)
    if (!response || taken.has(url)) continue
    taken.add(url)
    const bytes = await response.body().catch(() => undefined)
    const type = response.headers()['content-type'] ?? ''
    if (bytes) images.push({ name: `${name}-${images.length}`, bytes, type, about: about || 'no description' })
  }
  return convert(page.context(), images, folder)
}

module.exports = { open, visit, read, verdict }

const host = (url) => new URL(url).hostname.replace(/^www\./, '')
/** Sites are often strict about one kind of page, such as search, and not about others. */
const area = (url) => `${host(url)}/${new URL(url).pathname.split('/')[1] ?? ''}`

function sites() {
  try {
    return { known: [], avoid: {}, handed: {}, ...JSON.parse(readFileSync(SITES, 'utf8')) }
  } catch {
    return { known: [], avoid: {}, handed: {} }
  }
}

function keep(next) {
  mkdirSync(FOLDER, { recursive: true })
  // A page being served writes this too, so the scratch file belongs to the process writing it.
  const scratch = `${SITES}.${process.pid}.new`
  writeFileSync(scratch, JSON.stringify(next))
  renameSync(scratch, SITES)
}

function remember(url, state) {
  const { known, avoid, handed } = sites()
  if (!known.includes(host(url))) known.push(host(url))
  delete avoid[area(url)]
  if (state === 'forbidden') avoid[host(url)] = Date.now() + FORBIDDEN_MS
  else if (state !== 'ok') avoid[area(url)] = Date.now() + REST_MS
  keep({ known, avoid, handed })
}

/** Notes that the owner has been given a page for this part of the site. */
function markHanded(url) {
  const { known, avoid, handed } = sites()
  keep({ known, avoid, handed: { ...handed, [area(url)]: Date.now() } })
}

function handedRecently(url) {
  return (sites().handed[area(url)] ?? 0) > Date.now() - HANDOFF_MS
}

/** The page a person taps on, if one is being served right now. */
function live() {
  try {
    const entry = JSON.parse(readFileSync(HANDOFF, 'utf8'))
    if (!entry?.pid) return undefined
    process.kill(entry.pid, 0)
    return entry
  } catch {
    return undefined
  }
}

/**
 * Starts the page a person taps on. It has to outlive this command, so it gets a copy of the browser's
 * saved files rather than the ones in use here.
 */
async function offer(url) {
  const link = process.env.DASHES_HANDOFF_LINK
  if (!link) return undefined
  const running = live()
  // One page at a time, so another URL waiting on the owner does not get a second one.
  if (running) return running.url === url ? running.link : undefined
  mkdirSync(FOLDER, { recursive: true })
  const log = openSync(join(FOLDER, 'handoff.log'), 'a')
  const child = spawn(process.execPath, [join(__dirname, 'handoff.js'), url], {
    detached: true,
    stdio: ['ignore', log, log],
  })
  child.unref()
  closeSync(log)
  for (let i = 0; i < 50; i++) {
    const entry = live()
    if (entry?.url === url) return entry.link
    await sleep(100)
  }
  return undefined
}

/** The page the owner got the browser through, while it has not been opened again. */
function cleared() {
  try {
    return JSON.parse(readFileSync(CLEARED, 'utf8')).url
  } catch {
    return undefined
  }
}

/** Whether this is the page the owner just got the browser through. */
function justCleared(url) {
  const page = cleared()?.replace(/\/$/, '')
  return page !== undefined && page === url.replace(/\/$/, '')
}

const WAITING =
  'Tell the owner that link word for word. They tap what the page waits for and press Done, then open this URL again.'
const INSTEAD =
  'Trying again soon makes it worse. Use another kind of page on that site, its API or feed, or another source, and leave this for a later run.'
const WHY = {
  refused: `This site refused the browser. ${INSTEAD}`,
  checking: `This site wants to check that a person is there. ${INSTEAD}`,
  forbidden:
    'This site says AI agents may not use it. Use its official API or another source, and say so in your report.',
}

/**
 * What the worker is told when a page turned it away. A page for the owner is started, unless one for this
 * part of the site was started very recently or none can be.
 */
async function blocked(url, state, status, handoff) {
  remember(url, state)
  const lines = [`${url} (HTTP ${status ?? 'unknown'})`, WHY[state]]
  const open = handoff && live()
  if (open?.url === url) lines.push(`A page for the owner is already open: ${open.link}`)
  // One page at a time, so another URL waiting on the owner keeps this one waiting too.
  else if (open) lines.push(`The owner is still being asked about ${open.url}, so this waits too.`)
  else if (handoff && !handedRecently(url) && (await offer(url))) {
    markHanded(url)
    lines.push(`A page for the owner is open: ${live()?.link}`)
  }
  if (lines.length > 2) lines.push(WAITING)
  return { text: lines.join('\n'), ok: false }
}

async function show(page, url, { scrolls, pictures, name, handoff }) {
  const seen = new Map()
  if (pictures) page.on('response', (next) => next.request().resourceType() === 'image' && seen.set(next.url(), next))
  const { origin, pathname } = new URL(url)
  let referer
  // Someone new to a site rarely lands deep inside it, and strict sites check them on the way in.
  if (pathname.length > 1 && !sites().known.includes(host(url))) {
    const front = await visit(page, origin).catch(() => undefined)
    const frontStatus = front?.status()
    const frontState = await verdict(page, frontStatus)
    if (frontState !== 'ok') return blocked(url, frontState, frontStatus, handoff)
    if (front?.ok()) referer = `${origin}/`
    await sleep(between(1000, 2500))
  }
  const response = await visit(page, url, { referer })
  const status = response?.status()
  const state = await verdict(page, status)
  if (state !== 'ok') return blocked(url, state, status, handoff)
  // It works now, so a page kept for it has done its job.
  if (justCleared(url)) rmSync(CLEARED, { force: true })
  for (let i = 0; i < scrolls; i++) {
    await page.mouse.wheel(0, between(2200, 3200))
    await sleep(between(900, 1600))
  }
  const { title, url: final, text, links } = await read(page)
  const lines = [title, `${final} (HTTP ${status ?? 'unknown'})`, '', text.slice(0, MAX_TEXT)]
  if (text.length > MAX_TEXT) lines.push(`[${text.length - MAX_TEXT} more characters left out]`)
  if (pictures) lines.push('', 'Pictures saved:', ...(await savePictures(page, seen, pictures, name)))
  lines.push('', 'Links:', ...links.slice(0, MAX_LINKS).map((link) => `${link.words} | ${link.url}`))
  if (links.length > MAX_LINKS) lines.push(`[${links.length - MAX_LINKS} more links left out]`)
  return { text: lines.join('\n'), ok: !response || status < 400 }
}

const usage = `Usage: browse [--scroll TIMES] [--pictures FOLDER] [--anyway] [--no-handoff] URL...   (up to 8 pages)
  --pictures FOLDER   also save what each page looks like and its largest pictures, as JPEG files
  --anyway            open a page even if that part of the site turned the browser away in the last half hour
  --no-handoff        do not start a page for the owner when a site wants a person`

function options(args) {
  const found = { scrolls: 0, pictures: undefined, anyway: false, handoff: true, urls: [] }
  while (args.length) {
    const arg = args.shift()
    if (arg === '--scroll') found.scrolls = Number(args.shift())
    else if (arg === '--pictures') found.pictures = args.shift() ?? '-'
    else if (arg === '--anyway') found.anyway = true
    else if (arg === '--no-handoff') found.handoff = false
    else found.urls.push(arg)
  }
  const { scrolls, pictures, urls } = found
  const pages = urls.length > 0 && urls.length <= 8 && urls.every((url) => /^https?:\/\//.test(url) && URL.canParse(url))
  return pages && scrolls >= 0 && scrolls <= 50 && !pictures?.startsWith('-') ? found : undefined
}

async function main() {
  const wanted = options(process.argv.slice(2))
  if (!wanted) {
    console.error(usage)
    process.exit(2)
  }
  const { scrolls, pictures, anyway, handoff, urls: wantedUrls } = wanted
  // A page the owner has just got the browser through is opened first, and is no longer held back.
  const urls = [...wantedUrls]
  const kept = cleared()
  if (kept) {
    const saved = sites()
    delete saved.avoid[area(kept)]
    keep(saved)
    if (!urls.includes(kept) && urls.length < 8) urls.unshift(kept)
  }
  const { avoid } = sites()
  const failed = (i, why) => (results[i] = { ok: false, text: `${urls[i]}\n${why}` })
  const results = []
  // Several sites are opened together, but the pages of one site come one after another, as with a person.
  const groups = new Map()
  for (const [i, url] of urls.entries()) {
    if (avoid[host(url)] > Date.now()) failed(i, `Not opened. ${WHY.forbidden}`)
    else if (avoid[area(url)] > Date.now() && !anyway)
      failed(i, `Not opened, because ${area(url)} turned the browser away in the last half hour. ${INSTEAD}`)
    else groups.set(host(url), [...(groups.get(host(url)) ?? []), i])
  }
  if (groups.size) {
    const { browser, page } = await open()
    const end = Date.now() + TIME_MS
    const visitSite = async (tab, group) => {
      for (const [turn, i] of group.entries()) {
        if (end - Date.now() < 10_000) {
          failed(i, 'Not opened, because the pages before it took too long. Open it on its own.')
          continue
        }
        if (turn) await sleep(between(1500, 4000))
        const loaded = show(tab, urls[i], { scrolls, pictures, handoff, name: String(i + 1) }).then(
          (result) => (results[i] ??= result),
          (error) => results[i] ?? failed(i, error.message),
        )
        await Promise.race([loaded, sleep(end + 10_000 - Date.now())])
        if (!results[i]) failed(i, 'It did not load in time.')
      }
    }
    try {
      const tabs = [page]
      while (tabs.length < groups.size) tabs.push(await browser.newPage())
      await Promise.all([...groups.values()].map((group, n) => visitSite(tabs[n], group)))
    } finally {
      await browser.close().catch(() => {})
    }
  }
  console.log(results.map(({ text }) => text).join('\n\n==========\n\n'))
  // An error page is not a check that worked.
  process.exitCode = results.some(({ ok }) => ok) ? 0 : 1
  // A page that never finished would keep this running.
  process.stdout.write('', () => process.exit())
}

if (require.main === module)
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
