import { generateKeyPairSync } from "crypto"

import { close, db, rebuild, reset, siteId } from "../__testkit__"
import {
  ANALYTICS_READONLY_SCOPE as SCOPE,
} from "../../seo/search-data"
import { auditGa4, ga4Settings, ga4Status, importGa4Csv, runGa4Imports, runReport, safeValue, saveGa4Settings, setGa4Enabled, syncGa4 } from "../../seo/ga4"
import { acquisitionView, aiProvider, conversionsView, excludeOrder, exclusionsView, landingLinks, ordersView, reconciliationView, restoreOrder } from "../../seo/business"
import { evaluate } from "../intervention-impact"
import { createIntervention, setStatus } from "../interventions"
import { readinessView } from "../readiness"
import { businessWeek } from "../weekly"

/**
 * Suite ZA — Sprint 6A–6C. A fake Google Analytics answers only the read-only endpoints (Data API
 * runReport / metadata / checkCompatibility, Admin API property and data streams); any other URL or
 * method fails the test. Orders are a minimal orders.orders in the test database.
 */

const PROP = "123456789"
const STREAM = "4455667788"
const BY = "66666666-6666-4666-8666-666666666666"
let pj: string
let cf: string
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })

/* What the fake property does; each test sets what it needs. */
const st = { deny: false, r429: 0, currency: "INR", other: false, thr: false, lead: 0, bump: 0, badCompat: false, since: "" }
let calls: Array<{ url: string; method: string; body: any }> = []
const NOW = new Date("2026-12-03T02:10:00Z") /* 07:40 IST: today 3 Dec, last complete day 2 Dec */

const enumerate = (from: string, to: string) => {
  const out: string[] = []
  for (let d = Date.parse(`${from}T00:00:00Z`); d <= Date.parse(`${to}T00:00:00Z`); d += 864e5) out.push(new Date(d).toISOString().slice(0, 10).replace(/-/g, ""))
  return out
}
const M = (sessions: number, engaged: number, key: number, purchases: number, revenue: number) => [sessions, engaged, key, purchases, revenue]

function rowsFor(dims: string[], from: string, to: string): Array<[string[], number[]]> {
  const k = dims.join(",")
  if (k === "") return [[[], [50, 45, 280]]]
  if (k === "hostName") return [[["pranajiva.in"], [300]]]
  if (k === "eventName") return [[["view_item"], [600]], [["add_to_cart"], [120]], [["purchase"], [28]]]
  if (k === "transactionId") return [[["1001"], [1, 499]], [["1002"], [2, 998]], [["9999"], [1, 10]]]
  const out: Array<[string[], number[]]> = []
  for (const D of enumerate(st.since && st.since > from ? st.since : from, to)) {
    if (k === "date") out.push([[D], [10 + st.bump, 6, 1, 1, 499, 30]])
    if (k === "date,sessionDefaultChannelGroup") {
      out.push([[D, "Organic Search"], M(6 + st.bump, 4, 1, 1, 499)], [[D, "AI Assistant"], M(2, 1, 0, 0, 0)], [[D, "Direct"], M(1, 0, 0, 0, 0)], [[D, "Referral"], M(1, 1, 0, 0, 0)])
    }
    if (k === "date,sessionDefaultChannelGroup,sessionSource,sessionMedium") {
      out.push(
        [[D, "Organic Search", "google", "organic"], M(6, 4, 1, 1, 499)],
        [[D, "AI Assistant", "chatgpt.com", "referral"], M(1, 1, 0, 0, 0)],
        [[D, "AI Assistant", "newbot.example", "referral"], M(1, 0, 0, 0, 0)],
        [[D, "Direct", "(direct)", "(none)"], M(1, 0, 0, 0, 0)],
        [[D, "Referral", "gemini.google.com", "referral"], M(1, 1, 0, 0, 0)]
      )
    }
    if (k === "date,landingPage,sessionDefaultChannelGroup") {
      out.push(
        [[D, "/knowledge/tulsi?utm_source=x", "Organic Search"], M(3, 2, 0, 0, 0)],
        [[D, "/knowledge/tulsi?fbclid=abc", "Organic Search"], M(3, 2, 1, 1, 499)],
        [[D, "/", "AI Assistant"], M(2, 1, 0, 0, 0)],
        [[D, "/contact?email=someone@example.com", "Direct"], M(1, 0, 0, 0, 0)],
        [[D, "/someone@example.com", "Referral"], M(1, 1, 0, 0, 0)]
      )
    }
    if (k === "date,eventName") {
      out.push([[D, "view_item"], [20]], [[D, "add_to_cart"], [4]], [[D, "begin_checkout"], [2]], [[D, "purchase"], [1]])
      if (st.lead) out.push([[D, "generate_lead"], [st.lead]])
    }
    if (k === "date,itemName") out.push([[D, "Tulsi Drops"], [5, 2, 1, 499]])
  }
  return out
}

const READ_ONLY: Array<[string, RegExp]> = [
  ["POST", /^https:\/\/oauth2\.googleapis\.com\/token$/],
  ["POST", new RegExp(`^https://analyticsdata\\.googleapis\\.com/v1beta/properties/${PROP}:(runReport|checkCompatibility)$`)],
  ["GET", new RegExp(`^https://analyticsdata\\.googleapis\\.com/v1beta/properties/${PROP}/metadata$`)],
  ["GET", new RegExp(`^https://analyticsadmin\\.googleapis\\.com/v1beta/properties/${PROP}(/dataStreams)?$`)],
]
const ga = (async (url: string, init?: any) => {
  const method = init?.method ?? "GET"
  const body = init?.body && !String(init.body).startsWith("grant_type") ? JSON.parse(init.body) : init?.body
  calls.push({ url, method, body })
  if (!READ_ONLY.some(([m, r]) => m === method && r.test(url))) throw new Error(`Unexpected request: ${method} ${url}`)
  const json = (v: unknown, status = 200) => ({ ok: status < 300, status, json: async () => v })
  if (url.includes("oauth2")) {
    const claims = JSON.parse(Buffer.from(String(body).split("assertion=")[1].split(".")[1], "base64url").toString())
    expect(claims.scope).toBe(SCOPE)
    return json({ access_token: "t" })
  }
  if (st.deny && url.includes("analyticsdata")) return json({ error: { code: 403, status: "PERMISSION_DENIED", message: "User does not have sufficient permissions for this property." } }, 403)
  if (url.endsWith("/metadata")) {
    return json({
      dimensions: ["date", "sessionDefaultChannelGroup", "sessionSource", "sessionMedium", "landingPage", "eventName", "itemName", "streamId", "hostName", "transactionId"].map((apiName) => ({ apiName })),
      metrics: ["sessions", "engagedSessions", "keyEvents", "ecommercePurchases", "purchaseRevenue", "screenPageViews", "eventCount", "itemsViewed", "itemsAddedToCart", "itemsPurchased", "itemRevenue", "totalUsers", "activeUsers"].map((apiName) => ({ apiName })),
    })
  }
  if (url.endsWith("/dataStreams")) return json({ dataStreams: [{ name: `properties/${PROP}/dataStreams/${STREAM}`, displayName: "Web", webStreamData: { measurementId: "G-ABC123XYZ", defaultUri: "https://pranajiva.in" } }] })
  if (url.includes("analyticsadmin")) return json({ displayName: "PranaJiva", timeZone: "Asia/Kolkata", currencyCode: st.currency })
  if (url.endsWith(":checkCompatibility")) {
    /* Like the real API: a long list of OTHER fields that cannot be added, which is not a problem. */
    const other = (n: string, kind: "dimension" | "metric") => ({ [`${kind}Metadata`]: { apiName: n }, compatibility: "INCOMPATIBLE" })
    return json({
      dimensionCompatibilities: [other("campaignId", "dimension"), other("itemBrand", "dimension"), ...(st.badCompat ? [other("landingPage", "dimension")] : [])],
      metricCompatibilities: [other("advertiserAdCost", "metric"), other("cohortActiveUsers", "metric")],
    })
  }
  /* runReport */
  const dims = (body.dimensions ?? []).map((d: any) => d.name)
  if (dims.join(",") === "date,sessionDefaultChannelGroup" && st.r429 > 0) {
    st.r429--
    return json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Exhausted property tokens." } }, 429)
  }
  const { startDate, endDate } = body.dateRanges[0]
  const rows = rowsFor(dims, startDate, endDate)
  return json({
    rows: rows.map(([d, m]) => ({ dimensionValues: d.map((value) => ({ value })), metricValues: m.map((v) => ({ value: String(v) })) })),
    rowCount: rows.length,
    metadata: { currencyCode: st.currency, timeZone: "Asia/Kolkata", dataLossFromOtherRow: st.other, subjectToThresholding: st.thr },
    propertyQuota: { tokensPerDay: { consumed: 10, remaining: 199990 } },
  })
}) as unknown as typeof fetch

let slept: number[] = []
const sleep = async (ms: number) => void slept.push(ms)
const opts = (now = NOW) => ({ fetcher: ga, now, sleep })

async function connect() {
  await saveGa4Settings(pj, { propertyId: PROP, streamId: STREAM, measurementId: "g-abc123xyz" }, BY)
  const a = await auditGa4(pj, BY, opts())
  await setGa4Enabled(pj, true, BY)
  return a
}

beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  cf = await siteId("crossfriend")
  process.env.SEO_GOOGLE_CLIENT_EMAIL = "reader@test.iam.gserviceaccount.com"
  process.env.SEO_GOOGLE_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  await db().query(`CREATE SCHEMA IF NOT EXISTS orders`)
  await db().query(`DROP TABLE IF EXISTS orders.orders`)
  await db().query(`CREATE TABLE orders.orders (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), display_id INTEGER NOT NULL, brand VARCHAR(16) NOT NULL, payable_paise BIGINT NOT NULL,
    payment_method VARCHAR(12) NOT NULL, payment_status VARCHAR(12) NOT NULL, status VARCHAR(20) NOT NULL, created_at TIMESTAMPTZ NOT NULL)`)
})
afterAll(async () => {
  await db().query(`DROP TABLE IF EXISTS orders.orders`)
  await close()
})

beforeEach(async () => {
  await db().query(`TRUNCATE seo.order_exclusions, seo.analytics_audits, seo.analytics_reports, seo.analytics_row_changes, seo.analytics_rows, seo.index_inspections, seo.search_metric_changes, seo.search_metrics, seo.search_syncs`)
  await db().query(`UPDATE seo.sites SET settings = settings - 'analytics'`)
  await db().query(`DELETE FROM seo.pages WHERE site_id = $1`, [pj])
  await db().query(`INSERT INTO seo.pages (site_id, url, status, in_sitemap) VALUES ($1, 'https://pranajiva.in/', 200, TRUE), ($1, 'https://pranajiva.in/knowledge/tulsi', 200, TRUE)`, [pj])
  await db().query(`TRUNCATE orders.orders`)
  Object.assign(st, { deny: false, r429: 0, currency: "INR", other: false, thr: false, lead: 0, bump: 0, badCompat: false, since: "" })
  calls = []
  slept = []
})

describe("6A connection", () => {
  it("off by default; the measurement ID is not accepted as the property ID; on only after a passing check", async () => {
    expect((await ga4Status(pj, NOW)).state).toBe("not_configured")
    expect(await runGa4Imports(NOW)).toEqual([])
    await expect(saveGa4Settings(pj, { propertyId: "G-ABC123XYZ" }, BY)).rejects.toThrow(/measurement ID/)
    await saveGa4Settings(pj, { propertyId: PROP, streamId: STREAM }, BY)
    expect((await ga4Status(pj, NOW)).state).toBe("not_verified")
    await expect(setGa4Enabled(pj, true, BY)).rejects.toThrow(/Verify the property first/)
    await expect(syncGa4(pj, "manual", BY, opts())).rejects.toThrow(/off/)
    expect(calls).toEqual([])
  })

  it("no Viewer access: the check fails, says what to grant, and the import stays off", async () => {
    st.deny = true
    await saveGa4Settings(pj, { propertyId: PROP }, BY)
    const a = await auditGa4(pj, BY, opts())
    expect(a.status).toBe("failed")
    expect(a.checks.find((c) => c.key === "access")?.detail).toMatch(/Viewer role/)
    expect((await ga4Status(pj, NOW)).state).toBe("no_access")
    await expect(setGa4Enabled(pj, true, BY)).rejects.toThrow(/passing check/)
  })

  it("compatibility flags only a field our own reports ask for, not GA4's list of other fields", async () => {
    await saveGa4Settings(pj, { propertyId: PROP, streamId: STREAM }, BY)
    let c = (await auditGa4(pj, BY, opts())).checks.find((x) => x.key === "compatibility")
    expect(c).toMatchObject({ ok: true })
    expect(c?.detail).not.toMatch(/campaignId|advertiserAdCost/)
    st.badCompat = true
    c = (await auditGa4(pj, BY, opts())).checks.find((x) => x.key === "compatibility")
    expect(c?.ok).toBe(false)
    expect(c?.detail).toMatch(/landingPage/)
    expect(c?.detail).not.toMatch(/campaignId/)
  })

  it("the check verifies stream, host, events and purchase IDs with read-only calls; IDs are counted, never kept", async () => {
    await db().query(`INSERT INTO orders.orders (display_id, brand, payable_paise, payment_method, payment_status, status, created_at) VALUES (1001, 'pranajiva', 49900, 'razorpay', 'paid', 'placed', NOW()), (1002, 'pranajiva', 99800, 'cod', 'paid', 'delivered', NOW())`)
    const a = await connect()
    expect(a.status).toBe("warnings") /* events not all seen; duplicate/unknown purchase IDs */
    const ok = Object.fromEntries(a.checks.map((c) => [c.key, c.ok]))
    expect(ok).toMatchObject({ token: true, access: true, metadata: true, currency: true, time_zone: true, stream: true, hosts: true, compatibility: true, purchase_ids: false, lead: null })
    expect(a.result.purchases).toEqual({ transactions: 3, duplicates: 1, notInOrders: 1, notSet: 0 })
    expect(JSON.stringify(a.result)).not.toMatch(/1001|1002|9999/)
    expect(calls.every((c) => c.method === "GET" || /token|runReport|checkCompatibility/.test(c.url))).toBe(true)
    const s = await ga4Settings(pj)
    expect(s).toMatchObject({ enabled: true, timeZone: "Asia/Kolkata", currency: "INR", measurementId: "G-ABC123XYZ" })
    /* A different property resets verification and turns the import off. */
    await saveGa4Settings(pj, { propertyId: "987654321" }, BY)
    expect(await ga4Settings(pj)).toMatchObject({ enabled: false, verifiedAt: null })
    expect((await ga4Status(pj, NOW)).state).toBe("not_verified")
  })

  it("runReport reads every page and filters to the configured stream", async () => {
    const pages: number[] = []
    const big = (async (_u: string, init: any) => {
      const b = JSON.parse(init.body)
      pages.push(b.offset)
      expect(b.dimensionFilter).toEqual({ filter: { fieldName: "streamId", stringFilter: { matchType: "EXACT", value: STREAM } } })
      const n = b.offset === 0 ? 10_000 : 3
      return { ok: true, status: 200, json: async () => ({ rowCount: 10_003, rows: Array.from({ length: n }, (_, i) => ({ dimensionValues: [{ value: `/p${b.offset + i}` }], metricValues: [{ value: "1" }] })) }) }
    }) as unknown as typeof fetch
    const r = await runReport("t", PROP, { dims: ["landingPage"], metrics: ["sessions"] }, "2026-11-01", "2026-11-30", STREAM, big, sleep)
    expect(pages).toEqual([0, 10_000])
    expect(r.rows).toHaveLength(10_003)
  })
})

describe("6A import", () => {
  it("first run: 90 days to yesterday in the property's zone, last 3 days provisional, aggregates only", async () => {
    await connect()
    calls = []
    const r = await syncGa4(pj, "manual", BY, opts())
    expect(r).toMatchObject({ status: "done", from: "2026-09-04", to: "2026-12-02" })
    const { rows: states } = await db().query(`SELECT data_state, MIN(data_date)::text AS a, MAX(data_date)::text AS b FROM seo.analytics_rows WHERE site_id = $1 AND report = 'site' GROUP BY 1 ORDER BY 1`, [pj])
    expect(states).toEqual([
      { data_state: "final", a: "2026-09-04", b: "2026-11-29" },
      { data_state: "provisional", a: "2026-11-30", b: "2026-12-02" },
    ])
    /* Query strings gone, e-mail addresses redacted; two raw rows that became one path are added together. */
    const { rows: landing } = await db().query(`SELECT DISTINCT dims->>'landingPage' AS p FROM seo.analytics_rows WHERE site_id = $1 AND report = 'landing'`, [pj])
    expect(landing.map((x) => x.p).sort()).toEqual(["(redacted)", "/", "/contact", "/knowledge/tulsi"])
    const { rows: tulsi } = await db().query(`SELECT metrics FROM seo.analytics_rows WHERE site_id = $1 AND report = 'landing' AND data_date = '2026-11-01' AND dims->>'landingPage' = '/knowledge/tulsi'`, [pj])
    expect(tulsi[0].metrics.sessions).toBe(6)
    const { rows: dump } = await db().query(`SELECT string_agg(dims::text || metrics::text, '') AS t FROM seo.analytics_rows WHERE site_id = $1`, [pj])
    expect(dump[0].t).not.toMatch(/@|utm_|fbclid|1001|1002/)
    /* Users only as GA4's own period totals. */
    const { rows: period } = await db().query(`SELECT dims_key, data_date::text AS d, metrics FROM seo.analytics_rows WHERE site_id = $1 AND report = 'period' ORDER BY dims_key COLLATE "C"`, [pj])
    expect(period.map((p) => [p.dims_key, p.d, p.metrics.totalUsers])).toEqual([
      ["28d", "2026-11-29", 50],
      ["7d", "2026-11-29", 50],
      ["90d", "2026-11-29", 50],
    ])
    expect((await ga4Status(pj, NOW)).state).toBe("ready")
    expect((await ga4Status(pj, NOW)).lagDays).toBe(4)
  })

  it("later runs re-read the last 7 days; a changed value is a new revision and the old one is kept", async () => {
    await connect()
    await syncGa4(pj, "manual", BY, opts())
    st.bump = 5
    const r = await syncGa4(pj, "manual", BY, opts(new Date("2026-12-04T02:10:00Z")))
    expect(r.from).toBe("2026-11-25")
    expect(r.to).toBe("2026-12-03")
    const { rows } = await db().query(`SELECT revision, data_state, metrics->>'sessions' AS s FROM seo.analytics_rows WHERE site_id = $1 AND report = 'site' AND data_date = '2026-11-30'`, [pj])
    expect(rows[0]).toEqual({ revision: 2, data_state: "final", s: "15" })
    const { rows: old } = await db().query(`SELECT revision, data_state, metrics->>'sessions' AS s FROM seo.analytics_row_changes WHERE site_id = $1 AND report = 'site' AND data_date = '2026-11-30'`, [pj])
    expect(old).toEqual([{ revision: 1, data_state: "provisional", s: "10" }])
    /* Outside the re-read window nothing changes. */
    const { rows: early } = await db().query(`SELECT revision FROM seo.analytics_rows WHERE site_id = $1 AND report = 'site' AND data_date = '2026-11-01'`, [pj])
    expect(early[0].revision).toBe(1)
  })

  it("quota errors back off 2 s then 4 s; a report that still fails makes the run partial, others are kept", async () => {
    await connect()
    st.r429 = 2
    const ok = await syncGa4(pj, "manual", BY, opts())
    expect(ok.status).toBe("done")
    expect(slept).toEqual([2000, 4000])
    st.r429 = 3
    slept = []
    const partial = await syncGa4(pj, "manual", BY, opts(new Date("2026-12-04T02:10:00Z")))
    expect(partial.status).toBe("partial")
    expect(partial.problems.join()).toMatch(/channel: .*429/)
    const { rows } = await db().query(`SELECT report, error IS NOT NULL AS failed FROM seo.analytics_reports WHERE sync_id = $1 AND report IN ('channel', 'site') ORDER BY report`, [partial.syncId])
    expect(rows).toEqual([
      { report: "channel", failed: true },
      { report: "site", failed: false },
    ])
  })

  it("access withdrawn mid-way: the run fails and the status says so; a currency change is reported", async () => {
    await connect()
    st.currency = "USD"
    const r = await syncGa4(pj, "manual", BY, opts())
    expect(r.problems.some((p) => /currency USD, expected INR/.test(p))).toBe(true)
    st.deny = true
    await expect(syncGa4(pj, "manual", BY, opts(new Date("2026-12-04T02:10:00Z")))).rejects.toThrow(/403/)
    expect((await ga4Status(pj, new Date("2026-12-04T02:10:00Z"))).state).toBe("failing")
  })

  it("the daily job runs a site at most once in 20 hours and never touches sites that are off", async () => {
    await connect()
    await db().query(`INSERT INTO seo.search_syncs (site_id, source, trigger, status) VALUES ($1, 'ga4', 'schedule', 'done')`, [pj])
    expect(await runGa4Imports(NOW)).toEqual([])
  })

  it("CSV fallback: exact columns and a note, stored as a labelled import", async () => {
    await saveGa4Settings(pj, { propertyId: PROP }, BY)
    await expect(importGa4Csv(pj, { report: "site", csv: "date,sessions\n2026-11-01,3", note: "x" }, BY, NOW)).rejects.toThrow(/columns must be exactly/)
    const csv = "date,sessions,engagedSessions,keyEvents,ecommercePurchases,purchaseRevenue,screenPageViews\n2026-11-01,12,7,1,1,499,40\n2026-12-01,3,1,0,0,0,9\n"
    await expect(importGa4Csv(pj, { report: "site", csv }, BY, NOW)).rejects.toThrow(/where the file comes from/)
    const r = await importGa4Csv(pj, { report: "site", csv, note: "GA4 export 3 Dec" }, BY, NOW)
    expect(r).toMatchObject({ rows: 2, added: 2 })
    const { rows } = await db().query(`SELECT data_date::text AS d, data_state, report_version FROM seo.analytics_rows WHERE site_id = $1 ORDER BY 1`, [pj])
    expect(rows).toEqual([
      { d: "2026-11-01", data_state: "final", report_version: "csv-ga4-r1" },
      { d: "2026-12-01", data_state: "provisional", report_version: "csv-ga4-r1" },
    ])
    const { rows: sync } = await db().query(`SELECT trigger, error FROM seo.search_syncs WHERE id = $1`, [r.syncId])
    expect(sync[0]).toEqual({ trigger: "csv", error: "CSV: GA4 export 3 Dec" })
  })

  it("privacy helpers", () => {
    expect(safeValue("landingPage", "/a?b=1#c")).toBe("/a")
    expect(safeValue("sessionSource", "me@x.com")).toBe("(redacted)")
    expect(safeValue("itemName", "x".repeat(400))).toHaveLength(300)
  })
})

describe("6B acquisition", () => {
  it("complete windows end on the last final day; AI Assistant is GA4's channel; nothing non-additive is summed", async () => {
    await connect()
    st.thr = true
    await syncGa4(pj, "manual", BY, opts())
    const v: any = await acquisitionView(pj, 28)
    expect(v.window).toEqual({ days: 28, from: "2026-11-02", to: "2026-11-29", prevFrom: "2026-10-05", prevTo: "2026-11-01" })
    expect(v.coverage).toMatchObject({ daysWithData: 28, daysExpected: 28, complete: true, thresholded: true, otherRowLoss: false })
    expect(v.site.current).toMatchObject({ sessions: 280, engagedSessions: 168, engagementRate: 0.6, ecommercePurchases: 28, purchaseRevenue: 13972 })
    expect(v.users).toEqual({ totalUsers: 50, activeUsers: 45, from: "2026-11-02", to: "2026-11-29" })
    expect(v.ai.native).toMatchObject({ sessions: 56, engagementRate: 0.5 })
    expect(v.ai.sources.map((s: any) => [s.provider, s.source, s.sessions])).toEqual([
      ["ChatGPT", "chatgpt.com", 28],
      [null, "newbot.example", 28],
    ])
    /* A recognised AI host in another channel is shown apart and not added to the AI total. */
    expect(v.ai.elsewhere).toEqual([expect.objectContaining({ provider: "Gemini", channel: "Referral", sessions: 28 })])
    expect(v.channels.find((c: any) => c.name === "Direct").current.sessions).toBe(28)
    const lp = Object.fromEntries(v.landingPages.map((p: any) => [p.path, p]))
    expect(lp["/knowledge/tulsi"]).toMatchObject({ inInventory: true, aiSessions: 0 })
    expect(lp["/"]).toMatchObject({ inInventory: true, aiSessions: 56 })
    expect(lp["/contact"].inInventory).toBe(false)
    /* 90 days reaches before the first import: incomplete, said so. */
    const v90: any = await acquisitionView(pj, 90)
    expect(v90.coverage).toMatchObject({ daysWithData: 87, daysExpected: 90, complete: false })
    expect(v90.previousCoverage.daysWithData).toBe(0)
    expect(v90.site.previous).toBeNull() /* GA4 was not collecting then: no previous period, not a zero */
    await expect(acquisitionView(pj, 30)).rejects.toThrow(/7, 28 or 90/)
  })

  it("AI hosts match exactly, never by substring", () => {
    expect(aiProvider("chatgpt.com")).toBe("ChatGPT")
    expect(aiProvider("notchatgpt.com")).toBeNull()
    expect(aiProvider("google")).toBeNull()
  })

  it("site isolation: another site's GA4 data never shows", async () => {
    await connect()
    await syncGa4(pj, "manual", BY, opts())
    expect(await acquisitionView(cf, 28)).toMatchObject({ window: null })
    expect((await ga4Status(cf, NOW)).state).toBe("not_configured")
  })
})

describe("6C conversions, orders and reconciliation", () => {
  it("event counts by stage; corporate enquiries are 'not instrumented' until generate_lead is seen", async () => {
    await connect()
    await syncGa4(pj, "manual", BY, opts())
    const c: any = await conversionsView(pj, 28)
    expect(c.lead).toEqual({ state: "not_instrumented", current: null, previous: null })
    expect(c.countRatios).toEqual([
      { of: "view_item", to: "add_to_cart", value: 0.2 },
      { of: "add_to_cart", to: "begin_checkout", value: 0.5 },
      { of: "begin_checkout", to: "purchase", value: 0.5 },
    ])
    expect(c.stages.find((s: any) => s.key === "interest").events.find((e: any) => e.event === "select_item")).toEqual({ event: "select_item", current: 0, previous: 0 })
    st.lead = 1
    await syncGa4(pj, "manual", BY, opts(new Date("2026-12-04T02:10:00Z")))
    const c2: any = await conversionsView(pj, 7)
    expect(c2.lead.state).toBe("instrumented")
    expect(c2.lead.current).toBe(6) /* re-read from 25 Nov with leads; the window is 24–30 Nov */
  })

  it("without GA4 data, OPS orders still show for complete days ending yesterday (IST)", async () => {
    await db().query(`INSERT INTO orders.orders (display_id, brand, payable_paise, payment_method, payment_status, status, created_at) VALUES (1001, 'pranajiva', 49900, 'razorpay', 'paid', 'placed', '2026-11-20T10:00:00+05:30')`)
    const r: any = await reconciliationView(pj, 28, NOW)
    expect(r.window).toMatchObject({ from: "2026-11-05", to: "2026-12-02" })
    expect(r.ga4).toBeNull()
    expect(r.difference).toBeNull()
    expect(r.ops.placed).toEqual({ orders: 1, valueInr: 499 })
  })

  it("test orders are excluded only by a person, with a reason, for this brand; cancelled ones still count; restores are recorded", async () => {
    await connect()
    await syncGa4(pj, "manual", BY, opts())
    const o = (d: number, brand: string, paise: number, method: string, pay: string, status: string, at: string) =>
      db().query(`INSERT INTO orders.orders (display_id, brand, payable_paise, payment_method, payment_status, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [d, brand, paise, method, pay, status, at])
    await o(1001, "pranajiva", 49900, "razorpay", "paid", "placed", "2026-11-10T10:00:00+05:30")
    await o(1002, "pranajiva", 99800, "cod", "paid", "delivered", "2026-11-12T10:00:00+05:30")
    await o(1003, "pranajiva", 29900, "cod", "awaiting", "cancelled", "2026-11-14T10:00:00+05:30")
    await o(1004, "pranajiva", 15000, "razorpay", "paid", "placed", "2026-11-20T10:00:00+05:30")
    await o(1005, "crossfriend", 70000, "razorpay", "paid", "placed", "2026-11-20T10:00:00+05:30")
    await o(1006, "pranajiva", 20000, "razorpay", "refunded", "cancelled", "2026-11-29T23:30:00+05:30")
    await o(1007, "pranajiva", 10000, "razorpay", "paid", "placed", "2026-11-30T00:30:00+05:30") /* 29 Nov in UTC, 30 Nov in IST: outside */

    await expect(excludeOrder(pj, { displayId: 1004 }, BY)).rejects.toThrow(/Say why/)
    await expect(excludeOrder(pj, { displayId: 1005, reason: "test" }, BY)).rejects.toThrow(/No pranajiva order/)
    const ex = await excludeOrder(pj, { displayId: 1004, reason: "Razorpay test payment, 20 Nov" }, BY)
    await expect(excludeOrder(pj, { displayId: 1004, reason: "again" }, BY)).rejects.toThrow(/already excluded/)

    const r: any = await reconciliationView(pj, 28)
    expect(r.ops).toMatchObject({
      placed: { orders: 4, valueInr: 1996 },
      cancelled: { orders: 2, valueInr: 499 },
      collected: { orders: 2, valueInr: 1497 },
      refunded: { orders: 1, valueInr: 200 },
      cod: { orders: 2, valueInr: 1297 },
      prepaid: { orders: 2, valueInr: 699 },
      excludedTests: 1,
    })
    expect(r.ga4).toEqual({ purchases: 28, revenueInr: 13972, currency: "INR" })
    expect(r.difference).toEqual({ orders: -24, valueInr: -11976 })
    expect(r.notes.join(" ")).toMatch(/1 test order\(s\) excluded/)

    await expect(restoreOrder(pj, ex.id, "", BY)).rejects.toThrow(/Say why/)
    await restoreOrder(pj, ex.id, "Was a real customer", BY)
    await expect(restoreOrder(pj, ex.id, "again", BY)).rejects.toThrow(/not active/)
    const list = await exclusionsView(pj)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ displayId: 1004, reason: "Razorpay test payment, 20 Nov", restoreNote: "Was a real customer", order: { status: "placed", method: "razorpay", payablePaise: 15000 } })
    expect((await ordersView(pj, "2026-11-02", "2026-11-29")).placed.orders).toBe(5)
    /* Excluding again after a restore is a new, separate record. */
    await excludeOrder(pj, { displayId: 1004, reason: "Confirmed test after all" }, BY)
    expect(await exclusionsView(pj)).toHaveLength(2)
    expect(await exclusionsView(cf)).toEqual([])
  })
})

describe("6B–6C data quality: untracked days, provisional days", () => {
  it("days before GA4 began are never zero; provisional days are shown apart; reconciliation covers tracked days only", async () => {
    st.since = "2026-11-20"
    await connect()
    await syncGa4(pj, "manual", BY, opts())
    const v: any = await acquisitionView(pj, 28)
    expect(v.trackingSince).toBe("2026-11-20")
    expect(v.coverage).toMatchObject({ daysWithData: 10, complete: false })
    expect(v.site.current.sessions).toBe(100) /* 20–29 Nov only; 30 Nov – 2 Dec are provisional */
    expect(v.site.previous).toBeNull()
    expect(v.channels.every((c: any) => c.previous === null)).toBe(true)
    expect(v.notes.join(" ")).toMatch(/began collecting on 2026-11-20.*not counted as zero/)
    expect(v.provisional).toMatchObject({ from: "2026-11-30", to: "2026-12-02", site: { sessions: 30 }, ai: { sessions: 6 } })
    expect(v.provisional.ai.sources.map((x: any) => [x.source, x.sessions])).toEqual([
      ["chatgpt.com", 3],
      ["newbot.example", 3],
    ])
    const c: any = await conversionsView(pj, 28)
    expect(c.stages[0].events.every((e: any) => e.previous === null)).toBe(true)

    const o = (d: number, at: string) =>
      db().query(`INSERT INTO orders.orders (display_id, brand, payable_paise, payment_method, payment_status, status, created_at) VALUES ($1, 'pranajiva', 89900, 'cod', 'awaiting', 'cancelled', $2)`, [d, at])
    await o(1091, "2026-11-19T06:46:00+05:30") /* the day before GA4 began */
    await o(1092, "2026-11-25T10:00:00+05:30")
    const r: any = await reconciliationView(pj, 28)
    expect(r.comparedFrom).toBe("2026-11-20")
    expect(r.ops.placed.orders).toBe(1)
    expect(r.opsBeforeTracking.placed.orders).toBe(1)
    expect(r.ga4.purchases).toBe(10)
    expect(r.difference.orders).toBe(-9)
    expect(r.notes[0]).toMatch(/began collecting on 2026-11-20.*1 OPS order\(s\) placed before that/)
  })
})

describe("6D links and improvement evaluation", () => {
  const TULSI = "https://pranajiva.in/knowledge/tulsi"
  async function liveImprovement(day: string) {
    const iv = await createIntervention(pj, { title: "Tulsi answer", actionType: "content", targets: [TULSI], expectedOutcome: "cited" }, BY)
    await setStatus(pj, iv.id, { status: "approved", note: "go" }, BY)
    await setStatus(pj, iv.id, { status: "implemented", implementedAt: `${day}T10:00:00Z`, changeSummary: "New answer" }, BY)
    return iv
  }
  beforeEach(async () => {
    await reset()
  })

  it("each landing page links to what already exists for it; GA4 figures are not copied onto the links", async () => {
    await connect()
    await syncGa4(pj, "manual", BY, opts())
    const iv = await liveImprovement("2026-11-15")
    await db().query(
      `INSERT INTO geo.opportunities (site_id, rule_key, generator_version, prompt_keys, gap_type, target_kind, target_url, title, action, rationale, evidence, priority)
       VALUES ($1, 'zb:tulsi', 't', '{}', 'citation_gap', 'existing', $2, 'Tulsi is not cited', 'Answer it', 'r', '{}', 2)`,
      [pj, `${TULSI}/`]
    )
    const links = await landingLinks(pj, ["/knowledge/tulsi", "/contact"])
    expect(links.get("/knowledge/tulsi")).toMatchObject({
      seoPage: { url: TULSI },
      opportunities: [{ title: "Tulsi is not cited" }],
      improvements: [{ id: iv.id, title: "Tulsi answer" }],
      citations: 0,
    })
    expect(links.get("/contact")).toMatchObject({ seoPage: null, opportunities: [], improvements: [] })
    const v: any = await acquisitionView(pj, 28)
    const lp = v.landingPages.find((p: any) => p.path === "/knowledge/tulsi")
    expect(lp.links.improvements).toHaveLength(1)
    expect(JSON.stringify(lp.links)).not.toMatch(/sessions/)
  })

  it("GA4 landing signals use equal final windows either side of the go-live day; no baseline is labelled, not guessed", async () => {
    await connect()
    await syncGa4(pj, "manual", BY, opts())
    const iv = await liveImprovement("2026-11-15")
    const e7: any = await evaluate(pj, iv.id, 7, new Date("2026-12-03T02:10:00Z"))
    const p = e7.analytics.pages[0]
    expect(p.before).toMatchObject({ from: "2026-11-08", to: "2026-11-14", daysWithData: 7, sessions: 42, keyEvents: 7, purchases: 7 })
    expect(p.after).toMatchObject({ from: "2026-11-16", to: "2026-11-22", daysWithData: 7, sessions: 42 })
    expect(p.label).toBe("unchanged")
    const e28: any = await evaluate(pj, iv.id, 28, new Date("2026-12-03T02:10:00Z"))
    expect(e28.analytics.pages[0]).toMatchObject({ label: "insufficient", why: expect.stringMatching(/covers 14 of the 28 days/) })

    await db().query(`TRUNCATE seo.analytics_row_changes, seo.analytics_rows, seo.analytics_reports, seo.search_syncs CASCADE`) /* a first import again */
    st.since = "2026-11-12"
    await syncGa4(pj, "manual", BY, opts())
    const late: any = await evaluate(pj, iv.id, 7, new Date("2026-12-03T02:10:00Z"))
    expect(late.analytics.pages[0]).toMatchObject({ label: "insufficient", why: expect.stringMatching(/No comparable baseline: GA4 has 3 of the 7 days/) })
  })
})

describe("6E weekly Business Impact and readiness", () => {
  beforeEach(async () => {
    await reset()
  })
  it("the weekly section uses the detail views' totals; absent GA4 is a state, not zero", async () => {
    const off: any = await businessWeek(pj, NOW)
    expect(off).toMatchObject({ state: "not_connected", ga4: null })
    expect(off.ops.orders.placed).toEqual({ orders: 0, valueInr: 0 })
    await connect()
    await syncGa4(pj, "manual", BY, opts())
    const b: any = await businessWeek(pj, NOW)
    const a: any = await acquisitionView(pj, 7)
    expect(b.state).toBe("connected")
    expect(b.ga4.sessions.current).toBe(a.site.current.sessions)
    expect(b.ga4.aiAssistant).toMatchObject({ sessions: a.ai.native.sessions })
    expect(b.ga4.organicSearch.sessions).toBe(a.channels.find((c: any) => c.name === "Organic Search").current.sessions)
    expect(b.ga4.leads).toEqual({ state: "not_instrumented", current: null, previous: null })
    expect(b.ga4.measured.purchases).toBe(a.site.current.ecommercePurchases)
    expect(b.ops.window).toEqual(a.window)
  })

  it("readiness: the hand-set GA4 item becomes worked out from its source, keeping its history", async () => {
    await db().query(
      `INSERT INTO geo.readiness_items (site_id, key, source, area, title, priority, status, status_detail, link_path, created_by)
       VALUES ($1, 'ga4', 'manual', 'Analytics', 'GA4 integration with OPS', 1, 'in_progress', 'Sprint 6 — plan prepared', '?view=search', 'system:readiness')
       ON CONFLICT (site_id, key) DO UPDATE SET source = 'manual', status = 'in_progress'`,
      [pj]
    )
    await connect()
    await syncGa4(pj, "manual", BY, opts())
    const v: any = await readinessView(pj, NOW)
    const by = Object.fromEntries(v.items.map((i: any) => [i.key, i]))
    expect(by.ga4).toMatchObject({ source: "derived", title: "GA4 access (read-only)" })
    const status = Object.fromEntries(["ga4", "ga4_import", "ga4_events", "ga4_property_metadata", "lead_tracking", "order_reconciliation", "sprint7"].map((k) => [k, by[k].status]))
    expect(status).toEqual({
      ga4: "completed",
      ga4_import: "completed",
      ga4_events: "pending" /* the fake property has not sent every ecommerce event */,
      ga4_property_metadata: "completed",
      lead_tracking: "pending",
      order_reconciliation: "completed",
      sprint7: "deferred",
    })
    expect(by.lead_tracking.statusDetail).toMatch(/not measured yet/)
    const { rows } = await db().query(`SELECT kind FROM geo.readiness_events WHERE item_id = $1 ORDER BY at`, [by.ga4.id])
    expect(rows.map((r) => r.kind)).toEqual(expect.arrayContaining(["details", "status"]))
  })
})
