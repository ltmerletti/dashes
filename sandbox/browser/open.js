// The one file that knows which browser and which driver Dashes uses. Everything else, workers' own scripts
// included, gets a page with Playwright's interface, so another driver with that interface can take over here.
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
// Playwright, changed so that a page cannot tell it is being driven. The plain one is recognised at once.
const { chromium } = require('patchright-core')
const { FOLDER, folderFor, restore, keep } = require('./session.js')

const PROFILE = join(FOLDER, 'profile')
/** From before the whole profile was kept. */
const OLD_COOKIES = join(FOLDER, 'cookies.json')
/** Large parts of a profile that no site can see. */
const OWN_USE = ['optimization_guide_model_store', 'GPUPersistentCache', 'Default/Code Cache', 'Default/GPUCache']

/** A key without which nobody can use a screen, in the form X keeps them. */
function lock(file) {
  const field = (bytes) => Buffer.concat([Buffer.from([0, bytes.length]), bytes])
  const parts = ['', '', 'MIT-MAGIC-COOKIE-1'].map((text) => field(Buffer.from(text)))
  writeFileSync(file, Buffer.concat([Buffer.from([255, 255]), ...parts, field(randomBytes(16))]), { mode: 0o600 })
}

/**
 * A virtual screen. Without one Chrome has to run headless, which sites can tell. With a `key`, only who can
 * read that file can see it or type into it. Its socket is then not in /tmp, where another user could put a
 * different one in its place, and not on two kinds of address, of which another user could take one.
 */
async function screen(key) {
  if (key) lock(key)
  const access = key
    ? ['-auth', key, '-listen', 'tcp', '-nolisten', 'unix', '-nolisten', 'local', '-nolisten', 'inet6']
    : ['-nolisten', 'tcp']
  const args = ['-displayfd', '3', '-screen', '0', '1920x1080x24', '+extension', 'GLX', ...access]
  const server = spawn('Xvfb', args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
  const display = await new Promise((resolve, reject) => {
    let number = ''
    // It can arrive in two parts, and closing the pipe before the newline kills the screen.
    server.stdio[3].on('data', (data) => {
      number += data
      if (number.endsWith('\n')) resolve(`${key ? '127.0.0.1' : ''}:${number.trim()}`)
    })
    server.once('error', reject)
    server.once('exit', () => reject(new Error('The virtual screen did not start')))
  })
  server.stdio[3].destroy()
  server.unref()
  return { display, close: () => server.kill() }
}

/** Chrome's own lock on a profile is a link named after the machine and the process. */
function busy(profile) {
  try {
    const pid = Number(readlinkSync(join(profile, 'SingletonLock')).split('-').at(-1))
    // A lock from an earlier run is saved with the files, and its number may now belong to something else.
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(`--user-data-dir=${profile}\0`)
  } catch {
    return false
  }
}

/** A profile, or a copy that is thrown away while another browser is using it. */
function claim(profile) {
  mkdirSync(profile, { recursive: true })
  if (busy(profile)) {
    const copy = `/tmp/browser-${process.pid}`
    cpSync(profile, copy, { recursive: true, filter: (path) => !/\/Singleton|Cache/.test(path) })
    return copy
  }
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) rmSync(join(profile, name), { force: true })
  return profile
}

/**
 * Opens an ordinary Chrome window. Returns a Playwright browser and one page. Nothing about the browser is
 * faked, because a user agent or screen size that disagrees with the rest gives it away.
 *
 * `as` is a site to be signed in to, after `browse --login`. `alone` is a folder for a browser that no other
 * user can look into.
 */
async function open({ as, alone } = {}) {
  if (alone) mkdirSync(alone, { recursive: true })
  const { display, close } = await screen(alone && join(alone, 'key'))
  try {
    const own = alone ? join(alone, 'profile') : as ? join(folderFor(as), 'profile') : PROFILE
    const folder = claim(own)
    const context = await chromium.launchPersistentContext(folder, {
      executablePath: '/usr/bin/google-chrome-stable',
      headless: false,
      viewport: null,
      env: { ...process.env, DISPLAY: display, ...(alone && { XAUTHORITY: join(alone, 'key') }) },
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
        `--disk-cache-dir=${alone ? join(alone, 'cache') : '/tmp/browser-cache'}`,
        // Draws in software. Without this there is no WebGL, which real computers have.
        '--ignore-gpu-blocklist',
        '--use-angle=gl',
        '--lang=en-US',
        '--window-size=1440,960',
        'about:blank',
      ],
    })
    context.once('close', close)
    if (as)
      await restore(context, as).catch(async (error) => {
        await context.close()
        throw error
      })
    if (!as && !alone && existsSync(OLD_COOKIES)) {
      await context.addCookies(JSON.parse(readFileSync(OLD_COOKIES, 'utf8')).cookies ?? []).catch(() => {})
      rmSync(OLD_COOKIES)
    }
    const browser = {
      contexts: () => [context],
      newPage: () => context.newPage(),
      // There is one visitor, so there is one context.
      newContext: async () => context,
      async close() {
        if (as) await keep(context, as)
        await context.close()
        const extra = folder === own ? OWN_USE.map((name) => join(own, name)) : [folder]
        for (const path of extra) rmSync(path, { recursive: true, force: true })
      },
    }
    return { browser, context, page: context.pages()[0] ?? (await context.newPage()) }
  } catch (error) {
    close()
    throw error
  }
}

module.exports = { open, FOLDER }
