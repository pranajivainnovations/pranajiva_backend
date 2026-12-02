import { seoDb, SeoError } from "./db"

/**
 * Sprint 3E — receive the crawler collector's daily aggregates (ops/crawler-collector/collector.py).
 *
 * Every field is checked; nothing that could identify a person is accepted (the collector sends no
 * IPs, and a path that is not one of the site's public pages is stored as "(other)"). A batch is a
 * byte range of one log file: its id is the primary key of seo.crawler_batches, so a resend after a
 * timeout is recognised and adds nothing.
 */

const VERIFICATION = new Set(["verified", "not_in_list", "spoofed", "unverified", "unverifiable"])
const CATEGORY = new Set(["search", "user", "training", "classic"])
const SPECIAL = new Set(["/robots.txt", "/sitemap.xml", "/llms.txt", "(asset)", "(other)"])
const MAX_ROWS = 20_000

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname.replace(/\/+$/, "") || "/"
  } catch {
    return null
  }
}

export async function ingestCrawlerBatch(siteSlug: unknown, collector: unknown, batch: any, stats: unknown) {
  const { rows: site } = await seoDb().query(`SELECT id FROM seo.sites WHERE slug = $1`, [String(siteSlug ?? "")])
  if (!site[0]) throw new SeoError("Unknown site.")
  const siteId: string = site[0].id
  const batchId = String(batch?.batchId ?? "")
  if (!/^[0-9a-f]{64}$/.test(batchId)) throw new SeoError("A batch needs its id.")
  const rows: any[] = Array.isArray(batch?.rows) ? batch.rows : []
  if (rows.length > MAX_ROWS) throw new SeoError("Batch too large.")
  const { rows: pages } = await seoDb().query(`SELECT url FROM seo.pages WHERE site_id = $1`, [siteId])
  const known = new Set(pages.map((p) => pathOf(p.url)).filter(Boolean) as string[])
  const clean = rows.map((r) => {
    const day = String(r?.date ?? "")
    const family = String(r?.family ?? "")
    const category = String(r?.category ?? "")
    const verification = String(r?.verification ?? "")
    const status = String(r?.status ?? "")
    const count = Number(r?.count)
    const lastSeen = r?.lastSeen ? new Date(String(r.lastSeen)) : null
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^[A-Za-z0-9-]{2,40}$/.test(family) || !CATEGORY.has(category) || !VERIFICATION.has(verification) || !/^[1-5]xx$/.test(status))
      throw new SeoError("A row in the batch is not in the expected shape.")
    if (!Number.isInteger(count) || count < 1 || count > 1_000_000) throw new SeoError("A row has an impossible count.")
    if (lastSeen && isNaN(lastSeen.getTime())) throw new SeoError("A row has an invalid time.")
    const raw = String(r?.path ?? "")
    const normal = raw.replace(/\/+$/, "") || "/"
    const path = SPECIAL.has(raw) ? raw : known.has(normal) ? normal : "(other)"
    return { day, family, category, verification, status, count, lastSeen, path }
  })
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    const visits = clean.reduce((n, r) => n + r.count, 0)
    const { rows: ins } = await client.query(
      `INSERT INTO seo.crawler_batches (batch_id, site_id, collector, rows_in, visits, stats) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (batch_id) DO NOTHING RETURNING batch_id`,
      [batchId, siteId, String(collector ?? "").slice(0, 24), clean.length, visits, stats == null ? null : JSON.stringify(stats)]
    )
    if (!ins[0]) {
      await client.query("ROLLBACK")
      return { duplicate: true, rows: 0, visits: 0 }
    }
    for (const r of clean)
      await client.query(
        `INSERT INTO seo.crawler_daily (site_id, day, family, category, verification, path, status_class, visits, last_seen) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (site_id, day, family, verification, path, status_class) DO UPDATE SET visits = seo.crawler_daily.visits + EXCLUDED.visits,
           last_seen = GREATEST(seo.crawler_daily.last_seen, EXCLUDED.last_seen)`,
        [siteId, r.day, r.family, r.category, r.verification, r.path, r.status, r.count, r.lastSeen]
      )
    await client.query("COMMIT")
    return { duplicate: false, rows: clean.length, visits }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}
