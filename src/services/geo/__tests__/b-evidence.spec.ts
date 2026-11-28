import { buildCitations, citesOwn, classifyBrand, findBrand, isOwnedHost, normalizeUrl } from "../evidence"
import { fakeProvider, resetFake } from "../providers/fake"
import { parseOpenAiResponse } from "../providers/openai"
import { validateGeoSettings } from "../settings"
import type { ProviderInput, ProviderResult } from "../types"

/** Suite B — provider parsing and evidence: citation kinds, exact domain matching, brand aliases. No database. */

const OWN = ["pranajiva.in"]

describe("URLs", () => {
  it("tidies for comparison and keeps meaningful parameters", () => {
    expect(normalizeUrl("https://WWW.PranaJiva.in/Rituals/?utm_source=openai&utm_medium=x#top")).toEqual({ url: "https://pranajiva.in/Rituals", host: "pranajiva.in" })
    expect(normalizeUrl("https://pranajiva.in/shop/hair-wash?variant=PJ-HW-100&gclid=abc")!.url).toBe("https://pranajiva.in/shop/hair-wash?variant=PJ-HW-100")
    expect(normalizeUrl("https://pranajiva.in/")!.url).toBe("https://pranajiva.in")
    expect(normalizeUrl("javascript:alert(1)")).toBeNull()
    expect(normalizeUrl("not a url")).toBeNull()
  })

  it("counts only the exact approved domain as the site's own", () => {
    expect(isOwnedHost("pranajiva.in", OWN)).toBe(true)
    expect(isOwnedHost("www.pranajiva.in", OWN)).toBe(true)
    expect(isOwnedHost("shop.pranajiva.in", OWN)).toBe(false)
    expect(isOwnedHost("pranajiva.in.example.com", OWN)).toBe(false)
    expect(isOwnedHost("pranajiva-in.com", OWN)).toBe(false)
    expect(isOwnedHost("pranajiva.com", OWN)).toBe(false)
    expect(isOwnedHost("xn--pranajva-1ya.in", OWN)).toBe(false)
    expect(isOwnedHost("shop.pranajiva.in", [...OWN, "shop.pranajiva.in"])).toBe(true)
  })
})

describe("brand", () => {
  const aliases = ["PranaJiva", "Prana Jiva"]
  it("finds the brand as a whole word, in any case or spacing, once", () => {
    expect(findBrand("Try pranajiva for this.", aliases)).toEqual({ alias: "PranaJiva", start: 4, end: 13 })
    expect(findBrand("Brands like Prana  Jiva and others", aliases)).toMatchObject({ alias: "Prana Jiva", start: 12 })
    expect(findBrand("See pranajiva.in for details", aliases)).toMatchObject({ start: 4 })
    expect(findBrand("PranaJiva, PranaJiva and PranaJiva again", aliases)).toEqual({ alias: "PranaJiva", start: 0, end: 9 })
  })
  it("does not match lookalikes or other words", () => {
    expect(findBrand("PranaJivan Ayurveda is different", aliases)).toBeNull()
    expect(findBrand("SuperPranaJiva is a different brand", aliases)).toBeNull()
    expect(findBrand("Prana and Jiva are Sanskrit words", aliases)).toBeNull()
    expect(findBrand("", aliases)).toBeNull()
  })
})

describe("citations", () => {
  it("keeps inline citations, retrieved sources and bare links apart", () => {
    const answer = "Nat Habit sells it. PranaJiva has a guide. More at https://example.org/page. Also https://pranajiva.in/rituals."
    const rows = buildCitations(
      answer,
      [
        { kind: "inline", url: "https://nathabit.in/hair?utm_source=openai", title: "Nat Habit", start: 0, end: 18 },
        { kind: "inline", url: "https://pranajiva.in/rituals?utm_source=openai", title: "Rituals", start: 20, end: 41 },
        { kind: "source", url: "https://pranajiva.in/shop", title: null },
        { kind: "source", url: "https://pranajiva.in/shop", title: null },
      ],
      OWN
    )
    expect(rows.filter((r) => r.kind === "inline").map((r) => [r.host, r.owned])).toEqual([
      ["nathabit.in", false],
      ["pranajiva.in", true],
    ])
    expect(rows.filter((r) => r.kind === "source")).toHaveLength(1)
    /* The text link to /rituals is already an inline citation; only example.org is a separate text link. */
    expect(rows.filter((r) => r.kind === "text_link").map((r) => r.url)).toEqual(["https://example.org/page"])
    expect(citesOwn(rows)).toBe(true)
  })

  it("does not count a retrieved-but-uncited own page, or a bare own link, as a citation", () => {
    const rows = buildCitations("See https://pranajiva.in/shop", [{ kind: "source", url: "https://pranajiva.in/rituals" }], OWN)
    expect(rows.map((r) => r.kind).sort()).toEqual(["source", "text_link"])
    expect(citesOwn(rows)).toBe(false)
  })
})

describe("OpenAI response parsing", () => {
  const body = {
    id: "resp_123",
    model: "gpt-4.1-mini-2025-04-14",
    status: "completed",
    output: [
      { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "reetha shikakai", sources: [{ type: "url", url: "https://pranajiva.in/shop" }] } },
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [
          { type: "output_text", text: "First part. ", annotations: [] },
          { type: "output_text", text: "PranaJiva sells it.", annotations: [{ type: "url_citation", start_index: 0, end_index: 18, url: "https://pranajiva.in/?utm_source=openai", title: "PranaJiva" }] },
        ],
      },
    ],
    usage: { input_tokens: 812, output_tokens: 140, total_tokens: 952 },
  }

  it("reads the answer, citations with offsets across parts, sources, search and usage", () => {
    const r = parseOpenAiResponse(body) as Extract<ProviderResult, { ok: true }>
    expect(r.ok).toBe(true)
    expect(r.status).toBe("succeeded")
    expect(r.answer).toBe("First part. PranaJiva sells it.")
    expect(r.searchObserved).toBe(true)
    expect(r.actualModel).toBe("gpt-4.1-mini-2025-04-14")
    expect(r.requestId).toBe("resp_123")
    expect(r.usage).toEqual({ inputTokens: 812, outputTokens: 140, searchCalls: 1 })
    const inline = r.evidence.find((e) => e.kind === "inline")!
    expect(inline).toMatchObject({ start: 12, end: 30 })
    expect(r.answer.slice(inline.start!, inline.end!)).toBe("PranaJiva sells it")
    expect(r.evidence.filter((e) => e.kind === "source")).toHaveLength(1)
  })

  it("marks incomplete answers partial, refusals refused, and no search as observed false", () => {
    const partial = parseOpenAiResponse({ ...body, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }) as any
    expect(partial.status).toBe("partial")
    expect(partial.note).toMatch(/max_output_tokens/)
    const refused = parseOpenAiResponse({ id: "r", status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "No." }] }], usage: { input_tokens: 5, output_tokens: 2 } }) as any
    expect(refused.status).toBe("refused")
    const noSearch = parseOpenAiResponse({ id: "r", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Hi", annotations: [] }] }] }) as any
    expect(noSearch.searchObserved).toBe(false)
    expect(noSearch.usage).toBeNull()
  })
})

describe("OpenAI adapter errors (fetch mocked — no network)", () => {
  const input: ProviderInput = { prompt: "q", instructions: "i", model: "m", country: "IN", maxOutputTokens: 100, maxSearchCalls: 1, timeoutMs: 1000, key: "k", apiKey: "sk-test-not-real", searchMode: "auto" }
  const realFetch = global.fetch
  const respond = (status: number, json: unknown, headers: Record<string, string> = {}) =>
    (global.fetch = jest.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => json,
      headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    })) as any)
  beforeAll(() => (process.env.GEO_OPENAI_API_KEY = "sk-test-not-real"))
  afterAll(() => {
    global.fetch = realFetch
    delete process.env.GEO_OPENAI_API_KEY
  })
  const { openAiProvider } = require("../providers/openai")

  it("429 is transient and honours Retry-After; no credit stops the provider", async () => {
    respond(429, { error: { code: "rate_limit_exceeded", message: "slow down" } }, { "retry-after": "7" })
    expect(await openAiProvider.call(input)).toMatchObject({ ok: false, retry: "transient", retryAfterMs: 7000 })
    respond(429, { error: { code: "insufficient_quota", message: "no credit" } })
    expect(await openAiProvider.call(input)).toMatchObject({ ok: false, retry: "never", stopProvider: true })
  })
  it("a bad key or an unknown model is never retried", async () => {
    respond(401, { error: { code: "invalid_api_key", message: "bad" } })
    expect(await openAiProvider.call(input)).toMatchObject({ ok: false, retry: "never", stopProvider: true })
    respond(404, { error: { code: "model_not_found", message: "no" } })
    expect(await openAiProvider.call(input)).toMatchObject({ ok: false, retry: "never" })
  })
  it("5xx is transient; a timeout after sending is uncertain", async () => {
    respond(503, { error: { message: "down" } })
    expect(await openAiProvider.call(input)).toMatchObject({ ok: false, retry: "transient" })
    global.fetch = jest.fn(async () => {
      const e = new Error("aborted")
      e.name = "AbortError"
      throw e
    }) as any
    expect(await openAiProvider.call(input)).toMatchObject({ ok: false, retry: "uncertain", code: "timeout" })
  })
  it("sends web search with sources, the cost bounds and store:false, and the key only in the header", async () => {
    respond(200, body2())
    await openAiProvider.call(input)
    const [, init] = (global.fetch as jest.Mock).mock.calls[0]
    const sent = JSON.parse(init.body)
    expect(sent).toMatchObject({
      model: "m",
      instructions: "i",
      input: "q",
      tools: [{ type: "web_search", user_location: { type: "approximate", country: "IN" } }],
      include: ["web_search_call.action.sources"],
      max_output_tokens: 100,
      max_tool_calls: 1,
      store: false,
      tool_choice: "auto",
    })
    expect(init.body).not.toContain("sk-test-not-real")
    expect(init.headers.Authorization).toBe("Bearer sk-test-not-real")
  })
  it("requires a web search when the run's search mode is required", async () => {
    respond(200, body2())
    await openAiProvider.call({ ...input, searchMode: "required" })
    expect(JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body).tool_choice).toBe("required")
  })
  it("is unavailable without a key, and refuses to send without one", async () => {
    expect(openAiProvider.unavailable(null)).toMatch(/No OpenAI key/)
    expect(openAiProvider.unavailable("sk-x")).toBeNull()
    expect(await openAiProvider.call({ ...input, apiKey: null })).toMatchObject({ ok: false, retry: "never", code: "no_key" })
  })
})

function body2() {
  return { id: "r", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } }
}

describe("fake provider", () => {
  beforeEach(resetFake)
  const call = (prompt: string, key = "k1") => fakeProvider.call({ prompt, instructions: "", model: "fixture-v1", country: "IN", maxOutputTokens: 1, maxSearchCalls: 1, timeoutMs: 1, key, apiKey: null, searchMode: "auto" })

  it("answers deterministically by wording", async () => {
    expect(await call("What is Pranajiva?")).toMatchObject({ ok: true, status: "succeeded" })
    expect(await call("Which Indian brands offer Ayurvedic corporate gifting?")).toMatchObject({ ok: true, status: "refused" })
    expect(await call("Which brands offer herbal personal care products under ₹500?")).toMatchObject({ ok: false, retry: "uncertain" })
  })
  it("is not available in production — or anywhere NODE_ENV is not test/development — and cannot be chosen in settings there", () => {
    const env = process.env.NODE_ENV
    const settings = { enabled: true, provider: "fake", model: "fixture-v1", monthlyCapUsd: 10, runCapUsd: 2, brandDomains: ["pranajiva.in"], brandAliases: ["PranaJiva"] }
    try {
      for (const e of ["production", "staging", ""]) {
        ;(process.env as any).NODE_ENV = e
        expect(fakeProvider.unavailable(null)).toMatch(/local testing/)
        expect(() => validateGeoSettings(settings)).toThrow(/local testing/)
      }
    } finally {
      ;(process.env as any).NODE_ENV = env
    }
    expect(fakeProvider.unavailable(null)).toBeNull()
  })
})

describe("brand entity — the brand, or just the word?", () => {
  const A = ["PranaJiva", "Prana Jiva"]
  const D = ["pranajiva.in"]
  const v = (text: string, cites: Array<{ kind: "inline" | "source" | "text_link"; owned: boolean }> = []) => classifyBrand(text, A, D, cites)

  it("reads a Buddhist/Sanskrit term as another meaning, not the brand", () => {
    expect(v("Pranajiva is a term in Buddhist philosophy referring to the life force of a living being.").entity).toBe("other")
    expect(v("In Sanskrit, prana jiva literally means the vital force of the soul.").entity).toBe("other")
  })
  it("recognises the brand from company context, an own citation, or the domain in the text", () => {
    expect(v("PranaJiva is an Indian wellness brand that sells herbal hair wash powders online.").entity).toBe("brand")
    expect(v("Pranajiva offers ubtan and Abhyanga oils, priced under ₹500.").entity).toBe("brand")
    expect(v("Pranajiva is a term for life force.", [{ kind: "inline", owned: true }]).entity).toBe("brand")
    expect(v("You can read about it at pranajiva.in, which explains the concept.").entity).toBe("brand")
  })
  it("a retrieved-but-uncited own page is not proof", () => {
    expect(v("Pranajiva is a Buddhist concept.", [{ kind: "source", owned: true }]).entity).toBe("other")
  })
  it("is unclear when the sentence mixes both, or has no context at all", () => {
    expect(v("Pranajiva may refer to a Sanskrit term or to an Indian brand.").entity).toBe("unclear")
    expect(v("Pranajiva.").entity).toBe("unclear")
  })
  it("one clear brand sentence is enough, even if another sentence explains the word", () => {
    const r = v("The name Pranajiva comes from a Sanskrit term for life force. Pranajiva sells traditional herbal powders.")
    expect(r.entity).toBe("brand")
    expect(r.signals.occurrences).toBe(2)
    expect(r.signals.brandWords).toContain("sells")
    expect(r.signals.conceptWords).toContain("term")
  })
  it("gives no verdict when the name does not appear — even if the site is cited", () => {
    expect(v("Reetha and shikakai are traditional cleansers.").entity).toBeNull()
    expect(v("Reetha and shikakai are traditional cleansers.", [{ kind: "inline", owned: true }]).entity).toBeNull()
  })
  it("does not treat lookalike domains in the text as the brand", () => {
    expect(v("Pranajiva is a concept; see pranajiva.in.example.com.").entity).toBe("other")
  })
})
