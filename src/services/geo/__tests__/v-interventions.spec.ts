import { close, db, rebuild, reset, siteId } from "../__testkit__"
import { decideOpportunity } from "../intel/service"
import { createIntervention, interventionDetail, interventionsView, refreshBaseline, setStatus, updateDetails, updateScope } from "../interventions"
import { createRun, planRun } from "../plan"
import { setProviderForTests } from "../providers"
import { OPENAI_CAPABILITIES } from "../providers/openai"
import { runGeo } from "../runner"
import type { Provider, ProviderResult } from "../types"

/**
 * Suite V — Sprint 4 (4D register and frozen baseline, 4C part 1 status tracking). Fake engine and
 * stored rows only; nothing is sent anywhere, nothing on a website changes.
 */

let pj: string
let cf: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  cf = await siteId("crossfriend")
  await db().query(`CREATE SCHEMA IF NOT EXISTS baker_network`)
  await db().query(`CREATE TABLE IF NOT EXISTS baker_network.ops_users (id UUID PRIMARY KEY, name TEXT, email TEXT, is_active BOOLEAN NOT NULL DEFAULT TRUE)`)
  await db().query(`INSERT INTO baker_network.ops_users (id, name, is_active) VALUES ($1, 'Editor', TRUE), ($2, 'Former', FALSE) ON CONFLICT DO NOTHING`, [EDITOR, FORMER])
})
afterAll(close)

const BY = "99999999-9999-4999-8999-999999999999"
const EDITOR = "11111111-2222-4333-8444-555555555555"
const FORMER = "11111111-2222-4333-8444-666666666666"
const TODAY = new Date().toISOString().slice(0, 10)
const NANO = { input: 0.1, output: 0.4, perSearchCall: 10, searchBlockTokens: 8000, checkedOn: TODAY, source: "test" }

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
      const key = Object.keys(questionText).find((k) => input.prompt.includes(questionText[k]))
      return {
        ok: true,
        status: "succeeded",
        answer: key === "PJ-07" ? "PranaJiva sells a herbal hair cleanse powder (pranajiva.in)." : "Try Kama Ayurveda or Soulflower.",
        actualModel: "fixture",
        requestId: null,
        searchObserved: true,
        evidence: key === "PJ-07" ? [{ kind: "inline", url: "https://www.pranajiva.in/shop/herbal-hair-cleanse-powder/?utm_source=x" }] : [{ kind: "inline", url: "https://www.kamaayurveda.com/x" }],
        usage: { inputTokens: 900, outputTokens: 200, searchCalls: 1 },
      }
    },
  }
}

let tok = 0
const t = () => `00000000-0000-4000-8000-${String(++tok).padStart(12, "0")}`
async function observe(keys: string[], window: string) {
  const input = { siteId: pj, keys, model: null, provider: null, purpose: "exploration" as const, observationWindow: null }
  const plan = await planRun(input)
  if (!plan.ok) throw new Error(plan.blockers.join(" "))
  const r = await createRun({ ...input, clientToken: t(), confirmedMaxCost: plan.maxCost, by: BY })
  await runGeo()
  await db().query(`UPDATE geo.runs SET purpose = 'baseline', observation_window = $2 WHERE id = $1`, [r.runId, window])
  return r.runId
}

async function opp(site: string, key: string, promptKeys: string[], target: string | null) {
  const { rows } = await db().query(
    `INSERT INTO geo.opportunities (site_id, rule_key, generator_version, prompt_keys, gap_type, target_kind, target_url, title, action, rationale, evidence, priority)
     VALUES ($1, $2, 'opps-v3', $3, 'citation_gap', 'existing', $4, $5, 'Improve the page', 'Not cited', '{"answers":[],"sources":[],"cohort":"api"}', 2) RETURNING id`,
    [site, key, promptKeys, target, key]
  )
  return rows[0].id as string
}

const HAIR = "https://pranajiva.in/shop/herbal-hair-cleanse-powder"
const RITUAL = "https://pranajiva.in/rituals/herbal-hair-cleansing"

beforeEach(async () => {
  await reset({ provider: "openai", model: "gpt-4.1-mini", approvedProviders: ["openai"], monthlyCapUsd: 10, runCapUsd: 2.5, searchMode: "required", prices: { "openai:gpt-4.1-nano": NANO } })
  await db().query(`DELETE FROM seo.search_metrics`)
  setProviderForTests("openai", engine())
  const { rows } = await db().query(`SELECT p.key, v.text FROM geo.prompts p JOIN geo.prompt_versions v ON v.prompt_id = p.id WHERE p.site_id = $1`, [pj])
  questionText = Object.fromEntries(rows.map((r) => [r.key, r.text]))
})

describe("register (4D)", () => {
  it("normalises page targets, merges the questions of linked opportunities, refuses other sites' pages and inactive owners", async () => {
    const a = await opp(pj, "t:PJ-07", ["PJ-07"], HAIR)
    const b = await opp(pj, "t:PJ-19", ["PJ-19"], RITUAL)
    const iv = await createIntervention(pj, { title: "Hair wash answers", actionType: "content", targets: ["https://www.pranajiva.in/rituals/herbal-hair-cleansing/", "/shop/herbal-hair-cleanse-powder"], opportunityIds: [a, b], ownerId: EDITOR }, BY)
    expect(iv.number).toBe(1)
    const d = await interventionDetail(pj, iv.id)
    expect(d.intervention).toMatchObject({ targets: [RITUAL, HAIR], promptKeys: ["PJ-07", "PJ-19"], status: "proposed", ownerId: EDITOR })
    expect(d.opportunities.map((o) => o.promptKeys[0]).sort()).toEqual(["PJ-07", "PJ-19"])
    expect(d.events.map((e) => e.kind)).toEqual(["created"])
    await expect(createIntervention(pj, { title: "x", actionType: "content", targets: ["https://example.com/a"] }, BY)).rejects.toThrow(/not a page of pranajiva.in/)
    await expect(createIntervention(pj, { title: "x", actionType: "content", targets: ["/a"], ownerId: FORMER }, BY)).rejects.toThrow(/not an active OPS user/)
  })

  it("one improvement per kind of change and page; a different kind on the same page stays separate and is flagged as overlapping", async () => {
    await createIntervention(pj, { title: "Answer PJ-07 directly", actionType: "content", targets: [HAIR] }, BY)
    await expect(createIntervention(pj, { title: "Again", actionType: "content", targets: [`${HAIR}/`] }, BY)).rejects.toThrow(/IV-1 .* already open/)
    await createIntervention(pj, { title: "Correct the pack size", actionType: "factual", targets: [HAIR] }, BY)
    const v = await interventionsView(pj)
    expect(v.interventions.map((i) => [i.number, i.overlapsWith])).toEqual([
      [1, [2]],
      [2, [1]],
    ])
  })

  it("work outside the website needs no page; another site's opportunity cannot be linked; sites never see each other's register", async () => {
    const iv = await createIntervention(pj, { title: "Decide whether to publish ingredient percentages", actionType: "business_decision", targets: ["/ignored"] }, BY)
    expect((await interventionDetail(pj, iv.id)).intervention.targets).toEqual([])
    const other = await opp(cf, "t:cf", ["CF-01"], null)
    await expect(createIntervention(pj, { title: "x", actionType: "content", targets: [HAIR], opportunityIds: [other] }, BY)).rejects.toThrow(/not on this site/)
    expect((await interventionsView(cf)).interventions).toEqual([])
    await expect(interventionDetail(cf, iv.id)).rejects.toThrow(/not found/)
  })
})

describe("status and frozen baseline (4C part 1 + 4D)", () => {
  async function seedSearch() {
    const rows: Array<[string, string, string, number, number, string]> = []
    for (let i = 1; i <= 30; i++) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10)
      const state = i <= 2 ? "fresh" : "final"
      rows.push([d, "total", "", 5, 100, state], [d, "page", `${HAIR}/`, 1, 10, state])
    }
    for (const [d, dim, page, c, imp, state] of rows)
      await db().query(
        `INSERT INTO seo.search_metrics (site_id, source, data_date, dimension, page, query, clicks, impressions, position, data_state) VALUES ($1, 'google', $2, $3, $4, '', $5, $6, 8, $7)`,
        [pj, d, dim, page, c, imp, state]
      )
  }

  it("approval needs a success signal and a note, and freezes what was known: exact page citation vs domain only, final search days only", async () => {
    const run = await observe(["PJ-07", "PJ-09"], "2026-12-01")
    /* Gemini-style: the engine named pranajiva.in behind a redirect link — the page is unknown. */
    const { rows: r9 } = await db().query(
      `SELECT r.id FROM geo.requests r JOIN geo.prompt_versions v ON v.id = r.prompt_version_id JOIN geo.prompts p ON p.id = v.prompt_id WHERE r.run_id = $1 AND p.key = 'PJ-09'`,
      [run]
    )
    await db().query(`INSERT INTO geo.citations (request_id, site_id, kind, raw_url, url, host, owned) VALUES ($1, $2, 'inline', $3, $3, 'pranajiva.in', TRUE)`, [
      r9[0].id,
      pj,
      "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc",
    ])
    await seedSearch()
    const a = await opp(pj, "t:PJ-07", ["PJ-07", "PJ-09"], HAIR)
    const { id } = await createIntervention(pj, { title: "Hair cleanse page", actionType: "content", targets: [HAIR], opportunityIds: [a] }, BY)
    await expect(setStatus(pj, id, { status: "approved", note: "ok" }, BY)).rejects.toThrow(/success signal/)
    await updateDetails(pj, id, { expectedOutcome: "The page is cited for PJ-07 by at least one engine" }, BY)
    await expect(setStatus(pj, id, { status: "approved" }, BY)).rejects.toThrow(/note/)
    expect(await setStatus(pj, id, { status: "approved", note: "Owner approved" }, BY)).toMatchObject({ status: "approved", baseline: { revision: 1, retrospective: false } })

    const d = await interventionDetail(pj, id)
    const b = d.snapshots.find((s) => s.milestone === "baseline")!
    const obs = b.body.geo.observations[0]
    expect(obs).toMatchObject({ cohort: "api", provider: "openai", counts: { answers: 2, citesTarget: 1, ownDomainOnly: 1, brandNamed: 1 } })
    expect(obs.answers.find((x: any) => x.promptKey === "PJ-09")).toMatchObject({ citesTarget: false, ownDomainOnly: true })
    const g = b.body.search.google
    expect(g.finalThrough).toBe(new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10))
    expect(g.pages[0].windows.d28).toMatchObject({ daysWithData: 28, clicks: 28, impressions: 280, position: 8 })
    expect(g.pages[0].windows.d7).toMatchObject({ daysWithData: 7, clicks: 7 })
    expect(b.body.search.bing).toEqual({ available: false, reason: expect.any(String) })
    /* The opportunity decision is not touched by the improvement. */
    expect((await db().query(`SELECT status FROM geo.opportunities WHERE id = $1`, [a])).rows[0].status).toBe("proposed")
  })

  it("the baseline never changes: later observations, opportunity decisions and the database itself leave it as frozen", async () => {
    await observe(["PJ-07"], "2026-12-01")
    const a = await opp(pj, "t:PJ-07", ["PJ-07"], HAIR)
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], opportunityIds: [a], expectedOutcome: "cited" }, BY)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    const before = (await interventionDetail(pj, id)).snapshots[0]
    await observe(["PJ-07"], "2026-12-08")
    await decideOpportunity(pj, a, "approved", "yes", BY)
    const after = (await interventionDetail(pj, id)).snapshots[0]
    expect(after.sha256).toBe(before.sha256)
    expect(after.body).toEqual(before.body)
    await expect(db().query(`UPDATE geo.intervention_snapshots SET reason = 'x' WHERE intervention_id = $1`, [id])).rejects.toThrow()
    await expect(db().query(`DELETE FROM geo.intervention_events WHERE intervention_id = $1`, [id])).rejects.toThrow()
  })

  it("implemented needs the actual date, summary and approved scope; a scope change after approval needs a reason; verified, closed and reopened are recorded", async () => {
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "cited" }, BY)
    await expect(setStatus(pj, id, { status: "implemented", implementedAt: new Date().toISOString(), changeSummary: "x" }, BY)).rejects.toThrow(/cannot be moved/)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    await expect(setStatus(pj, id, { status: "implemented", changeSummary: "x" }, BY)).rejects.toThrow(/date and time/)
    await expect(setStatus(pj, id, { status: "implemented", implementedAt: new Date(Date.now() + 86400000).toISOString(), changeSummary: "x" }, BY)).rejects.toThrow(/future/)
    await expect(setStatus(pj, id, { status: "implemented", implementedAt: new Date().toISOString(), changeSummary: "x", affectedUrls: [RITUAL] }, BY)).rejects.toThrow(/outside the approved scope/)
    await expect(updateScope(pj, id, { targets: [HAIR, RITUAL] }, BY)).rejects.toThrow(/why the scope changed/)
    expect(await updateScope(pj, id, { targets: [HAIR, RITUAL], note: "The ritual page answers the same question" }, BY)).toEqual({ baselineOutOfDate: true })
    await refreshBaseline(pj, id, "Scope grew to the ritual page", BY)
    await setStatus(pj, id, { status: "in_progress" }, BY)
    await setStatus(pj, id, { status: "implemented", implementedAt: new Date().toISOString(), changeSummary: "Added a direct answer", revision: "abc123", affectedUrls: [RITUAL] }, BY)
    await expect(updateScope(pj, id, { targets: [HAIR], note: "x" }, BY)).rejects.toThrow(/scope is kept/)
    await expect(setStatus(pj, id, { status: "verified" }, BY)).rejects.toThrow(/how it was checked/)
    await setStatus(pj, id, { status: "verified", note: "Live page shows the new answer; canonical unchanged" }, BY)
    await expect(setStatus(pj, id, { status: "closed" }, BY)).rejects.toThrow(/note/)
    await setStatus(pj, id, { status: "closed", note: "Kept", closeDecision: "kept" }, BY)
    await setStatus(pj, id, { reopen: true, note: "PJ-19 still not cited" }, BY)
    const d = await interventionDetail(pj, id)
    expect(d.intervention).toMatchObject({ status: "proposed", revision: "abc123", affectedUrls: [RITUAL] })
    expect(d.snapshots.map((s) => [s.milestone, s.revision, s.retrospective])).toEqual([
      ["baseline", 1, false],
      ["baseline", 2, false],
      ["verification", 1, false],
    ])
    expect(d.events.map((e) => e.kind)).toEqual(["created", "status", "baseline", "scope", "baseline", "status", "status", "status", "snapshot", "status", "reopened"])
  })

  it("a baseline captured after the change went live is replaced by a retrospective one from the data dated before it; the late one is kept", async () => {
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "cited" }, BY)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    const live = new Date(Date.now() - 3 * 86400000)
    expect(await setStatus(pj, id, { status: "implemented", implementedAt: live.toISOString(), changeSummary: "Edited three days ago" }, BY)).toMatchObject({
      baseline: { revision: 2, retrospective: true },
    })
    const s = (await interventionDetail(pj, id)).snapshots.filter((x) => x.milestone === "baseline")
    expect(s[1]).toMatchObject({ retrospective: true, asOf: live.toISOString() })
    expect(s[0].retrospective).toBe(false)
  })

  it("recording the change as live in the same minute the baseline was frozen is not retrospective (times are entered to the minute)", async () => {
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "cited" }, BY)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    const minute = new Date(Math.floor(Date.now() / 60000) * 60000)
    expect(await setStatus(pj, id, { status: "implemented", implementedAt: minute.toISOString(), changeSummary: "Same minute" }, BY)).toMatchObject({ baseline: null })
  })

  it("a rollback is its own change: recorded against the original revision, and it needs verifying again", async () => {
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "cited" }, BY)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    await setStatus(pj, id, { status: "implemented", implementedAt: new Date().toISOString(), changeSummary: "New copy", revision: "r1" }, BY)
    await setStatus(pj, id, { status: "verified", note: "checked" }, BY)
    await expect(setStatus(pj, id, { rollback: true, implementedAt: new Date().toISOString() }, BY)).rejects.toThrow(/why it was rolled back/)
    await setStatus(pj, id, { rollback: true, note: "Claim not supported yet", implementedAt: new Date().toISOString(), revision: "r2" }, BY)
    const d = await interventionDetail(pj, id)
    expect(d.intervention).toMatchObject({ status: "implemented", verifiedAt: null, revision: "r1" })
    expect(d.intervention.rolledBackAt).not.toBeNull()
    expect(d.events.at(-1)).toMatchObject({ kind: "rollback", before: { revision: "r1" }, after: { revision: "r2" } })
  })
})
