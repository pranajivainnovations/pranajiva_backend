import { createSign } from "crypto"

import { resolveConnectorKey } from "./connector-keys"
import { seoDb, SeoError } from "./db"

/**
 * Sprint 3D — daily read-only import of search performance from Google Search Console and Bing
 * Webmaster Tools into the existing SEO Health area (no second SEO engine; the daily technical audit
 * stays the source of truth for problems).
 *
 *   Google   the existing read-only service account (SEO_GOOGLE_* or the GOOGLE_DRIVE_* credentials
 *            already used for Drive), scope webmasters.readonly — it cannot change anything. Search
 *            analytics by date: site total, page, query, page×query; Google's own "fresh" (incomplete)
 *            days are labelled, never passed off as final. URL Inspection on a rotation of at most
 *            INSPECT_PER_DAY pages (quota 2,000/day/site), oldest-checked first — not every page daily.
 *   Bing     the sealed Bing Webmaster API key: site totals, top queries and top pages, as Bing
 *            reports them (its own definitions; never added to Google's).
 *   Storage  idempotent upsert per source/date/dimension/key; a changed value bumps the revision and
 *            the previous values are kept (late-arriving data never silently overwrites history).
 *   Safety   off per site until a person turns a source on; one import per site and source at a time;
 *            errors are recorded on the sync, never retried in a loop; no recrawl requests, no settings
 *            changes, no sitemap submissions — read calls only.
 */

export const INSPECT_PER_DAY = 20
export const FIRST_IMPORT_DAYS = 90
export const OVERLAP_DAYS = 16
const PAGE_ROWS = 25_000

export type Source = "google" | "bing"
type Fetch = typeof fetch
interface Row {
  date: string
  dimension: "total" | "page" | "query" | "page_query"
  page: string
  query: string
  clicks: number
  impressions: number
  ctr: number | null
  position: number | null
  state: "final" | "fresh"
}

/* ── Credentials ─────────────────────────────────────────────────────────────────────────────── */

export function googleCredentials(): { email: string; key: string } | null {
  const email = (process.env.SEO_GOOGLE_CLIENT_EMAIL || process.env.GOOGLE_DRIVE_CLIENT_EMAIL || "").trim()
  const raw = process.env.SEO_GOOGLE_PRIVATE_KEY || process.env.GOOGLE_DRIVE_PRIVATE_KEY || ""
  const key = raw.trim().replace(/^["']|["']$/g, "").replace(/\\n/g, "\n")
  return email && key.includes("PRIVATE KEY") ? { email, key } : null
}

const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url")

export const SEARCH_CONSOLE_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly"
/** Sprint 6A: the same service account, read-only Analytics scope (reports and property metadata only). */
export const ANALYTICS_READONLY_SCOPE = "https://www.googleapis.com/auth/analytics.readonly"

/** An access token for one read-only scope (RS256 assertion, Node crypto; no new dependency). Search Console by default. */
export async function googleToken(fetcher: Fetch = fetch, now = new Date(), scope: string = SEARCH_CONSOLE_SCOPE): Promise<string> {
  if (scope !== SEARCH_CONSOLE_SCOPE && scope !== ANALYTICS_READONLY_SCOPE) throw new SeoError("Only the read-only Search Console and Analytics scopes are allowed.")
  const c = googleCredentials()
  if (!c) throw new SeoError("The Google service account is not configured on the backend (SEO_GOOGLE_CLIENT_EMAIL / SEO_GOOGLE_PRIVATE_KEY).")
  const iat = Math.floor(now.getTime() / 1000)
  const head = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))
  const body = b64(JSON.stringify({ iss: c.email, scope, aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 600 }))
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(c.key)
  const res = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${body}.${b64(sig)}` }).toString(),
  })
  const j: any = await res.json().catch(() => null)
  if (!j?.access_token) throw new SeoError(`Google did not issue a token (${res.status} ${j?.error ?? ""}).`)
  return j.access_token
}

/* ── Settings ────────────────────────────────────────────────────────────────────────────────── */

export interface SearchSettings {
  google: { enabled: boolean; property: string }
  bing: { enabled: boolean; siteUrl: string }
}

export async function searchSettings(siteId: string): Promise<SearchSettings> {
  const { rows } = await seoDb().query(`SELECT base_url, settings->'search' AS s FROM seo.sites WHERE id = $1`, [siteId])
  if (!rows[0]) throw new SeoError("That site was not found.")
  const host = new URL(rows[0].base_url).hostname.replace(/^www\./, "")
  const s = rows[0].s ?? {}
  return {
    google: { enabled: s.google?.enabled === true, property: typeof s.google?.property === "string" ? s.google.property : `sc-domain:${host}` },
    bing: { enabled: s.bing?.enabled === true, siteUrl: typeof s.bing?.siteUrl === "string" ? s.bing.siteUrl : String(rows[0].base_url).replace(/\/?$/, "/") },
  }
}

/** Turn a source's daily import on or off (a person's decision; logged on the site's history). */
export async function setSearchSource(siteId: string, source: unknown, enabled: unknown, by: string) {
  const src = String(source)
  if (src !== "google" && src !== "bing") throw new SeoError("Choose Google or Bing.")
  const cur = await searchSettings(siteId)
  const next = { ...cur, [src]: { ...cur[src as Source], enabled: enabled === true } }
  await seoDb().query(`UPDATE seo.sites SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{search}', $2::jsonb) WHERE id = $1`, [siteId, JSON.stringify(next)])
  await seoDb().query(
    `INSERT INTO seo.search_syncs (site_id, source, trigger, status, finished_at, error, created_by) VALUES ($1, $2, 'manual', 'skipped', NOW(), $3, $4)`,
    [siteId, src, enabled === true ? "Daily import turned on" : "Daily import turned off", by]
  )
  return next
}

/* ── Storage ─────────────────────────────────────────────────────────────────────────────────── */

const same = (a: number | null, b: number | null) => (a == null && b == null) || (a != null && b != null && Math.abs(Number(a) - Number(b)) < 1e-6)

async function store(siteId: string, source: Source, rows: Row[], syncId: string) {
  let added = 0
  let changed = 0
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    for (const r of rows) {
      const key = [siteId, source, r.date, r.dimension, r.page, r.query]
      const { rows: cur } = await client.query(
        `SELECT clicks, impressions, ctr::float AS ctr, position::float AS position, data_state, revision FROM seo.search_metrics
          WHERE site_id = $1 AND source = $2 AND data_date = $3 AND dimension = $4 AND page = $5 AND query = $6`,
        key
      )
      const c = cur[0]
      if (!c) {
        await client.query(
          `INSERT INTO seo.search_metrics (site_id, source, data_date, dimension, page, query, clicks, impressions, ctr, position, data_state, sync_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [...key, r.clicks, r.impressions, r.ctr, r.position, r.state, syncId]
        )
        added++
        continue
      }
      if (c.clicks === r.clicks && c.impressions === r.impressions && same(c.ctr, r.ctr) && same(c.position, r.position) && c.data_state === r.state) continue
      await client.query(
        `INSERT INTO seo.search_metric_changes (site_id, source, data_date, dimension, page, query, revision, clicks, impressions, ctr, position, data_state, sync_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [...key, c.revision, c.clicks, c.impressions, c.ctr, c.position, c.data_state, syncId]
      )
      await client.query(
        `UPDATE seo.search_metrics SET clicks = $7, impressions = $8, ctr = $9, position = $10, data_state = $11, revision = revision + 1, retrieved_at = NOW(), sync_id = $12
          WHERE site_id = $1 AND source = $2 AND data_date = $3 AND dimension = $4 AND page = $5 AND query = $6`,
        [...key, r.clicks, r.impressions, r.ctr, r.position, r.state, syncId]
      )
      changed++
    }
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
  return { added, changed }
}

/* ── Google ──────────────────────────────────────────────────────────────────────────────────── */

const isoDay = (d: Date) => d.toISOString().slice(0, 10)
const addDays = (key: string, n: number) => isoDay(new Date(Date.parse(`${key}T00:00:00Z`) + n * 864e5))

/** Search analytics rows for one dimension set, all pages of results; dates on/after Google's firstIncompleteDate are "fresh". */
export async function gscRows(token: string, property: string, from: string, to: string, dims: string[], fetcher: Fetch = fetch): Promise<{ rows: Row[]; firstIncomplete: string | null }> {
  const dimension: Row["dimension"] = dims.length === 1 ? "total" : dims.length === 3 ? "page_query" : dims[1] === "page" ? "page" : "query"
  const out: Row[] = []
  let firstIncomplete: string | null = null
  for (let start = 0; ; start += PAGE_ROWS) {
    const res = await fetcher(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ startDate: from, endDate: to, dimensions: dims, dataState: "all", rowLimit: PAGE_ROWS, startRow: start }),
    })
    const j: any = await res.json().catch(() => null)
    if (!res.ok || j?.error) throw new SeoError(`Search Console refused the query (${res.status} ${j?.error?.status ?? ""}: ${String(j?.error?.message ?? "").slice(0, 160)}).`)
    if (j?.metadata?.firstIncompleteDate) firstIncomplete = j.metadata.firstIncompleteDate
    const rows: any[] = Array.isArray(j?.rows) ? j.rows : []
    for (const r of rows) {
      const keys: string[] = r.keys ?? []
      out.push({
        date: keys[0],
        dimension,
        page: dims.includes("page") ? String(keys[dims.indexOf("page")] ?? "") : "",
        query: dims.includes("query") ? String(keys[dims.indexOf("query")] ?? "").slice(0, 500) : "",
        clicks: Math.round(Number(r.clicks) || 0),
        impressions: Math.round(Number(r.impressions) || 0),
        ctr: typeof r.ctr === "number" ? r.ctr : null,
        position: typeof r.position === "number" ? Math.round(r.position * 100) / 100 : null,
        state: "final",
      })
    }
    if (rows.length < PAGE_ROWS) break
  }
  for (const r of out) r.state = firstIncomplete && r.date >= firstIncomplete ? "fresh" : "final"
  return { rows: out, firstIncomplete }
}

/** Pages to inspect today: indexable sitemap pages, never-checked first, then the longest unchecked; none checked twice in 7 days. */
async function inspectionQueue(siteId: string, limit: number): Promise<string[]> {
  const { rows } = await seoDb().query(
    `SELECT p.url FROM seo.pages p
       LEFT JOIN LATERAL (SELECT MAX(i.inspected_at) AS at FROM seo.index_inspections i WHERE i.site_id = p.site_id AND i.url = p.url) last ON TRUE
      WHERE p.site_id = $1 AND p.status = 200 AND p.in_sitemap AND (last.at IS NULL OR last.at < NOW() - INTERVAL '7 days')
      ORDER BY last.at NULLS FIRST, p.url LIMIT $2`,
    [siteId, limit]
  )
  return rows.map((r) => r.url)
}

export async function inspect(token: string, property: string, url: string, fetcher: Fetch = fetch) {
  const res = await fetcher("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ inspectionUrl: url, siteUrl: property, languageCode: "en-IN" }),
  })
  const j: any = await res.json().catch(() => null)
  if (!res.ok || j?.error) return { error: `${res.status} ${j?.error?.status ?? ""}`.trim() }
  const s = j?.inspectionResult?.indexStatusResult ?? {}
  return {
    verdict: s.verdict ?? null,
    coverage: s.coverageState ?? null,
    indexing: s.indexingState ?? null,
    robots: s.robotsTxtState ?? null,
    fetch: s.pageFetchState ?? null,
    lastCrawl: s.lastCrawlTime ?? null,
    googleCanonical: s.googleCanonical ?? null,
    userCanonical: s.userCanonical ?? null,
  }
}

/* ── Bing ────────────────────────────────────────────────────────────────────────────────────── */

/** Bing's WCF dates: "/Date(1732406400000)/" or "/Date(1732406400000-0800)/" → the UTC calendar date. */
export function bingDate(v: unknown): string | null {
  const m = String(v ?? "").match(/\/Date\((-?\d+)([+-]\d{4})?\)\//)
  return m ? isoDay(new Date(Number(m[1]))) : null
}

const bingPosition = (v: unknown) => (typeof v === "number" && v > 0 ? Math.round(v * 100) / 100 : null)

export async function bingRows(key: string, siteUrl: string, fetcher: Fetch = fetch): Promise<Row[]> {
  const call = async (method: string) => {
    const res = await fetcher(`https://ssl.bing.com/webmaster/api.svc/json/${method}?siteUrl=${encodeURIComponent(siteUrl)}&apikey=${encodeURIComponent(key)}`)
    const j: any = await res.json().catch(() => null)
    if (!res.ok || !Array.isArray(j?.d)) throw new SeoError(`Bing refused ${method} (${res.status}${j?.ErrorCode != null ? ` code ${j.ErrorCode}` : ""}).`)
    return j.d as any[]
  }
  const out: Row[] = []
  for (const r of await call("GetRankAndTrafficStats")) {
    const date = bingDate(r.Date)
    if (date) out.push({ date, dimension: "total", page: "", query: "", clicks: Number(r.Clicks) || 0, impressions: Number(r.Impressions) || 0, ctr: null, position: null, state: "final" })
  }
  for (const [method, dimension, field] of [["GetQueryStats", "query", "Query"], ["GetPageStats", "page", "Query"]] as const) {
    for (const r of await call(method)) {
      const date = bingDate(r.Date)
      const keyValue = String(r[field] ?? "").slice(0, 500)
      if (!date || !keyValue) continue
      out.push({
        date,
        dimension,
        page: dimension === "page" ? keyValue : "",
        query: dimension === "query" ? keyValue : "",
        clicks: Number(r.Clicks) || 0,
        impressions: Number(r.Impressions) || 0,
        ctr: Number(r.Impressions) > 0 ? (Number(r.Clicks) || 0) / Number(r.Impressions) : null,
        position: bingPosition(r.AvgImpressionPosition),
        state: "final",
      })
    }
  }
  return out
}

/* ── Sync ────────────────────────────────────────────────────────────────────────────────────── */

async function lastFinal(siteId: string, source: Source): Promise<string | null> {
  const { rows } = await seoDb().query(
    `SELECT MAX(final_through)::text AS d FROM seo.search_syncs WHERE site_id = $1 AND source = $2 AND status IN ('done', 'partial')`,
    [siteId, source]
  )
  return rows[0]?.d ?? null
}

export async function syncSource(siteId: string, source: Source, trigger: "schedule" | "manual", by: string | null, opts: { fetcher?: Fetch; now?: Date } = {}) {
  const fetcher = opts.fetcher ?? fetch
  const now = opts.now ?? new Date()
  const settings = await searchSettings(siteId)
  if (!settings[source].enabled) throw new SeoError(`The ${source === "google" ? "Google" : "Bing"} import is off for this site.`)
  const lock = await seoDb().connect()
  try {
    const { rows: got } = await lock.query(`SELECT pg_try_advisory_lock(hashtext('seo-search:' || $1::text || ':' || $2::text)) AS ok`, [siteId, source])
    if (!got[0].ok) throw new SeoError("An import for this site is already running.")
    const today = isoDay(now)
    const prev = await lastFinal(siteId, source)
    const from = prev ? addDays(prev, -OVERLAP_DAYS) : addDays(today, -FIRST_IMPORT_DAYS)
    const { rows: s } = await seoDb().query(
      `INSERT INTO seo.search_syncs (site_id, source, trigger, from_date, to_date, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [siteId, source, trigger, from, today, by]
    )
    const syncId = s[0].id as string
    try {
      let rows: Row[] = []
      let inspections = 0
      let inspectError: string | null = null
      if (source === "google") {
        const token = await googleToken(fetcher, now)
        const property = settings.google.property
        for (const dims of [["date"], ["date", "page"], ["date", "query"], ["date", "page", "query"]]) rows.push(...(await gscRows(token, property, from, today, dims, fetcher)).rows)
        for (const url of await inspectionQueue(siteId, INSPECT_PER_DAY)) {
          const r = await inspect(token, property, url, fetcher)
          await seoDb().query(
            `INSERT INTO seo.index_inspections (site_id, url, verdict, coverage_state, indexing_state, robots_state, page_fetch_state, last_crawl_at, google_canonical, user_canonical, error, sync_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            "error" in r
              ? [siteId, url, null, null, null, null, null, null, null, null, r.error, syncId]
              : [siteId, url, r.verdict, r.coverage, r.indexing, r.robots, r.fetch, r.lastCrawl, r.googleCanonical, r.userCanonical, null, syncId]
          )
          inspections++
          if ("error" in r) {
            inspectError = `URL inspection stopped: ${r.error}`
            break
          }
        }
      } else {
        const key = await resolveConnectorKey(siteId, "bing_webmaster")
        if (!key) throw new SeoError("No Bing Webmaster API key is saved for this site.")
        rows = (await bingRows(key.key, settings.bing.siteUrl, fetcher)).filter((r) => r.date >= from)
      }
      const { added, changed } = await store(siteId, source, rows, syncId)
      const finals = rows.filter((r) => r.state === "final").map((r) => r.date).sort()
      const freshes = rows.filter((r) => r.state === "fresh").map((r) => r.date).sort()
      await seoDb().query(
        `UPDATE seo.search_syncs SET status = $2, rows_read = $3, rows_added = $4, rows_changed = $5, final_through = $6, fresh_through = $7, inspections = $8, error = $9, finished_at = NOW() WHERE id = $1`,
        [syncId, inspectError ? "partial" : "done", rows.length, added, changed, finals.pop() ?? prev, freshes.pop() ?? null, inspections, inspectError]
      )
      return { syncId, status: inspectError ? "partial" : "done", rows: rows.length, added, changed, inspections, from, to: today }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      await seoDb().query(`UPDATE seo.search_syncs SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`, [syncId, msg.slice(0, 500)])
      throw e instanceof SeoError ? e : new SeoError(msg)
    } finally {
      await lock.query(`SELECT pg_advisory_unlock(hashtext('seo-search:' || $1::text || ':' || $2::text))`, [siteId, source]).catch(() => undefined)
    }
  } finally {
    lock.release()
  }
}

/** The daily job: every enabled site and source, once a day; a failure is recorded and waits for tomorrow. */
export async function runSearchImports(now = new Date()) {
  const { rows } = await seoDb().query(`SELECT id FROM seo.sites WHERE enabled AND (settings->'search'->'google'->>'enabled' = 'true' OR settings->'search'->'bing'->>'enabled' = 'true')`)
  const results: Array<{ siteId: string; source: Source; ok: boolean; detail: string }> = []
  for (const r of rows) {
    const s = await searchSettings(r.id)
    for (const source of ["google", "bing"] as Source[]) {
      if (!s[source].enabled) continue
      const { rows: today } = await seoDb().query(
        `SELECT 1 FROM seo.search_syncs WHERE site_id = $1 AND source = $2 AND trigger = 'schedule' AND started_at > NOW() - INTERVAL '20 hours'`,
        [r.id, source]
      )
      if (today[0]) continue
      try {
        const x = await syncSource(r.id, source, "schedule", null, { now })
        results.push({ siteId: r.id, source, ok: true, detail: `${x.rows} rows (${x.added} new, ${x.changed} revised), ${x.inspections} pages inspected` })
      } catch (e) {
        results.push({ siteId: r.id, source, ok: false, detail: e instanceof Error ? e.message : String(e) })
      }
    }
  }
  return results
}
