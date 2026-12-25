/**
 * Fixed conversations with a real model. Each one is checked against what Dashes stored, what its account was
 * asked to do and what the owner was sent.
 *
 *   npm run trial -- --opencode PATH --model ID [options] [case ...]
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { cases } from './cases.ts'
import { Ended, TimedOut, Trial, type Case, type Options } from './trial.ts'

const usage = `npm run trial -- --opencode PATH --model ID [options] [case ...]

  --opencode PATH   Absolute path of OpenCode. It uses the sign-in that Dashes has for it on this machine
  --model ID        Model, like opencode-go/hy4-flash
  --times N         Run every case N times (default 1)
  --keep            Keep the folder of each Dashes and T3, and say where they are
  --base DIR        Where T3 is downloaded to and runs (default in the temporary folder)
  --results DIR     Where the transcripts go (default trial/results/ and the time)

Cases: ${cases.map(({ name }) => name).join(', ')}`

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    opencode: { type: 'string' },
    model: { type: 'string' },
    times: { type: 'string', default: '1' },
    keep: { type: 'boolean', default: false },
    base: { type: 'string', default: join(tmpdir(), 'dashes-trial-t3') },
    results: { type: 'string' },
  },
})
const times = Number(flags.times)
const unknown = positionals.filter((name) => !cases.some((one) => one.name === name))
if (!flags.opencode || !flags.model || !(times >= 1) || unknown.length) {
  console.error(unknown.length ? `There is no case ${unknown.join(' or ')}.\n\n${usage}` : usage)
  process.exit(2)
}
const options: Options = { opencode: flags.opencode, model: flags.model, base: resolve(flags.base), keep: flags.keep }
const started = new Date().toLocaleString('sv').replace(' ', 'T').replaceAll(':', '-')
const results = resolve(flags.results ?? fileURLToPath(new URL(`results/${started}`, import.meta.url)))
mkdirSync(results, { recursive: true })

let current: Trial | undefined
let stopping = false
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.once(signal, async () => {
    stopping = true
    console.log('Stopping.')
    await current?.end()
    process.exit(130)
  })

/** Returns what went wrong. */
async function attempt(one: Case, file: string): Promise<string[]> {
  const trial = (current = new Trial(options))
  try {
    await trial.begin(one)
    await one.run(trial)
  } catch (error) {
    if (error instanceof TimedOut) trial.failed.push(`TIMEOUT, ${error.message}`)
    else if (!(error instanceof Ended)) trial.failed.push(`BROKEN, ${(error as Error).message}`)
  }
  try {
    const outcome = trial.failed.length ? trial.failed.map((what) => `FAILED: ${what}\n`).join('') : 'passed\n'
    writeFileSync(join(results, file), `${one.name}, ${options.model}\n\n${trial.transcript()}\n${outcome}`)
  } finally {
    await trial.end()
  }
  if (options.keep) console.log(`     kept ${trial.folders().join(' and ')}`)
  return trial.failed
}

let passed = 0
let ran = 0
for (let round = 1; round <= times; round++)
  for (const one of cases) {
    if (positionals.length && !positionals.includes(one.name)) continue
    if (stopping) break
    const from = Date.now()
    const failed = await attempt(one, `${one.name}-${round}.txt`)
    ran++
    if (!failed.length) passed++
    const seconds = `${Math.round((Date.now() - from) / 1000)} s`
    console.log(`${failed.length ? 'FAIL' : 'pass'} ${one.name.padEnd(15)} ${seconds.padStart(6)}  ${failed.join('; ')}`)
  }
console.log(`\n${passed} of ${ran} passed. Transcripts are in ${results}`)
process.exitCode = passed === ran ? 0 : 1
