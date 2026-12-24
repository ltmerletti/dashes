// What a Job keeps of the sites it is signed in to. Each has a browser profile of its own, apart from the
// ordinary one, and a file with what Chrome would forget when it closes.
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

/** Kept with the Job's files, so a site sees the same visitor come back. */
const FOLDER = '/workspace/.browser'
const folderFor = (site) => join(FOLDER, 'signed-in', site.replace(/[^a-z0-9.-]/g, '_'))

/** `state` is the cookies and storage of the site, `page` where it left off, and `waiting` the page that wants a code. */
function load(site) {
  try {
    return JSON.parse(readFileSync(join(folderFor(site), 'session.json'), 'utf8'))
  } catch {
    return undefined
  }
}

function store(site, session) {
  const file = join(folderFor(site), 'session.json')
  mkdirSync(folderFor(site), { recursive: true })
  writeFileSync(`${file}.new`, JSON.stringify(session), { mode: 0o600 })
  renameSync(`${file}.new`, file)
}

const read = (context) => context.storageState({ indexedDB: true }).catch(() => context.storageState())

/** Puts a session into a browser that was just opened. */
async function restore(context, site) {
  const session = load(site)
  if (!session?.state || session.waiting) throw new Error(`Not signed in to ${site}. Run \`browse --login ${site}\` first.`)
  // The profile has the rest, unless it is new.
  if (session.fresh) await context.setStorageState(session.state)
  else await context.addCookies(session.state.cookies.filter(({ expires }) => expires === -1))
}

/** Call before the browser closes. Chrome drops the cookies that many sites use for a sign-in. */
async function keep(context, site) {
  const cookies = await context.cookies().catch(() => undefined)
  if (cookies) store(site, { ...load(site), state: { cookies, origins: [] }, fresh: false })
}

module.exports = { FOLDER, folderFor, load, store, read, restore, keep }
