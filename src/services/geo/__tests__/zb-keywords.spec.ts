import { close, db, rebuild, reset, siteId } from "../__testkit__"
import {
  addAlias,
  addWatch,
  archiveWatch,
  brandMatcher,
  clustersView,
  competitorGaps,
  contentMap,
  decayView,
  discover,
  importDemand,
  intentOf,
  internalLinks,
  keywordReadiness,
  keywordWeek,
  languageOf,
  normalizeQuery,
  overlapView,
  performanceView,
  retireCluster,
  reviewCandidate,
  saveCluster,
  updateWatch,
  watchlistView,
} from "../../seo/keywords"
import { parsePage } from "../../seo/parse"
import { readinessView } from "../readiness"
import { weeklyReport, WEEKLY_VERSION } from "../weekly"

/**
 * Suite ZB — Sprint 6F Keyword & Content Intelligence. Everything is read from rows the existing imports
 * and crawl already store (seo.search_metrics, seo.pages, seo.page_links, geo.*). No network, no provider.
 */

const BY = "66666666-6666-4666-8666-666666666666"
const H = "https://pranajiva.in"
let pj: string

const days = (from: string, to: string) => {
  const out: string[] = []
  for (let d = Date.parse(`${from}T00:00:00Z`); d <= Date.parse(`${to}T00:00:00Z`); d += 864e5) out.push(new Date(d).toISOString().slice(0, 10))
  return out
}

async function metric(source: string, date: string, dimension: string, page: string, query: string, clicks: number, impressions: number, position: number | null, state = "final") {
  await db().query(
    `INSERT INTO seo.search_metrics (site_id, source, data_date, dimension, page, query, clicks, impressions, position, data_state) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (site_id, source, data_date, dimension, page, query) DO UPDATE SET clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions, position = EXCLUDED.position, data_state = EXCLUDED.data_state`,
    [pj, source, date, dimension, page, query, clicks, impressions, position, state]
  )
}
/** A site-level total row for every day in range (so a window "has data"). */
async function totals(source: string, from: string, to: string, impressions = 100, clicks = 5, state = "final") {
  for (const d of days(from, to)) await metric(source, d, "total", "", "", clicks, impressions, null, state)
}
async function page(url: string, title: string, extra: { robots?: string; canonical?: string; headings?: string[]; excerpt?: string } = {}) {
  await db().query(
    `INSERT INTO seo.pages (site_id, url, status, in_sitemap, title, robots, canonical, headings, text_excerpt) VALUES ($1, $2, 200, TRUE, $3, $4, $5, $6, $7) ON CONFLICT (site_id, url) DO NOTHING`,
    [pj, url, title, extra.robots ?? null, extra.canonical ?? null, extra.headings ?? [], extra.excerpt ?? null]
  )
}

beforeAll(async () => {
  await rebuild()
  pj = await siteId()
})
beforeEach(async () => {
  await reset({ brandAliases: ["PranaJiva", "Prana Jiva"] })
  await db().query(`DELETE FROM seo.search_metrics WHERE site_id = $1`, [pj])
  await db().query(`DELETE FROM seo.page_links WHERE site_id = $1`, [pj])
  await db().query(`DELETE FROM seo.page_versions WHERE site_id = $1`, [pj])
  await db().query(`DELETE FROM seo.pages WHERE site_id = $1`, [pj])
})
afterAll(close)

describe("6F classification", () => {
  it("normalises queries without changing meaning, and keeps Devanagari as written", () => {
    expect(normalizeQuery("  Amla​  Hair   OIL ")).toBe("amla hair oil")
    expect(normalizeQuery("आंवला  तेल")).toBe("आंवला तेल")
  })

  it("detects English, Hindi, Hinglish and mixed script; one Hindi-looking word is unknown, not forced", () => {
    expect(languageOf("amla hair oil benefits")).toBe("en")
    expect(languageOf("आंवला तेल के फायदे")).toBe("hi")
    expect(languageOf("amla tel ke fayde")).toBe("hinglish")
    expect(languageOf("baal ke liye amla")).toBe("hinglish")
    expect(languageOf("amla तेल")).toBe("mixed")
    expect(languageOf("amla tel")).toBe("unknown")
    expect(languageOf("12345")).toBe("unknown")
  })

  it("suggests intent by rule; B2B wins; several intents are unknown; branded with no other signal is navigational", () => {
    expect(intentOf("how to use reetha", false).intent).toBe("informational")
    expect(intentOf("buy reetha powder online", false).intent).toBe("transactional")
    expect(intentOf("best herbal shampoo", false).intent).toBe("commercial")
    expect(intentOf("corporate ayurveda workshop", false).intent).toBe("b2b")
    expect(intentOf("best price to buy amla", false)).toMatchObject({ intent: "unknown", matched: expect.arrayContaining(["commercial", "transactional"]) })
    expect(intentOf("pranajiva", true).intent).toBe("navigational")
    expect(intentOf("amla kaise lagaye", false).intent).toBe("informational")
  })

  it("brand detection matches on word boundaries, not inside other words", () => {
    const b = brandMatcher(["PranaJiva", "Prana Jiva"])
    expect(b("pranajiva neem powder")).toBe(true)
    expect(b("prana jiva reviews")).toBe(true)
    expect(b("pranajivan yoga")).toBe(false)
  })
})

describe("6F performance", () => {
  it("keeps Google and Bing apart, weights CTR and position by impressions, and takes site totals from total rows", async () => {
    await totals("google", "2026-11-03", "2026-11-30", 50, 2)
    await totals("bing", "2026-11-03", "2026-11-30", 10, 0)
    await metric("google", "2026-11-20", "query", "", "amla hair oil", 1, 10, 4)
    await metric("google", "2026-11-21", "query", "", "Amla  Hair Oil", 3, 30, 8) /* same identity, another spelling */
    await metric("google", "2026-11-21", "page_query", `${H}/shop/amla-oil`, "amla hair oil", 3, 30, 8)
    await metric("bing", "2026-11-21", "query", "", "amla hair oil", 0, 7, 3)
    const g = await performanceView(pj, { engine: "google", days: 28 })
    expect(g.window).toMatchObject({ from: "2026-11-03", to: "2026-11-30" })
    const row = g.rows.find((r: any) => r.normalized === "amla hair oil")!
    expect(row.queries).toEqual(["Amla  Hair Oil", "amla hair oil"])
    expect(row).toMatchObject({ clicks: 4, impressions: 40, ctr: 0.1, position: 7, language: "en", branded: false })
    expect(row.pages[0]).toMatchObject({ url: `${H}/shop/amla-oil`, impressions: 30 })
    expect(g.totals).toMatchObject({ clicks: 56, impressions: 1400 })
    /* No data in the previous 28 days: nothing is compared, nothing is "new". */
    expect(row.previous).toBeNull()
    expect(row.status).toBe("no comparison")
    const b = await performanceView(pj, { engine: "bing", days: 28 })
    expect(b.rows.find((r: any) => r.normalized === "amla hair oil")).toMatchObject({ impressions: 7, position: 3 })
  })

  it("compares equal windows only when the earlier one has data, and leaves provisional days out of final", async () => {
    await totals("google", "2026-10-06", "2026-11-30")
    await metric("google", "2026-10-20", "query", "", "reetha powder", 0, 10, 12)
    await metric("google", "2026-11-20", "query", "", "reetha powder", 1, 30, 9)
    await metric("google", "2026-11-21", "query", "", "neem powder uses", 0, 5, 15)
    await metric("google", "2026-12-01", "query", "", "shikakai benefits", 0, 99, 5, "fresh")
    const g = await performanceView(pj, { engine: "google", days: 28 })
    const by = Object.fromEntries(g.rows.map((r: any) => [r.normalized, r]))
    expect(by["reetha powder"]).toMatchObject({ status: "rising", previous: { impressions: 10 } })
    expect(by["neem powder uses"]).toMatchObject({ status: "new", previous: { impressions: 0, ctr: null } })
    expect(by["shikakai benefits"]).toBeUndefined()
    const fresh = await performanceView(pj, { engine: "google", state: "fresh" })
    expect(fresh.rows.map((r: any) => r.normalized)).toEqual(["shikakai benefits"])
    expect(fresh.window?.prevFrom).toBeNull()
  })

  it("says so when nothing is imported, and filters by intent, language, brand and topic", async () => {
    expect((await performanceView(pj, { engine: "google" })).note).toMatch(/No final Google search data/)
    await totals("google", "2026-11-03", "2026-11-30")
    for (const q of ["buy reetha powder", "reetha ke fayde", "pranajiva", "corporate ayurveda workshop"]) await metric("google", "2026-11-25", "query", "", q, 0, 5, 9)
    expect((await performanceView(pj, { intent: "transactional" })).rows.map((r: any) => r.normalized)).toEqual(["buy reetha powder"])
    expect((await performanceView(pj, { language: "hinglish" })).rows.map((r: any) => r.normalized)).toEqual(["reetha ke fayde"])
    expect((await performanceView(pj, { branded: "yes" })).rows.map((r: any) => r.normalized)).toEqual(["pranajiva"])
    expect((await performanceView(pj, { intent: "b2b" })).rows[0].topic).toMatchObject({ key: expect.stringMatching(/^PJ-2[12]$/) })
  })
})

describe("6F watchlist", () => {
  it("follows a phrase once, sums person-linked variants, keeps history append-only, archives with a reason", async () => {
    await totals("google", "2026-11-03", "2026-11-30")
    await metric("google", "2026-11-25", "query", "", "amla oil", 2, 20, 6)
    await metric("google", "2026-11-25", "query", "", "amla tel", 1, 10, 9)
    const a = await addWatch(pj, { phrase: "Amla Oil", priority: 0, preferredUrl: `${H}/shop/amla-oil` }, BY)
    expect(a.existed).toBe(false)
    expect((await addWatch(pj, { phrase: "amla  oil" }, BY)).existed).toBe(true)
    await addAlias(pj, a.id, "amla tel", BY)
    await expect(addWatch(pj, { phrase: "Amla Tel" }, BY)).rejects.toThrow(/variant of/)
    await expect(addWatch(pj, { phrase: "x", preferredUrl: "/shop" }, BY)).rejects.toThrow(/full address/)
    const w = await watchlistView(pj)
    const item: any = w.items[0]
    expect(item.performance.google[28].current).toMatchObject({ clicks: 3, impressions: 30, position: 7 })
    expect(item.performance.google[28].previous).toBeNull()
    expect(item.performance.bing[28]).toEqual({ state: "no data" })
    expect(item.aliases.map((x: any) => x.phrase)).toEqual(["amla tel"])
    await updateWatch(pj, a.id, { intent: "transactional" }, BY)
    await expect(archiveWatch(pj, a.id, "", BY)).rejects.toThrow(/why/)
    await archiveWatch(pj, a.id, "Season over", BY)
    expect((await watchlistView(pj)).items).toHaveLength(0)
    expect((await watchlistView(pj, true)).items[0]).toMatchObject({ status: "archived", intent: "transactional" })
    const { rows: ev } = await db().query(`SELECT object, action FROM geo.keyword_events WHERE site_id = $1 ORDER BY at`, [pj])
    expect(ev.map((e) => `${e.object}:${e.action}`)).toEqual(["watch:added", "alias:linked", "watch:edited", "watch:archived"])
    await expect(db().query(`DELETE FROM geo.keyword_events WHERE site_id = $1`, [pj])).rejects.toThrow()
  })

  it("an unobserved phrase is labelled unobserved, never zero volume", async () => {
    await addWatch(pj, { phrase: "ubtan for bride" }, BY)
    const item: any = (await watchlistView(pj)).items[0]
    expect(item.availability).toMatch(/^unobserved/)
    expect(item.firstObserved).toBeNull()
  })
})

describe("6F discovery and review", () => {
  beforeEach(async () => {
    await totals("google", "2026-10-06", "2026-11-30")
    await page(`${H}/shop/reetha-powder`, "Reetha Powder | PranaJiva", { headings: ["Reetha powder for hair"] })
    await page(`${H}/knowledge/amla-for-hair`, "Amla for hair", { headings: ["How amla is used in hair care"] })
    await metric("google", "2026-10-20", "query", "", "reetha powder", 0, 10, 12)
    await metric("google", "2026-11-20", "query", "", "reetha powder", 1, 40, 14)
    await metric("google", "2026-11-22", "query", "", "how to use amla for hair growth", 0, 6, 25)
  })

  it("lists observed candidates with provenance and labels rule-made variants as suggestions, with no volume claimed", async () => {
    const d = await discover(pj, { seed: "reetha" })
    const kinds = d.candidates.map((c) => `${c.source}:${c.kind}:${c.normalized}`)
    expect(kinds).toEqual(expect.arrayContaining(["observed_search:rising:reetha powder", "observed_search:position 11–20:reetha powder", "internal_suggested:suggested variant (Hinglish):reetha ke fayde"]))
    const rising = d.candidates.find((c) => c.kind === "rising")!
    expect(rising.provenance).toMatch(/Google Search Console, final days 2026-11-03 to 2026-11-30/)
    expect(rising.targetPage?.url).toBe(`${H}/shop/reetha-powder`)
    const variant = d.candidates.find((c) => c.kind.startsWith("suggested variant"))!
    expect(variant.observed).toBeNull()
    expect(variant.why).toMatch(/not observed/)
    expect(d.notes.join(" ")).toMatch(/No search volume/)
    expect(d.notes.join(" ")).toMatch(/Bing: no final data/)
    const q = await discover(pj, {})
    expect(q.candidates.some((c) => c.kind === "question" && c.normalized === "how to use amla for hair growth")).toBe(true)
  })

  it("reject and defer need a reason; watch adds it to the watchlist; decisions persist on the candidate", async () => {
    const c = (await discover(pj, { seed: "reetha" })).candidates.find((x) => x.kind === "rising")!
    await expect(reviewCandidate(pj, { key: c.key, phrase: c.phrase, source: c.source, decision: "rejected" }, BY)).rejects.toThrow(/why/)
    await reviewCandidate(pj, { key: c.key, phrase: c.phrase, source: c.source, decision: "watched" }, BY)
    const again = (await discover(pj, { seed: "reetha" })).candidates.find((x) => x.key === c.key)!
    expect(again.review?.decision).toBe("watched")
    expect((await watchlistView(pj)).items[0]).toMatchObject({ phrase: "reetha powder", origin: "observed" })
    expect((await reviewCandidate(pj, { key: c.key, phrase: c.phrase, source: c.source, decision: "watched" }, BY)).unchanged).toBe(true)
  })

  it("propose opens one improvement through the Improvements register and links an equivalent open one instead of duplicating", async () => {
    const cands = (await discover(pj, { seed: "reetha" })).candidates
    const a = cands.find((x) => x.kind === "rising")!
    const b = cands.find((x) => x.kind === "position 11–20")!
    await expect(reviewCandidate(pj, { key: a.key, phrase: a.phrase, source: a.source, decision: "proposed" }, BY)).rejects.toThrow(/Choose the page/)
    const r1 = await reviewCandidate(pj, { key: a.key, phrase: a.phrase, source: a.source, decision: "proposed", targetUrl: `${H}/shop/reetha-powder` }, BY)
    const r2 = await reviewCandidate(pj, { key: b.key, phrase: b.phrase, source: b.source, decision: "proposed", targetUrl: `${H}/shop/reetha-powder` }, BY)
    expect(r1.interventionId).toBeTruthy()
    expect(r2.interventionId).toBe(r1.interventionId)
    const { rows } = await db().query(`SELECT status, action_type, expected_outcome FROM geo.interventions WHERE site_id = $1`, [pj])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: "proposed", action_type: "content" })
    expect(rows[0].expected_outcome).toMatch(/not guaranteed/)
  })

  it("owner-supplied research keeps its source, unit, period and region; a Trends index above 100 is refused", async () => {
    await expect(importDemand(pj, { source: "google_trends", note: "Trends: reetha vs shikakai, India, 12 months", periodFrom: "2025-12-01", periodTo: "2026-11-30", region: "India", csv: "reetha,140" }, BY)).rejects.toThrow(/0–100/)
    await expect(importDemand(pj, { source: "google_trends", note: "", periodFrom: "2025-12-01", periodTo: "2026-11-30", region: "India", csv: "reetha,40" }, BY)).rejects.toThrow(/Describe/)
    const r = await importDemand(pj, { source: "google_trends", note: "Trends: reetha vs shikakai, India, 12 months", periodFrom: "2025-12-01", periodTo: "2026-11-30", region: "India", csv: "phrase,value_low,value_high\nreetha powder,40\nshikakai,20,35" }, BY)
    expect(r).toMatchObject({ rows: 2, metric: "trends_index" })
    const d = await discover(pj, { seed: "shikakai" })
    const c = d.candidates.find((x) => x.key.startsWith("owner_supplied:google_trends:") && x.normalized === "shikakai")!
    expect(c.kind).toMatch(/relative/)
    expect(c.why).toMatch(/not monthly volume/)
    expect(c.provenance).toMatch(/2025-12-01 to 2026-11-30, India/)
  })
})

describe("6F seasonal calendar (PranaJiva Ritucharya 2027)", () => {
  it("offers the next calendar months as planned seasonal ideas — English, Hindi and Hinglish — never as a measured trend", async () => {
    const d = await discover(pj, { now: new Date("2026-12-03T06:00:00Z"), max: 200 })
    const cal = d.candidates.filter((c) => c.key.startsWith("owner_supplied:calendar:"))
    expect(new Set(cal.map((c) => c.date))).toEqual(new Set(["2027-01-01", "2027-02-01"]))
    const by = Object.fromEntries(cal.map((c) => [c.normalized, c]))
    expect(by["shishir ritucharya"]).toMatchObject({ kind: "seasonal plan (2027-01)", observed: null, language: "en" })
    expect(by["shishir ritucharya"].provenance).toMatch(/Ritucharya.*2027-01-01 to 2027-01-31 \(पौष \/ माघ; शिशिर की ओर संक्रमण\)/)
    expect(by["shishir ritucharya"].why).toMatch(/Not a measured rising trend/)
    expect(by["paush me dhaniya kyu nahi khate"].language).toBe("hinglish")
    expect(by["पौष में क्या नहीं खाना चाहिए"].language).toBe("hi")
    expect(by["phalgun me chana kyu nahi khate"].date).toBe("2027-02-01")
    expect(d.notes.join(" ")).toMatch(/planned, not measured/)
    /* A watched or decided idea keeps its decision. */
    await reviewCandidate(pj, { key: by["shishir ritucharya"].key, phrase: "shishir ritucharya", source: "owner_supplied", decision: "watched" }, BY)
    const again = (await discover(pj, { now: new Date("2026-12-03T06:00:00Z"), max: 200 })).candidates.find((c) => c.normalized === "shishir ritucharya")!
    expect(again.review?.decision).toBe("watched")
    expect((await watchlistView(pj)).items[0]).toMatchObject({ phrase: "shishir ritucharya", origin: "discovery" })
  })

  it("outside the calendar's year it says so instead of guessing; the weekly section lists what is coming up", async () => {
    const d = await discover(pj, { now: new Date("2026-06-01T06:00:00Z") })
    expect(d.candidates.some((c) => c.key.startsWith("owner_supplied:calendar:"))).toBe(false)
    expect(d.notes.join(" ")).toMatch(/calendar covers 2027/)
    const w = await keywordWeek(pj, new Date("2026-12-03T06:00:00Z"))
    expect(w.seasonalAhead.map((m) => [m.from, m.ritu])).toEqual([
      ["2027-01-01", "शिशिर की ओर संक्रमण"],
      ["2027-02-01", "शिशिर से वसंत की ओर"],
    ])
    expect(w.seasonalAhead[0].ideas).toBeGreaterThan(0)
    expect(w.openCandidates).toBe(0) /* calendar ideas are not "observed" candidates */
  })

  it("many observed queries never crowd out the planned ideas; the weekly count is not capped by the display limit", async () => {
    /* Production on 4 Dec 2026: 291 candidates, the first 60 all observed, so no seasonal idea was shown. */
    await totals("google", "2026-10-06", "2026-11-30")
    for (let i = 0; i < 12; i++) await metric("google", "2026-11-20", "query", "", `herbal powder number ${i} for skin`, 0, 20 + i, 12)
    const now = new Date("2026-12-03T06:00:00Z")
    const d = await discover(pj, { now, max: 5 })
    const shown = (s: string) => d.candidates.filter((c) => c.source === s).length
    expect(d.total).toBeGreaterThan(d.candidates.length)
    expect(shown("observed_search")).toBe(5)
    expect(shown("owner_supplied")).toBe(5)
    expect(d.candidates.filter((c) => c.key.startsWith("owner_supplied:calendar:")).every((c) => c.observed === null && !c.engine)).toBe(true)
    const all = await discover(pj, { now, all: true })
    const w = await keywordWeek(pj, now)
    expect(w.openCandidates).toBe(all.candidates.filter((c) => c.source.startsWith("observed") && !c.review).length)
    expect(w.openCandidates).toBeGreaterThan(5)
    expect(w.seasonalAhead.every((m) => m.ideas > 0 && m.undecided === m.ideas)).toBe(true)
    expect(w.reviewCandidates.every((c) => !c.kind.startsWith("seasonal"))).toBe(true)
  })
})

describe("6F content enhancements", () => {
  it("content map: suggested page beside the actual landing page; no confident match is a review item; branded left out", async () => {
    await totals("google", "2026-11-03", "2026-11-30")
    await page(`${H}/shop/reetha-powder`, "Reetha Powder", { headings: ["Reetha powder"] })
    await page(`${H}/login`, "Sign in")
    await metric("google", "2026-11-25", "query", "", "reetha powder", 1, 20, 6)
    await metric("google", "2026-11-25", "page_query", `${H}/`, "reetha powder", 1, 20, 6)
    await metric("google", "2026-11-25", "query", "", "kumkumadi tailam", 0, 8, 30)
    await metric("google", "2026-11-25", "query", "", "pranajiva", 4, 9, 1)
    await addWatch(pj, { phrase: "reetha powder", preferredUrl: `${H}/shop/reetha-powder` }, BY)
    const m = await contentMap(pj)
    const by = Object.fromEntries(m.rows.map((r: any) => [r.normalized, r]))
    expect(by["reetha powder"]).toMatchObject({ status: "preferred page set", mismatch: true })
    expect(by["reetha powder"].suggested[0].url).toBe(`${H}/shop/reetha-powder`)
    expect(by["reetha powder"].landing[0].url).toBe(`${H}/`)
    expect(by["kumkumadi tailam"].status).toMatch(/^no confident match — review \(not a mandatory new page\)/)
    expect(by["pranajiva"]).toBeUndefined()
  })

  it("clusters: suggested groups beside confirmed ones; a person confirms, edits and retires with a reason", async () => {
    await totals("google", "2026-09-02", "2026-11-30")
    for (const q of ["kumkumadi tailam uses", "kumkumadi tailam price", "abhyanga oil", "sesame oil for abhyanga"]) await metric("google", "2026-11-25", "query", "", q, 0, 5, 9)
    const v = await clustersView(pj)
    expect(v.suggestions.some((s) => s.name === "kumkumadi")).toBe(true)
    expect(v.notes[0]).toMatch(/No topical-authority score/)
    const { id } = await saveCluster(pj, { name: "Kumkumadi", members: ["Kumkumadi Tailam Uses", "kumkumadi tailam price"] }, BY)
    const v2 = await clustersView(pj)
    expect(v2.confirmed[0]).toMatchObject({ name: "Kumkumadi", members: ["kumkumadi tailam uses", "kumkumadi tailam price"], impressions: { google: 10, bing: 0 } })
    await expect(retireCluster(pj, id, "", BY)).rejects.toThrow(/why/)
    await retireCluster(pj, id, "Merged into skin care", BY)
    expect((await clustersView(pj)).confirmed[0].status).toBe("retired")
  })

  it("internal links: no evidence before the crawl stores links; afterwards, related pages that do not link yet", async () => {
    expect(await internalLinks(pj)).toMatchObject({ available: false, note: expect.stringMatching(/next daily SEO crawl/) })
    await page(`${H}/shop/reetha-powder`, "Reetha Powder", { headings: ["Reetha powder for hair wash"] })
    await page(`${H}/knowledge/reetha-hair-wash`, "How to wash hair with reetha", { headings: ["Reetha hair wash"] })
    await page(`${H}/knowledge/shikakai-vs-reetha`, "Shikakai vs reetha", { headings: ["Reetha and shikakai"] })
    await db().query(`INSERT INTO seo.page_links (site_id, from_url, to_url, anchor) VALUES ($1, $2, $3, 'Reetha powder')`, [pj, `${H}/knowledge/shikakai-vs-reetha`, `${H}/shop/reetha-powder`])
    const l = await internalLinks(pj)
    expect(l.available).toBe(true)
    const s = l.suggestions.find((x: any) => x.target === `${H}/shop/reetha-powder`)!
    expect(s.inboundLinks).toBe(1)
    expect(s.from.map((f: any) => f.url)).toContain(`${H}/knowledge/reetha-hair-wash`)
    expect(s.from.map((f: any) => f.url)).not.toContain(`${H}/knowledge/shikakai-vs-reetha`)
  })

  it("decay needs two complete 28-day windows, flags only material drops, and adds site and content context", async () => {
    await totals("google", "2026-10-20", "2026-11-30")
    expect((await decayView(pj)).available).toBe(false)
    await totals("google", "2026-10-06", "2026-11-30")
    await metric("google", "2026-10-15", "page", `${H}/knowledge/neem`, "", 2, 120, 9)
    await metric("google", "2026-11-15", "page", `${H}/knowledge/neem`, "", 0, 40, 14)
    await metric("google", "2026-10-15", "page", `${H}/knowledge/amla`, "", 2, 60, 9)
    await metric("google", "2026-11-15", "page", `${H}/knowledge/amla`, "", 2, 55, 9)
    await db().query(`INSERT INTO seo.page_versions (site_id, url, content_sha256, title, words, first_seen_at) VALUES ($1, $2, 'abc', 'Neem', 300, '2026-11-10')`, [pj, `${H}/knowledge/neem`])
    const d = await decayView(pj)
    expect(d.pages.map((p: any) => p.url)).toEqual([`${H}/knowledge/neem`])
    expect(d.pages[0]).toMatchObject({ label: "possible decay — review", change: -0.667, context: { siteChange: 0, contentChanged: "2026-11-10" } })
    expect(d.pages[0].context.season).toMatchObject({ before: "Sharad → Hemant", after: "Hemant", note: expect.stringMatching(/season changed/) })
  })

  it("overlap: several eligible pages for one query is 'review overlapping search intent'; language versions and canonicalised duplicates are not flagged", async () => {
    await totals("google", "2026-11-03", "2026-11-30")
    await page(`${H}/knowledge/amla`, "Amla")
    await page(`${H}/shop/amla-powder`, "Amla powder")
    await page(`${H}/hi/knowledge/amla`, "आंवला")
    await page(`${H}/knowledge/amla-copy`, "Amla", { canonical: `${H}/knowledge/amla` })
    for (const [u, n] of [[`${H}/knowledge/amla`, 40], [`${H}/shop/amla-powder`, 30], [`${H}/knowledge/amla-copy`, 30]] as const) await metric("google", "2026-11-25", "page_query", u, "amla benefits", 0, n, 9)
    for (const [u, n] of [[`${H}/knowledge/amla`, 40], [`${H}/hi/knowledge/amla`, 40]] as const) await metric("google", "2026-11-25", "page_query", u, "amla", 0, n, 9)
    const o = await overlapView(pj)
    expect(o.queries.map((q: any) => q.query)).toEqual(["amla benefits"])
    expect(o.queries[0]).toMatchObject({ label: "review overlapping search intent" })
    expect(o.queries[0].pages.map((p: any) => p.url)).toEqual([`${H}/knowledge/amla`, `${H}/shop/amla-powder`])
  })

  it("competitor gaps come only from approved competitors' citations in collected answers", async () => {
    expect((await competitorGaps(pj)).available).toBe(false)
    await db().query(`UPDATE geo.competitors SET status = 'active' WHERE site_id = $1 AND name = 'Nat Habit'`, [pj])
    const { rows: pv } = await db().query(`SELECT v.id FROM geo.prompt_versions v JOIN geo.prompts p ON p.id = v.prompt_id WHERE p.site_id = $1 AND p.key = 'PJ-13'`, [pj])
    const { rows: run } = await db().query(
      `INSERT INTO geo.runs (site_id, trigger, status, config, prompts, planned, max_cost, cost, budget_month) VALUES ($1, 'manual', 'completed', '{}', '[]', 1, 1, 0, '2026-11-01') RETURNING id`,
      [pj]
    )
    const answer = "Reetha is a gentle cleanser while shikakai conditions; Nat Habit explains both in detail."
    const { rows: rq } = await db().query(
      `INSERT INTO geo.requests (run_id, site_id, prompt_version_id, provider, model, state, reserved_cost, answer) VALUES ($1, $2, $3, 'openai', 'gpt-4.1-mini', 'succeeded', 0.1, $4) RETURNING id`,
      [run[0].id, pj, pv[0].id, answer]
    )
    await db().query(`INSERT INTO geo.citations (request_id, site_id, kind, raw_url, url, host, start_index, end_index) VALUES ($1, $2, 'inline', $3, $3, 'www.nathabit.in', 0, $4)`, [
      rq[0].id,
      pj,
      "https://www.nathabit.in/blogs/reetha-vs-shikakai",
      answer.length,
    ])
    await db().query(`INSERT INTO geo.citations (request_id, site_id, kind, raw_url, url, host) VALUES ($1, $2, 'source', 'https://unknown.example/x', 'https://unknown.example/x', 'unknown.example')`, [rq[0].id, pj])
    const g = await competitorGaps(pj)
    expect(g.gaps).toHaveLength(1)
    expect(g.gaps[0]).toMatchObject({ question: { key: "PJ-13" }, competitors: [{ name: "Nat Habit", answers: 1 }], ownSiteCited: false, status: "no confident page — review" })
    expect(g.gaps[0].quotes[0]).toMatch(/Nat Habit explains/)
  })
})

describe("6F crawl links, weekly report and readiness", () => {
  it("the crawl parser keeps anchors with text, aria-label or image alt", () => {
    const p = parsePage(`<html><body><a href="/shop/reetha">Reetha <b>powder</b></a><a href="/a" aria-label="Amla"></a><a href="/n"><img src="x.jpg" alt="Neem"></a><a name="x">no href</a></body></html>`)
    expect(p.anchors).toEqual([
      { href: "/shop/reetha", text: "Reetha powder" },
      { href: "/a", text: "Amla" },
      { href: "/n", text: "Neem" },
    ])
  })

  it("the existing daily crawl stores each page's internal links (deduplicated, no self links, external left out) and replaces them on the next crawl", async () => {
    const { rows: s } = await db().query(`SELECT base_url, sitemap_url FROM seo.sites WHERE id = $1`, [pj])
    const base = new URL(s[0].base_url).origin
    const html = (body: string) => `<!doctype html><html><head><title>t</title></head><body><h1>x</h1>${body}</body></html>`
    let reetha = `<a href="/knowledge/reetha">Reetha guide</a><a href="/knowledge/reetha">Reetha guide</a><a href="/shop/reetha">self</a><a href="https://nathabit.in/x">out</a>`
    const site: Record<string, () => [number, string, string]> = {
      "/robots.txt": () => [200, "text/plain", `User-agent: *\nAllow: /\nSitemap: ${s[0].sitemap_url ?? `${base}/sitemap.xml`}`],
      [new URL(s[0].sitemap_url ?? `${base}/sitemap.xml`).pathname]: () => [200, "application/xml", `<urlset><url><loc>${base}/</loc></url><url><loc>${base}/shop/reetha</loc></url><url><loc>${base}/knowledge/reetha</loc></url></urlset>`],
      "/": () => [200, "text/html", html(`<a href="/shop/reetha">Reetha powder</a>`)],
      "/shop/reetha": () => [200, "text/html", html(reetha)],
      "/knowledge/reetha": () => [200, "text/html", html(`<a href="${base}/shop/reetha"><img src="/i.jpg" alt="Buy reetha"></a>`)],
    }
    const g = global as any
    const before = g.fetch
    g.fetch = async (input: any) => {
      const u = new URL(String(input))
      const hit = u.origin === base ? site[u.pathname] : undefined
      const [status, type, body] = hit ? hit() : [404, "text/plain", ""]
      return { status, headers: new Map([["content-type", type]]), text: async () => body }
    }
    const crawl = async () => {
      const { startRun } = await import("../../seo/monitor")
      const { runId } = await startRun(pj, "manual", null)
      for (let i = 0; i < 300; i++) {
        const { rows } = await db().query(`SELECT status, error FROM seo.runs WHERE id = $1`, [runId])
        if (rows[0].status !== "running") return rows[0]
        await new Promise((r) => setTimeout(r, 100))
      }
      throw new Error("crawl did not finish")
    }
    try {
      expect(await crawl()).toMatchObject({ status: "done" })
      const links = async () => (await db().query(`SELECT from_url, to_url, anchor FROM seo.page_links WHERE site_id = $1 ORDER BY from_url, to_url`, [pj])).rows.map((r) => [new URL(r.from_url).pathname, new URL(r.to_url).pathname, r.anchor])
      expect(await links()).toEqual([
        ["/", "/shop/reetha", "Reetha powder"],
        ["/knowledge/reetha", "/shop/reetha", "Buy reetha"],
        ["/shop/reetha", "/knowledge/reetha", "Reetha guide"],
      ])
      reetha = `<a href="/">Home</a>`
      expect(await crawl()).toMatchObject({ status: "done" })
      expect((await links()).filter((l) => l[0] === "/shop/reetha")).toEqual([["/shop/reetha", "/", "Home"]])
      expect((await internalLinks(pj)).available).toBe(true)
    } finally {
      g.fetch = before
    }
  }, 60000)

  it("the weekly report carries a Keyword & Content section; Readiness derives keyword data and link evidence", async () => {
    await totals("google", "2026-11-17", "2026-11-30")
    await metric("google", "2026-11-26", "query", "", "neem powder", 1, 12, 7)
    const w = await keywordWeek(pj)
    expect(w.engines[0]).toMatchObject({ engine: "google", state: "observed", newQueries: [{ query: "neem powder", impressions: 12 }] })
    expect(w.engines[1]).toMatchObject({ engine: "bing", state: "no data" })
    expect(w.linkSuggestions).toBeNull()
    const r = await weeklyReport(pj, new Date("2026-12-03T02:00:00Z"))
    expect(WEEKLY_VERSION).toBe("weekly-v5")
    expect((r as any).keywordContent.engines[0].engine).toBe("google")
    expect((await keywordReadiness(pj)).queries[0]).toMatchObject({ source: "google", first: "2026-11-26", last: "2026-11-26" })
    const items = Object.fromEntries((await readinessView(pj)).items.map((i: any) => [i.key, i]))
    expect(items.keyword_data).toMatchObject({ source: "derived", status: "completed", statusDetail: "Google 2026-11-26 to 2026-11-26" })
    expect(items.page_links).toMatchObject({ status: "pending", statusDetail: "Stored by the next daily SEO crawl" })
  })
})
