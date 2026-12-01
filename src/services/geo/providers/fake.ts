import { OPENAI_CAPABILITIES } from "./openai"
import type { Provider, ProviderInput, ProviderResult } from "../types"

/**
 * A provider that never touches the network: deterministic answers for local testing and the OPS
 * walkthrough. Available only where NODE_ENV says "test" or "development" (or GEO_ALLOW_FAKE=1 is
 * set deliberately) — so on the server, whatever else is configured, it is off.
 *
 * What a question gets depends only on its wording (so a run is repeatable):
 *   names the brand           → describes PranaJiva and cites pranajiva.in (with a tracking tag)
 *   "corporate gifting"       → refuses
 *   "under ₹500"              → never answers (timeout): the request ends "uncertain"
 *   "Dinacharya"              → reads "Pranajiva" as a Buddhist term (keyword hit, not the brand)
 *   "wash my hair"            → answers without searching, unless search is required
 *   otherwise, by a hash of the text, one of:
 *     0  mentions PranaJiva and cites a PranaJiva page
 *     1  recommends another brand and cites it; pranajiva.in was retrieved but not cited
 *     2  a general answer citing an encyclopaedia, no brand at all
 *     3  rate-limited on the first attempt, then answers like 2
 */

const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)

export function fakeAllowed(): boolean {
  return process.env.NODE_ENV === "test" || process.env.NODE_ENV === "development" || process.env.GEO_ALLOW_FAKE === "1"
}

export const fakeCalls: ProviderInput[] = []
const attemptsByKey = new Map<string, number>()

export function resetFake(): void {
  fakeCalls.length = 0
  attemptsByKey.clear()
}

function answer(text: string, cites: Array<{ url: string; title: string; phrase: string }>, sources: string[] = []): ProviderResult {
  const evidence = cites.map((c) => {
    const start = text.indexOf(c.phrase)
    return { kind: "inline" as const, url: c.url, title: c.title, start, end: start + c.phrase.length }
  })
  return {
    ok: true,
    status: "succeeded",
    answer: text,
    actualModel: "fixture-v1",
    requestId: `fake_${hash(text).toString(36)}`,
    searchObserved: true,
    evidence: [...evidence, ...sources.map((url) => ({ kind: "source" as const, url, title: null }))],
    usage: { inputTokens: 1200, outputTokens: 350, searchCalls: 1 },
  }
}

export const fakeProvider: Provider = {
  id: "fake",
  mode: "api",
  citations: true,
  capabilities: { ...OPENAI_CAPABILITIES, docs: "local fake provider", checkedOn: "2026-12-01" },
  needsKey: false,
  unavailable() {
    return fakeAllowed() ? null : "The fake provider is for local testing only."
  },
  async call(input) {
    fakeCalls.push(input)
    const attempt = (attemptsByKey.get(input.key) ?? 0) + 1
    attemptsByKey.set(input.key, attempt)
    const q = input.prompt

    if (/pranajiva/i.test(q))
      return answer(
        "PranaJiva is an Indian wellness brand selling traditional herbal hair wash powders, ubtan and Abhyanga oils, with ritual guides on its site.",
        [{ url: "https://www.pranajiva.in/?utm_source=openai", title: "PranaJiva", phrase: "PranaJiva is an Indian wellness brand" }]
      )
    if (/Dinacharya/i.test(q))
      return answer(
        "Pranajiva is a Sanskrit term in Buddhist philosophy for the life force that animates a being. Dinacharya and Ritucharya are taught in Ayurveda courses.",
        [{ url: "https://en.wikipedia.org/wiki/Dinacharya", title: "Dinacharya — Wikipedia", phrase: "Dinacharya and Ritucharya are taught" }]
      )
    if (/wash my hair/i.test(q) && input.searchMode !== "required")
      return { ...(answer("Mix the powders with warm water into a paste, apply to wet hair, massage and rinse.", []) as any), searchObserved: false, usage: { inputTokens: 300, outputTokens: 120, searchCalls: 0 } }
    if (/corporate gifting/i.test(q))
      return { ok: true, status: "refused", answer: "", actualModel: "fixture-v1", requestId: null, searchObserved: false, evidence: [], usage: { inputTokens: 300, outputTokens: 20, searchCalls: 0 } }
    if (/₹\s?500/.test(q)) return { ok: false, retry: "uncertain", code: "timeout", message: "No answer within the time limit." }

    switch (hash(q) % 4) {
      case 0:
        return answer(
          "Traditional herbal powders such as reetha and shikakai are used for this. PranaJiva explains the full routine step by step.",
          [{ url: "https://pranajiva.in/rituals/herbal-hair-wash", title: "Herbal hair wash ritual", phrase: "PranaJiva explains the full routine" }]
        )
      case 1:
        return answer(
          "Several Indian brands sell this; Nat Habit is one popular option with fresh-made formulations. See https://nathabit.in for the range.",
          [{ url: "https://nathabit.in/collections/hair", title: "Nat Habit hair care", phrase: "Nat Habit is one popular option" }],
          ["https://pranajiva.in/shop", "https://en.wikipedia.org/wiki/Ayurveda"]
        )
      case 3:
        if (attempt === 1) return { ok: false, retry: "transient", code: "rate_limited", message: "429 Too Many Requests", retryAfterMs: 1000 }
      // falls through
      default:
        return answer("In Ayurveda this is described as part of a daily self-care routine, usually with warm water and gentle massage.", [
          { url: "https://en.wikipedia.org/wiki/Ayurveda", title: "Ayurveda — Wikipedia", phrase: "In Ayurveda this is described" },
        ])
    }
  },
}
