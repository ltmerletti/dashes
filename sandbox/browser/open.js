// The one file that knows which browser and which driver Dashes uses. Everything else, workers' own scripts
// included, gets a page with Playwright's interface, so another driver with that interface can take over here.
const { spawn } = require('node:child_process')
const { cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync } = require('node:fs')
const { join } = require('node:path')
// Playwright, changed so that a page cannot tell it is being driven. The plain one is recognised at once.
const { chromium } = require('patchright-core')

/** Kept with the Job's files, so a site sees the same visitor come back. */
const FOLDER = '/workspace/.browser'
const PROFILE = join(FOLDER, 'profile')
/** From before the whole profile was kept. */
const OLD_COOKIES = join(FOLDER, 'cookies.json')
/** Large parts of a profile that no site can see. */
const OWN_USE = ['optimization_guide_model_store', 'GPUPersistentCache', 'Default/Code Cache', 'Default/GPUCache']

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

/** Chrome's own lock on a profile is a link named after the machine and the process. */
function busy() {
  try {
    const pid = Number(readlinkSync(join(PROFILE, 'SingletonLock')).split('-').at(-1))
    // A lock from an earlier run is saved with the files, and its number may now belong to something else.
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(PROFILE)
  } catch {
    return false
  }
}

/** The Job's profile, or a copy that is thrown away while another browser is using it. */
function profile() {
  mkdirSync(PROFILE, { recursive: true })
  if (busy()) {
    const copy = `/tmp/browser-${process.pid}`
    cpSync(PROFILE, copy, { recursive: true, filter: (path) => !/\/Singleton|Cache/.test(path) })
    return copy
  }
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) rmSync(join(PROFILE, name), { force: true })
  return PROFILE
}

/**
 * Opens an ordinary Chrome window. Returns a Playwright browser and one page. Nothing about the browser is
 * faked, because a user agent or screen size that disagrees with the rest gives it away.
 */
async function open() {
  const { display, close } = await screen()
  try {
    const folder = profile()
    const context = await chromium.launchPersistentContext(folder, {
      executablePath: '/usr/bin/google-chrome-stable',
      headless: false,
      viewport: null,
      env: { ...process.env, DISPLAY: display },
      // Playwright starts Chrome with some forty switches for testing, and pages can see what several of them
      // do. These are the only ones needed.
      ignoreDefaultArgs: true,
      args: [
        '--remote-debugging-pipe',
        // Without this Chrome tells every page that a program is in control.
        '--disable-blink-features=AutomationControlled',
        `--user-data-dir=${folder}`,
        // The worker's own test servers are inside the container, and Chrome never uses a proxy for those.
        ...(process.env.HTTPS_PROXY ? [`--proxy-server=${process.env.HTTPS_PROXY}`] : []),
        // Chrome cannot start its own sandbox here. The container has no privileges and is the sandbox.
        '--no-sandbox',
        '--test-type',
        '--no-first-run',
        '--no-default-browser-check',
        '--hide-crash-restore-bubble',
        '--password-store=basic',
        '--disable-dev-shm-usage',
        '--disable-quic',
        // What Chrome keeps for its own use would be saved with the Job's files.
        '--disable-component-update',
        '--disable-features=OptimizationGuideModelDownloading',
        '--disk-cache-dir=/tmp/browser-cache',
        // Draws in software. Without this there is no WebGL, which real computers have.
        '--ignore-gpu-blocklist',
        '--use-angle=gl',
        '--lang=en-US',
        '--window-size=1440,960',
        'about:blank',
      ],
    })
    context.once('close', close)
    if (existsSync(OLD_COOKIES)) {
      await context.addCookies(JSON.parse(readFileSync(OLD_COOKIES, 'utf8')).cookies ?? []).catch(() => {})
      rmSync(OLD_COOKIES)
    }
    const browser = {
      contexts: () => [context],
      newPage: () => context.newPage(),
      // There is one visitor, so there is one context.
      newContext: async () => context,
      async close() {
        await context.close()
        const extra = folder === PROFILE ? OWN_USE.map((name) => join(PROFILE, name)) : [folder]
        for (const path of extra) rmSync(path, { recursive: true, force: true })
      },
    }
    return { browser, context, page: context.pages()[0] ?? (await context.newPage()) }
  } catch (error) {
    close()
    throw error
  }
}

module.exports = { open, busy, FOLDER }
