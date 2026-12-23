import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { networkInterfaces } from 'node:os'

/** Where the owner opens Dashes from a phone. The tailnet address is the one that works away from home. */
export function ownerAddress(): string {
  const tail = spawnSync('tailscale', ['ip', '-4'], { encoding: 'utf8', timeout: 3000 })
  const address = tail.status === 0 ? (tail.stdout ?? '').trim().split('\n')[0] : ''
  if (/^\d+\.\d+\.\d+\.\d+$/.test(address)) return address
  for (const found of Object.values(networkInterfaces()).flat())
    if (found?.family === 'IPv4' && !found.internal) return found.address
  return '127.0.0.1'
}

/** A host port that nothing has yet. Docker may still lose the race, which the create fails on. */
export async function freePort(): Promise<number> {
  const server = createServer()
  const listening = Promise.withResolvers<void>()
  server.once('error', listening.reject)
  server.listen(0, '0.0.0.0', listening.resolve)
  await listening.promise
  const bound = server.address()
  const port = typeof bound === 'object' && bound ? bound.port : 0
  const closed = Promise.withResolvers<void>()
  server.close(() => closed.resolve())
  await closed.promise
  if (!port) throw new Error('Could not find a free port for the owner page')
  return port
}

const taken = new Set<number>()

/** A free port that this process has not already given to another run. */
export async function reservedPort(): Promise<number> {
  for (;;) {
    const port = await freePort()
    if (taken.has(port)) continue
    taken.add(port)
    return port
  }
}

/**
 * The link the owner opens while a site waits for a person. It is only as safe as it is hard to guess,
 * so the token is long and the page answers to nothing else.
 */
export function ownerPageLink(port: number): string {
  return `http://${ownerAddress()}:${port}/${randomBytes(16).toString('hex')}`
}
