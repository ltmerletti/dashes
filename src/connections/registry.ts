import { z } from 'zod'
import { known } from './known.js'

const REGISTRY = 'https://registry.modelcontextprotocol.io/v0/servers'
const page = z.object({
  servers: z.array(
    z.object({
      server: z.object({
        name: z.string(),
        description: z.string().default(''),
        remotes: z.array(z.object({ type: z.string(), url: z.string() })).default([]),
      }),
    }),
  ),
})

/** The domain a publisher had to prove is theirs, from a name such as com.example/server. */
const domainOf = (name: string) => name.split('/')[0].split('.').reverse().join('.')

/**
 * Servers for the services in `words`. First the ones on the list that comes with Dashes. The public registry
 * takes anyone, so from there only those come back that their publisher runs on the domain it proved to own.
 * Packages are left out, because using one means running a stranger's code.
 */
export async function findServers(words: string[], signal: AbortSignal) {
  const wanted = words.map((word) => word.toLowerCase())
  const checked = known
    .filter(({ name, by, about }) => wanted.some((word) => `${name} ${by} ${about}`.toLowerCase().includes(word)))
    .map(({ name, by, about }) => ({ name, runBy: by, about, connect: `dashes connections add ${name}` }))
  if (checked.length) return { checked }
  const found = await Promise.all(
    wanted.map(async (search) => {
      const url = `${REGISTRY}?${new URLSearchParams({ search, version: 'latest', limit: '100' })}`
      const response = await fetch(url, { signal, redirect: 'error' })
      if (!response.ok) throw new Error(`The public registry answered HTTP ${response.status}`)
      return page.parse(await response.json()).servers
    }),
  )
  const notChecked = found.flat().flatMap(({ server: { name, description, remotes } }) => {
    const domain = domainOf(name)
    const url = remotes.find(({ type, url }) => {
      const at = URL.parse(url)
      return type === 'streamable-http' && at?.protocol === 'https:' && `.${at.hostname}`.endsWith(`.${domain}`)
    })?.url
    return url ? [{ runBy: domain, about: description.slice(0, 160), connect: `dashes connections add NAME ${url}` }] : []
  })
  return { notChecked: notChecked.slice(0, 10) }
}
