import type { Provider, ProviderId } from "../types"
import { fakeProvider } from "./fake"
import { geminiProvider } from "./gemini"
import { openAiProvider } from "./openai"

/** Each engine behind its own GEO_* key. Perplexity and Claude follow in stage 4. */
const PROVIDERS: Record<ProviderId, Provider> = { openai: openAiProvider, gemini: geminiProvider, fake: fakeProvider }

const overrides = new Map<ProviderId, Provider>()

export function getProvider(id: ProviderId): Provider | null {
  return overrides.get(id) ?? PROVIDERS[id] ?? null
}

/** Tests only: replace a provider with a scripted one. */
export function setProviderForTests(id: ProviderId, p: Provider | null): void {
  if (p) overrides.set(id, p)
  else overrides.delete(id)
}
