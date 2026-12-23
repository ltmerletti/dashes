import { createServer } from 'node:net'
import { expect, test } from 'vitest'
import { freePort, ownerAddress, ownerPageLink } from '../src/workspace/address.js'

test('a page link is reachable, and says where to open it', () => {
  const link = new URL(ownerPageLink(51234))
  expect(link.protocol).toBe('http:')
  expect(link.port).toBe('51234')
  expect(link.pathname).toMatch(/^\/[0-9a-f]{32}$/)
  expect(link.hostname).toBe(ownerAddress())
})

test('two page links cannot be swapped for one another', () => {
  expect(ownerPageLink(1)).not.toBe(ownerPageLink(1))
})

test('the address is one the owner could open from a phone', () => {
  expect(ownerAddress()).toMatch(/^\d+\.\d+\.\d+\.\d+$/)
})

test('a free port really is free, and can be taken again', async () => {
  const port = await freePort()
  const server = createServer()
  const listening = Promise.withResolvers<void>()
  server.once('error', listening.reject)
  server.listen(port, '0.0.0.0', listening.resolve)
  await listening.promise
  expect(server.address()).toMatchObject({ port })
  await new Promise((resolve) => server.close(resolve))
})
