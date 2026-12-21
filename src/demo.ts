import type { AgentRuntime, Channel } from './contracts.js'
import { Coordinator } from './coordinator.js'
import { Store } from './store.js'

/** Deterministic terminal rehearsal. No credentials, shell, inference or real delivery. */
export async function demo(log: (line: string) => void = console.log) {
  const store = new Store()
  let time = Date.parse('2026-01-01T09:00:00Z')
  let updates = 0
  let deliveries = 0
  let wakes = 0
  const busy = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const chat = Promise.withResolvers<void>()
  const channel: Channel = {
    async receive() {},
    async send(text) {
      log('Dashes   ' + text.replaceAll('\n', '\n         '))
      if (text.startsWith("It's running")) chat.resolve()
      return { messageId: String(++deliveries) }
    },
  }
  const runtime: AgentRuntime = {
    async run(input, _signal, onTool) {
      const main = { runId: input.requestId, threadId: 'main' }
      if (input.role === 'worker') {
        const wake = ++wakes
        log(`Worker   Wake ${wake} for Job #${input.jobId}`)
        if (wake === 1) {
          busy.resolve()
          await release.promise
        }
        await onTool('finish', {
          outcome: wake === 1 ? 'result' : 'quiet',
          summary: 'Compared the sample rows. All three match.',
          evidence: 'Three matching row IDs',
          handoff: 'Three rows matched.',
        })
        const activity = { commands: 1, failedCommands: 0 }
        return { runId: input.requestId, threadId: 'worker-' + wake, text: 'Done.', activity }
      }
      if (input.prompt.includes('reviewing a completed'))
        return { ...main, text: 'All three sample rows match.' }
      if (input.threadId) return { ...main, text: "It's running. I'll text you what it finds." }
      await onTool('schedule_job', {
        task: 'Compare the sample CSV files and report differences.',
        every: '1m',
      })
      return { ...main, text: '' }
    },
  }
  const app = new Coordinator(store, runtime, channel, {
    now: () => time,
    timezone: 'UTC',
    minIntervalSeconds: 60,
  })
  function ask(text: string) {
    log('You      ' + text)
    app.accept({ updateId: ++updates, messageId: 'you-' + updates, text })
  }
  try {
    log('Offline rehearsal · simulated Pi, Telegram and clock · real SQLite coordinator')
    ask('Compare the two sample CSV files every minute.')
    await app.drain()
    ask('/confirm 1')
    await busy.promise
    ask('How is the comparison going?')
    await chat.promise
    release.resolve()
    await app.drain()
    time += 60_000
    app.tick()
    await app.drain()
    log('Clock    One minute later. No change, so the second report stayed local.')
    ask('/stop 1')
    await app.drain()
  } finally {
    release.resolve()
    await app.stop()
    store.close()
  }
}
