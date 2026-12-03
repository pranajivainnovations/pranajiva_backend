import { close, db, makeDue, rebuild, reset, setGeo, siteId } from "../__testkit__"
import { analyse } from "../intel/service"
import { createRun, planRun } from "../plan"
import { setProviderForTests } from "../providers"
import { OPENAI_CAPABILITIES } from "../providers/openai"
import { runGeo } from "../runner"
import { getTrendSnapshot, listTrendSnapshots, snapshotTrends, trendsView } from "../trends"
import type { Provider, ProviderResult } from "../types"
import { closeSet, createValidationSet, labelItem, validationReport } from "../validation"

/**
 * Suite M — Sprint 3B: trends over designated observations, retry slots, cohort breaks, frozen
 * reports and the independent accuracy check. Fake engine; nothing is sent anywhere.
 */

let pj: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
})
afterAll(close)

const BY = "88888888-8888-4888-8888-888888888888"
const TODAY = new Date().toISOString().slice(0, 10)
const NANO = { input: 0.1, output: 0.4, perSearchCall: 10, searchBlockTokens: 8000, checkedOn: TODAY, source: "test" }

let failing = new Set<string>()
let questionText: Record<string, string> = {}
const LIST = "Try these:\n\n1. **Kama Ayurveda** – herbal hair powders.\n2. **Soulflower** – handmade soaps.\n\nPranaJiva is not widely listed."
function engine(): Provider {
  return {
    id: "openai",
    mode: "api",
    citations: true,
    capabilities: OPENAI_CAPABILITIES,
    needsKey: false,
    unavailable: () => null,
    call: async (input): Promise<ProviderResult> => {
      const key = Object.keys(questionText).find((k) => input.prompt.includes(questionText[k]))
      if (key && failing.has(key)) return { ok: false, retry: "never", code: "server_error", message: "Upstream refused" }
      return {
        ok: true,
        status: "succeeded",
        answer: key === "PJ-02" ? "PranaJiva is an Indian Ayurvedic brand from Ghaziabad (pranajiva.in)." : LIST,
        actualModel: "fixture",
        requestId: null,
        searchObserved: true,
        evidence: key === "PJ-02" ? [{ kind: "inline", url: "https://pranajiva.in/about" }] : [{ kind: "inline", url: "https://www.kamaayurveda.com/x" }],
        usage: { inputTokens: 900, outputTokens: 200, searchCalls: 1 },
      }
    },
  }
}

beforeEach(async () => {
  await reset({ provider: "openai", model: "gpt-4.1-mini", approvedProviders: ["openai"], monthlyCapUsd: 10, runCapUsd: 2.5, searchMode: "required", prices: { "openai:gpt-4.1-nano": NANO } })
  failing = new Set()
  setProviderForTests("openai", engine())
  const { rows } = await db().query(`SELECT p.key, v.text FROM geo.prompts p JOIN geo.prompt_versions v ON v.prompt_id = p.id WHERE p.site_id = $1`, [pj])
  questionText = Object.fromEntries(rows.map((r) => [r.key, r.text]))
})

const KEYS = ["PJ-02", "PJ-07", "PJ-09"]
let tok = 0
const t = () => `00000000-0000-4000-8000-${String(++tok).padStart(12, "0")}`
async function run(opts: { keys?: string[]; model?: string; purpose?: "weekly" | "exploration"; window?: string } = {}) {
  const input = { siteId: pj, keys: opts.keys ?? KEYS, model: opts.model ?? null, provider: opts.model ? "openai" : null, purpose: opts.purpose ?? "exploration", observationWindow: opts.window ?? null }
  const plan = await planRun(input)
  if (!plan.ok) throw new Error(plan.blockers.join(" "))
  const r = await createRun({ ...input, clientToken: t(), confirmedMaxCost: plan.maxCost, by: BY })
  await runGeo()
  return r.runId
}
const designate = (id: string, purpose: string, window: string) => db().query(`UPDATE geo.runs SET purpose = $2, observation_window = $3 WHERE id = $1`, [id, purpose, window])

describe("trends", () => {
  it("only designated observations; a retry answers its original slot once; a failure is a gap, never 'not mentioned'", async () => {
    failing.add("PJ-07")
    const base = await run()
    await designate(base, "baseline", "2026-12-01")
    let v = await trendsView(pj)
    let o = v.engines[0].observations[0]
    expect(o.metrics.coverage).toEqual({ num: 2, den: 3, pct: 66.7 })
    expect(o.metrics.gaps).toEqual({ failed: 1 })
    expect(o.metrics.nonBranded.mention).toEqual({ num: 0, den: 1, pct: 0 })
    failing.clear()
    const plan = await planRun({ siteId: pj, retryOf: base })
    await createRun({ siteId: pj, retryOf: base, clientToken: t(), confirmedMaxCost: plan.maxCost, by: BY })
    await makeDue()
    await runGeo()
    v = await trendsView(pj)
    expect(v.engines).toHaveLength(1)
    o = v.engines[0].observations[0]
    expect(v.engines[0].observations).toHaveLength(1)
    expect(o.metrics.coverage).toEqual({ num: 3, den: 3, pct: 100 })
    expect(o.fromRetry).toBe(1)
    expect(o.retryRunIds).toHaveLength(1)
    expect(o.metrics.branded.mention).toEqual({ num: 1, den: 1, pct: 100 })
    expect(o.metrics.branded.citation).toEqual({ num: 1, den: 1, pct: 100 })
    expect(o.metrics.nonBranded.mention).toEqual({ num: 0, den: 2, pct: 0 })
    expect(v.excluded.other).toEqual([{ purpose: "retry", n: 1 }])
  })

  it("nothing to divide by is N/A, not 0%; explorations and smoke tests are not in the trend", async () => {
    const id = await run({ keys: ["PJ-02"] })
    await designate(id, "baseline", "2026-12-01")
    await run({ keys: ["PJ-07"] })
    const v = await trendsView(pj)
    const o = v.engines[0].observations[0]
    expect(o.metrics.nonBranded.mention).toEqual({ num: 0, den: 0, pct: null })
    expect(v.engines[0].observations).toHaveLength(1)
    expect(v.excluded.other).toEqual([{ purpose: "exploration", n: 1 }])
  })

  it("a change of model is a labelled cohort break; the overview's latest valid observation skips a run that failed entirely", async () => {
    const a = await run()
    await designate(a, "baseline", "2026-12-01")
    const b = await run({ model: "gpt-4.1-nano" })
    await designate(b, "weekly", "2026-12-07")
    failing = new Set(KEYS)
    const c = await run()
    await designate(c, "weekly", "2026-12-14")
    const v = await trendsView(pj)
    const obs = v.engines[0].observations
    expect(obs.map((o) => o.window)).toEqual(["2026-12-01", "2026-12-07", "2026-12-14"])
    expect(obs[0].cohortBreak).toEqual([])
    expect(obs[1].cohortBreak).toEqual(["model: gpt-4.1-mini → gpt-4.1-nano"])
    expect(obs[2].cohortBreak).toEqual(["model: gpt-4.1-nano → gpt-4.1-mini"])
    expect(obs[2].status).toBe("failed")
    expect(v.engines[0].latestValid).toBe(b)
  })

  it("intel figures carry the analysis versions; competitive share is N/A until a competitor is approved", async () => {
    const id = await run()
    await designate(id, "baseline", "2026-12-01")
    await analyse(pj, null, BY)
    const o = (await trendsView(pj)).engines[0].observations[0]
    expect(o.intel).toMatchObject({ extractor: "rules-v2", analysed: 3, share: { approved: 0, pct: null } })
    expect(o.intel!.recommendation.nonBranded.den).toBe(2)
  })

  it("a frozen report keeps every version it used; a recalculation is a new, explained revision; nothing is overwritten", async () => {
    const id = await run({ keys: ["PJ-02"] })
    await designate(id, "baseline", "2026-12-01")
    const r1 = await snapshotTrends(pj, null, BY)
    expect(r1).toMatchObject({ revision: 1, versions: { trends: "trends-v1", metrics: "metrics-v2", extractor: "rules-v2", generator: "opps-v3" } })
    await expect(snapshotTrends(pj, "", BY)).rejects.toThrow(/Say why/)
    const r2 = await snapshotTrends(pj, "Recalculated after a brand correction", BY)
    expect(r2.revision).toBe(2)
    expect((await listTrendSnapshots(pj)).map((s) => [s.revision, s.reason])).toEqual([
      [2, "Recalculated after a brand correction"],
      [1, null],
    ])
    expect((await getTrendSnapshot(pj, r1.id)).intact).toBe(true)
    await expect(db().query(`UPDATE geo.report_snapshots SET body = '{}'`)).rejects.toThrow()
  })
})

describe("independent accuracy check", () => {
  it("refuses the baselines the rules were tuned on", async () => {
    const id = await run()
    await designate(id, "baseline", "2026-12-01")
    await expect(createValidationSet(pj, { runIds: [id] }, BY)).rejects.toThrow(/fresh weekly answers/)
  })

  it("a frozen sample, append-only labels, precision / recall / page accuracy with counts; a closed check cannot change", async () => {
    await db().query(`INSERT INTO seo.pages (site_id, url, status, in_sitemap, title) VALUES ($1, 'https://pranajiva.in/shop/herbal-hair-cleanse-powder', 200, TRUE, 'PranaJiva Herbal Hair Cleanse Powder')`, [pj])
    const id = await run({ purpose: "exploration" })
    await designate(id, "weekly", "2026-12-07")
    await expect(createValidationSet(pj, { runIds: [id] }, BY)).rejects.toThrow(/Analyse/)
    await analyse(pj, [id], BY)
    const set = await createValidationSet(pj, { runIds: [id] }, BY)
    let rep = await validationReport(pj, set.id)
    const mentions = rep.items.filter((i) => i.kind === "mention")
    const pages = rep.items.filter((i) => i.kind === "page")
    expect(mentions.map((m) => m.name).sort()).toEqual(["Kama Ayurveda", "Kama Ayurveda", "Soulflower", "Soulflower"])
    expect(pages.map((p) => [p.promptKey, p.target])).toEqual([
      ["PJ-07", "https://pranajiva.in/shop/herbal-hair-cleanse-powder"],
      ["PJ-09", null],
    ])
    const soul = mentions.filter((m) => m.name === "Soulflower")
    await labelItem(pj, set.id, { itemKey: soul[0].key, verdict: "not_entity" }, BY)
    await labelItem(pj, set.id, { itemKey: soul[0].key, verdict: "correct", note: "Checked: a real soap brand" }, BY)
    await labelItem(pj, set.id, { itemKey: soul[1].key, verdict: "correct" }, BY)
    for (const m of mentions.filter((x) => x.name === "Kama Ayurveda")) await labelItem(pj, set.id, { itemKey: m.key, verdict: "correct" }, BY)
    await expect(labelItem(pj, set.id, { itemKey: pages[0].key, verdict: "wrong_page" }, BY)).rejects.toThrow(/page that should/)
    await labelItem(pj, set.id, { itemKey: pages[0].key, verdict: "correct" }, BY)
    const answer = rep.items.find((i) => i.kind === "answer" && i.promptKey === "PJ-09")!
    await labelItem(pj, set.id, { itemKey: answer.key, verdict: "missed", correctValue: "Biotique", note: "Named in the third paragraph" }, BY)
    await expect(closeSet(pj, set.id, BY)).rejects.toThrow(/1 page target/)
    await labelItem(pj, set.id, { itemKey: pages[1].key, verdict: "should_be_new" }, BY)
    rep = await validationReport(pj, set.id)
    expect(rep.summary.precision).toEqual({ num: 4, den: 4, pct: 100 })
    expect(rep.summary.recall).toEqual({ num: 4, den: 5, pct: 80 })
    expect(rep.summary.pageAccuracy).toEqual({ num: 1, den: 2, pct: 50 })
    expect(rep.missed.map((m) => m.name)).toEqual(["Biotique"])
    await closeSet(pj, set.id, BY)
    await expect(labelItem(pj, set.id, { itemKey: pages[1].key, verdict: "correct" }, BY)).rejects.toThrow(/closed/)
    await expect(db().query(`UPDATE geo.validation_sets SET items = '[]'`)).rejects.toThrow()
    await expect(db().query(`DELETE FROM geo.validation_labels`)).rejects.toThrow()
  })
})
