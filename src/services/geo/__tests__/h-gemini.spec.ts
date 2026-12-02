import { close, db, rebuild, reset, setGeo, siteId, token, TODAY } from "../__testkit__"
import { compareData, runCosts, runMetrics } from "../admin"
import { buildCitations } from "../evidence"
import { saveKey } from "../keys"
import { createRun, planRun } from "../plan"
import { byteToIndex, GEMINI_CAPABILITIES, geminiProvider, geminiRequestBody, parseGeminiResponse } from "../providers/gemini"
import { runGeo } from "../runner"
import type { ProviderInput, ProviderResult } from "../types"

/**
 * Suite H — the Gemini adapter, on simulated responses only. fetch is replaced for every test: no
 * request leaves the machine and nothing is billed. Shapes follow the generateContent reference and
 * the Google Search grounding page (read 1 Dec 2026).
 */

let pj: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
})
beforeEach(() => reset())
afterAll(close)

const realFetch = global.fetch
let calls: Array<{ url: string; init: any }> = []
function mockFetch(responses: Array<{ status: number; body: unknown } | Error>) {
  calls = []
  global.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init })
    const r = responses[Math.min(calls.length - 1, responses.length - 1)]
    if (r instanceof Error) throw r
    return { ok: r.status >= 200 && r.status < 300, status: r.status, headers: { get: () => null }, json: async () => r.body } as any
  }) as any
}
afterEach(() => {
  global.fetch = realFetch
  delete process.env.GEO_GEMINI_API_KEY
})

const R = (url: string) => `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${url}`
/** "₹" is 3 bytes in UTF-8 — offsets after it differ between bytes and JS characters. */
const ANSWER = "PranaJiva sells a herbal hair wash for ₹349. Nat Habit also sells hair powders."
const bytes = (s: string) => Buffer.byteLength(s, "utf8")
const grounded = (over: Record<string, unknown> = {}) => ({
  candidates: [
    {
      content: { role: "model", parts: [{ text: ANSWER }] },
      finishReason: "STOP",
      groundingMetadata: {
        webSearchQueries: ["herbal hair wash powder india"],
        searchEntryPoint: { renderedContent: "<div>…</div>" },
        groundingChunks: [
          { web: { uri: R("AAA"), title: "pranajiva.in" } },
          { web: { uri: R("BBB"), title: "nathabit.in" } },
          { web: { uri: R("CCC"), title: "en.wikipedia.org" } },
        ],
        groundingSupports: [
          { segment: { startIndex: 0, endIndex: bytes("PranaJiva sells a herbal hair wash for ₹349."), text: "…" }, groundingChunkIndices: [0], confidenceScores: [0.9] },
          {
            segment: { startIndex: bytes("PranaJiva sells a herbal hair wash for ₹349. "), endIndex: bytes(ANSWER), text: "…" },
            groundingChunkIndices: [1],
            confidenceScores: [0.8],
          },
        ],
      },
    },
  ],
  usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 60, thoughtsTokenCount: 20, toolUsePromptTokenCount: 500, totalTokenCount: 620 },
  modelVersion: "gemini-3.5-flash-lite",
  responseId: "resp-1",
  ...over,
})

const ok = (r: ProviderResult) => r as Extract<ProviderResult, { ok: true }>
const fail = (r: ProviderResult) => r as Extract<ProviderResult, { ok: false }>

describe("parsing a grounded answer", () => {
  it("maps byte offsets to characters, cited chunks to inline citations and uncited chunks to retrieved sources", () => {
    const r = ok(parseGeminiResponse(grounded()))
    expect(r.ok).toBe(true)
    expect(r.status).toBe("succeeded")
    expect(r.answer).toBe(ANSWER)
    expect(r.searchObserved).toBe(true)
    const inline = r.evidence.filter((e) => e.kind === "inline")
    expect(inline.map((e) => [e.sourceDomain, ANSWER.slice(e.start!, e.end!)])).toEqual([
      ["pranajiva.in", "PranaJiva sells a herbal hair wash for ₹349."],
      ["nathabit.in", "Nat Habit also sells hair powders."],
    ])
    expect(r.evidence.filter((e) => e.kind === "source").map((e) => e.sourceDomain)).toEqual(["en.wikipedia.org"])
    expect(byteToIndex("₹1", 3)).toBe(1)
  })

  it("counts tool-use tokens as input and thinking as output, and says the search count is not a billed count", () => {
    expect(ok(parseGeminiResponse(grounded())).usage).toEqual({ inputTokens: 540, outputTokens: 80, searchCalls: 1, searchCallsReported: false })
  })

  it("without grounding metadata the search status is unknown, not 'did not search'", () => {
    const body = grounded()
    delete (body.candidates[0] as any).groundingMetadata
    const r = ok(parseGeminiResponse(body))
    expect(r.searchObserved).toBeNull()
    expect(r.evidence).toEqual([])
  })

  it("cut short is partial; a safety stop or blocked prompt is refused; an unreadable body is uncertain", () => {
    expect(ok(parseGeminiResponse(grounded({ candidates: [{ ...grounded().candidates[0], finishReason: "MAX_TOKENS" }] }))).status).toBe("partial")
    expect(ok(parseGeminiResponse({ candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }] })).status).toBe("refused")
    expect(ok(parseGeminiResponse({ promptFeedback: { blockReason: "OTHER" } })).status).toBe("refused")
    expect(fail(parseGeminiResponse({ unexpected: true }))).toMatchObject({ ok: false, retry: "uncertain", code: "bad_body" })
  })

  it("own site is matched by the exact domain the engine names; pranajiva.com and non-domain titles never count", () => {
    const c = buildCitations(
      "x",
      [
        { kind: "inline", url: R("A"), sourceDomain: "pranajiva.in" },
        { kind: "inline", url: R("B"), sourceDomain: "pranajiva.com" },
        { kind: "inline", url: R("C"), sourceDomain: null, title: "PranaJiva official" },
      ],
      ["pranajiva.in"]
    )
    expect(c.map((x) => [x.host, x.owned])).toEqual([
      ["pranajiva.in", true],
      ["pranajiva.com", false],
      ["vertexaisearch.cloud.google.com", false],
    ])
    expect(c[0].rawUrl).toBe(R("A"))
  })
})

const input = (over: Partial<ProviderInput> = {}): ProviderInput => ({
  prompt: "Where can I buy herbal hair wash powder?",
  instructions: "Answer the question naturally.",
  model: "gemini-3.5-flash-lite",
  country: "IN",
  maxOutputTokens: 1500,
  maxSearchCalls: 3,
  timeoutMs: 5000,
  key: "k",
  apiKey: "AIza-test-key-not-real-0000000000",
  searchMode: "auto",
  ...over,
})

describe("the request", () => {
  it("sends the question unchanged with the neutral instruction, Google Search grounding and the only location controls documented", async () => {
    mockFetch([{ status: 200, body: grounded() }])
    await geminiProvider.call(input())
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent")
    expect(calls[0].init.headers["x-goog-api-key"]).toBe("AIza-test-key-not-real-0000000000")
    const body = JSON.parse(calls[0].init.body)
    expect(body).toEqual(geminiRequestBody({ prompt: input().prompt, instructions: input().instructions, country: "IN", maxOutputTokens: 1500 }))
    expect(body.contents[0].parts[0].text).toBe("Where can I buy herbal hair wash powder?")
    expect(body.tools).toEqual([{ google_search: {} }])
    expect(body.toolConfig).toEqual({ retrievalConfig: { languageCode: "en-IN", latLng: { latitude: 28.6139, longitude: 77.209 } } })
    expect(JSON.stringify(body)).not.toMatch(/PranaJiva|functionCallingConfig/)
  })

  it("rejects a bad key, a forbidden project and an unknown model without retrying or switching model", async () => {
    mockFetch([{ status: 400, body: { error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid.", details: [{ reason: "API_KEY_INVALID" }] } } }])
    expect(fail(await geminiProvider.call(input()))).toMatchObject({ retry: "never", code: "API_KEY_INVALID", stopProvider: true })
    mockFetch([{ status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: "API not enabled" } } }])
    expect(fail(await geminiProvider.call(input()))).toMatchObject({ retry: "never", stopProvider: true })
    mockFetch([{ status: 404, body: { error: { code: 404, status: "NOT_FOUND", message: "models/gemini-9 is not found" } } }])
    const r = fail(await geminiProvider.call(input({ model: "gemini-9" })))
    expect(r).toMatchObject({ retry: "never", stopProvider: true })
    expect(r.message).toMatch(/never switches to another model/)
    expect(calls).toHaveLength(1)
  })

  it("rate limits and server errors are retryable (honouring RetryInfo); a timeout after sending is uncertain", async () => {
    mockFetch([{ status: 429, body: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Rate limit", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7s" }] } } }])
    expect(fail(await geminiProvider.call(input()))).toMatchObject({ retry: "transient", retryAfterMs: 7000 })
    mockFetch([{ status: 503, body: { error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } } }])
    expect(fail(await geminiProvider.call(input()))).toMatchObject({ retry: "transient" })
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" })
    mockFetch([abort])
    expect(fail(await geminiProvider.call(input()))).toMatchObject({ retry: "uncertain", code: "timeout" })
  })

  it("does nothing without a key", async () => {
    mockFetch([{ status: 200, body: grounded() }])
    expect(fail(await geminiProvider.call(input({ apiKey: null })))).toMatchObject({ code: "no_key" })
    expect(calls).toHaveLength(0)
  })
})

const GEMINI_PRICE = { input: 0.3, output: 2.5, perSearchCall: 14, searchBlockTokens: 0, checkedOn: TODAY, source: "aistudio.google.com/docs/pricing" }

describe("planning a Gemini run", () => {
  const plan = (over: Record<string, unknown> = {}) => planRun({ siteId: pj, keys: ["PJ-07"], provider: "gemini", model: "gemini-3.5-flash-lite", ...over })

  it("is blocked until the engine is approved for the site, even with a key and a price", async () => {
    process.env.GEO_GEMINI_API_KEY = "AIza-test-key-not-real-0000000000"
    await setGeo({ prices: { "gemini:gemini-3.5-flash-lite": { ...GEMINI_PRICE, assumedMaxSearchQueries: 5 } } })
    const p = await plan()
    expect(p.ok).toBe(false)
    expect(p.blockers.join(" ")).toMatch(/gemini is not approved/)
  })

  it("needs an assumed maximum searches per answer, because Gemini cannot be capped; then reserves at it and warns", async () => {
    process.env.GEO_GEMINI_API_KEY = "AIza-test-key-not-real-0000000000"
    await setGeo({ approvedProviders: ["openai", "gemini"], prices: { "gemini:gemini-3.5-flash-lite": GEMINI_PRICE } })
    expect((await plan()).blockers.join(" ")).toMatch(/assumed maximum searches per answer/)
    await setGeo({ approvedProviders: ["openai", "gemini"], prices: { "gemini:gemini-3.5-flash-lite": { ...GEMINI_PRICE, assumedMaxSearchQueries: 5 } } })
    const p = await plan()
    expect(p.ok).toBe(true)
    /* (30,000 × $0.30 + 1,500 × $2.50) / 1M + 5 × $14 / 1,000 = $0.009 + $0.00375 + $0.07 = $0.08275 */
    expect(p.perRequestMax).toBeCloseTo(0.08275, 6)
    expect(p.warnings.join(" ")).toMatch(/cannot be capped: each answer is reserved and charged at 5 searches/)
    expect(p.warnings.join(" ")).toMatch(/cannot be made to search/)
    expect(p.config).toMatchObject({ provider: "gemini", model: "gemini-3.5-flash-lite", searchMode: "auto", searchNotForceable: true, capabilities: GEMINI_CAPABILITIES })
  })

  it("is blocked without a key, and an unknown engine is refused", async () => {
    await setGeo({ approvedProviders: ["openai", "gemini"], prices: { "gemini:gemini-3.5-flash-lite": { ...GEMINI_PRICE, assumedMaxSearchQueries: 5 } } })
    expect((await plan()).blockers.join(" ")).toMatch(/No Gemini key/)
    await expect(plan({ provider: "bard" })).rejects.toThrow(/Unknown engine/)
  })
})

describe("a simulated Gemini run, end to end", () => {
  it("stores the answer, matches the own site by domain, charges the assumed searches, and stays out of the required-search cohort", async () => {
    process.env.GEO_GEMINI_API_KEY = "AIza-test-key-not-real-0000000000"
    await setGeo({ approvedProviders: ["openai", "gemini"], prices: { "gemini:gemini-3.5-flash-lite": { ...GEMINI_PRICE, assumedMaxSearchQueries: 5 } } })
    mockFetch([{ status: 200, body: grounded() }])
    const p = await planRun({ siteId: pj, keys: ["PJ-07"], provider: "gemini", model: "gemini-3.5-flash-lite" })
    const run = await createRun({ siteId: pj, keys: ["PJ-07"], provider: "gemini", model: "gemini-3.5-flash-lite", clientToken: token(), confirmedMaxCost: p.maxCost, by: "t" })
    await runGeo()
    expect(calls).toHaveLength(1)
    expect(calls.every((c) => c.url.startsWith("https://generativelanguage.googleapis.com/"))).toBe(true)
    const { rows } = await db().query(`SELECT state, provider, model, actual_model, search_observed, usage, actual_cost::float FROM geo.requests WHERE run_id = $1`, [run.runId])
    expect(rows[0]).toMatchObject({ state: "succeeded", provider: "gemini", model: "gemini-3.5-flash-lite", actual_model: "gemini-3.5-flash-lite", search_observed: true })
    expect(rows[0].usage).toMatchObject({ searchCalls: 1, searchCallsReported: false, searchCallsCharged: 5, basis: "metered" })
    /* (540 × $0.30 + 80 × $2.50) / 1M + 5 × $14 / 1,000 = $0.070362 */
    expect(rows[0].actual_cost).toBeCloseTo(0.070362, 6)
    const { rows: cites } = await db().query(`SELECT kind, host, owned, raw_url FROM geo.citations WHERE request_id = (SELECT id FROM geo.requests WHERE run_id = $1) ORDER BY kind, host`, [run.runId])
    expect(cites.map((c) => [c.kind, c.host, c.owned])).toEqual([
      ["inline", "nathabit.in", false],
      ["inline", "pranajiva.in", true],
      ["source", "en.wikipedia.org", false],
    ])
    expect(cites[0].raw_url).toMatch(/^https:\/\/vertexaisearch\.cloud\.google\.com\//)
    const m = await runMetrics(pj, run.runId)
    expect(m.protocolMismatch).toBe(0)
    expect(m.mention.pct).toBe(100)
    expect((await runCosts(pj, run.runId)).recordedV1).toBeCloseTo(0.070362, 6)
    const col = (await compareData(pj)).columns.find((c) => c.key === "api:gemini")!
    expect(col.runId).toBe(run.runId)
    expect(col.limitations.join(" ")).toMatch(/cannot be made to search/)
    expect(col.limitations.join(" ")).toMatch(/does not report how many searches it billed/)
  })
})

describe("the Gemini key", () => {
  it("is saved without any call to Google, marked not checked", async () => {
    process.env.GEO_KEY_SECRET = "test-only-secret-0000000000000000"
    mockFetch([{ status: 200, body: {} }])
    const r = await saveKey("gemini", "AIzaSyTestKeyNotReal000000000000000", "t")
    expect(r.status).toBe("unchecked")
    expect(r.note).toMatch(/pending until the approved smoke test/)
    expect(calls).toHaveLength(0)
  })

  it("accepts the newer AI Studio auth keys that start with \"AQ.\"", async () => {
    process.env.GEO_KEY_SECRET = "test-only-secret-0000000000000000"
    mockFetch([{ status: 200, body: {} }])
    const r = await saveKey("gemini", "AQ.TestAuthKeyNotReal0000000000000000", "t")
    expect(r.status).toBe("unchecked")
    expect(calls).toHaveLength(0)
  })

  it("rejects a key in neither Google format and names both", async () => {
    process.env.GEO_KEY_SECRET = "test-only-secret-0000000000000000"
    await expect(saveKey("gemini", "sk-NotAGoogleKey000000000000000000", "t")).rejects.toThrow(/“AIza” or “AQ\.”/)
  })
})
