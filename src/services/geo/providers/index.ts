import type { Provider, ProviderId } from "../types"
import { fakeProvider } from "./fake"
import { openAiProvider } from "./openai"

/** Gemini, Claude and Perplexity join in Sprint 2, each behind its own GEO_* key. */
const PROVIDERS: Record<ProviderId, Provider> = { openai: openAiProvider, fake: fakeProvider }

const overrides = new Map<ProviderId, Provider>()

export function getProvider(id: ProviderId): Provider | null {
  return overrides.get(id) ?? PROVIDERS[id] ?? null
}

/** Tests only: replace a provider with a scripted one. */
export function setProviderForTests(id: ProviderId, p: Provider | null): void {
  if (p) overrides.set(id, p)
  else overrides.delete(id)
}
