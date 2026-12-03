import { generateKeyPairSync } from "crypto"

import { close, db, rebuild, siteId } from "../__testkit__"
import { bingDate, bingRows, gscRows, runSearchImports, setSearchSource, syncSource } from "../../seo/search-data"

/**
 * Suite Q — Sprint 3D: the daily Google/Bing import. A fake fetch answers with the shapes of real
 * Search Console responses (validated read-only on 2 Dec 2026); Google and Bing are never contacted,
 * and every request must be one of the read-only endpoints.
 */

let pj: string
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  process.env.SEO_GOOGLE_CLIENT_EMAIL = "reader@test.iam.gserviceaccount.com"
  process.env.SEO_GOOGLE_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
})
afterAll(close)

const BY = "55555555-5555-4555-8555-555555555555"
/* Real daily totals and Google's own incomplete-data marker (2 Dec 2026). */
let byDate = {
  rows: [
    { keys: ["2026-11-29"], clicks: 1, impressions: 182, ctr: 0.0055, position: 9.1 },
    { keys: ["2026-11-30"], clicks: 0, impressions: 153, ctr: 0, position: 9.8 },
    { keys: ["2026-12-01"], clicks: 0, impressions: 176, ctr: 0, position: 8.7 },
    { keys: ["2026-12-02"], clicks: 0, impressions: 36, ctr: 0, position: 7.2 },
  ],
  metadata: { firstIncompleteDate: "2026-12-01" },
}
const byPage = { rows: [{ keys: ["2026-11-30", "https://pranajiva.in/knowledge/adrak-vs-sonth-fresh-vs-dry-ginger"], clicks: 0, impressions: 20, ctr: 0, position: 7 }] }
const byQuery = { rows: [{ keys: ["2026-11-30", "pranajiva"], clicks: 1, impressions: 2, ctr: 0.5, position: 1.5 }] }
const byPageQuery = { rows: [{ keys: ["2026-11-30", "https://pranajiva.in/", "pranajiva"], clicks: 1, impressions: 2, ctr: 0.5, position: 1.5 }] }
const inspected = { inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed", robotsTxtState: "ALLOWED", indexingState: "INDEXING_ALLOWED", lastCrawlTime: "2026-11-29T01:12:27Z", pageFetchState: "SUCCESSFUL", googleCanonical: "https://pranajiva.in/", userCanonical: "https://pranajiva.in/" } } }

const READ_ONLY = [/^https:\/\/oauth2\.googleapis\.com\/token$/, /^https:\/\/www\.googleapis\.com\/webmasters\/v3\/sites\/sc-domain%3Apranajiva\.in\/searchAnalytics\/query$/, /^https:\/\/searchconsole\.googleapis\.com\/v1\/urlInspection\/index:inspect$/]
let calls: string[] = []
const google = (async (url: string, init?: any) => {
  calls.push(url)
  if (!READ_ONLY.some((r) => r.test(url))) throw new Error(`Unexpected request: ${url}`)
  const json = (v: unknown) => ({ ok: true, status: 200, json: async () => v })
  if (url.includes("oauth2")) {
    expect(String(init.body)).toContain("grant_type=urn")
    return json({ access_token: "t" })
  }
  if (url.includes("urlInspection")) return json(inspected)
  const dims = JSON.parse(init.body).dimensions.join(",")
  return json(dims === "date" ? byDate : dims === "date,page" ? byPage : dims === "date,query" ? byQuery : byPageQuery)
}) as unknown as typeof fetch

beforeEach(async () => {
  await db().query(`TRUNCATE seo.order_exclusions, seo.analytics_audits, seo.analytics_reports, seo.analytics_row_changes, seo.analytics_rows, seo.index_inspections, seo.search_metric_changes, seo.search_metrics, seo.search_syncs`)
  await db().query(`UPDATE seo.sites SET settings = settings - 'search'`)
  await db().query(`DELETE FROM seo.pages WHERE site_id = $1`, [pj])
  await db().query(`INSERT INTO seo.pages (site_id, url, status, in_sitemap) VALUES ($1, 'https://pranajiva.in/', 200, TRUE), ($1, 'https://pranajiva.in/about', 200, TRUE), ($1, 'https://pranajiva.in/cart', 200, FALSE)`, [pj])
  calls = []
})

it("dates Google marks incomplete are stored as fresh, never as final", async () => {
  const r = await gscRows("t", "sc-domain:pranajiva.in", "2026-11-29", "2026-12-02", ["date"], google)
  expect(r.rows.map((x) => [x.date, x.dimension, x.state])).toEqual([
    ["2026-11-29", "total", "final"],
    ["2026-11-30", "total", "final"],
    ["2026-12-01", "total", "fresh"],
    ["2026-12-02", "total", "fresh"],
  ])
})

it("off until a person turns it on; then imports totals, pages, queries and a rotation of inspections — read-only calls only", async () => {
  await expect(syncSource(pj, "google", "manual", BY, { fetcher: google })).rejects.toThrow(/off/)
  await setSearchSource(pj, "google", true, BY)
  const now = new Date("2026-12-03T02:10:00Z")
  const r = await syncSource(pj, "google", "manual", BY, { fetcher: google, now })
  expect(r).toMatchObject({ status: "done", rows: 7, added: 7, changed: 0, inspections: 2, from: "2026-09-04", to: "2026-12-03" })
  const { rows: sync } = await db().query(`SELECT final_through::text AS f, fresh_through::text AS fr FROM seo.search_syncs WHERE id = $1`, [r.syncId])
  expect(sync[0]).toEqual({ f: "2026-11-30", fr: "2026-12-02" })
  /* Site totals are Google's own totals, not a sum of query rows. */
  const { rows: totals } = await db().query(`SELECT SUM(impressions)::int AS i FROM seo.search_metrics WHERE dimension = 'total'`)
  expect(totals[0].i).toBe(547)
  /* Inspections: indexable sitemap pages only (not the cart), none again within a week. */
  expect((await db().query(`SELECT url, verdict FROM seo.index_inspections ORDER BY url`)).rows).toEqual([
    { url: "https://pranajiva.in/", verdict: "PASS" },
    { url: "https://pranajiva.in/about", verdict: "PASS" },
  ])
  expect(calls.every((u) => READ_ONLY.some((x) => x.test(u)))).toBe(true)

  /* The same data again: nothing new, nothing revised, no page re-inspected; the window overlaps the last final day. */
  const again = await syncSource(pj, "google", "manual", BY, { fetcher: google, now })
  expect(again).toMatchObject({ added: 0, changed: 0, inspections: 0, from: "2026-11-14" })

  /* Google revises a fresh day and finalises it: the row is updated, the earlier values kept. */
  byDate = { ...byDate, rows: byDate.rows.map((x) => (x.keys[0] === "2026-12-01" ? { ...x, impressions: 190 } : x)), metadata: { firstIncompleteDate: "2026-12-02" } }
  const later = await syncSource(pj, "google", "manual", BY, { fetcher: google, now })
  expect(later.changed).toBe(1)
  expect((await db().query(`SELECT impressions, data_state, revision FROM seo.search_metrics WHERE dimension = 'total' AND data_date = '2026-12-01'`)).rows[0]).toEqual({ impressions: 190, data_state: "final", revision: 2 })
  expect((await db().query(`SELECT impressions, data_state, revision FROM seo.search_metric_changes`)).rows).toEqual([{ impressions: 176, data_state: "fresh", revision: 1 }])
})

it("the daily job runs once per source per day and records a failure instead of retrying", async () => {
  await setSearchSource(pj, "google", true, BY)
  const failing = (async (url: string) => (url.includes("oauth2") ? { ok: false, status: 400, json: async () => ({ error: "invalid_grant" }) } : google(url))) as unknown as typeof fetch
  const realFetch = global.fetch
  global.fetch = failing
  try {
    const now = new Date("2026-12-03T02:10:00Z")
    const first = await runSearchImports(now)
    expect(first).toEqual([{ siteId: pj, source: "google", ok: false, detail: expect.stringMatching(/did not issue a token/) }])
    expect(await runSearchImports(now)).toEqual([])
    expect((await db().query(`SELECT status FROM seo.search_syncs WHERE trigger = 'schedule'`)).rows).toEqual([{ status: "failed" }])
  } finally {
    global.fetch = realFetch
  }
})

it("Bing: WCF dates, provider totals, positions of -1 or 0 are 'none', and the key never appears in an error", async () => {
  expect(bingDate("/Date(1732924800000-0800)/")).toBe("2024-11-30")
  const KEY = "secretkey0123456789abcdef"
  const bing = (async (url: string) => {
    const m = url.match(/json\/(\w+)\?/)![1]
    const d =
      m === "GetRankAndTrafficStats"
        ? [{ Date: "/Date(1764460800000)/", Clicks: 2, Impressions: 40 }]
        : m === "GetQueryStats"
          ? [{ Query: "pranajiva", Date: "/Date(1764460800000)/", Clicks: 1, Impressions: 5, AvgImpressionPosition: 2.4 }]
          : [{ Query: "https://pranajiva.in/about", Date: "/Date(1764460800000)/", Clicks: 0, Impressions: 3, AvgImpressionPosition: -1 }]
    return { ok: true, status: 200, json: async () => ({ d }) }
  }) as unknown as typeof fetch
  const rows = await bingRows(KEY, "https://pranajiva.in/", bing)
  expect(rows.map((r) => [r.dimension, r.date, r.page || r.query, r.impressions, r.position])).toEqual([
    ["total", "2025-11-30", "", 40, null],
    ["query", "2025-11-30", "pranajiva", 5, 2.4],
    ["page", "2025-11-30", "https://pranajiva.in/about", 3, null],
  ])
  const refused = (async () => ({ ok: false, status: 401, json: async () => ({ ErrorCode: 14 }) })) as unknown as typeof fetch
  const err = (await bingRows(KEY, "https://pranajiva.in/", refused).then(
    () => null,
    (e: Error) => e
  )) as Error | null
  expect(err).not.toBeNull()
  expect(String(err!.message)).not.toContain(KEY)
})
