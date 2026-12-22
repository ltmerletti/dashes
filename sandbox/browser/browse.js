#!/usr/bin/env node
// `browse URL` prints a page as text. Scripts can `require('browser')` for a Playwright page instead.
const { spawn } = require('node:child_process')
const { existsSync, mkdirSync } = require('node:fs')
const { dirname } = require('node:path')
const { chromium } = require('playwright-core')

const MAX_TEXT = 24_000
const MAX_LINKS = 150
/** Cookies are kept with the Job's files, so a site sees the same visitor come back. */
const COOKIES = '/workspace/.browser/cookies.json'

/** A virtual screen. Without one Chrome has to run headless, which sites can tell. */
async function screen() {
  const args = ['-displayfd', '3', '-screen', '0', '1920x1080x24', '+extension', 'GLX', '-nolisten', 'tcp']
  const server = spawn('Xvfb', args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
  const display = await new Promise((resolve, reject) => {
    let number = ''
    // It can arrive in two parts, and closing the pipe before the newline kills the screen.
    server.stdio[3].on('data', (data) => {
      number += data
      if (number.endsWith('\n')) resolve(`:${number.trim()}`)
    })
    server.once('error', reject)
    server.once('exit', () => reject(new Error('The virtual screen did not start')))
  })
  server.stdio[3].destroy()
  server.unref()
  return { display, close: () => server.kill() }
}

/**
 * Opens an ordinary Chrome window. Returns a Playwright browser and one page. Nothing about the browser is
 * faked, because a user agent or screen size that disagrees with the rest gives it away.
 */
async function open() {
  const { display, close } = await screen()
  try {
    const browser = await chromium.launch({
      executablePath: '/usr/bin/google-chrome-stable',
      headless: false,
      env: { ...process.env, DISPLAY: display },
      // The worker's own test servers are inside the container, so they skip the filter.
      proxy: process.env.HTTPS_PROXY && { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1,localhost' },
      // Playwright adds these for testing. They change how Chrome behaves and what pages can see.
      ignoreDefaultArgs: ['--enable-automation', '--disable-extensions', '--disable-component-extensions-with-background-pages', '--disable-default-apps', '--force-color-profile=srgb', '--hide-scrollbars'],
      args: [
        // Chrome cannot start its own sandbox here. The container has no privileges and is the sandbox.
        '--no-sandbox',
        '--test-type',
        '--disable-dev-shm-usage',
        '--disable-quic',
        // Draws in software. Without this there is no WebGL, which real computers have.
        '--ignore-gpu-blocklist',
        '--use-angle=gl',
        '--disable-blink-features=AutomationControlled',
        '--lang=en-US',
        '--window-size=1440,960',
      ],
    })
    browser.on('disconnected', close)
    const context = await browser.newContext({
      viewport: null,
      storageState: existsSync(COOKIES) ? COOKIES : undefined,
    })
    const page = await context.newPage()
    const end = browser.close.bind(browser)
    browser.close = async () => {
      mkdirSync(dirname(COOKIES), { recursive: true })
      await context.storageState({ path: COOKIES }).catch(() => {})
      await end()
    }
    return { browser, page }
  } catch (error) {
    close()
    throw error
  }
}

/** Loads a page and waits until its text stops changing. */
async function visit(page, url) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
  let before = -1
  for (let i = 0; i < 16; i++) {
    const size = await page.evaluate(() => document.body?.innerText.length ?? 0).catch(() => -1)
    if (size > 0 && size === before) break
    before = size
    await page.waitForTimeout(500)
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

module.exports = { open, visit, read }

async function show(page, url, scrolls) {
  const response = await visit(page, url)
  for (let i = 0; i < scrolls; i++) {
    await page.mouse.wheel(0, 3000)
    await page.waitForTimeout(1200)
  }
  const { title, url: final, text, links } = await read(page)
  const lines = [title, `${final} (HTTP ${response?.status() ?? 'unknown'})`, '', text.slice(0, MAX_TEXT)]
  if (text.length > MAX_TEXT) lines.push(`[${text.length - MAX_TEXT} more characters left out]`)
  lines.push('', 'Links:', ...links.slice(0, MAX_LINKS).map((link) => `${link.words} | ${link.url}`))
  if (links.length > MAX_LINKS) lines.push(`[${links.length - MAX_LINKS} more links left out]`)
  return { text: lines.join('\n'), ok: !response || response.status() < 400 }
}

async function main() {
  const args = process.argv.slice(2)
  const scrolls = args[0] === '--scroll' ? Number(args.splice(0, 2)[1]) : 0
  if (!args.length || args.length > 8 || !args.every((url) => /^https?:\/\//.test(url)) || !(scrolls >= 0 && scrolls <= 50)) {
    console.error('Usage: browse [--scroll TIMES] URL...   (up to 8 pages, opened together)')
    process.exit(2)
  }
  const { browser, page } = await open()
  try {
    const pages = [page]
    while (pages.length < args.length) pages.push(await page.context().newPage())
    const results = await Promise.all(
      args.map((url, i) =>
        show(pages[i], url, scrolls).catch((error) => ({ text: `${url}\n${error.message}`, ok: false })),
      ),
    )
    console.log(results.map(({ text }) => text).join('\n\n==========\n\n'))
    // An error page is not a check that worked.
    if (!results.some(({ ok }) => ok)) process.exitCode = 1
  } finally {
    await browser.close()
  }
}

if (require.main === module)
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
