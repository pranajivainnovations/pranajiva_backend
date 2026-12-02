import { fakeAllowed } from "./providers/fake"
import { GeoError, type Price, type ProviderId, type UnrelatedEntity, type Usage } from "./types"

/**
 * A site's GEO settings live in its existing SEO settings (seo.sites.settings.geo) — the same
 * record that holds the IndexNow key. API keys never do: they are server environment variables.
 *
 * Fail closed: switched off, no price for the chosen model, or no caps → nothing can run.
 */

export interface GeoSettings {
  enabled: boolean
  provider: ProviderId
  model: string
  /** How many times each question is asked per run (a question may override it). */
  repeats: number
  country: string
  language: string
  monthlyCapUsd: number
  runCapUsd: number
  maxOutputTokens: number
  maxSearchCalls: number
  /** Input tokens one request is assumed to use at most, for the reservation (search content included where billed that way). */
  maxInputTokens: number
  timeoutMs: number
  brandDomains: string[]
  brandAliases: string[]
  /** "provider:model" → price, with the date it was checked. */
  prices: Record<string, Price>
  /** required: the engine must search the web before answering (the benchmark default); auto: it decides. */
  searchMode: SearchMode
  /** Names that are not the brand, for the brand verdict. */
  unrelatedEntities: UnrelatedEntity[]
  /**
   * Engines approved for real runs. A new engine is off until the owner approves it here, after its
   * key, price and fixtures are in place — having a key is not approval.
   */
  approvedProviders: ProviderId[]
  /** Optional paid extraction of mentions and claims from stored answers. Off unless the owner turns it on. */
  aiExtraction: AiExtractionSettings
}

/**
 * The optional AI extractor (services/geo/intel/ai-extract.ts). Off by default. It has its own caps
 * — a month and a single extraction — and everything it reserves also counts inside the site's GEO
 * monthly cap, alongside benchmark runs. Its price is the same "provider:model" price the
 * benchmark uses (the extractor never searches, so only input and output are charged).
 */
export interface AiExtractionSettings {
  enabled: boolean
  provider: "openai"
  model: string
  monthlyCapUsd: number
  runCapUsd: number
  maxOutputTokens: number
}

export const AI_EXTRACTION_DEFAULTS: AiExtractionSettings = { enabled: false, provider: "openai", model: "gpt-4.1-mini", monthlyCapUsd: 0.5, runCapUsd: 0.25, maxOutputTokens: 700 }

export type SearchMode = "required" | "auto"

/** The same words for every question, branded or not, recorded with its version on every run. */
export const INSTRUCTION = {
  version: "neutral-v1",
  text: "Answer the question naturally, as you would for anyone asking it. Search the web where it helps, and cite your sources.",
}

export const MAX_ATTEMPTS = 3

const PROVIDERS: ProviderId[] = ["openai", "gemini", "fake"]

const DEFAULTS: GeoSettings = {
  enabled: false,
  provider: "openai",
  model: "gpt-4.1-mini",
  repeats: 1,
  country: "IN",
  language: "en",
  monthlyCapUsd: 0,
  runCapUsd: 0,
  maxOutputTokens: 1500,
  maxSearchCalls: 3,
  maxInputTokens: 30000,
  timeoutMs: 90000,
  brandDomains: [],
  brandAliases: [],
  prices: {},
  searchMode: "required",
  unrelatedEntities: [],
  approvedProviders: ["openai"],
  aiExtraction: AI_EXTRACTION_DEFAULTS,
}

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d)
const strs = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [])

export function normalizeDomain(d: string): string {
  return d
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/^www\./, "")
    .replace(/\.$/, "")
}

/** Whatever is stored, read with defaults. Never throws. */
export function readGeoSettings(raw: unknown): GeoSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>
  const prices: Record<string, Price> = {}
  if (r.prices && typeof r.prices === "object") {
    for (const [k, p] of Object.entries(r.prices as Record<string, any>)) {
      if (!p || typeof p !== "object") continue
      prices[k] = {
        input: num(p.input, NaN),
        output: num(p.output, NaN),
        perSearchCall: num(p.perSearchCall, NaN),
        searchBlockTokens: num(p.searchBlockTokens, 0),
        ...(p.searchTokensInUsage === true ? { searchTokensInUsage: true } : {}),
        ...(Number.isInteger(p.assumedMaxSearchQueries) && p.assumedMaxSearchQueries > 0 ? { assumedMaxSearchQueries: p.assumedMaxSearchQueries } : {}),
        checkedOn: String(p.checkedOn ?? ""),
        source: String(p.source ?? ""),
      }
    }
  }
  return {
    enabled: r.enabled === true,
    provider: PROVIDERS.includes(r.provider) ? r.provider : DEFAULTS.provider,
    model: typeof r.model === "string" && r.model.trim() ? r.model.trim() : DEFAULTS.model,
    repeats: Math.round(num(r.repeats, DEFAULTS.repeats)),
    country: typeof r.country === "string" && /^[A-Z]{2}$/.test(r.country) ? r.country : DEFAULTS.country,
    language: typeof r.language === "string" && r.language ? r.language : DEFAULTS.language,
    monthlyCapUsd: num(r.monthlyCapUsd, 0),
    runCapUsd: num(r.runCapUsd, 0),
    maxOutputTokens: Math.round(num(r.maxOutputTokens, DEFAULTS.maxOutputTokens)),
    maxSearchCalls: Math.round(num(r.maxSearchCalls, DEFAULTS.maxSearchCalls)),
    maxInputTokens: Math.round(num(r.maxInputTokens, DEFAULTS.maxInputTokens)),
    timeoutMs: Math.round(num(r.timeoutMs, DEFAULTS.timeoutMs)),
    brandDomains: strs(r.brandDomains).map(normalizeDomain),
    brandAliases: strs(r.brandAliases),
    prices,
    searchMode: r.searchMode === "auto" ? "auto" : "required",
    unrelatedEntities: readUnrelated(r.unrelatedEntities),
    approvedProviders: Array.isArray(r.approvedProviders)
      ? [...new Set((r.approvedProviders as unknown[]).map(String).filter((p): p is ProviderId => PROVIDERS.includes(p as ProviderId)))]
      : DEFAULTS.approvedProviders,
    aiExtraction: readAiExtraction(r.aiExtraction),
  }
}

export function readAiExtraction(raw: unknown): AiExtractionSettings {
  const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>
  const d = AI_EXTRACTION_DEFAULTS
  return {
    enabled: a.enabled === true,
    provider: "openai",
    model: typeof a.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/.test(a.model.trim()) ? a.model.trim() : d.model,
    monthlyCapUsd: num(a.monthlyCapUsd, d.monthlyCapUsd),
    runCapUsd: num(a.runCapUsd, d.runCapUsd),
    maxOutputTokens: Math.round(num(a.maxOutputTokens, d.maxOutputTokens)),
  }
}

/** A site's unrelated entities, tolerating anything malformed. */
export function readUnrelated(raw: unknown): UnrelatedEntity[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((u) => u && typeof u === "object" && typeof (u as any).name === "string")
    .slice(0, 20)
    .map((u: any) => ({
      name: String(u.name).slice(0, 80),
      hosts: (Array.isArray(u.hosts) ? u.hosts : []).map((h: unknown) => normalizeDomain(String(h))).filter(Boolean),
      cues: (Array.isArray(u.cues) ? u.cues : []).map((c: unknown) => String(c).trim().toLowerCase()).filter(Boolean),
    }))
}

const priceOk = (p: Price | undefined): p is Price =>
  !!p && [p.input, p.output, p.perSearchCall, p.searchBlockTokens].every((n) => Number.isFinite(n) && n >= 0) && /^\d{4}-\d{2}-\d{2}$/.test(p.checkedOn)

/** Settings from the OPS form, checked. Throws GeoError with a message a person can act on. */
export function validateGeoSettings(input: unknown): GeoSettings {
  const s = readGeoSettings(input)
  const raw = (input ?? {}) as Record<string, any>
  if (!PROVIDERS.includes(raw.provider)) throw new GeoError("Choose a provider.")
  if (raw.provider === "fake" && !fakeAllowed()) throw new GeoError("The fake provider is for local testing only.")
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/.test(s.model)) throw new GeoError("The model name is not valid.")
  if (s.repeats < 1 || s.repeats > 5) throw new GeoError("Repeats must be between 1 and 5.")
  if (!(s.monthlyCapUsd >= 0 && s.monthlyCapUsd <= 500)) throw new GeoError("The monthly cap must be between $0 and $500.")
  if (!(s.runCapUsd >= 0 && s.runCapUsd <= s.monthlyCapUsd)) throw new GeoError("The per-run cap must be between $0 and the monthly cap.")
  if (s.maxOutputTokens < 200 || s.maxOutputTokens > 8000) throw new GeoError("Maximum answer length must be 200–8,000 tokens.")
  if (s.maxSearchCalls < 1 || s.maxSearchCalls > 10) throw new GeoError("Searches per answer must be 1–10.")
  if (s.maxInputTokens < 1000 || s.maxInputTokens > 200000) throw new GeoError("Assumed input tokens must be 1,000–200,000.")
  if (s.timeoutMs < 10000 || s.timeoutMs > 300000) throw new GeoError("The timeout must be 10–300 seconds.")
  if (!s.brandDomains.length || s.brandDomains.some((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))) throw new GeoError("Add the site's own domain(s), e.g. pranajiva.in.")
  if (!s.brandAliases.length) throw new GeoError("Add at least one brand name to look for.")
  const ai = s.aiExtraction
  if (ai.enabled && !(ai.monthlyCapUsd >= 0 && ai.monthlyCapUsd <= s.monthlyCapUsd)) throw new GeoError("The AI extraction monthly cap must be between $0 and the GEO monthly cap.")
  if (ai.enabled && !(ai.runCapUsd >= 0 && ai.runCapUsd <= ai.monthlyCapUsd)) throw new GeoError("The AI extraction per-run cap must be between $0 and its monthly cap.")
  if (ai.maxOutputTokens < 200 || ai.maxOutputTokens > 4000) throw new GeoError("AI extraction output must be 200–4,000 tokens.")
  for (const [k, p] of Object.entries(s.prices)) if (!priceOk(p)) throw new GeoError(`The price for ${k} is incomplete (input, output, per search call and the date it was checked).`)
  return s
}

export const priceKey = (s: Pick<GeoSettings, "provider" | "model">) => `${s.provider}:${s.model}`

export function priceFor(s: GeoSettings): Price | null {
  const p = s.prices[priceKey(s)]
  return priceOk(p) ? p : null
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6

/** Searches one answer is budgeted for: the engine's enforced cap, or the price's assumed maximum where none can be enforced. */
export const searchesBudgeted = (s: Pick<GeoSettings, "maxSearchCalls">, p: Price) => Math.max(s.maxSearchCalls, p.assumedMaxSearchQueries ?? 0)

/** The most one request can cost under these limits — what is reserved before it is sent. */
export function maxCostPerRequest(
  s: Pick<GeoSettings, "maxInputTokens" | "maxOutputTokens" | "maxSearchCalls">,
  p: Price
): number {
  const searches = searchesBudgeted(s, p)
  const input = s.maxInputTokens + searches * p.searchBlockTokens
  return round6((input * p.input) / 1e6 + (s.maxOutputTokens * p.output) / 1e6 + (searches * p.perSearchCall) / 1000)
}

/**
 * The usage an answer is charged at. Where the engine does not report how many searches it ran
 * (Gemini), the answer is charged at least the assumed maximum — the conservative side — until a
 * bill shows otherwise.
 */
export function chargedUsage(u: Usage, p: Price): Usage {
  if (u.searchCallsReported !== false) return u
  return { ...u, searchCalls: Math.max(u.searchCalls, p.assumedMaxSearchQueries ?? u.searchCalls) }
}

/**
 * What a request cost, from the usage the provider reported.
 *
 *   cost-v1  reported input tokens + a fixed search block per search call. What OPS recorded from
 *            the start, and still what the budget counts (it can only overstate).
 *   cost-v2  reported input tokens as they are: OpenAI's usage for PJ-02 was 8,533 input tokens for
 *            one search, i.e. the 8,000-token block is already inside it. Provisional until the
 *            provider's bill confirms it (geo.reconciliations); then the price is marked
 *            searchTokensInUsage and new requests are recorded this way.
 *
 * Money is rounded to whole microdollars, half up.
 */
export const COST_ALGORITHMS = { v1: "cost-v1", v2: "cost-v2" } as const

export function meteredCost(u: Usage, p: Price, algorithm: "cost-v1" | "cost-v2" = p.searchTokensInUsage ? "cost-v2" : "cost-v1"): number {
  const block = algorithm === "cost-v2" ? 0 : u.searchCalls * p.searchBlockTokens
  const input = u.inputTokens + block
  return round6((input * p.input) / 1e6 + (u.outputTokens * p.output) / 1e6 + (u.searchCalls * p.perSearchCall) / 1000)
}

export const toMicros = (usd: number) => Math.round(usd * 1e6)

/** A price older than this is not trusted for a real run: prices change. */
export const PRICE_MAX_AGE_DAYS = 120

export function priceStale(p: Pick<Price, "checkedOn">, now = new Date()): boolean {
  const checked = Date.parse(`${p.checkedOn}T00:00:00Z`)
  return !Number.isFinite(checked) || now.getTime() - checked > PRICE_MAX_AGE_DAYS * 86_400_000
}
