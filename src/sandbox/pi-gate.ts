/**
 * Pi loads this in every process Dashes starts while a provider has a request limit. It changes only where the
 * requests go. The models and the key stay as the owner set them up.
 */
export default function dashesGate(pi: { registerProvider(name: string, config: { baseUrl: string }): void }) {
  const addresses = JSON.parse(process.env.DASHES_PI_GATE ?? '[]') as { provider: string; baseUrl: string }[]
  for (const { provider, baseUrl } of addresses) pi.registerProvider(provider, { baseUrl })
}
