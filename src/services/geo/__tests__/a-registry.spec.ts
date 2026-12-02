import { GEO_INTEL_SEED_SQL } from "../../../migrations/1730500000000-GeoIntelligence"
import { close, db, rebuild, reset, setGeo, siteId, token, TODAY } from "../__testkit__"
import { GEO_SEED_SQL } from "../../../migrations/1730000000000-GeoEngine"
import { createRun, planRun } from "../plan"
import { fakeCalls } from "../providers/fake"
import { addVersion } from "../questions"
import { runGeo } from "../runner"
import { INSTRUCTION } from "../settings"

/** Suite A — registry and planner: the seed, immutable versions, request counts, run snapshots, neutral requests. */

let site: string
beforeAll(async () => {
  await rebuild()
  site = await siteId()
})
beforeEach(() => reset())
afterAll(close)

const prompts = async () =>
  (
    await db().query(
      `SELECT p.key, p.category, v.version, v.text, v.branded FROM geo.prompts p JOIN geo.prompt_versions v ON v.prompt_id = p.id WHERE p.site_id = $1 ORDER BY p.key`,
      [site]
    )
  ).rows

describe("seed", () => {
  it("has exactly 25 questions for PranaJiva — 5 branded, 20 not — as version 1", async () => {
    const rows = await prompts()
    expect(rows).toHaveLength(25)
    expect(rows.filter((r) => r.branded).map((r) => r.key)).toEqual(["PJ-01", "PJ-02", "PJ-03", "PJ-04", "PJ-05"])
    expect(rows.every((r) => r.version === 1)).toBe(true)
    expect(rows.find((r) => r.key === "PJ-07")!.text).toBe("Where can I buy reetha, shikakai and amla hair wash powder?")
    expect(rows.find((r) => r.key === "PJ-12")!.text).toBe("Which brands offer herbal personal care products under ₹500?")
    expect(rows.find((r) => r.key === "PJ-25")!.category).toBe("competitor")
  })

  it("is idempotent", async () => {
    await db().query(GEO_SEED_SQL)
    await db().query(GEO_SEED_SQL)
    await db().query(GEO_INTEL_SEED_SQL)
    expect(await prompts()).toHaveLength(25)
    /* Sprint 1's 10 researched names, plus stage 3's December candidates (34, of which 4 were already listed). */
    const { rows } = await db().query(`SELECT COUNT(*) FILTER (WHERE origin = 'seed')::int AS seed, COUNT(*)::int AS n FROM geo.competitors`)
    expect(rows[0]).toEqual({ seed: 10, n: 40 })
  })

  it("gives CrossFriend nothing", async () => {
    const cf = await siteId("crossfriend")
    const { rows } = await db().query(`SELECT COUNT(*)::int AS n FROM geo.prompts WHERE site_id = $1`, [cf])
    expect(rows[0].n).toBe(0)
  })

  it("lists every competitor as to-verify, none active", async () => {
    const { rows } = await db().query(`SELECT DISTINCT status FROM geo.competitors`)
    expect(rows.map((r) => r.status)).toEqual(["to_verify"])
  })

  it("leaves GEO switched off: nothing can run until someone turns it on", async () => {
    await db().query(`UPDATE seo.sites SET settings = settings - 'geo'`)
    await db().query(GEO_SEED_SQL)
    const plan = await planRun({ siteId: site })
    expect(plan.ok).toBe(false)
    expect(plan.blockers.join(" ")).toMatch(/switched off/)
    await expect(createRun({ siteId: site, clientToken: token(), confirmedMaxCost: 99, by: "t" })).rejects.toThrow(/switched off/)
  })
})

describe("versions", () => {
  it("cannot be edited or deleted in the database", async () => {
    await expect(db().query(`UPDATE geo.prompt_versions SET text = 'changed'`)).rejects.toThrow(/not allowed/)
    await expect(db().query(`DELETE FROM geo.prompt_versions`)).rejects.toThrow(/not allowed/)
  })

  it("a change is version 2; a run made before it keeps asking version 1", async () => {
    const before = await createRun({ siteId: site, keys: ["PJ-07"], clientToken: token(), confirmedMaxCost: 99, by: "t" })
    const { rows: p } = await db().query(`SELECT id FROM geo.prompts WHERE key = 'PJ-07'`)
    const v2 = await addVersion(site, p[0].id, { text: "Where can I buy a herbal hair wash powder with reetha and shikakai?" }, "t")
    expect(v2.version).toBe(2)
    await expect(addVersion(site, p[0].id, { text: "Where can I buy a herbal hair wash powder with reetha and shikakai?" }, "t")).rejects.toThrow(/Nothing changed/)

    const { rows: snap } = await db().query(`SELECT prompts FROM geo.runs WHERE id = $1`, [before.runId])
    expect(snap[0].prompts[0]).toMatchObject({ key: "PJ-07", version: 1, text: "Where can I buy reetha, shikakai and amla hair wash powder?" })
    await runGeo()
    expect(fakeCalls[0].prompt).toBe("Where can I buy reetha, shikakai and amla hair wash powder?")

    const after = await planRun({ siteId: site, keys: ["PJ-07"] })
    expect(after.prompts[0]).toMatchObject({ version: 2 })
  })
})

describe("planning", () => {
  it("plans questions × repeats and reserves the maximum per request", async () => {
    const plan = await planRun({ siteId: site, keys: ["PJ-01", "PJ-07", "PJ-17"], repeats: 2 })
    expect(plan.ok).toBe(true)
    expect(plan.requests).toBe(6)
    /* 54,000 input tokens (30,000 + 3 × 8,000) at $0.40/M + 1,500 output at $1.60/M + 3 searches at $10/1k */
    expect(plan.perRequestMax).toBeCloseTo(0.0216 + 0.0024 + 0.03, 6)
    expect(plan.maxCost).toBeCloseTo(6 * plan.perRequestMax, 6)

    const run = await createRun({ siteId: site, keys: ["PJ-01", "PJ-07", "PJ-17"], repeats: 2, clientToken: token(), confirmedMaxCost: plan.maxCost, by: "t" })
    const { rows } = await db().query(`SELECT replicate, reserved_cost::float FROM geo.requests WHERE run_id = $1 ORDER BY replicate`, [run.runId])
    expect(rows).toHaveLength(6)
    expect(rows.map((r) => r.replicate)).toEqual([1, 1, 1, 2, 2, 2])
    expect(rows.every((r) => Math.abs(r.reserved_cost - plan.perRequestMax) < 1e-9)).toBe(true)
  })

  it("uses a question's own repeat count when the run does not override it", async () => {
    const { rows: p } = await db().query(`SELECT id FROM geo.prompts WHERE key = 'PJ-17'`)
    await addVersion(site, p[0].id, { text: "What is an Ayurvedic Abhyanga Snan routine?", repeats: 3 }, "t")
    const plan = await planRun({ siteId: site, keys: ["PJ-01", "PJ-17"] })
    expect(plan.requests).toBe(4)
  })

  it("refuses unknown or switched-off questions", async () => {
    await db().query(`UPDATE geo.prompts SET active = false WHERE key = 'PJ-02'`)
    const plan = await planRun({ siteId: site, keys: ["PJ-02", "PJ-99"] })
    expect(plan.blockers.join(" ")).toMatch(/PJ-02, PJ-99/)
  })

  it("stores the exact configuration and prices on the run, and freezes them", async () => {
    const run = await createRun({ siteId: site, keys: ["PJ-07"], clientToken: token(), confirmedMaxCost: 99, by: "ops-user" })
    const { rows } = await db().query(`SELECT config, trigger, created_by, budget_month FROM geo.runs WHERE id = $1`, [run.runId])
    expect(rows[0].config).toMatchObject({
      provider: "fake",
      model: "fixture-v1",
      price: { key: "fake:fixture-v1", input: 0.4, output: 1.6, perSearchCall: 10, searchBlockTokens: 8000, checkedOn: TODAY },
      maxOutputTokens: 1500,
      maxSearchCalls: 3,
      maxAttempts: 3,
      monthlyCapUsd: 10,
      runCapUsd: 2,
      brandDomains: ["pranajiva.in"],
      instruction: INSTRUCTION,
      searchMode: "required",
    })
    expect(rows[0].trigger).toBe("manual")
    expect(rows[0].created_by).toBe("ops-user")
    await expect(db().query(`UPDATE geo.runs SET config = '{}'::jsonb`)).rejects.toThrow(/not allowed/)
    await expect(db().query(`UPDATE geo.runs SET max_cost = 0`)).rejects.toThrow(/not allowed/)
    /* A later price change does not touch it. */
    await setGeo({ prices: { "fake:fixture-v1": { input: 9, output: 9, perSearchCall: 99, searchBlockTokens: 0, checkedOn: "2026-12-01", source: "x" } } })
    const { rows: again } = await db().query(`SELECT config FROM geo.runs WHERE id = $1`, [run.runId])
    expect(again[0].config.price.input).toBe(0.4)
  })
})

describe("neutral requests", () => {
  it("sends a non-branded question exactly as written, with no brand, domain or competitor context", async () => {
    await createRun({ siteId: site, keys: ["PJ-06", "PJ-07", "PJ-24"], clientToken: token(), confirmedMaxCost: 99, by: "t" })
    await runGeo()
    const { rows: comp } = await db().query(`SELECT name, domains FROM geo.competitors`)
    const banned = ["pranajiva", "prana jiva", ...comp.map((c) => c.name.toLowerCase()), ...comp.flatMap((c) => c.domains)]
    expect(fakeCalls.length).toBeGreaterThanOrEqual(3)
    for (const call of fakeCalls) {
      const sent = JSON.stringify({ prompt: call.prompt, instructions: call.instructions }).toLowerCase()
      for (const b of banned) expect(sent).not.toContain(b.toLowerCase())
      expect(call.instructions).toBe(INSTRUCTION.text)
    }
    expect(fakeCalls.map((c) => c.prompt)).toContain("Which Indian brands offer herbal shampoo alternatives?")
  })
})
