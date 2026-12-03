import { close, db, makeDue, rebuild, reset, siteId } from "../__testkit__"
import { autoAnalyse } from "../intel/auto"
import { analyse, analyseRun, claimsView, competitorsView, decideOpportunity, generate, opportunitiesView, opportunityHistory, sourcesView } from "../intel/service"
import { createRun, planRun } from "../plan"
import { setProviderForTests } from "../providers"
import { OPENAI_CAPABILITIES } from "../providers/openai"
import { runGeo } from "../runner"
import { trendsView } from "../trends"
import type { Provider, ProviderResult } from "../types"

/**
 * Suite N — before the weekly schedule is switched on: one logical observation everywhere (retries
 * resolved the same way in every view), free automatic analysis once an observation settles, and
 * opportunities tracked across weeks instead of re-created. Fake engine; nothing is sent anywhere.
 */

let pj: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
})
afterAll(close)

const BY = "99999999-9999-4999-8999-999999999999"
const KAMA = "Try these:\n\n1. **Kama Ayurveda** – herbal hair powders.\n2. **Soulflower** – handmade soaps.\n\nPranaJiva is not widely listed."
const NONE = "Look for certified Ayurvedic products at a local store; no particular brand stands out."

let failing = new Set<string>()
let listAnswer = KAMA
let calls = 0
let questionText: Record<string, string> = {}
function engine(): Provider {
  return {
    id: "openai",
    mode: "api",
    citations: true,
    capabilities: OPENAI_CAPABILITIES,
    needsKey: false,
    unavailable: () => null,
    call: async (input): Promise<ProviderResult> => {
      calls++
      const key = Object.keys(questionText).find((k) => input.prompt.includes(questionText[k]))
      if (key && failing.has(key)) return { ok: false, retry: "never", code: "server_error", message: "Upstream refused" }
      const own = key === "PJ-02"
      return {
        ok: true,
        status: "succeeded",
        answer: own ? "PranaJiva is an Indian Ayurvedic brand from Ghaziabad (pranajiva.in), founded in 1995." : listAnswer,
        actualModel: "fixture",
        requestId: null,
        searchObserved: true,
        evidence: own ? [{ kind: "inline", url: "https://pranajiva.in/about" }] : listAnswer === KAMA ? [{ kind: "inline", url: "https://www.kamaayurveda.com/x" }] : [],
        usage: { inputTokens: 900, outputTokens: 200, searchCalls: 1 },
      }
    },
  }
}

beforeEach(async () => {
  await reset({ provider: "openai", model: "gpt-4.1-mini", approvedProviders: ["openai"], monthlyCapUsd: 10, runCapUsd: 2.5, searchMode: "required" })
  failing = new Set()
  listAnswer = KAMA
  calls = 0
  setProviderForTests("openai", engine())
  const { rows } = await db().query(`SELECT p.key, v.text FROM geo.prompts p JOIN geo.prompt_versions v ON v.prompt_id = p.id WHERE p.site_id = $1`, [pj])
  questionText = Object.fromEntries(rows.map((r) => [r.key, r.text]))
})

const KEYS = ["PJ-02", "PJ-07", "PJ-09"]
let tok = 0
const t = () => `00000000-0000-4000-9000-${String(++tok).padStart(12, "0")}`
async function weekly(window: string, send = true) {
  const input = { siteId: pj, keys: KEYS, purpose: "weekly" as const, observationWindow: window }
  const plan = await planRun(input)
  if (!plan.ok) throw new Error(plan.blockers.join(" "))
  const r = await createRun({ ...input, clientToken: t(), confirmedMaxCost: plan.maxCost, by: BY })
  if (send) await runGeo()
  return r.runId
}
async function retry(of: string, send = true) {
  const plan = await planRun({ siteId: pj, retryOf: of })
  if (!plan.ok) throw new Error(plan.blockers.join(" "))
  const r = await createRun({ siteId: pj, retryOf: of, clientToken: t(), confirmedMaxCost: plan.maxCost, by: BY })
  if (send) {
    await makeDue()
    await runGeo()
  }
  return r.runId
}
const answerOf = async (runId: string, key: string) =>
  (
    await db().query(
      `SELECT r.id FROM geo.requests r JOIN geo.prompt_versions v ON v.id = r.prompt_version_id JOIN geo.prompts p ON p.id = v.prompt_id WHERE r.run_id = $1 AND p.key = $2`,
      [runId, key]
    )
  ).rows[0]?.id as string

describe("one logical observation everywhere", () => {
  it("an answer that arrived on retry counts once, the same way, in Trends, Competitors, Sources, Fact review and Opportunities", async () => {
    failing.add("PJ-07")
    const week = await weekly("2026-12-07")
    failing.clear()
    const again = await retry(week)
    const original = await answerOf(week, "PJ-07")
    const retried = await answerOf(again, "PJ-07")

    /* Analysing the original alone is not enough: the retry's rows would be missing. */
    await analyseRun(pj, week, BY)
    await expect(generate(pj, BY)).rejects.toThrow(/Analyse the stored answers first/)
    const a = await analyse(pj, null, BY)
    expect(a.results).toHaveLength(1)
    expect(a.results[0]).toMatchObject({ runId: week, answers: 3, fromRetry: 1, retriesAnalysed: 1 })

    const comp = await competitorsView(pj, null)
    const kama = comp.discovered.find((d) => d.name === "Kama Ayurveda")!
    expect(kama.answers).toBe(2)
    expect(comp.shares[0].rows.find((r) => r.key === "nonbranded")!.answers).toBe(2)

    const src = await sourcesView(pj, null)
    expect(src.answers).toBe(3)
    expect(src.hosts.find((h) => h.host === "kamaayurveda.com")!.citedAnswers).toBe(2)

    const claims = await claimsView(pj, null)
    expect(claims.claims.every((c) => c.requestId !== original)).toBe(true)

    await generate(pj, BY)
    const opps = (await opportunitiesView(pj)).opportunities
    const ids = opps.flatMap((o) => (o.evidence.answers as Array<{ requestId: string }>).map((x) => x.requestId))
    expect(ids).toContain(retried)
    expect(ids).not.toContain(original)

    const obs = (await trendsView(pj)).engines[0].observations[0]
    expect(obs.metrics.coverage).toEqual({ num: 3, den: 3, pct: 100 })
    expect(obs.intel!.analysed).toBe(3)
  })

  it("without retries every view reads exactly what it read before", async () => {
    const week = await weekly("2026-12-07")
    await analyse(pj, null, BY)
    const comp = await competitorsView(pj, null)
    expect(comp.runs[0]).toMatchObject({ runId: week, answers: 3, fromRetry: 0, runIds: [week] })
    expect(comp.discovered.find((d) => d.name === "Kama Ayurveda")!.answers).toBe(2)
    expect((await sourcesView(pj, null)).answers).toBe(3)
  })
})

describe("automatic analysis after an observation settles", () => {
  it("analyses, regenerates and freezes the week's report once — free, and only when nothing is pending", async () => {
    failing.add("PJ-07")
    const week = await weekly("2026-12-07")
    failing.clear()
    await retry(week, false)
    const sent = calls

    /* A retry still queued: the observation has not settled, so nothing is analysed yet. */
    expect(await autoAnalyse(new Date(), pj)).toEqual([])
    expect((await db().query(`SELECT COUNT(*)::int AS n FROM geo.analyses`)).rows[0].n).toBe(0)

    await makeDue()
    await runGeo()
    const callsBefore = calls
    const events = await autoAnalyse(new Date(), pj)
    expect(calls).toBe(callsBefore)
    expect(calls).toBeGreaterThan(sent)
    expect(events.map((e) => e.outcome)).toEqual(["analysed", "snapshot"])
    expect(events[0].runIds).toEqual([week])
    expect((await db().query(`SELECT COUNT(DISTINCT run_id)::int AS n FROM geo.analyses WHERE created_by = 'system:auto-analysis'`)).rows[0].n).toBe(2)
    expect((await opportunitiesView(pj)).opportunities.length).toBeGreaterThan(0)
    expect(events[0].detail).toMatch(/opportunities: \d+ new, 0 still found, 0 no longer found/)
    const log = await db().query(`SELECT object, object_id, action FROM geo.review_log WHERE actor = 'system:auto-analysis' AND action IN ('auto_analysed', 'weekly_snapshot') ORDER BY at`)
    expect(log.rows).toEqual([
      { object: "run", object_id: week, action: "auto_analysed" },
      { object: "report", object_id: "2026-12-07", action: "weekly_snapshot" },
    ])
    const reason = "Automatic: week of 2026-12-07 — every engine settled and analysed"
    expect((await db().query(`SELECT kind, revision, reason FROM geo.report_snapshots ORDER BY kind`)).rows).toEqual([
      { kind: "trends", revision: 1, reason },
      { kind: "weekly", revision: 1, reason },
    ])

    /* Nothing new: nothing happens. */
    expect(await autoAnalyse(new Date(), pj)).toEqual([])
  })

  it("explorations and smoke tests are never analysed automatically; a new retry later is", async () => {
    const plan = await planRun({ siteId: pj, keys: ["PJ-02"], purpose: "exploration" })
    await createRun({ siteId: pj, keys: ["PJ-02"], purpose: "exploration", clientToken: t(), confirmedMaxCost: plan.ok ? plan.maxCost : 0, by: BY })
    await runGeo()
    expect(await autoAnalyse(new Date(), pj)).toEqual([])

    failing.add("PJ-09")
    const week = await weekly("2026-12-14")
    expect((await autoAnalyse(new Date(), pj)).map((e) => e.outcome)).toEqual(["analysed", "snapshot"])
    failing.clear()
    await retry(week)
    const again = await autoAnalyse(new Date(), pj)
    expect(again.map((e) => e.outcome)).toEqual(["analysed"])
    expect(again[0].detail).toMatch(/3 answers/)
  })

  it("a scheduled week is frozen only when every engine of the schedule has an outcome", async () => {
    const week = await weekly("2026-12-21")
    const { rows: s } = await db().query(
      `INSERT INTO geo.schedules (site_id, version, weekday, local_time, timezone, window_hours, scope, scope_hash, created_by)
       VALUES ($1, 1, 1, '10:30', 'Asia/Kolkata', 24, '{"engines":[{"provider":"openai"},{"provider":"gemini"}]}', 'x', $2) RETURNING id`,
      [pj, BY]
    )
    const dispatch = (provider: string, state: string, run: string | null) =>
      db().query(
        `INSERT INTO geo.schedule_dispatches (site_id, schedule_id, schedule_version, window_key, window_start, window_end, provider, model, state, run_id)
         VALUES ($1, $2, 1, '2026-12-21', NOW() - INTERVAL '1 hour', NOW() + INTERVAL '23 hours', $3, 'm', $4, $5)`,
        [pj, s[0].id, provider, state, run]
      )
    await dispatch("openai", "completed", week)
    expect((await autoAnalyse(new Date(), pj)).map((e) => e.outcome)).toEqual(["analysed"])
    await dispatch("gemini", "budget_blocked", null)
    expect((await autoAnalyse(new Date(), pj)).map((e) => e.outcome)).toEqual(["snapshot"])
  })
})

describe("opportunities tracked across weeks", () => {
  const kamaTask = async () => (await opportunitiesView(pj)).opportunities.find((o) => /kama/i.test(o.ruleKey))!

  it("a recurring weakness updates one task: first and last week, weeks seen, evidence per week, decision kept", async () => {
    await weekly("2026-12-07")
    await analyse(pj, null, BY)
    const g1 = await generate(pj, BY)
    expect(g1.window).toBe("2026-12-07")
    const first = await kamaTask()
    expect(first.tracking).toMatchObject({ firstWindow: "2026-12-07", lastWindow: "2026-12-07", weeks: 1, clearedWindow: null, evidenceRecords: 1 })
    await decideOpportunity(pj, first.id, "approved", "Write the comparison page", BY)
    const decidedEvidence = JSON.stringify(first.evidence)
    const total = (await opportunitiesView(pj)).opportunities.length

    /* Same week regenerated: nothing new. */
    const again = await generate(pj, BY)
    expect(again).toMatchObject({ added: 0, evidenceRecorded: 0 })

    await weekly("2026-12-14")
    await analyse(pj, null, BY)
    const g2 = await generate(pj, BY)
    expect(g2.added).toBe(0)
    expect((await opportunitiesView(pj)).opportunities.length).toBe(total)
    const second = await kamaTask()
    expect(second.id).toBe(first.id)
    expect(second.status).toBe("approved")
    expect(second.decisionNote).toBe("Write the comparison page")
    expect(JSON.stringify(second.evidence)).toBe(decidedEvidence)
    expect(second.tracking).toMatchObject({ firstWindow: "2026-12-07", lastWindow: "2026-12-14", weeks: 2, weekList: ["2026-12-07", "2026-12-14"], evidenceRecords: 2 })
    const history = await opportunityHistory(pj, second.id)
    expect(history.map((h) => h.window)).toEqual(["2026-12-14", "2026-12-07"])
    await expect(db().query(`UPDATE geo.opportunity_evidence SET window_key = '2000-01-01'`)).rejects.toThrow()
    await expect(db().query(`DELETE FROM geo.opportunity_evidence`)).rejects.toThrow()
  })

  it("the migration backfill dates existing tasks from their evidence's observation, once", async () => {
    await weekly("2026-12-07")
    await analyse(pj, null, BY)
    await generate(pj, BY)
    /* As the tasks were before the migration: no tracking, no history. */
    await db().query(`UPDATE geo.opportunities SET first_window = NULL, last_window = NULL, weeks = '{}'`)
    await db().query(`UPDATE geo.opportunities SET current = FALSE, generated_at = '2026-11-20T10:00:00Z', generator_version = 'opps-v1' WHERE rule_key = (SELECT MIN(rule_key) FROM geo.opportunities)`)
    await db().query(`ALTER TABLE geo.opportunity_evidence DISABLE TRIGGER geo_opp_evidence_kept`)
    await db().query(`DELETE FROM geo.opportunity_evidence`)
    await db().query(`ALTER TABLE geo.opportunity_evidence ENABLE TRIGGER geo_opp_evidence_kept`)
    const { GEO_TRACKING_SEED_SQL } = await import("../intel/tracking-sql")
    await db().query(GEO_TRACKING_SEED_SQL)
    await db().query(GEO_TRACKING_SEED_SQL)
    const { rows } = await db().query(`SELECT current, first_window, last_window, weeks, cleared_window, cleared_reason, (SELECT COUNT(*)::int FROM geo.opportunity_evidence e WHERE e.opportunity_id = o.id) AS h FROM geo.opportunities o ORDER BY rule_key`)
    expect(rows[0]).toEqual({ current: false, first_window: "2026-12-07", last_window: "2026-12-07", weeks: ["2026-12-07"], cleared_window: "2026-11-20", cleared_reason: "rules_changed", h: 1 })
    for (const r of rows.slice(1)) expect(r).toEqual({ current: true, first_window: "2026-12-07", last_window: "2026-12-07", weeks: ["2026-12-07"], cleared_window: null, cleared_reason: null, h: 1 })
    /* The next generation in the same week recognises the backfilled evidence: nothing duplicated. */
    const g = await generate(pj, BY)
    expect(g.evidenceRecorded).toBe(0)
  })

  it("a weakness that disappears is marked with the week it stopped; if it comes back the same task resumes", async () => {
    await weekly("2026-12-07")
    await analyse(pj, null, BY)
    await generate(pj, BY)
    const id = (await kamaTask()).id

    listAnswer = NONE
    await weekly("2026-12-14")
    await analyse(pj, null, BY)
    const g = await generate(pj, BY)
    expect(g.noLongerFound).toBeGreaterThan(0)
    const gone = (await opportunitiesView(pj)).opportunities.find((o) => o.id === id)!
    expect(gone.current).toBe(false)
    expect(gone.tracking).toMatchObject({ lastWindow: "2026-12-07", weeks: 1, clearedWindow: "2026-12-14", clearedReason: "not_found" })

    listAnswer = KAMA
    await weekly("2026-12-21")
    await analyse(pj, null, BY)
    await generate(pj, BY)
    const back = await kamaTask()
    expect(back.id).toBe(id)
    expect(back.current).toBe(true)
    expect(back.tracking).toMatchObject({ firstWindow: "2026-12-07", lastWindow: "2026-12-21", weeks: 2, clearedWindow: null, clearedReason: null })
  })
})
