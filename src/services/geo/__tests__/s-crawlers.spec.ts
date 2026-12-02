import { close, db, rebuild, siteId } from "../__testkit__"
import { ingestCrawlerBatch } from "../../seo/crawlers"

/** Suite S — Sprint 3E: the backend side of the crawler collector (aggregates only; resends ignored). */

let pj: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  await db().query(`DELETE FROM seo.pages WHERE site_id = $1`, [pj])
  await db().query(`INSERT INTO seo.pages (site_id, url, status, in_sitemap) VALUES ($1, 'https://pranajiva.in', 200, TRUE), ($1, 'https://pranajiva.in/about', 200, TRUE)`, [pj])
})
afterAll(close)

const id = (n: number) => String(n).padStart(64, "a")
const row = (over: Record<string, unknown> = {}) => ({ date: "2026-12-02", family: "GPTBot", category: "training", verification: "verified", path: "/about", status: "2xx", count: 2, lastSeen: "2026-12-02T10:00:00Z", ...over })

it("adds a batch's visits once; a resent batch adds nothing; unknown paths are stored as (other)", async () => {
  const batch = { batchId: id(1), rows: [row(), row({ path: "/", verification: "not_in_list", count: 1 }), row({ path: "/some/private-looking/thing", count: 3 })] }
  expect(await ingestCrawlerBatch("pranajiva", "crawlers-v1", batch, { lines: 10 })).toEqual({ duplicate: false, rows: 3, visits: 6 })
  expect(await ingestCrawlerBatch("pranajiva", "crawlers-v1", batch, { lines: 10 })).toEqual({ duplicate: true, rows: 0, visits: 0 })
  await ingestCrawlerBatch("pranajiva", "crawlers-v1", { batchId: id(2), rows: [row({ count: 5, lastSeen: "2026-12-02T11:00:00Z" })] }, null)
  const { rows } = await db().query(`SELECT path, verification, visits, last_seen FROM seo.crawler_daily ORDER BY path, verification`)
  expect(rows.map((r) => [r.path, r.verification, r.visits, new Date(r.last_seen).toISOString()])).toEqual([
    ["(other)", "verified", 3, "2026-12-02T10:00:00.000Z"],
    ["/", "not_in_list", 1, "2026-12-02T10:00:00.000Z"],
    ["/about", "verified", 7, "2026-12-02T11:00:00.000Z"],
  ])
  await expect(db().query(`DELETE FROM seo.crawler_batches`)).rejects.toThrow()
})

it("refuses anything outside the expected shape, and unknown sites", async () => {
  await expect(ingestCrawlerBatch("pranajiva", "c", { batchId: id(3), rows: [row({ verification: "maybe" })] }, null)).rejects.toThrow(/expected shape/)
  await expect(ingestCrawlerBatch("pranajiva", "c", { batchId: id(4), rows: [row({ count: -1 })] }, null)).rejects.toThrow(/impossible/)
  await expect(ingestCrawlerBatch("pranajiva", "c", { batchId: "x", rows: [] }, null)).rejects.toThrow(/id/)
  await expect(ingestCrawlerBatch("nowhere", "c", { batchId: id(5), rows: [] }, null)).rejects.toThrow(/Unknown site/)
  expect((await db().query(`SELECT COUNT(*)::int AS n FROM seo.crawler_batches WHERE batch_id IN ($1, $2)`, [id(3), id(4)])).rows[0].n).toBe(0)
})
