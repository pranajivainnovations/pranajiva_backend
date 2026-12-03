import { close, db, rebuild, reset, siteId } from "../__testkit__"
import { freezeDueEvaluations, evaluate, impactView, improvementsDigest, combine, rateDir } from "../intervention-impact"
import { refsView, setRef } from "../intervention-links"
import { interventionProposals } from "../intervention-proposals"
import { verificationChecks } from "../intervention-verify"
import { createIntervention, interventionDetail, setStatus } from "../interventions"
import { createRun, planRun } from "../plan"
import { setProviderForTests } from "../providers"
import { OPENAI_CAPABILITIES } from "../providers/openai"
import { runGeo } from "../runner"
import type { Provider, ProviderResult } from "../types"

/**
 * Suite W — Sprint 4 stages 4A (proposals), 4B (links), 4C part 2 (verification) and 4E (impact).
 * Fake engine, fake CMS answers and stored rows only. Nothing is sent anywhere; nothing is created
 * from a proposal without a person; nothing on a website, the CMS, the Catalogue or the Board changes.
 */

let pj: string
let cf: string
const BY = "99999999-9999-4999-8999-999999999999"
const TASK = "22222222-3333-4444-8555-666666666666"
const NOTE = "22222222-3333-4444-8555-777777777777"
const HAIR = "https://pranajiva.in/rituals/herbal-hair-cleansing"
const SHOP = "https://pranajiva.in/shop/herbal-hair-cleanse-powder"
const TODAY = new Date().toISOString().slice(0, 10)
const NANO = { input: 0.1, output: 0.4, perSearchCall: 10, searchBlockTokens: 8000, checkedOn: TODAY, source: "test" }

beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  cf = await siteId("crossfriend")
  /* Minimal stand-ins for tables other systems own (Catalogue, Team Board, OPS users) — test database only. */
  await db().query(`CREATE SCHEMA IF NOT EXISTS baker_network; CREATE SCHEMA IF NOT EXISTS crossfriend`)
  await db().query(`CREATE TABLE IF NOT EXISTS baker_network.ops_users (id UUID PRIMARY KEY, name TEXT, email TEXT, is_active BOOLEAN NOT NULL DEFAULT TRUE)`)
  await db().query(`CREATE TABLE IF NOT EXISTS product_collection (id TEXT PRIMARY KEY, metadata JSONB)`)
  await db().query(`CREATE TABLE IF NOT EXISTS product (id TEXT PRIMARY KEY, handle TEXT, title TEXT, status TEXT, metadata JSONB, collection_id TEXT, deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT NOW())`)
  await db().query(
    `CREATE TABLE IF NOT EXISTS crossfriend.team_messages (id UUID PRIMARY KEY, body TEXT, is_task BOOLEAN, is_done BOOLEAN DEFAULT FALSE, assignee_id UUID, due_on DATE, done_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW(), deleted_at TIMESTAMPTZ)`
  )
  await db().query(`INSERT INTO product VALUES ('prod_pj', 'herbal-hair-cleanse-powder', 'Herbal Hair Cleanse Powder', 'published', '{"brand":"pranajiva"}', NULL, NULL), ('prod_cf', 'chocolate-cake', 'Chocolate cake', 'published', '{"brand":"crossfriend"}', NULL, NULL) ON CONFLICT DO NOTHING`)
  await db().query(`INSERT INTO crossfriend.team_messages (id, body, is_task, due_on) VALUES ($1, 'Rewrite the hair-wash answer', TRUE, '2026-12-20'), ($2, 'Hello team', FALSE, NULL) ON CONFLICT DO NOTHING`, [TASK, NOTE])
})
afterAll(close)

let questionText: Record<string, string> = {}
let calls = 0
let citeAfter = false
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
      const cite = citeAfter && key === "PJ-07"
      return {
        ok: true,
        status: "succeeded",
        answer: cite ? "PranaJiva's herbal hair cleansing ritual explains it (pranajiva.in)." : "Try Kama Ayurveda.",
        actualModel: "fixture",
        requestId: null,
        searchObserved: true,
        evidence: [{ kind: "inline", url: cite ? `${HAIR}/` : "https://www.kamaayurveda.com/x" }],
        usage: { inputTokens: 900, outputTokens: 200, searchCalls: 1 },
      }
    },
  }
}
let tok = 0
const t = () => `00000000-0000-4000-8000-${String(++tok).padStart(12, "0")}`
async function observe(keys: string[], window: string, model: string | null = null) {
  const input = { siteId: pj, keys, model, provider: model ? "openai" : null, purpose: "exploration" as const, observationWindow: null }
  const plan = await planRun(input)
  if (!plan.ok) throw new Error(plan.blockers.join(" "))
  const r = await createRun({ ...input, clientToken: t(), confirmedMaxCost: plan.maxCost, by: BY })
  await runGeo()
  await db().query(`UPDATE geo.runs SET purpose = 'baseline', observation_window = $2 WHERE id = $1`, [r.runId, window])
  return r.runId
}
async function opp(site: string, key: string, promptKeys: string[], target: string | null, gap = "citation_gap", kind = "existing", cohort = "api", category = "product") {
  const { rows } = await db().query(
    `INSERT INTO geo.opportunities (site_id, rule_key, generator_version, prompt_keys, category, gap_type, target_kind, target_url, title, action, rationale, evidence, priority)
     VALUES ($1, $2, 'opps-v3', $3, $4, $5, $6, $7, $8, 'act', 'why', $9, 2) RETURNING id`,
    [site, key, promptKeys, category, gap, kind, target, `Task ${key}`, JSON.stringify({ answers: [{ provider: "openai", mode: "api" }], sources: [], cohort })]
  )
  return rows[0].id as string
}
const dayStr = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)

beforeEach(async () => {
  await reset({ provider: "openai", model: "gpt-4.1-mini", approvedProviders: ["openai"], monthlyCapUsd: 10, runCapUsd: 2.5, searchMode: "required", prices: { "openai:gpt-4.1-nano": NANO } })
  await db().query(`DELETE FROM seo.search_metrics; DELETE FROM seo.page_versions; DELETE FROM seo.pages; DELETE FROM seo.index_inspections; DELETE FROM seo.crawler_daily`)
  setProviderForTests("openai", engine())
  citeAfter = false
  const { rows } = await db().query(`SELECT p.key, v.text FROM geo.prompts p JOIN geo.prompt_versions v ON v.prompt_id = p.id WHERE p.site_id = $1`, [pj])
  questionText = Object.fromEntries(rows.map((r) => [r.key, r.text]))
})

describe("4A — review queue of proposed improvements", () => {
  it("groups by page and kind of change, keeps API and app evidence apart, and creates nothing", async () => {
    const a = await opp(pj, "c:PJ-07", ["PJ-07"], `${HAIR}/`)
    const b = await opp(pj, "app:PJ-07", ["PJ-07"], HAIR, "citation_gap", "existing", "app")
    const c = await opp(pj, "c:PJ-19", ["PJ-19"], `https://www.pranajiva.in/rituals/herbal-hair-cleansing`, "common_gap", "existing", "api", "ritual")
    const f = await opp(pj, "claim:PJ-07", ["PJ-07"], HAIR, "unresolved_claim")
    const n = await opp(pj, "c:PJ-24", ["PJ-24"], null, "common_gap", "new", "api", "brand")
    const x = await opp(pj, "ext:PJ-23", ["PJ-23"], null, "authority_gap", "external", "api", "corporate")
    const p11 = await opp(pj, "c:PJ-11", ["PJ-11"], null, "common_gap", "unknown")
    const q = await interventionProposals(pj)
    const group = q.proposals.find((g) => g.suggestedAction === "content" && g.target === HAIR)!
    expect(group.opportunities.map((o) => o.id).sort()).toEqual([a, b, c].sort())
    expect(group).toMatchObject({ promptKeys: ["PJ-07", "PJ-19"], counts: { api: 2, app: 1 }, priority: 1, noConfidentPage: false })
    expect(q.proposals.find((g) => g.opportunities.some((o) => o.id === f))).toMatchObject({ actionType: "factual", priority: 0, target: HAIR })
    expect(q.proposals.find((g) => g.opportunities.some((o) => o.id === n))).toMatchObject({ noConfidentPage: true, target: null })
    expect(q.proposals.find((g) => g.opportunities.some((o) => o.id === x))).toMatchObject({ actionType: "external_authority", sprint5: true })
    expect(q.proposals.find((g) => g.opportunities.some((o) => o.id === p11))).toMatchObject({ actionType: "business_decision", decisionNeeded: expect.stringMatching(/owner decision/) })
    expect(q.proposals[0].priority).toBe(0)
    /* Sprint 5 work is one backlog group per kind, never one per question set, and never flagged as an owner decision. */
    const y = await opp(pj, "ext:PJ-11", ["PJ-11", "PJ-13"], null, "authority_gap", "external")
    const q2 = await interventionProposals(pj)
    const s5 = q2.proposals.filter((g) => g.sprint5)
    expect(s5).toHaveLength(1)
    expect(s5[0]).toMatchObject({ actionType: "external_authority", decisionNeeded: null })
    expect(s5[0].opportunities.map((o) => o.id).sort()).toEqual([x, y].sort())
    /* A price-led question goes to the Catalogue first. */
    const p12 = await opp(pj, "c:PJ-12", ["PJ-12"], null, "common_gap", "unknown")
    expect((await interventionProposals(pj)).proposals.find((g) => g.opportunities.some((o) => o.id === p12))).toMatchObject({ actionType: "catalogue" })
    expect((await db().query(`SELECT COUNT(*)::int AS n FROM geo.interventions`)).rows[0].n).toBe(0)
    expect((await db().query(`SELECT COUNT(*)::int AS n FROM geo.opportunities WHERE status <> 'proposed'`)).rows[0].n).toBe(0)
  })

  it("an opportunity already in an open improvement is not proposed again; a matching page is offered as 'link to IV-n'; other sites never appear", async () => {
    const a = await opp(pj, "c:PJ-07", ["PJ-07"], HAIR)
    const b = await opp(pj, "c:PJ-19", ["PJ-19"], HAIR)
    await opp(cf, "c:CF", ["CF-01"], "https://crossfriend.in/x")
    const iv = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], opportunityIds: [a] }, BY)
    const q = await interventionProposals(pj)
    expect(q.alreadyLinked).toEqual([{ opportunityId: a, promptKeys: ["PJ-07"], improvement: { id: iv.id, number: 1 } }])
    expect(q.proposals).toHaveLength(1)
    expect(q.proposals[0]).toMatchObject({ reuse: { number: 1 }, opportunities: [{ id: b }] })
    expect(q.opportunities).toBe(2)
  })

  it("a created improvement carries a rules-made brief (intent, coverage, editorial rules, checklist, metrics)", async () => {
    const a = await opp(pj, "c:PJ-07", ["PJ-07"], HAIR)
    const iv = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], opportunityIds: [a] }, BY)
    const d = await interventionDetail(pj, iv.id)
    expect(d.intervention.brief).toMatchObject({
      intents: [{ key: "PJ-07", intent: "product_purchase" }],
      evidence: { opportunities: 1, byCohort: { api: 1 } },
      editorial: expect.arrayContaining([expect.stringMatching(/approved research/)]),
      checklist: expect.arrayContaining([expect.stringMatching(/answers the question directly/)]),
      decisionNeeded: null,
    })
  })
})

describe("4B — links to Research, CMS, Catalogue, Team Board and website work", () => {
  const cms = (docs: any[]) => (async (url: string) => {
    expect(String(url)).toContain("drafts.**")
    return { ok: true, status: 200, json: async () => ({ result: docs }) }
  }) as unknown as typeof fetch
  const DOC = { _id: "article-hair", _type: "article", _rev: "r1", _updatedAt: "2026-12-01T00:00:00Z", slug: "herbal-hair-wash", title: "Herbal hair wash" }

  it("each link is checked against its source; another brand's product, a non-task message and unpublished documents are refused; history kept", async () => {
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [SHOP, "https://pranajiva.in/knowledge/herbal-hair-wash"] }, BY)
    await setRef(pj, id, { kind: "research", key: "PJ-C05-T012", title: "Herbal hair cleansing" }, BY)
    await expect(setRef(pj, id, { kind: "research", key: "not a key!" }, BY)).rejects.toThrow(/research topic key/)
    await setRef(pj, id, { kind: "catalogue", handle: "herbal-hair-cleanse-powder" }, BY)
    await expect(setRef(pj, id, { kind: "catalogue", handle: "chocolate-cake" }, BY)).rejects.toThrow(/No product of this brand/)
    await setRef(pj, id, { kind: "cms", slug: "herbal-hair-wash" }, BY, cms([DOC]))
    await expect(setRef(pj, id, { kind: "cms", slug: "draft-only" }, BY, cms([]))).rejects.toThrow(/Drafts cannot be linked/)
    await setRef(pj, id, { kind: "board", id: TASK }, BY)
    await expect(setRef(pj, id, { kind: "board", id: NOTE }, BY)).rejects.toThrow(/not a task/)
    await setRef(pj, id, { kind: "website", refKind: "commit", value: "707d3b6", url: "https://github.com/x/y/commit/707d3b6" }, BY)
    await expect(setRef(pj, id, { kind: "website", refKind: "commit", value: "a", url: "http://insecure" }, BY)).rejects.toThrow(/https/)
    await expect(setRef(pj, id, { kind: "board", id: TASK }, BY)).rejects.toThrow(/already linked/)

    await db().query(`UPDATE crossfriend.team_messages SET is_done = TRUE, done_at = NOW() WHERE id = $1`, [TASK])
    const v = await refsView(pj, id, cms([{ ...DOC, _rev: "r2", _updatedAt: "2026-12-05T00:00:00Z" }]))
    expect(v.refs.board[0]).toMatchObject({ key: TASK, live: { done: true, dueOn: "2026-12-20" } })
    expect(v.refs.cms[0]).toMatchObject({ key: "article-hair", url: "https://pranajiva.in/knowledge/herbal-hair-wash", live: { changedSinceLink: true } })
    expect(v.refs.catalogue[0]).toMatchObject({ handle: "herbal-hair-cleanse-powder", live: { status: "published" } })
    expect(v.suggestions).toEqual([])
    await setRef(pj, id, { kind: "research", remove: true, key: "PJ-C05-T012" }, BY)
    const events = (await interventionDetail(pj, id)).events.filter((e) => e.kind === "refs")
    expect(events).toHaveLength(6)
    expect(events.at(-1)).toMatchObject({ before: { kind: "research", key: "PJ-C05-T012" }, after: null })
    /* Nothing in the Catalogue or on the Board was written. */
    expect((await db().query(`SELECT title FROM product WHERE id = 'prod_pj'`)).rows[0].title).toBe("Herbal Hair Cleanse Powder")
  })

  it("pages suggest their own links: a /shop/ page its product, a /knowledge/ page its CMS document", async () => {
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [SHOP, "https://pranajiva.in/knowledge/herbal-hair-wash"] }, BY)
    const v = await refsView(pj, id, cms([]))
    expect(v.suggestions.map((s) => [s.kind, s.input])).toEqual([
      ["cms", { slug: "herbal-hair-wash" }],
      ["catalogue", { handle: "herbal-hair-cleanse-powder" }],
    ])
  })
})

describe("4C part 2 — is the change on the live page", () => {
  async function page(over: Record<string, unknown> = {}) {
    const p = { status: 200, canonical: HAIR, in_sitemap: true, robots: null, content_sha256: "b".repeat(64), checked_at: new Date(), ...over }
    await db().query(`DELETE FROM seo.pages WHERE url = $1`, [HAIR])
    await db().query(`INSERT INTO seo.pages (site_id, url, status, canonical, in_sitemap, robots, content_sha256, checked_at, title, words) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Hair', 600)`, [
      pj,
      HAIR,
      p.status,
      p.canonical,
      p.in_sitemap,
      p.robots,
      p.content_sha256,
      p.checked_at,
    ])
  }
  async function live(at = new Date(Date.now() - 3600000)) {
    await db().query(`INSERT INTO seo.page_versions (site_id, url, content_sha256, first_seen_at) VALUES ($1, $2, $3, NOW() - INTERVAL '2 days')`, [pj, HAIR, "a".repeat(64)])
    await page({ content_sha256: "a".repeat(64), checked_at: new Date(Date.now() - 2 * 86400000) })
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "cited", promptKeys: ["PJ-07"] }, BY)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    await setStatus(pj, id, { status: "implemented", implementedAt: at.toISOString(), changeSummary: "New answer", revision: "abc" }, BY)
    return id
  }

  it("awaiting until the next daily check; then a new fingerprint passes; the same text fails for a content change", async () => {
    const id = await live()
    expect(await verificationChecks(pj, id)).toMatchObject({ summary: "awaiting", pages: [{ checks: { crawl: { state: "awaiting" } } }] })
    await page({ content_sha256: "a".repeat(64) })
    expect((await verificationChecks(pj, id)).pages[0].checks.content).toMatchObject({ state: "fail" })
    await db().query(`INSERT INTO seo.page_versions (site_id, url, content_sha256, first_seen_at) VALUES ($1, $2, $3, NOW())`, [pj, HAIR, "b".repeat(64)])
    await page()
    const c = await verificationChecks(pj, id)
    expect(c).toMatchObject({ summary: "pass", pages: [{ checks: { status: { state: "pass" }, canonical: { state: "pass" }, sitemap: { state: "pass" }, indexable: { state: "pass" }, content: { state: "pass" } } }] })
  })

  it("a failing check blocks 'verified' unless a person overrides it with a reason; the checks are frozen with the verification", async () => {
    const id = await live()
    await db().query(`INSERT INTO seo.page_versions (site_id, url, content_sha256, first_seen_at) VALUES ($1, $2, $3, NOW())`, [pj, HAIR, "b".repeat(64)])
    await page({ robots: "noindex" })
    await expect(setStatus(pj, id, { status: "verified", note: "looked" }, BY)).rejects.toThrow(/Marked noindex/)
    await setStatus(pj, id, { status: "verified", note: "noindex is the staging header, live page is indexable", override: true }, BY)
    const v = (await interventionDetail(pj, id)).snapshots.find((s) => s.milestone === "verification")!
    expect((v.body as any).checks).toMatchObject({ summary: "fail", pages: [{ checks: { indexable: { state: "fail" } } }] })
  })

  it("implemented, verified, indexed and cited are separate stages, each with its own evidence", async () => {
    await observe(["PJ-07"], "2026-11-30")
    const id = await live(new Date())
    let s = (await verificationChecks(pj, id)).stages as any
    expect(s).toMatchObject({ implemented: { at: expect.any(String) }, verified: { at: null }, indexed: [{ state: "not_seen" }], cited: { at: null, observationsSinceChange: 0 } })
    await db().query(`INSERT INTO seo.index_inspections (site_id, url, inspected_at, verdict, coverage_state, last_crawl_at) VALUES ($1, $2, NOW(), 'PASS', 'Submitted and indexed', NOW())`, [pj, HAIR])
    citeAfter = true
    await observe(["PJ-07"], "2026-12-07")
    s = (await verificationChecks(pj, id)).stages
    expect(s).toMatchObject({ indexed: [{ state: "indexed_after_change" }], cited: { at: expect.any(String), provider: "openai" } })
  })
})

describe("4E — before and after", () => {
  it("labels: counts decide, small samples are 'insufficient', opposite directions are 'mixed'", () => {
    expect(combine([1, 0])).toBe("improved")
    expect(combine([1, -1])).toBe("mixed")
    expect(combine([0, 0])).toBe("unchanged")
    expect(combine([])).toBe("insufficient")
    expect(rateDir({ num: 0, den: 2 }, { num: 1, den: 2 })).toBe(1)
    expect(rateDir({ num: 0, den: 0 }, { num: 1, den: 2 })).toBeNull()
  })

  it("search: equal final-day windows either side of the go-live day (that day left out); insufficient until the data is final", async () => {
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "x" }, BY)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    const changeDay = dayStr(-20)
    await setStatus(pj, id, { status: "implemented", implementedAt: `${changeDay}T10:00:00Z`, changeSummary: "x" }, BY)
    for (let i = -30; i <= -3; i++) {
      const d = dayStr(i)
      const imp = d < changeDay ? 10 : d > changeDay ? 20 : 999
      await db().query(
        `INSERT INTO seo.search_metrics (site_id, source, data_date, dimension, page, query, clicks, impressions, position, data_state) VALUES ($1, 'google', $2, 'total', '', '', 9, 99, 5, 'final'), ($1, 'google', $2, 'page', $3, '', 1, $4, 5, 'final')`,
        [pj, d, `${HAIR}/`, imp]
      )
    }
    const w7 = await evaluate(pj, id, 7)
    expect((w7 as any).search.google).toMatchObject({ complete: true, pages: [{ before: { impressions: 70, daysWithData: 7 }, after: { impressions: 140 }, label: "improved" }] })
    const w28 = await evaluate(pj, id, 28)
    expect((w28 as any).search.google).toMatchObject({ complete: false, pages: [{ label: "insufficient", why: expect.stringMatching(/Final data only reaches/) }] })
    expect((w28 as any).search.bing.pages[0].label).toBe("insufficient")
  })

  it("AI answers: the Nth weekly observation after the change against the frozen baseline, per engine; never a new call", async () => {
    await observe(["PJ-07"], "2026-11-30")
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "cited", promptKeys: ["PJ-07"] }, BY)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    await setStatus(pj, id, { status: "implemented", implementedAt: new Date().toISOString(), changeSummary: "x" }, BY)
    const before = calls
    let w = (await evaluate(pj, id, 7)) as any
    expect(w.geo[0]).toMatchObject({ provider: "openai", label: "insufficient", why: expect.stringMatching(/1st weekly observation/) })
    expect(w.blockers).toEqual(expect.arrayContaining([expect.stringMatching(/schedule is off/), expect.stringMatching(/Not verified/)]))
    expect(calls).toBe(before)
    citeAfter = true
    await observe(["PJ-07"], "2026-12-07")
    w = await evaluate(pj, id, 7)
    expect(w.geo[0]).toMatchObject({ label: "improved", before: { citesTarget: { num: 0, den: 1 } }, after: { citesTarget: { num: 1, den: 1 }, brandNamed: { num: 1, den: 1 } } })
    expect(((await evaluate(pj, id, 14)) as any).geo[0]).toMatchObject({ label: "insufficient", why: expect.stringMatching(/2nd weekly observation after the change; 1 so far/) })
  })

  it("a model change after the change is a cohort break: shown, not compared through", async () => {
    await observe(["PJ-07"], "2026-11-30")
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "cited", promptKeys: ["PJ-07"] }, BY)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    await setStatus(pj, id, { status: "implemented", implementedAt: new Date().toISOString(), changeSummary: "x" }, BY)
    citeAfter = true
    await observe(["PJ-07"], "2026-12-07", "gpt-4.1-nano")
    expect(((await evaluate(pj, id, 7)) as any).geo[0]).toMatchObject({ label: "insufficient", why: expect.stringMatching(/Model or search policy changed \(gpt-4.1-mini → gpt-4.1-nano\)/) })
  })

  it("due windows freeze once, hourly; a second run changes nothing; later data never alters a frozen window; the weekly digest lists follow-ups", async () => {
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "x" }, BY)
    await setStatus(pj, id, { status: "approved", note: "go" }, BY)
    await setStatus(pj, id, { status: "implemented", implementedAt: new Date(Date.now() - 40 * 86400000).toISOString(), changeSummary: "x" }, BY)
    const digest = await improvementsDigest(pj)
    expect(digest.followUps[0]).toMatchObject({ number: 1, items: ["verify the change on the live page", "7-day comparison due", "14-day comparison due", "28-day comparison due"] })
    expect((await freezeDueEvaluations()).map((f) => f.milestone).sort()).toEqual(["day14", "day28", "day7"])
    expect(await freezeDueEvaluations()).toEqual([])
    const first = (await impactView(pj, id)).frozen.find((f) => f.milestone === "day7")!
    await db().query(
      `INSERT INTO seo.search_metrics (site_id, source, data_date, dimension, page, query, clicks, impressions, position, data_state) VALUES ($1, 'google', $2, 'page', $3, '', 5, 500, 3, 'final')`,
      [pj, dayStr(-36), HAIR]
    )
    const again = (await impactView(pj, id)).frozen.find((f) => f.milestone === "day7")!
    expect(again.sha256).toBe(first.sha256)
    expect((await improvementsDigest(pj)).outcomes[0]).toMatchObject({ number: 1, milestone: expect.stringMatching(/^day/) })
    const ev = (await interventionDetail(pj, id)).events.filter((e) => e.kind === "evaluation")
    expect(ev).toHaveLength(3)
  })

  it("overlapping changes on the same page are named in the comparison", async () => {
    const a = await createIntervention(pj, { title: "Content", actionType: "content", targets: [HAIR], expectedOutcome: "x" }, BY)
    await createIntervention(pj, { title: "Links", actionType: "internal_links", targets: [HAIR], expectedOutcome: "x" }, BY)
    await setStatus(pj, a.id, { status: "approved", note: "go" }, BY)
    await setStatus(pj, a.id, { status: "implemented", implementedAt: new Date().toISOString(), changeSummary: "x" }, BY)
    expect(((await evaluate(pj, a.id, 7)) as any).overlaps).toEqual([expect.objectContaining({ number: 2, title: "Links" })])
  })

  it("closing records the owner's decision; reopening clears it", async () => {
    const { id } = await createIntervention(pj, { title: "Hair", actionType: "content", targets: [HAIR], expectedOutcome: "x" }, BY)
    await expect(setStatus(pj, id, { status: "closed", note: "done" }, BY)).rejects.toThrow(/Choose the decision/)
    await setStatus(pj, id, { status: "closed", note: "Not worth it now", closeDecision: "withdrawn" }, BY)
    expect((await interventionDetail(pj, id)).intervention.closeDecision).toBe("withdrawn")
    await setStatus(pj, id, { reopen: true, note: "Back on" }, BY)
    expect((await interventionDetail(pj, id)).intervention.closeDecision).toBeNull()
  })
})
