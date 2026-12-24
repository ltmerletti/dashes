import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Prices } from '../src/prices.js'

const catalogue = {
  'opencode-go': {
    models: {
      'hy4-flash': { cost: { input: 0.07, output: 0.281, cache_read: 0.003 } },
      'big-model': {
        cost: { input: 1, output: 2, tiers: [{ input: 3, output: 4, tier: { type: 'context', size: 200_000 } }] },
      },
    },
  },
  opencode: { models: { 'hy4-flash-free': { cost: { input: 0, output: 0 } }, odd: {} } },
}
const million = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 0 }

let home: string
const download = vi.fn(async () => new Response(JSON.stringify(catalogue)))
beforeEach(() => {
  home = mkdtempSync('/tmp/dashes-test-')
  vi.stubGlobal('fetch', download)
  download.mockClear()
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

test('works out the list price, and tells free from unknown', async () => {
  const prices = new Prices(home)
  expect(await prices.cost('opencode-go/hy4-flash', million)).toBeCloseTo(0.354)
  expect(await prices.cost('opencode/hy4-flash-free', million)).toBe(0)
  expect(await prices.cost('opencode/odd', million)).toBeUndefined()
  expect(await prices.cost('purdue-genai/x', million)).toBeUndefined()
  const small = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }
  expect(await prices.cost('opencode-go/big-model', small)).toBeCloseTo(0.003)
  expect(await prices.cost('opencode-go/big-model', { ...small, input: 300_000 })).toBeCloseTo(0.904)
})

test('downloads the list at most once a day and keeps an old one when the site is down', async () => {
  await Promise.all([1, 2].map(() => new Prices(home).cost('a/b', million)))
  download.mockClear()
  await new Prices(home).cost('a/b', million)
  expect(download).not.toHaveBeenCalled()

  const file = join(home, 'prices.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...saved, at: saved.at - 25 * 60 * 60_000 }))
  download.mockRejectedValue(new Error('down'))
  const prices = new Prices(home)
  expect(await prices.cost('opencode-go/hy4-flash', million)).toBeCloseTo(0.354)
  await prices.cost('opencode-go/hy4-flash', million)
  expect(download).toHaveBeenCalledTimes(1)
})
