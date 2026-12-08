import { seoDb, SeoError } from "./db"
import { ANALYTICS_READONLY_SCOPE, googleToken } from "./search-data"

/**
 * Sprint 6A — read-only Google Analytics 4 connection and daily aggregate import.
 *
 *   Access     the existing service account (the one Search Console uses), scope analytics.readonly.
 *              Reports, metadata and compatibility checks only (Data API v1beta), and the property /
 *              stream identity (Admin API v1beta, read-only) when that API is available. Nothing in GA4
 *              changes: no property, filter, channel group, key event, consent or tag setting.
 *   Reports    fixed, versioned definitions (REPORTS): each has an explicit grain, a stream filter when a
 *              stream is set, and is checked for compatibility in the audit before it is relied on.
 *   Storage    seo.analytics_rows, one row per report / date / dimension values. A changed value bumps the
 *              revision and the old one goes to seo.analytics_row_changes. What each call returned (row
 *              count, "(other)" loss, thresholding, sampling, quota, currency, zone) is kept per sync.
 *   Dates      in the property's time zone; today is never imported; the last PROVISIONAL_DAYS days are
 *              labelled provisional and every run re-reads the last REFETCH_DAYS days.
 *   Privacy    aggregates only. Landing pages keep the path only (no query string or fragment); anything
 *              that looks like an e-mail address is redacted. No user, client or transaction IDs stored.
 *   Safety     off per site until a person verifies the property and turns it on; one run at a time;
 *              bounded retries; a failure is recorded on the sync and waits for the next day.
 */

export const GA4_REPORTS_VERSION = "ga4-r1"
export const FIRST_IMPORT_DAYS = 90
export const REFETCH_DAYS = 7
export const PROVISIONAL_DAYS = 3
export const PERIODS = [7, 28, 90] as const
const PAGE_LIMIT = 10_000
const DATA = "https://analyticsdata.googleapis.com/v1beta"
const ADMIN = "https://analyticsadmin.googleapis.com/v1beta"

/** The ecommerce funnel events the storefront sends, plus the enquiry event (6C). */
export const TRACKED_EVENTS = [
  "view_item_list",
  "select_item",
  "view_item",
  "add_to_cart",
  "view_cart",
  "begin_checkout",
  "add_shipping_info",
  "add_payment_info",
  "purchase",
  "generate_lead",
  /* A free-sample request the server accepted (storefront app/sample, Sprint 7B Phase 2A, 8 Dec 2026).
     Kept apart from generate_lead, which OPS reads as a corporate enquiry. */
  "sample_request",
] as const

const SESSION_METRICS = ["sessions", "engagedSessions", "keyEvents", "ecommercePurchases", "purchaseRevenue"]

export interface ReportDef {
  dims: string[]
  metrics: string[]
  /** Event-name allowlist, for the event report only. */
  events?: readonly string[]
  note: string
}

export const REPORTS: Record<string, ReportDef> = {
  site: {
    dims: ["date"],
    metrics: ["sessions", "engagedSessions", "keyEvents", "ecommercePurchases", "purchaseRevenue", "screenPageViews"],
    note: "Site totals by day. Users are not summed across days: they come from the period report.",
  },
  channel: { dims: ["date", "sessionDefaultChannelGroup"], metrics: SESSION_METRICS, note: "Sessions by GA4's own default channel group." },
  source: {
    dims: ["date", "sessionDefaultChannelGroup", "sessionSource", "sessionMedium"],
    metrics: SESSION_METRICS,
    note: "Sessions by source and medium, with GA4's channel kept beside them (same session scope).",
  },
  landing: { dims: ["date", "landingPage", "sessionDefaultChannelGroup"], metrics: SESSION_METRICS, note: "Sessions by landing page (path only) and channel." },
  events: { dims: ["date", "eventName"], metrics: ["eventCount"], events: TRACKED_EVENTS, note: "Event counts — counts, not people and not an ordered funnel." },
  items: {
    dims: ["date", "itemName"],
    metrics: ["itemsViewed", "itemsAddedToCart", "itemsPurchased", "itemRevenue"],
    note: "Item-scoped ecommerce activity by product name.",
  },
}
/** Users for whole periods, straight from GA4 (distinct counts cannot be added up across days). */
const PERIOD_METRICS = ["totalUsers", "activeUsers", "sessions"]

type Fetch = typeof fetch
type Sleep = (ms: number) => Promise<void>
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── settings ─────────────────────────────────────────────────────────────────────────────────── */

export interface Ga4Settings {
  propertyId: string | null
  streamId: string | null
  measurementId: string | null
  enabled: boolean
  timeZone: string | null
  currency: string | null
  verifiedAt: string | null
}

export async function ga4Settings(siteId: string): Promise<Ga4Settings & { host: string; slug: string }> {
  const { rows } = await seoDb().query(`SELECT slug, base_url, settings->'analytics'->'ga4' AS g FROM seo.sites WHERE id = $1`, [siteId])
  if (!rows[0]) throw new SeoError("That site was not found.")
  const g = rows[0].g ?? {}
  return {
    slug: rows[0].slug,
    host: new URL(rows[0].base_url).hostname.replace(/^www\./, ""),
    propertyId: typeof g.propertyId === "string" ? g.propertyId : null,
    streamId: typeof g.streamId === "string" ? g.streamId : null,
    measurementId: typeof g.measurementId === "string" ? g.measurementId : null,
    enabled: g.enabled === true,
    timeZone: typeof g.timeZone === "string" ? g.timeZone : null,
    currency: typeof g.currency === "string" ? g.currency : null,
    verifiedAt: typeof g.verifiedAt === "string" ? g.verifiedAt : null,
  }
}

async function writeSettings(siteId: string, g: Record<string, unknown>) {
  await seoDb().query(
    `UPDATE seo.sites SET settings = jsonb_set(jsonb_set(COALESCE(settings, '{}'::jsonb), '{analytics}', COALESCE(settings->'analytics', '{}'::jsonb)), '{analytics,ga4}', $2::jsonb) WHERE id = $1`,
    [siteId, JSON.stringify(g)]
  )
}

async function note(siteId: string, text: string, by: string | null) {
  await seoDb().query(`INSERT INTO seo.search_syncs (site_id, source, trigger, status, finished_at, error, created_by) VALUES ($1, 'ga4', 'manual', 'skipped', NOW(), $2, $3)`, [siteId, text, by])
}

/** The property, stream and measurement IDs a person entered. A changed property must be verified again and starts off. */
export async function saveGa4Settings(siteId: string, input: Record<string, unknown>, by: string) {
  const cur = await ga4Settings(siteId)
  const propertyId = String(input.propertyId ?? "").trim()
  if (!/^\d{6,12}$/.test(propertyId)) throw new SeoError("The GA4 property ID is a number of 6–12 digits (Admin → Property details). The measurement ID (G-…) is not the property ID.")
  const streamId = String(input.streamId ?? "").trim()
  if (streamId && !/^\d{6,14}$/.test(streamId)) throw new SeoError("The web stream ID is a number (Admin → Data streams).")
  const measurementId = String(input.measurementId ?? "").trim().toUpperCase()
  if (measurementId && !/^G-[A-Z0-9]{6,12}$/.test(measurementId)) throw new SeoError("A measurement ID looks like G-XXXXXXXXXX.")
  const changed = propertyId !== cur.propertyId || (streamId || null) !== cur.streamId
  const next = {
    propertyId,
    streamId: streamId || null,
    measurementId: measurementId || null,
    enabled: changed ? false : cur.enabled,
    timeZone: changed ? null : cur.timeZone,
    currency: changed ? null : cur.currency,
    verifiedAt: changed ? null : cur.verifiedAt,
  }
  await writeSettings(siteId, next)
  await note(siteId, `GA4 settings saved (property ${propertyId}${streamId ? `, stream ${streamId}` : ""})${changed ? "; verification needed" : ""}`, by)
  return next
}

/** Turn the daily read-only import on or off. On needs a passing audit of the current property. */
export async function setGa4Enabled(siteId: string, enabled: unknown, by: string) {
  const cur = await ga4Settings(siteId)
  if (enabled === true) {
    if (!cur.propertyId) throw new SeoError("Enter the GA4 property ID first.")
    const a = await latestAudit(siteId)
    if (!a || a.propertyId !== cur.propertyId || a.status === "failed") throw new SeoError("Verify the property first (Check access); the import turns on only after a passing check.")
  }
  const next = { ...cur, enabled: enabled === true }
  delete (next as Record<string, unknown>).host
  delete (next as Record<string, unknown>).slug
  await writeSettings(siteId, next)
  await note(siteId, enabled === true ? "GA4 daily import turned on" : "GA4 daily import turned off", by)
  return next
}

/* ── API ──────────────────────────────────────────────────────────────────────────────────────── */

class GaHttpError extends SeoError {
  constructor(message: string, public status: number) {
    super(message)
  }
}

async function call(url: string, token: string, body: unknown | null, fetcher: Fetch, sleep: Sleep) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetcher(url, {
      method: body === null ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    })
    const j: any = await res.json().catch(() => null)
    if (res.ok && !j?.error) return j
    /* Bounded backoff for quota and server errors only: 2 s, then 4 s, then give up. */
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await sleep(2000 * 2 ** attempt)
      continue
    }
    throw new GaHttpError(`Google Analytics refused the request (${res.status} ${j?.error?.status ?? ""}: ${String(j?.error?.message ?? "").slice(0, 200)}).`, res.status)
  }
}

const gaDate = (v: string) => (/^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : v)

/** One report over a date range, every page of it, with what GA4 says about completeness. */
export async function runReport(
  token: string,
  propertyId: string,
  def: { dims: string[]; metrics: string[]; events?: readonly string[] },
  from: string,
  to: string,
  streamId: string | null,
  fetcher: Fetch = fetch,
  sleep: Sleep = realSleep
) {
  const filters: any[] = []
  if (streamId) filters.push({ filter: { fieldName: "streamId", stringFilter: { matchType: "EXACT", value: streamId } } })
  if (def.events) filters.push({ filter: { fieldName: "eventName", inListFilter: { values: [...def.events] } } })
  const dimensionFilter = filters.length === 0 ? undefined : filters.length === 1 ? filters[0] : { andGroup: { expressions: filters } }
  const rows: Array<{ dims: string[]; metrics: number[] }> = []
  let rowCount: number | null = null
  let meta: any = {}
  let quota: any = null
  for (let offset = 0; ; offset += PAGE_LIMIT) {
    const j = await call(
      `${DATA}/properties/${propertyId}:runReport`,
      token,
      {
        dateRanges: [{ startDate: from, endDate: to }],
        dimensions: def.dims.map((name) => ({ name })),
        metrics: def.metrics.map((name) => ({ name })),
        ...(dimensionFilter ? { dimensionFilter } : {}),
        limit: PAGE_LIMIT,
        offset,
        keepEmptyRows: false,
        returnPropertyQuota: true,
      },
      fetcher,
      sleep
    )
    meta = j?.metadata ?? meta
    quota = j?.propertyQuota ?? quota
    rowCount = typeof j?.rowCount === "number" ? j.rowCount : rowCount
    const page: any[] = Array.isArray(j?.rows) ? j.rows : []
    for (const r of page) rows.push({ dims: (r.dimensionValues ?? []).map((d: any) => String(d?.value ?? "")), metrics: (r.metricValues ?? []).map((m: any) => Number(m?.value) || 0) })
    if (page.length < PAGE_LIMIT || (rowCount !== null && rows.length >= rowCount)) break
  }
  return {
    rows,
    rowCount,
    currency: (meta.currencyCode as string) ?? null,
    timeZone: (meta.timeZone as string) ?? null,
    otherRowLoss: meta.dataLossFromOtherRow === true,
    thresholded: meta.subjectToThresholding === true,
    sampled: Array.isArray(meta.samplingMetadatas) && meta.samplingMetadatas.length > 0,
    quota,
  }
}

/* ── privacy ──────────────────────────────────────────────────────────────────────────────────── */

/** A dimension value as stored: paths without query/fragment, no e-mail addresses, bounded length. */
export function safeValue(dim: string, v: string): string {
  let s = String(v ?? "")
  if (dim === "landingPage" || dim === "pagePath") s = s.split(/[?#]/)[0]
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(s)) return "(redacted)"
  return s.slice(0, 300)
}

/* ── dates ────────────────────────────────────────────────────────────────────────────────────── */

export function localDay(at: Date, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}`
}
export const addDays = (key: string, n: number) => new Date(Date.parse(`${key}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10)

/* ── storage ──────────────────────────────────────────────────────────────────────────────────── */

const sameMetrics = (a: Record<string, number>, b: Record<string, number>) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const k of keys) if (Math.abs(Number(a[k] ?? 0) - Number(b[k] ?? 0)) > 1e-6) return false
  return true
}

interface StoredRow {
  report: string
  version: string
  date: string
  dimsKey: string
  dims: Record<string, string>
  metrics: Record<string, number>
  state: "final" | "provisional"
}

async function store(siteId: string, rows: StoredRow[], syncId: string) {
  let added = 0
  let changed = 0
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    for (const r of rows) {
      const { rows: cur } = await client.query(
        `SELECT metrics, data_state, revision FROM seo.analytics_rows WHERE site_id = $1 AND report = $2 AND data_date = $3 AND dims_key = $4`,
        [siteId, r.report, r.date, r.dimsKey]
      )
      if (!cur[0]) {
        await client.query(
          `INSERT INTO seo.analytics_rows (site_id, report, report_version, data_date, dims_key, dims, metrics, data_state, sync_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [siteId, r.report, r.version, r.date, r.dimsKey, JSON.stringify(r.dims), JSON.stringify(r.metrics), r.state, syncId]
        )
        added++
        continue
      }
      if (sameMetrics(cur[0].metrics, r.metrics) && cur[0].data_state === r.state) {
        await client.query(`UPDATE seo.analytics_rows SET retrieved_at = NOW() WHERE site_id = $1 AND report = $2 AND data_date = $3 AND dims_key = $4`, [siteId, r.report, r.date, r.dimsKey])
        continue
      }
      await client.query(
        `INSERT INTO seo.analytics_row_changes (site_id, report, data_date, dims_key, revision, metrics, data_state, sync_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [siteId, r.report, r.date, r.dimsKey, cur[0].revision, JSON.stringify(cur[0].metrics), cur[0].data_state, syncId]
      )
      await client.query(
        `UPDATE seo.analytics_rows SET metrics = $5, data_state = $6, revision = revision + 1, retrieved_at = NOW(), sync_id = $7, report_version = $8
          WHERE site_id = $1 AND report = $2 AND data_date = $3 AND dims_key = $4`,
        [siteId, r.report, r.date, r.dimsKey, JSON.stringify(r.metrics), r.state, syncId, r.version]
      )
      changed++
    }
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK")
    throw e
  } finally {
    client.release()
  }
  return { added, changed }
}

/** GA4 rows of a dated report into stored rows (date dimension first, the rest keyed). */
export function toStored(report: string, version: string, def: { dims: string[]; metrics: string[] }, raw: Array<{ dims: string[]; metrics: number[] }>, provisionalFrom: string): StoredRow[] {
  const out = new Map<string, StoredRow>()
  for (const r of raw) {
    const date = gaDate(r.dims[0])
    const dims: Record<string, string> = {}
    def.dims.slice(1).forEach((d, i) => (dims[d] = safeValue(d, r.dims[i + 1])))
    const dimsKey = def.dims.slice(1).map((d) => dims[d]).join("\u001f")
    const metrics: Record<string, number> = {}
    def.metrics.forEach((m, i) => (metrics[m] = r.metrics[i] ?? 0))
    const key = `${date}\u001e${dimsKey}`
    /* Two raw rows can collapse into one after a query string is dropped: add them (counts and revenue are additive within a day and dimension set). */
    const prev = out.get(key)
    if (prev) for (const m of def.metrics) prev.metrics[m] += metrics[m]
    else out.set(key, { report, version, date, dimsKey, dims, metrics, state: date >= provisionalFrom ? "provisional" : "final" })
  }
  return [...out.values()]
}

async function lastThrough(siteId: string): Promise<string | null> {
  const { rows } = await seoDb().query(`SELECT MAX(COALESCE(fresh_through, final_through))::text AS d FROM seo.search_syncs WHERE site_id = $1 AND source = 'ga4' AND status IN ('done', 'partial')`, [siteId])
  return rows[0]?.d ?? null
}

async function recordReport(siteId: string, syncId: string, report: string, from: string, to: string, r: Partial<Awaited<ReturnType<typeof runReport>>> & { rowsRead?: number }, error: string | null) {
  await seoDb().query(
    `INSERT INTO seo.analytics_reports (site_id, sync_id, report, report_version, from_date, to_date, rows_read, row_count, other_row_loss, thresholded, sampled, currency, time_zone, quota, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      siteId,
      syncId,
      report,
      GA4_REPORTS_VERSION,
      from,
      to,
      r.rowsRead ?? r.rows?.length ?? 0,
      r.rowCount ?? null,
      r.otherRowLoss ?? false,
      r.thresholded ?? false,
      r.sampled ?? false,
      r.currency ?? null,
      r.timeZone ?? null,
      r.quota ? JSON.stringify(r.quota) : null,
      error,
    ]
  )
}

/* ── sync ─────────────────────────────────────────────────────────────────────────────────────── */

export async function syncGa4(siteId: string, trigger: "schedule" | "manual", by: string | null, opts: { fetcher?: Fetch; now?: Date; sleep?: Sleep } = {}) {
  const fetcher = opts.fetcher ?? fetch
  const sleep = opts.sleep ?? realSleep
  const now = opts.now ?? new Date()
  const s = await ga4Settings(siteId)
  if (!s.enabled || !s.propertyId) throw new SeoError("The GA4 import is off for this site.")
  const tz = s.timeZone ?? "Asia/Kolkata"
  const lock = await seoDb().connect()
  try {
    const { rows: got } = await lock.query(`SELECT pg_try_advisory_lock(hashtext('seo-ga4:' || $1::text)) AS ok`, [siteId])
    if (!got[0].ok) throw new SeoError("A GA4 import for this site is already running.")
    const today = localDay(now, tz)
    const to = addDays(today, -1)
    const prev = await lastThrough(siteId)
    const from = prev ? addDays(prev < to ? prev : to, -REFETCH_DAYS) : addDays(today, -FIRST_IMPORT_DAYS)
    const provisionalFrom = addDays(today, -PROVISIONAL_DAYS)
    const { rows: ins } = await seoDb().query(
      `INSERT INTO seo.search_syncs (site_id, source, trigger, from_date, to_date, created_by) VALUES ($1, 'ga4', $2, $3, $4, $5) RETURNING id`,
      [siteId, trigger, from, to, by]
    )
    const syncId = ins[0].id as string
    try {
      const token = await googleToken(fetcher, now, ANALYTICS_READONLY_SCOPE)
      const stored: StoredRow[] = []
      const problems: string[] = []
      let read = 0
      for (const [name, def] of Object.entries(REPORTS)) {
        try {
          const r = await runReport(token, s.propertyId, def, from, to, s.streamId, fetcher, sleep)
          read += r.rows.length
          if (s.currency && r.currency && r.currency !== s.currency) problems.push(`${name}: currency ${r.currency}, expected ${s.currency}`)
          stored.push(...toStored(name, GA4_REPORTS_VERSION, def, r.rows, provisionalFrom))
          await recordReport(siteId, syncId, name, from, to, r, null)
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          problems.push(`${name}: ${msg}`)
          await recordReport(siteId, syncId, name, from, to, {}, msg.slice(0, 500))
          if (e instanceof GaHttpError && (e.status === 401 || e.status === 403)) throw e
        }
      }
      /* Users for whole complete periods (never a sum of daily users). Stored under the period's last day. */
      const lastFinal = addDays(provisionalFrom, -1)
      for (const days of PERIODS) {
        const pFrom = addDays(lastFinal, -(days - 1))
        try {
          const r = await runReport(token, s.propertyId, { dims: [], metrics: PERIOD_METRICS }, pFrom, lastFinal, s.streamId, fetcher, sleep)
          const m = r.rows[0]?.metrics ?? PERIOD_METRICS.map(() => 0)
          read += 1 /* one stored period row, so "rows read" never trails "new" */
          stored.push({
            report: "period",
            version: GA4_REPORTS_VERSION,
            date: lastFinal,
            dimsKey: `${days}d`,
            dims: { days: String(days), from: pFrom, to: lastFinal },
            metrics: Object.fromEntries(PERIOD_METRICS.map((k, i) => [k, m[i] ?? 0])),
            state: "final",
          })
          await recordReport(siteId, syncId, `period_${days}d`, pFrom, lastFinal, r, null)
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          problems.push(`period ${days}d: ${msg}`)
          await recordReport(siteId, syncId, `period_${days}d`, pFrom, lastFinal, {}, msg.slice(0, 500))
        }
      }
      const { added, changed } = await store(siteId, stored, syncId)
      const finals = stored.filter((r) => r.report !== "period" && r.state === "final").map((r) => r.date).sort()
      const prov = stored.filter((r) => r.state === "provisional").map((r) => r.date).sort()
      const status = problems.length ? "partial" : "done"
      await seoDb().query(
        `UPDATE seo.search_syncs SET status = $2, rows_read = $3, rows_added = $4, rows_changed = $5, final_through = $6, fresh_through = $7, error = $8, finished_at = NOW() WHERE id = $1`,
        [syncId, status, read, added, changed, finals.pop() ?? null, prov.pop() ?? null, problems.join(" | ").slice(0, 1000) || null]
      )
      return { syncId, status, rows: read, added, changed, from, to, problems }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      await seoDb().query(`UPDATE seo.search_syncs SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`, [syncId, msg.slice(0, 500)])
      throw e instanceof SeoError ? e : new SeoError(msg)
    } finally {
      await lock.query(`SELECT pg_advisory_unlock(hashtext('seo-ga4:' || $1::text))`, [siteId]).catch(() => undefined)
    }
  } finally {
    lock.release()
  }
}

/** The daily job, after the search imports: each site with GA4 on, at most once in 20 hours. */
export async function runGa4Imports(now = new Date()) {
  const { rows } = await seoDb().query(`SELECT id FROM seo.sites WHERE enabled AND settings->'analytics'->'ga4'->>'enabled' = 'true'`)
  const out: Array<{ siteId: string; ok: boolean; detail: string }> = []
  for (const r of rows) {
    const { rows: recent } = await seoDb().query(`SELECT 1 FROM seo.search_syncs WHERE site_id = $1 AND source = 'ga4' AND trigger = 'schedule' AND started_at > NOW() - INTERVAL '20 hours'`, [r.id])
    if (recent[0]) continue
    try {
      const x = await syncGa4(r.id, "schedule", null, { now })
      out.push({ siteId: r.id, ok: x.status === "done", detail: `${x.rows} rows (${x.added} new, ${x.changed} revised)${x.problems.length ? `; ${x.problems.join("; ")}` : ""}` })
    } catch (e) {
      out.push({ siteId: r.id, ok: false, detail: e instanceof Error ? e.message : String(e) })
    }
  }
  return out
}

/* ── CSV fallback ─────────────────────────────────────────────────────────────────────────────── */

function parseCsv(text: string): string[][] {
  const out: string[][] = []
  let row: string[] = []
  let cell = ""
  let q = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++
      else if (c === '"') q = false
      else cell += c
    } else if (c === '"') q = true
    else if (c === ",") row.push(cell), (cell = "")
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++
      row.push(cell)
      if (row.some((x) => x.trim() !== "")) out.push(row)
      row = []
      cell = ""
    } else cell += c
  }
  row.push(cell)
  if (row.some((x) => x.trim() !== "")) out.push(row)
  return out
}

/**
 * A dated manual file when the API is unavailable: the columns must be exactly the report's
 * dimensions and metrics (API names), one row per date. Stored like an import, labelled 'csv'.
 */
export async function importGa4Csv(siteId: string, input: { report?: unknown; csv?: unknown; note?: unknown }, by: string, now = new Date()) {
  const report = String(input.report ?? "")
  const def = REPORTS[report]
  if (!def) throw new SeoError(`Choose a report: ${Object.keys(REPORTS).join(", ")}.`)
  const text = String(input.csv ?? "")
  if (!text.trim()) throw new SeoError("The file is empty.")
  if (text.length > 5_000_000) throw new SeoError("The file is larger than 5 MB.")
  const why = String(input.note ?? "").trim().slice(0, 500)
  if (!why) throw new SeoError("Say where the file comes from (for example, the GA4 Explore export of 3 December).")
  const rows = parseCsv(text)
  const header = rows.shift()!.map((h) => h.trim())
  const want = [...def.dims, ...def.metrics]
  if (header.join(",") !== want.join(",")) throw new SeoError(`The columns must be exactly: ${want.join(", ")}.`)
  if (rows.length > 50_000) throw new SeoError("At most 50,000 rows.")
  const raw = rows.map((r, n) => {
    const date = String(r[0] ?? "").replace(/-/g, "")
    if (!/^\d{8}$/.test(date)) throw new SeoError(`Row ${n + 2}: the date must be YYYY-MM-DD or YYYYMMDD.`)
    const metrics = def.metrics.map((_, i) => {
      const v = Number(String(r[def.dims.length + i] ?? "").replace(/,/g, ""))
      if (!Number.isFinite(v) || v < 0) throw new SeoError(`Row ${n + 2}: ${def.metrics[i]} is not a number.`)
      return v
    })
    return { dims: [date, ...def.dims.slice(1).map((_, i) => String(r[i + 1] ?? ""))], metrics }
  })
  const s = await ga4Settings(siteId)
  const today = localDay(now, s.timeZone ?? "Asia/Kolkata")
  const stored = toStored(report, `csv-${GA4_REPORTS_VERSION}`, def, raw, addDays(today, -PROVISIONAL_DAYS))
  const dates = stored.map((r) => r.date).sort()
  const { rows: ins } = await seoDb().query(
    `INSERT INTO seo.search_syncs (site_id, source, trigger, from_date, to_date, created_by, error) VALUES ($1, 'ga4', 'csv', $2, $3, $4, $5) RETURNING id`,
    [siteId, dates[0] ?? today, dates[dates.length - 1] ?? today, by, `CSV: ${why}`]
  )
  const syncId = ins[0].id as string
  const { added, changed } = await store(siteId, stored, syncId)
  await recordReport(siteId, syncId, report, dates[0] ?? today, dates[dates.length - 1] ?? today, { rowsRead: raw.length }, null)
  const finals = stored.filter((r) => r.state === "final").map((r) => r.date).sort()
  await seoDb().query(`UPDATE seo.search_syncs SET status = 'done', rows_read = $2, rows_added = $3, rows_changed = $4, final_through = $5, finished_at = NOW() WHERE id = $1`, [
    syncId,
    raw.length,
    added,
    changed,
    finals.pop() ?? null,
  ])
  return { syncId, rows: raw.length, added, changed }
}

/* ── audit ────────────────────────────────────────────────────────────────────────────────────── */

export async function latestAudit(siteId: string) {
  const { rows } = await seoDb().query(`SELECT id, property_id, status, result, created_by, created_at FROM seo.analytics_audits WHERE site_id = $1 ORDER BY created_at DESC LIMIT 1`, [siteId])
  const r = rows[0]
  return r ? { id: r.id as string, propertyId: r.property_id as string | null, status: r.status as "verified" | "warnings" | "failed", result: r.result, by: r.created_by as string | null, at: new Date(r.created_at).toISOString() } : null
}

/**
 * Read-only check of access, identity and event quality. Kept, dated; the import can be turned on only
 * after one that did not fail. Transaction IDs are compared with orders in memory and only counts are kept.
 */
export async function auditGa4(siteId: string, by: string, opts: { fetcher?: Fetch; now?: Date; sleep?: Sleep } = {}) {
  const fetcher = opts.fetcher ?? fetch
  const sleep = opts.sleep ?? realSleep
  const now = opts.now ?? new Date()
  const s = await ga4Settings(siteId)
  if (!s.propertyId) throw new SeoError("Enter the GA4 property ID first.")
  const checks: Array<{ key: string; ok: boolean | null; detail: string }> = []
  const add = (key: string, ok: boolean | null, detail: string) => checks.push({ key, ok, detail })
  const result: Record<string, unknown> = { propertyId: s.propertyId, streamId: s.streamId, measurementId: s.measurementId }
  let fatal = false
  let token = ""
  try {
    token = await googleToken(fetcher, now, ANALYTICS_READONLY_SCOPE)
    add("token", true, "The service account was issued a read-only Analytics token.")
  } catch (e) {
    add("token", false, e instanceof Error ? e.message : String(e))
    fatal = true
  }

  if (!fatal) {
    /* Data API access (Viewer) — the metadata call is free. */
    try {
      const m = await call(`${DATA}/properties/${s.propertyId}/metadata`, token, null, fetcher, sleep)
      const names = new Set<string>([...(m?.dimensions ?? []).map((d: any) => d.apiName), ...(m?.metrics ?? []).map((x: any) => x.apiName)])
      const needed = [...new Set(Object.values(REPORTS).flatMap((d) => [...d.dims, ...d.metrics]).concat(PERIOD_METRICS, ["streamId", "hostName", "transactionId"]))]
      const missing = needed.filter((n) => !names.has(n))
      add("access", true, "The Data API answered for this property (Viewer access works).")
      add("metadata", missing.length === 0, missing.length ? `Not in this property's metadata: ${missing.join(", ")}` : "Every dimension and metric used is available.")
    } catch (e) {
      const st = e instanceof GaHttpError ? e.status : 0
      add("access", false, st === 403 ? "No access: give the service account the Viewer role on this property, and check the Analytics Data API is enabled." : e instanceof Error ? e.message : String(e))
      fatal = true
    }
  }

  if (!fatal) {
    /* Identity (Admin API, read-only). Optional: if that API is not enabled the check says so. */
    try {
      const p = await call(`${ADMIN}/properties/${s.propertyId}`, token, null, fetcher, sleep)
      result.property = { displayName: p?.displayName ?? null, timeZone: p?.timeZone ?? null, currency: p?.currencyCode ?? null }
      add("currency", p?.currencyCode === "INR", `Property currency ${p?.currencyCode ?? "unknown"}${p?.currencyCode === "INR" ? "" : " (orders are INR)"}`)
      add("time_zone", !!p?.timeZone, `Property time zone ${p?.timeZone ?? "unknown"}`)
      const st = await call(`${ADMIN}/properties/${s.propertyId}/dataStreams`, token, null, fetcher, sleep)
      const streams = (st?.dataStreams ?? []).map((d: any) => ({
        id: String(d?.name ?? "").split("/").pop(),
        measurementId: d?.webStreamData?.measurementId ?? null,
        uri: d?.webStreamData?.defaultUri ?? null,
        name: d?.displayName ?? null,
      }))
      result.streams = streams
      const match = streams.find((x: any) => (s.streamId && x.id === s.streamId) || (s.measurementId && x.measurementId === s.measurementId))
      const hostOk = !!match?.uri && new URL(String(match.uri)).hostname.replace(/^www\./, "") === s.host
      add("stream", !!match && hostOk, match ? `Stream ${match.id} (${match.measurementId}) for ${match.uri}${hostOk ? "" : ` — not ${s.host}`}` : "No stream with the configured stream or measurement ID.")
    } catch (e) {
      add("identity", null, `Property and stream identity could not be read (Admin API: ${e instanceof Error ? e.message : String(e)}). Checked by host names below instead.`)
    }
    const today = localDay(now, s.timeZone ?? "Asia/Kolkata")
    const to = addDays(today, -1)
    const from28 = addDays(to, -27)
    try {
      const h = await runReport(token, s.propertyId, { dims: ["hostName"], metrics: ["sessions"] }, from28, to, s.streamId, fetcher, sleep)
      const hosts = h.rows.map((r) => ({ host: r.dims[0], sessions: r.metrics[0] }))
      result.hosts = hosts
      const other = hosts.filter((x) => x.host.replace(/^www\./, "") !== s.host && x.host !== "(not set)")
      add("hosts", other.length === 0, other.length ? `Sessions on other host names in the last 28 days: ${other.map((x) => `${x.host} (${x.sessions})`).join(", ")}${s.streamId ? "" : " — set the web stream ID so only this site is imported"}` : `Only ${s.host} in the last 28 days.`)
    } catch (e) {
      add("hosts", null, e instanceof Error ? e.message : String(e))
    }
    try {
      const ev = await runReport(token, s.propertyId, { dims: ["eventName"], metrics: ["eventCount"] }, from28, to, s.streamId, fetcher, sleep)
      const seen = new Map(ev.rows.map((r) => [r.dims[0], r.metrics[0]]))
      result.events = Object.fromEntries(TRACKED_EVENTS.map((e) => [e, seen.get(e) ?? 0]))
      const missing = TRACKED_EVENTS.filter((e) => !seen.get(e) && e !== "generate_lead" && e !== "sample_request")
      add("events", missing.length === 0, missing.length ? `Not seen in the last 28 days: ${missing.join(", ")}` : "Every ecommerce event was seen in the last 28 days.")
      add("lead", seen.get("generate_lead") ? true : null, seen.get("generate_lead") ? `generate_lead seen ${seen.get("generate_lead")} times` : "generate_lead not seen: enquiries are not instrumented (or none were sent).")
    } catch (e) {
      add("events", null, e instanceof Error ? e.message : String(e))
    }
    try {
      const from90 = addDays(to, -89)
      const t = await runReport(token, s.propertyId, { dims: ["transactionId"], metrics: ["ecommercePurchases", "purchaseRevenue"] }, from90, to, s.streamId, fetcher, sleep)
      const ids = t.rows.filter((r) => r.dims[0] && r.dims[0] !== "(not set)")
      const { rows: orders } = await seoDb().query(`SELECT display_id::text AS d, id::text AS id FROM orders.orders WHERE brand = $1`, [s.slug]).catch(() => ({ rows: [] as any[] }))
      const known = new Set(orders.flatMap((o: any) => [o.d, o.id]))
      const duplicates = ids.filter((r) => r.metrics[0] > 1).length
      const notInOrders = ids.filter((r) => !known.has(r.dims[0])).length
      const notSet = t.rows.filter((r) => !r.dims[0] || r.dims[0] === "(not set)").reduce((n, r) => n + r.metrics[0], 0)
      result.purchases = { transactions: ids.length, duplicates, notInOrders, notSet }
      add(
        "purchase_ids",
        duplicates === 0 && notSet === 0,
        `${ids.length} purchase transaction IDs in 90 days; ${duplicates} counted more than once; ${notSet} purchases without an ID; ${notInOrders} IDs not found among ${s.slug} orders (counts only, IDs not stored).`
      )
    } catch (e) {
      add("purchase_ids", null, e instanceof Error ? e.message : String(e))
    }
    try {
      const incompatible: string[] = []
      for (const [name, def] of Object.entries(REPORTS)) {
        const c = await call(
          `${DATA}/properties/${s.propertyId}:checkCompatibility`,
          token,
          { dimensions: def.dims.map((n) => ({ name: n })), metrics: def.metrics.map((n) => ({ name: n })), compatibilityFilter: "INCOMPATIBLE" },
          fetcher,
          sleep
        )
        /* The answer lists every field that could NOT be added to this request — most of GA4. Only a
           field the report itself asks for, marked INCOMPATIBLE, makes the report unusable. */
        const ours = new Set([...def.dims, ...def.metrics])
        const bad = [...(c?.dimensionCompatibilities ?? []), ...(c?.metricCompatibilities ?? [])]
          .filter((x: any) => x?.compatibility === "INCOMPATIBLE")
          .map((x: any) => x?.dimensionMetadata?.apiName ?? x?.metricMetadata?.apiName)
          .filter((n: unknown): n is string => typeof n === "string" && ours.has(n))
        if (bad.length) incompatible.push(`${name}: ${bad.join(", ")}`)
      }
      add("compatibility", incompatible.length === 0, incompatible.length ? `Incompatible: ${incompatible.join("; ")}` : `All ${Object.keys(REPORTS).length} report definitions are compatible.`)
    } catch (e) {
      add("compatibility", null, e instanceof Error ? e.message : String(e))
    }
  }

  const status: "verified" | "warnings" | "failed" = fatal ? "failed" : checks.some((c) => c.ok !== true) ? "warnings" : "verified"
  result.checks = checks
  const { rows } = await seoDb().query(`INSERT INTO seo.analytics_audits (site_id, property_id, status, result, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
    siteId,
    s.propertyId,
    status,
    JSON.stringify(result),
    by,
  ])
  const prop = result.property as { timeZone?: string; currency?: string } | undefined
  if (status !== "failed") {
    const cur = await ga4Settings(siteId)
    await writeSettings(siteId, {
      propertyId: cur.propertyId,
      streamId: cur.streamId,
      measurementId: cur.measurementId,
      enabled: cur.enabled,
      timeZone: prop?.timeZone ?? cur.timeZone,
      currency: prop?.currency ?? cur.currency,
      verifiedAt: now.toISOString(),
    })
  }
  return { id: rows[0].id as string, status, checks, result }
}

/* ── status (settings, Readiness, report) ─────────────────────────────────────────────────────── */

export async function ga4Status(siteId: string, now = new Date()) {
  const s = await ga4Settings(siteId)
  const audit = await latestAudit(siteId)
  const { rows } = await seoDb().query(
    `SELECT status, trigger, error, final_through::text AS final_through, fresh_through::text AS fresh_through, started_at, finished_at FROM seo.search_syncs
      WHERE site_id = $1 AND source = 'ga4' AND status <> 'skipped' ORDER BY started_at DESC LIMIT 1`,
    [siteId]
  )
  const { rows: ok } = await seoDb().query(
    `SELECT finished_at, final_through::text AS final_through FROM seo.search_syncs WHERE site_id = $1 AND source = 'ga4' AND status IN ('done', 'partial') ORDER BY started_at DESC LIMIT 1`,
    [siteId]
  )
  const last = rows[0] ?? null
  const latestDate = ok[0]?.final_through ?? null
  const lagDays = latestDate ? Math.round((Date.parse(`${localDay(now, s.timeZone ?? "Asia/Kolkata")}T00:00:00Z`) - Date.parse(`${latestDate}T00:00:00Z`)) / 864e5) : null
  const state = !s.propertyId
    ? "not_configured"
    : !audit || audit.propertyId !== s.propertyId
      ? "not_verified"
      : audit.status === "failed"
        ? "no_access"
        : !s.enabled
          ? "off"
          : last?.status === "failed"
            ? "failing"
            : !ok[0]
              ? "awaiting_first_import"
              : "ready"
  return {
    state,
    propertyId: s.propertyId,
    streamId: s.streamId,
    measurementId: s.measurementId,
    enabled: s.enabled,
    timeZone: s.timeZone,
    currency: s.currency,
    audit,
    lastRun: last ? { status: last.status, trigger: last.trigger, error: last.error, at: new Date(last.finished_at ?? last.started_at).toISOString() } : null,
    lastSuccess: ok[0] ? new Date(ok[0].finished_at).toISOString() : null,
    latestFinalDate: latestDate,
    lagDays,
  }
}
