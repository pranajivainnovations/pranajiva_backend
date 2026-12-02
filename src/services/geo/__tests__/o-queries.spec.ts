import { close, db, rebuild, reset, siteId } from "../__testkit__"
import { createRun, planRun } from "../plan"
import { setProviderForTests } from "../providers"
import { parseGeminiResponse } from "../providers/gemini"
import { OPENAI_CAPABILITIES, parseOpenAiResponse } from "../providers/openai"
import { runGeo } from "../runner"
import type { Provider, ProviderResult } from "../types"

/**
 * Suite O — Sprint 3C increment 0: the search queries an engine reports it ran are recorded exactly,
 * labelled observed, append-only; "not reported" and "answered before capture" stay apart from
 * "no queries". Fake engine; nothing is sent anywhere.
 */

const ok = (r: ProviderResult): Extract<ProviderResult, { ok: true }> => {
  if (r.ok === true) return r
  throw new Error((r as Extract<ProviderResult, { ok: false }>).message)
}
const msg = { type: "message", content: [{ type: "output_text", text: "Answer.", annotations: [] }] }

describe("reading what the engine searched for", () => {
  it("OpenAI: action.queries (current) and action.query (deprecated); open_page/find_in_page add nothing", () => {
    const r = ok(
      parseOpenAiResponse({
        id: "resp_1",
        status: "completed",
        output: [
          { type: "web_search_call", action: { type: "search", queries: ["ayurvedic hair powder india", " "], sources: [] } },
          { type: "web_search_call", action: { type: "open_page", url: "https://x.in" } },
          { type: "web_search_call", action: { type: "search", query: "shikakai reetha brand" } },
          msg,
        ],
      })
    )
    expect(r.searchQueries).toEqual([
      { query: "ayurvedic hair powder india", field: "web_search_call.action.queries" },
      { query: "shikakai reetha brand", field: "web_search_call.action.query" },
    ])
  })

  it("OpenAI: a search without either field is 'not reported'; no search at all is 'none'", () => {
    expect(ok(parseOpenAiResponse({ status: "completed", output: [{ type: "web_search_call", action: { type: "search" } }, msg] })).searchQueries).toBeUndefined()
    expect(ok(parseOpenAiResponse({ status: "completed", output: [msg] })).searchQueries).toEqual([])
  })

  it("Gemini: webSearchQueries as reported, empty strings dropped; no grounding metadata is 'not reported'", () => {
    const body = (gm: unknown) => ({ responseId: "g1", candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Answer." }] }, groundingMetadata: gm }] })
    expect(ok(parseGeminiResponse(body({ webSearchQueries: ["", "herbal ubtan brands india"] }))).searchQueries).toEqual([
      { query: "herbal ubtan brands india", field: "groundingMetadata.webSearchQueries" },
    ])
    expect(ok(parseGeminiResponse(body(undefined))).searchQueries).toBeUndefined()
  })
})

let pj: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
})
afterAll(close)

let queries: Array<{ query: string; field: string }> | undefined
function engine(): Provider {
  return {
    id: "openai",
    mode: "api",
    citations: true,
    capabilities: OPENAI_CAPABILITIES,
    needsKey: false,
    unavailable: () => null,
    call: async (): Promise<ProviderResult> => ({
      ok: true,
      status: "succeeded",
      answer: "Try Kama Ayurveda.",
      actualModel: "gpt-4.1-mini-2025",
      requestId: null,
      searchObserved: true,
      evidence: [],
      usage: { inputTokens: 900, outputTokens: 200, searchCalls: 1 },
      searchQueries: queries,
    }),
  }
}
const BY = "77777777-7777-4777-8777-777777777777"
let tok = 0
async function one() {
  const input = { siteId: pj, keys: ["PJ-07"], purpose: "exploration" as const }
  const plan = await planRun(input)
  if (!plan.ok) throw new Error(plan.blockers.join(" "))
  const r = await createRun({ ...input, clientToken: `00000000-0000-4000-a000-${String(++tok).padStart(12, "0")}`, confirmedMaxCost: plan.maxCost, by: BY })
  await runGeo()
  return (await db().query(`SELECT id, queries_reported FROM geo.requests WHERE run_id = $1`, [r.runId])).rows[0]
}

describe("recording them", () => {
  beforeEach(async () => {
    await reset({ provider: "openai", model: "gpt-4.1-mini", approvedProviders: ["openai"], monthlyCapUsd: 10, runCapUsd: 2.5, searchMode: "required" })
    setProviderForTests("openai", engine())
  })

  it("stored in order with provider, model, field and provenance 'observed'; append-only", async () => {
    queries = [
      { query: "ayurvedic hair wash powder", field: "web_search_call.action.queries" },
      { query: "pranajiva reviews", field: "web_search_call.action.queries" },
    ]
    const r = await one()
    expect(r.queries_reported).toBe(true)
    const { rows } = await db().query(`SELECT position, query, provider, model, source_field, provenance, parser_version FROM geo.search_queries WHERE request_id = $1 ORDER BY position`, [r.id])
    expect(rows).toEqual([
      { position: 1, query: "ayurvedic hair wash powder", provider: "openai", model: "gpt-4.1-mini-2025", source_field: "web_search_call.action.queries", provenance: "observed", parser_version: "queries-v1" },
      { position: 2, query: "pranajiva reviews", provider: "openai", model: "gpt-4.1-mini-2025", source_field: "web_search_call.action.queries", provenance: "observed", parser_version: "queries-v1" },
    ])
    await expect(db().query(`UPDATE geo.search_queries SET query = 'x'`)).rejects.toThrow()
    await expect(db().query(`DELETE FROM geo.search_queries`)).rejects.toThrow()
  })

  it("not reported is FALSE with no rows; reported none is TRUE with no rows; earlier answers stay NULL (N/A)", async () => {
    queries = undefined
    const a = await one()
    expect(a.queries_reported).toBe(false)
    queries = []
    const b = await one()
    expect(b.queries_reported).toBe(true)
    expect((await db().query(`SELECT COUNT(*)::int AS n FROM geo.search_queries`)).rows[0].n).toBe(0)
    const { rows } = await db().query(`SELECT column_default, is_nullable FROM information_schema.columns WHERE table_schema = 'geo' AND table_name = 'requests' AND column_name = 'queries_reported'`)
    expect(rows[0]).toEqual({ column_default: null, is_nullable: "YES" })
  })
})
