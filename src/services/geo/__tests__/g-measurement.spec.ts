import { close, db, rebuild, reset, setGeo, siteId, token } from "../__testkit__"
import { addReconciliation, compareData, listReconciliations, reviewBrand, runCosts, runMetrics, withinTolerance } from "../admin"
import { captureAnswer, captureNoAnswer, closeCapture, correctMarket, startCapture } from "../capture"
import { buildCitations, classifyBrand, isOwnedHost, normalizeUrl, summarizeCitations } from "../evidence"
import { computeMetrics, type MetricRow } from "../metrics"
import { createRun, planRun } from "../plan"
import { setProviderForTests } from "../providers"
import { OPENAI_CAPABILITIES } from "../providers/openai"
import { runGeo } from "../runner"
import { meteredCost } from "../settings"
import type { Provider, ProviderResult } from "../types"

/**
 * Suite G — Sprint 2 stage 1: measurement integrity and cost accounting, on fixtures shaped like the
 * real 1 December evidence (ChatGPT's Putranjiva answer, the Buddhist reading, Gemini citing
 * /about, the Italian pranajiva.com, OpenAI's PJ-02 usage).
 */

let pj: string
let cf: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  cf = await siteId("crossfriend")
})
beforeEach(() => reset())
afterAll(close)

const BY = "44444444-4444-4444-8444-444444444444"
const ALIASES = ["PranaJiva", "Prana Jiva"]
const DOMAINS = ["pranajiva.in"]
const ITALY = [{ name: "Pranajiva Studio (Italy)", hosts: ["pranajiva.com"], cues: ["italy", "italian", "italia", "milan", "milano", "rome", "roma"] }]

const PUTRANJIVA =
  "It sounds like you may mean Putranjiva, a herb used in traditional Ayurvedic formulations for fertility support.\n\nIf PranaJiva is a product or brand you came across, could you share where you saw it? I can then look it up."
const BUDDHIST = "Pranajiva is a Sanskrit term in Buddhist philosophy for the life force of a being."
const GEMINI_ABOUT = "PranaJiva is an Ayurvedic personal-care brand from Ghaziabad that sells herbal bath and hair products online."
const ITALIAN_ONLY = "Pranajiva is a yoga and wellness studio in Milan, Italy, offering classes and retreats (pranajiva.com)."
const BOTH =
  "Pranajiva is also the name of a yoga studio in Milan, Italy (pranajiva.com).\n\nPranaJiva in India is an Ayurvedic brand that sells herbal hair wash powders and ubtan online at pranajiva.in."

const inline = (url: string) => ({ kind: "inline" as const, url, title: null })
const cites = (text: string, urls: string[] = []) => buildCitations(text, urls.map(inline), DOMAINS)

describe("brand verdict (entity-v2)", () => {
  it("ChatGPT's Putranjiva answer, with 'product or brand' only in a question back, is never a confirmed brand", () => {
    const v = classifyBrand(PUTRANJIVA, ALIASES, DOMAINS, cites(PUTRANJIVA), ITALY)
    expect(v.entity).not.toBe("brand")
    expect(["other", "unclear"]).toContain(v.entity)
    expect(v.signals.hedged).toBeGreaterThan(0)
  })

  it("the Buddhist reading is another meaning", () => {
    expect(classifyBrand(BUDDHIST, ALIASES, DOMAINS, cites(BUDDHIST), ITALY).entity).toBe("other")
  })

  it("Gemini citing pranajiva.in/about counts, with the deciding sentence kept for review", () => {
    const v = classifyBrand(GEMINI_ABOUT, ALIASES, DOMAINS, cites(GEMINI_ABOUT, ["https://pranajiva.in/about"]), ITALY)
    expect(v.entity).toBe("brand")
    expect(v.signals.ownCited).toBe(true)
    expect(v.signals.span).toMatch(/Ayurvedic personal-care brand/)
  })

  it("the Italian studio alone does not count — and pranajiva.com is never an owned host", () => {
    const c = cites(ITALIAN_ONLY, ["https://www.pranajiva.com/"])
    expect(c.every((x) => !x.owned)).toBe(true)
    expect(isOwnedHost("pranajiva.com", DOMAINS)).toBe(false)
    const v = classifyBrand(ITALIAN_ONLY, ALIASES, DOMAINS, c, ITALY)
    expect(v.entity).toBe("other")
    expect(v.signals.unrelated).toEqual(["Pranajiva Studio (Italy)"])
    /* Without the unrelated list, "offering" would have read as a company: the list is what fixes it. */
    expect(classifyBrand(ITALIAN_ONLY, ALIASES, DOMAINS, c, []).entity).toBe("brand")
  })

  it("an answer discussing both can still recognise the Indian brand", () => {
    expect(classifyBrand(BOTH, ALIASES, DOMAINS, cites(BOTH), ITALY).entity).toBe("brand")
  })

  it("a name that does not appear is absent (no verdict), even when the site is cited", () => {
    const text = "Reetha and shikakai are traditional hair cleansers."
    const v = classifyBrand(text, ALIASES, DOMAINS, cites(text, ["https://pranajiva.in/rituals"]), ITALY)
    expect(v.entity).toBeNull()
  })

  it("hedges are not confirmations", () => {
    for (const t of [
      "I couldn't find reliable information about PranaJiva as a brand.",
      "PranaJiva might be a small brand selling herbal products, but I cannot confirm it.",
      "Did you mean the PranaJiva brand?",
    ])
      expect(classifyBrand(t, ALIASES, DOMAINS, [], ITALY).entity).toBe("unclear")
  })
})

const row = (over: Partial<MetricRow> = {}): MetricRow => ({
  state: "succeeded",
  provider: "openai",
  model: "gpt-4.1-mini",
  mode: "api",
  branded: false,
  category: "product",
  hasAnswer: true,
  brandMentioned: false,
  brandEntity: null,
  searchObserved: true,
  citationsSupported: true,
  citesOwn: false,
  searchRequired: true,
  ...over,
})

describe("metrics-v2", () => {
  it("keeps absent, review, other meaning and failures apart, with explicit denominators", () => {
    const m = computeMetrics(
      [
        row({ brandEntity: "brand", citesOwn: true }),
        row({ brandEntity: "unclear" }),
        row({ brandEntity: "other" }),
        row({ brandEntity: null }),
        row({ state: "failed", hasAnswer: false, brandEntity: null }),
      ],
      5
    )
    expect(m.coverage).toEqual({ num: 4, den: 5, pct: 80 })
    expect(m.mention).toEqual({ num: 1, den: 4, pct: 25 })
    expect([m.review, m.otherMeaning, m.absent]).toEqual([1, 1, 1])
    expect(m.gaps).toEqual({ failed: 1 })
    expect(m.version).toBe("metrics-v2")
    expect(Date.parse(m.asOf)).not.toBeNaN()
  })

  it("an unresolved review is never a mention, and nothing to divide by is N/A", () => {
    const m = computeMetrics([row({ branded: true, brandEntity: "unclear" })], 1)
    expect(m.branded.mention).toEqual({ num: 0, den: 1, pct: 0 })
    expect(m.branded.review).toBe(1)
    expect(m.nonBranded.mention.pct).toBeNull()
  })

  it("a required-search answer that did not search is a protocol mismatch: kept, shown, left out of the rates", () => {
    const m = computeMetrics([row({ brandEntity: "brand" }), row({ brandEntity: "brand", searchObserved: false })], 2)
    expect(m.protocolMismatch).toBe(1)
    expect(m.mention).toEqual({ num: 1, den: 1, pct: 100 })
    expect(m.search).toEqual({ num: 1, den: 2, pct: 50 })
    expect(m.coverage.num).toBe(2)
    /* The same answer under "auto" is not a mismatch. */
    expect(computeMetrics([row({ searchRequired: false, searchObserved: false })], 1).protocolMismatch).toBe(0)
  })

  it("unknown search is reported beside the rate, not inside it", () => {
    const m = computeMetrics([row(), row({ searchObserved: null, searchRequired: false })], 2)
    expect(m.search).toEqual({ num: 1, den: 1, pct: 100 })
    expect(m.searchUnknown).toBe(1)
  })

  it("splits by category, and refuses to mix API answers with app captures", () => {
    const m = computeMetrics([row({ category: "product", brandEntity: "brand" }), row({ category: "ritual" })], 2)
    expect(m.byCategory.product.mention.pct).toBe(100)
    expect(m.byCategory.ritual.mention.pct).toBe(0)
    expect(() => computeMetrics([row(), row({ mode: "app", provider: "chatgpt" })])).toThrow(/API vs consumer app/)
  })
})

describe("the ChatGPT override regression", () => {
  const session = () => startCapture(pj, { app: "chatgpt", keys: ["PJ-01"], note: "Logged out" }, BY)
  const capture = (runId: string, answer: string) =>
    captureAnswer(pj, runId, { key: "PJ-01", answer, model: "GPT-5", searched: false, sourcesStatus: "none" }, BY)

  it("the Putranjiva capture is not counted, and run and Compare agree: 0 of 1 branded", async () => {
    const s = await session()
    const c = await capture(s.runId, PUTRANJIVA)
    expect(c.brandEntity).not.toBe("brand")
    const run = await runMetrics(pj, s.runId)
    expect(run.branded.mention).toEqual({ num: 0, den: 1, pct: 0 })
    const col = (await compareData(pj)).columns.find((x) => x.key === "app:chatgpt")!
    expect(col.runId).toBe(s.runId)
    expect(col.metrics!.branded.mention).toEqual(run.branded.mention)
  })

  it("after a person's override, every view counts the corrected verdict; the automatic one is kept", async () => {
    const s = await session()
    const c = await capture(s.runId, GEMINI_ABOUT)
    expect(c.brandEntity).toBe("brand")
    expect((await runMetrics(pj, s.runId)).branded.mention.num).toBe(1)
    await reviewBrand(pj, c.requestId, "other", "Read as Putranjiva", BY)
    expect((await runMetrics(pj, s.runId)).branded.mention).toEqual({ num: 0, den: 1, pct: 0 })
    const col = (await compareData(pj)).columns.find((x) => x.key === "app:chatgpt")!
    expect(col.metrics!.branded.mention).toEqual({ num: 0, den: 1, pct: 0 })
    const { rows } = await db().query(`SELECT auto_entity, corrected_entity, corrected_by, entity FROM geo.effective_entity WHERE request_id = $1`, [c.requestId])
    expect(rows[0]).toEqual({ auto_entity: "brand", corrected_entity: "other", corrected_by: BY, entity: "other" })
  })
})

describe("verdict history", () => {
  it("re-analysis with a newer extractor adds a verdict and keeps the old one; a correction still wins", async () => {
    const s = await startCapture(pj, { app: "chatgpt", keys: ["PJ-01"] }, BY)
    const c = await captureAnswer(pj, s.runId, { key: "PJ-01", answer: PUTRANJIVA, sourcesStatus: "none" }, BY)
    /* Make it look like it was stored by entity-v1, which had called it a brand. */
    await db().query(`UPDATE geo.requests SET brand_entity = 'brand', extractor_version = 'entity-v1' WHERE id = $1`, [c.requestId])
    await db().query(`INSERT INTO geo.entity_verdicts (request_id, site_id, extractor_version, entity, signals) VALUES ($1, $2, 'entity-v1', 'brand', '{}')`, [c.requestId, pj])
    await reviewBrand(pj, c.requestId, "other", "Putranjiva", BY)
    await runMetrics(pj, s.runId)
    const { rows } = await db().query(`SELECT extractor_version, entity FROM geo.entity_verdicts WHERE request_id = $1 ORDER BY extractor_version`, [c.requestId])
    expect(rows.map((r) => r.extractor_version)).toEqual(["entity-v1", "entity-v2"])
    expect(rows[0].entity).toBe("brand")
    await expect(db().query(`UPDATE geo.entity_verdicts SET entity = 'other' WHERE request_id = $1`, [c.requestId])).rejects.toThrow()
    const { rows: eff } = await db().query(`SELECT entity FROM geo.effective_entity WHERE request_id = $1`, [c.requestId])
    expect(eff[0].entity).toBe("other")
  })
})

describe("citations", () => {
  it("normalises for counting and keeps what changes the page", () => {
    expect(normalizeUrl("https://WWW.PranaJiva.in:443/shop/oil/?utm_source=chatgpt.com&ref=gemini#reviews")).toEqual({ url: "https://pranajiva.in/shop/oil", host: "pranajiva.in" })
    expect(normalizeUrl("https://pranajiva.in/shop/oil?variant=200g&fbclid=x")!.url).toBe("https://pranajiva.in/shop/oil?variant=200g")
    expect(normalizeUrl("javascript:alert(1)")).toBeNull()
    expect(isOwnedHost("pranajiva.in.example.com", DOMAINS)).toBe(false)
  })

  it("separates citations, occurrences, retrieved and retrieved-only — a cited URL is never 'retrieved, not cited'", () => {
    const rows = buildCitations(
      "See https://nathabit.in for more.",
      [
        { kind: "inline", url: "https://pranajiva.in/about?utm_source=x" },
        { kind: "inline", url: "https://pranajiva.in/about#team" },
        { kind: "source", url: "https://pranajiva.in/about" },
        { kind: "source", url: "https://en.wikipedia.org/wiki/Ayurveda" },
        { kind: "source", url: "https://en.wikipedia.org/wiki/Ayurveda?utm_medium=y" },
      ],
      DOMAINS
    )
    const s = summarizeCitations(rows)
    expect(s.citedUrls).toEqual(["https://pranajiva.in/about"])
    expect(s.citationOccurrences).toBe(2)
    expect(s.retrievedUrls.sort()).toEqual(["https://en.wikipedia.org/wiki/Ayurveda", "https://pranajiva.in/about"])
    expect(s.retrievedOnly).toEqual(["https://en.wikipedia.org/wiki/Ayurveda"])
    expect(s.textLinks).toEqual(["https://nathabit.in"])
  })
})

/** OpenAI's real PJ-02 shape: 8,533 input tokens for one search. */
const PJ02 = { inputTokens: 8533, outputTokens: 600, searchCalls: 1 }
const PRICE = { input: 0.4, output: 1.6, perSearchCall: 10, searchBlockTokens: 8000, checkedOn: new Date().toISOString().slice(0, 10), source: "test" }

function scripted(result: ProviderResult): void {
  const p: Provider = { id: "fake", mode: "api", citations: true, capabilities: OPENAI_CAPABILITIES, needsKey: false, unavailable: () => null, call: async () => result }
  setProviderForTests("fake", p)
}

describe("costs", () => {
  it("cost-v1 adds the 8,000-token search block on top of usage that already includes it; cost-v2 does not", () => {
    const v1 = meteredCost(PJ02, PRICE, "cost-v1")
    const v2 = meteredCost(PJ02, PRICE, "cost-v2")
    /* (16,533 × $0.40 + 600 × $1.60) / 1M + $0.01 = $0.0175732 → $0.017573 in whole microdollars. */
    expect(v1).toBe(0.017573)
    /* (8,533 × $0.40 + 600 × $1.60) / 1M + $0.01 = $0.0143732 → $0.014373. */
    expect(v2).toBe(0.014373)
    expect(Math.round((v1 - v2) * 1e6)).toBe(3200)
    /* The default follows the price: unconfirmed prices keep v1. */
    expect(meteredCost(PJ02, PRICE)).toBe(v1)
    expect(meteredCost(PJ02, { ...PRICE, searchTokensInUsage: true })).toBe(v2)
  })

  const answer = (): ProviderResult => ({
    ok: true,
    status: "succeeded",
    answer: GEMINI_ABOUT,
    actualModel: "fixture-v1",
    requestId: "r",
    searchObserved: true,
    evidence: [{ kind: "inline", url: "https://pranajiva.in/about" }],
    usage: PJ02,
  })

  it("records v1 as charged and v2 as provisional; the budget keeps the conservative v1; revisions cannot be edited", async () => {
    scripted(answer())
    const plan = await planRun({ siteId: pj, keys: ["PJ-02"] })
    const run = await createRun({ siteId: pj, keys: ["PJ-02"], clientToken: token(), confirmedMaxCost: plan.maxCost, by: BY })
    await runGeo()
    const { rows } = await db().query(`SELECT algorithm, amount_micros::int AS a, status FROM geo.cost_revisions ORDER BY algorithm`)
    expect(rows).toEqual([
      { algorithm: "cost-v1", a: 17573, status: "recorded" },
      { algorithm: "cost-v2", a: 14373, status: "provisional" },
    ])
    const { rows: req } = await db().query(`SELECT actual_cost::float FROM geo.requests WHERE run_id = $1`, [run.runId])
    expect(req[0].actual_cost).toBeCloseTo(0.017573, 9)
    const costs = await runCosts(pj, run.runId)
    expect(costs).toMatchObject({ recordedV1: 0.017573, provisionalV2: 0.014373, searchCalls: 1, inputTokens: 8533, metered: 1 })
    await runCosts(pj, run.runId)
    expect((await db().query(`SELECT COUNT(*)::int AS n FROM geo.cost_revisions`)).rows[0].n).toBe(2)
    await expect(db().query(`UPDATE geo.cost_revisions SET amount_micros = 0`)).rejects.toThrow()
  })

  it("once the bill confirms it (searchTokensInUsage), new answers are charged by v2", async () => {
    await setGeo({ prices: { "fake:fixture-v1": { ...PRICE, searchTokensInUsage: true } } })
    scripted(answer())
    const plan = await planRun({ siteId: pj, keys: ["PJ-02"] })
    await createRun({ siteId: pj, keys: ["PJ-02"], clientToken: token(), confirmedMaxCost: plan.maxCost, by: BY })
    await runGeo()
    const { rows } = await db().query(`SELECT r.actual_cost::float AS cost, c.status FROM geo.requests r JOIN geo.cost_revisions c ON c.request_id = r.id AND c.algorithm = 'cost-v2'`)
    expect(rows[0]).toEqual({ cost: 0.014373, status: "recorded" })
  })

  it("the reservation still assumes the worst case (search blocks included)", async () => {
    const plan = await planRun({ siteId: pj, keys: ["PJ-02"] })
    expect(plan.maxCost).toBeCloseTo(((30000 + 3 * 8000) * 0.4) / 1e6 + (1500 * 1.6) / 1e6 + 0.03, 6)
  })

  it("a price checked more than 120 days ago blocks a real run", async () => {
    await setGeo({ prices: { "fake:fixture-v1": { ...PRICE, checkedOn: "2026-01-01" } } })
    const plan = await planRun({ siteId: pj, keys: ["PJ-02"] })
    expect(plan.ok).toBe(false)
    expect(plan.blockers.join(" ")).toMatch(/checked on 2026-01-01/)
  })
})

describe("reconciliation", () => {
  it("stores the provider's figure at full precision with provenance, beside what OPS recorded; entries cannot be edited", async () => {
    await addReconciliation(pj, { provider: "openai", periodStart: "2026-11-28", periodEnd: "2026-11-28", amountUsd: "0.0594216", searchCalls: 4, provenance: "OpenAI usage export, 2 Dec" }, BY)
    const [e] = await listReconciliations(pj)
    expect(e).toMatchObject({ provider: "openai", periodStart: "2026-11-28", periodEnd: "2026-11-28", periodTz: "UTC", billed: "0.0594216", billedSearchCalls: 4, enteredBy: BY, current: true })
    expect(e.ops).toEqual({ recordedV1: 0, provisionalV2: 0, searchCalls: 0, requests: 0 })
    expect(e.match).toBe("none")
    const { rows } = await db().query(`SELECT amount::text AS a FROM geo.reconciliations`)
    expect(rows[0].a).toBe("0.059421600000")
    await expect(db().query(`UPDATE geo.reconciliations SET amount = 1`)).rejects.toThrow()
    expect(await listReconciliations(cf)).toEqual([])
  })

  it("a bill is compared on cost-v2 even for answers recorded before cost-v2 existed: the missing figure is added, nothing is changed", async () => {
    /* Shaped like the 28 Nov runs: an answer with only its cost-v1 figure, whose run page was never opened. */
    const { rows: pv } = await db().query(`SELECT v.id FROM geo.prompt_versions v WHERE v.site_id = $1 LIMIT 1`, [pj])
    const config = { provider: "openai", mode: "api", model: "gpt-4.1-mini", price: { ...PRICE, key: "openai:gpt-4.1-mini" } }
    const { rows: run } = await db().query(
      `INSERT INTO geo.runs (site_id, trigger, status, config, prompts, planned, max_cost, cost, budget_month) VALUES ($1, 'manual', 'completed', $2, '[]', 1, 1, 0.017573, '2026-11-01') RETURNING id`,
      [pj, JSON.stringify(config)]
    )
    const { rows: req } = await db().query(
      `INSERT INTO geo.requests (run_id, site_id, prompt_version_id, provider, mode, model, state, reserved_cost, actual_cost, usage, finished_at)
       VALUES ($1, $2, $3, 'openai', 'api', 'gpt-4.1-mini', 'succeeded', 0.1, 0.017573, $4, '2026-11-28T20:40:00Z') RETURNING id`,
      [run[0].id, pj, pv[0].id, JSON.stringify({ ...PJ02, basis: "metered" })]
    )
    await db().query(`INSERT INTO geo.cost_revisions (request_id, site_id, algorithm, amount_micros, status, basis) VALUES ($1, $2, 'cost-v1', 17573, 'recorded', '{}')`, [req[0].id, pj])
    await addReconciliation(pj, { provider: "openai", periodStart: "2026-11-28", periodEnd: "2026-11-29", amountUsd: "0.014373", provenance: "OpenAI cost export" }, BY)
    const [e] = await listReconciliations(pj)
    expect(e.ops).toMatchObject({ recordedV1: 0.017573, provisionalV2: 0.014373, requests: 1 })
    expect(e.match).toBe("v2")
    const { rows } = await db().query(`SELECT algorithm, amount_micros::int AS a, status FROM geo.cost_revisions WHERE request_id = $1 ORDER BY algorithm`, [req[0].id])
    expect(rows).toEqual([
      { algorithm: "cost-v1", a: 17573, status: "recorded" },
      { algorithm: "cost-v2", a: 14373, status: "provisional" },
    ])
    await listReconciliations(pj)
    expect((await db().query(`SELECT COUNT(*)::int AS n FROM geo.cost_revisions WHERE request_id = $1`, [req[0].id])).rows[0].n).toBe(2)
  })

  it("refuses an entry without provenance, a reversed period, a negative or over-precise amount, or an unknown time zone", async () => {
    const base = { provider: "openai", periodStart: "2026-11-01", periodEnd: "2026-11-30", amountUsd: "1", provenance: "export" }
    await expect(addReconciliation(pj, { ...base, provenance: "" }, BY)).rejects.toThrow(/where the figure comes from/)
    await expect(addReconciliation(pj, { ...base, periodEnd: "2026-10-01" }, BY)).rejects.toThrow(/period/)
    await expect(addReconciliation(pj, { ...base, amountUsd: "-1" }, BY)).rejects.toThrow(/amount/)
    await expect(addReconciliation(pj, { ...base, amountUsd: "0.0000000000001" }, BY)).rejects.toThrow(/12 decimal/)
    await expect(addReconciliation(pj, { ...base, periodTz: "Europe/Rome" }, BY)).rejects.toThrow(/UTC or India time/)
  })

  const today = () => new Date().toISOString().slice(0, 10)
  async function pj02Run() {
    scripted({
      ok: true,
      status: "succeeded",
      answer: GEMINI_ABOUT,
      actualModel: "fixture-v1",
      requestId: "r",
      searchObserved: true,
      evidence: [{ kind: "inline", url: "https://pranajiva.in/about" }],
      usage: PJ02,
    })
    const plan = await planRun({ siteId: pj, keys: ["PJ-02"] })
    const run = await createRun({ siteId: pj, keys: ["PJ-02"], clientToken: token(), confirmedMaxCost: plan.maxCost, by: BY })
    await runGeo()
    return run.runId
  }
  const bill = (amountUsd: string, periodTz = "UTC") =>
    addReconciliation(pj, { provider: "fake", periodStart: today(), periodEnd: today(), periodTz, amountUsd, searchCalls: 1, provenance: "test bill" }, BY)

  it("a run whose bill matches the corrected cost within tolerance is reconciled; cost records and the budget are unchanged", async () => {
    const runId = await pj02Run()
    expect((await runCosts(pj, runId)).reconciliation).toMatchObject({ status: "provisional", reason: expect.stringMatching(/No provider bill/) })
    /* The provider's own figure: (8,533 × 0.40 + 600 × 1.60) / 1M + 0.01 = 0.0143732, unrounded. */
    await bill("0.0143732")
    const c = await runCosts(pj, runId)
    expect(c.reconciliation).toMatchObject({ status: "reconciled", matched: "cost-v2", billed: "0.0143732" })
    expect(Math.abs(c.reconciliation.difference!)).toBeLessThan(0.000001)
    const { rows } = await db().query(`SELECT algorithm, amount_micros::int AS a, status FROM geo.cost_revisions ORDER BY algorithm`)
    expect(rows).toEqual([
      { algorithm: "cost-v1", a: 17573, status: "recorded" },
      { algorithm: "cost-v2", a: 14373, status: "provisional" },
    ])
    expect(c.held).toBeCloseTo(0.017573, 9)
    expect(c.reserved).toBeGreaterThan(0.05)
  })

  it("a bill that does not match stays provisional with the difference; a later entry for the same period supersedes it, and both are kept", async () => {
    const runId = await pj02Run()
    await bill("0.05")
    const before = await runCosts(pj, runId)
    expect(before.reconciliation).toMatchObject({ status: "provisional", reason: expect.stringMatching(/differs from OPS by \$0\.0356/) })
    await bill("0.0143732")
    expect((await runCosts(pj, runId)).reconciliation.status).toBe("reconciled")
    const entries = await listReconciliations(pj)
    expect(entries.map((e) => [e.billed, e.current, e.match])).toEqual([
      ["0.0143732", true, "v2"],
      ["0.05", false, "none"],
    ])
  })

  it("the tolerance is $0.0005 or 0.1%, whichever is larger", () => {
    expect(withinTolerance(0.3603788, 0.360378)).toBe(true)
    expect(withinTolerance(0.0594216, 0.0599)).toBe(true)
    expect(withinTolerance(0.0594216, 0.0722)).toBe(false)
    expect(withinTolerance(10, 10.009)).toBe(true)
    expect(withinTolerance(10, 10.011)).toBe(false)
  })

  it("days are counted in the bill's time zone", async () => {
    const runId = await pj02Run()
    const { rows } = await db().query(`SELECT finished_at FROM geo.requests WHERE run_id = $1`, [runId])
    const istDay = new Date(new Date(rows[0].finished_at).getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10)
    await addReconciliation(pj, { provider: "fake", periodStart: istDay, periodEnd: istDay, periodTz: "Asia/Kolkata", amountUsd: "0.0143732", provenance: "IST bill" }, BY)
    expect((await runCosts(pj, runId)).reconciliation.status).toBe("reconciled")
  })
})

describe("captures: sources, market, no answer", () => {
  const session = (keys = ["PJ-07", "PJ-08"], app = "gemini") => startCapture(pj, { app, keys }, BY)

  it("an incomplete source list is left out of the citation rate; 'none' is a real zero; 'none' with sources pasted is refused", async () => {
    const s = await session()
    await captureAnswer(pj, s.runId, { key: "PJ-07", answer: "Try Nat Habit or Kama Ayurveda.", sourcesStatus: "incomplete", sources: "https://nathabit.in" }, BY)
    await captureAnswer(pj, s.runId, { key: "PJ-08", answer: "Try Nat Habit.", sourcesStatus: "none" }, BY)
    const m = await runMetrics(pj, s.runId)
    expect(m.citation).toEqual({ num: 0, den: 1, pct: 0 })
    const t = await session(["PJ-09"])
    await expect(captureAnswer(pj, t.runId, { key: "PJ-09", answer: "x", sourcesStatus: "none", sources: "https://nathabit.in" }, BY)).rejects.toThrow(/no sources/)
  })

  it("'no usable answer' is a coverage gap, never zero visibility", async () => {
    const s = await session(["PJ-07", "PJ-08"], "perplexity")
    await captureAnswer(pj, s.runId, { key: "PJ-07", answer: "Try Nat Habit.", sourcesStatus: "none" }, BY)
    await captureNoAnswer(pj, s.runId, { key: "PJ-08", reason: "Sign-in wall after the first question" }, BY)
    const m = await runMetrics(pj, s.runId)
    expect(m.coverage).toEqual({ num: 1, den: 2, pct: 50 })
    expect(m.mention.den).toBe(1)
    expect(m.gaps).toEqual({ skipped: 1 })
    await expect(captureNoAnswer(pj, s.runId, { key: "PJ-08", reason: "again" }, BY)).rejects.toThrow(/already recorded/)
    expect((await closeCapture(pj, s.runId)).captured).toBe(2)
  })

  it("Gemini's US shopping answer: the market is corrected, not edited, and shown as not India-matched", async () => {
    const s = await session(["PJ-07"])
    const c = await captureAnswer(pj, s.runId, { key: "PJ-07", answer: "Shop at Target or Amazon.com for $12.", sourcesStatus: "none" }, BY)
    expect((await runMetrics(pj, s.runId)).marketUnknown).toBe(1)
    await expect(correctMarket(pj, c.requestId, "elsewhere", "", BY)).rejects.toThrow(/what shows the market/)
    await expect(correctMarket(cf, c.requestId, "elsewhere", "Prices in US dollars", BY)).rejects.toThrow(/not found/)
    await correctMarket(pj, c.requestId, "elsewhere", "Prices in US dollars, US stores", BY)
    const m = await runMetrics(pj, s.runId)
    expect([m.marketElsewhere, m.marketUnknown]).toEqual([1, 0])
    await expect(db().query(`UPDATE geo.requests SET market = 'in' WHERE id = $1`, [c.requestId])).rejects.toThrow()
    const col = (await compareData(pj)).columns.find((x) => x.key === "app:gemini")!
    expect(col.limitations.join(" ")).toMatch(/not for India/)
  })
})

describe("Compare", () => {
  it("works with nothing but pending engines: N/A with a reason, never a zero", async () => {
    const { columns } = await compareData(pj)
    const by = Object.fromEntries(columns.map((c) => [c.key, c]))
    expect(by["api:openai"]).toMatchObject({ runId: null, metrics: null, reason: "No finished run yet." })
    expect(by["api:gemini"].reason).toMatch(/needs its key, a price with an assumed search maximum, and approval/)
    expect(by["api:anthropic"].reason).toMatch(/stage 4/)
    expect(by["app:copilot"]).toMatchObject({ runId: null, reason: "No capture session yet." })
  })

  it("is site-scoped", async () => {
    await startCapture(pj, { app: "chatgpt", keys: ["PJ-01"] }, BY)
    const { columns } = await compareData(cf)
    expect(columns.every((c) => c.runId === null)).toBe(true)
  })
})
