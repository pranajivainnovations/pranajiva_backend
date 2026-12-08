import { seoDb, SeoError } from "./db"
import { addDays, ga4Settings, ga4Status, localDay, TRACKED_EVENTS } from "./ga4"

/**
 * Sprint 6B (acquisition) and 6C (conversions and orders), computed from what is stored:
 * seo.analytics_rows (GA4 aggregates) and orders.orders (operational truth). Nothing is fetched here.
 *
 *   Windows       equal complete windows of 7/28/90 days ending on the last FINAL GA4 day (provisional
 *                 days are left out), compared with the equal window before. A window without data for
 *                 every day says how many days it has; zero denominators are N/A, never 0 %.
 *   AI Assistant  GA4's own default channel group (AI_CHANNELS) is the total. Sources inside it are named
 *                 by exact verified host (AI_SOURCES, versioned); unknown hosts stay as GA4 reported them.
 *                 Recognised AI hosts that GA4 put in another channel are shown apart, never added.
 *                 Google AI Overviews / AI Mode are Organic Search in GA4 and are not separated.
 *   Users         only from GA4's own period totals; never added across days, channels or pages.
 *   Orders        the brand's orders by the property's local day; test orders a person excluded are left
 *                 out (listed with who and why); cancelled orders are never assumed to be tests.
 *   Revenue       three different things, never mixed: GA4 purchase revenue (measured analytics), OPS
 *                 order value (placed), OPS collected value (paid, not cancelled, not refunded).
 */

export const ACQUISITION_VERSION = "acq-v1"
export const AI_CHANNELS = ["AI Assistant"]
/** Exact hosts (and GA4 source values) recognised as AI assistants. Versioned; no substring matching. */
export const AI_SOURCES: Record<string, string> = {
  "chatgpt.com": "ChatGPT",
  "chat.openai.com": "ChatGPT",
  "openai.com": "ChatGPT",
  "gemini.google.com": "Gemini",
  "bard.google.com": "Gemini",
  "perplexity.ai": "Perplexity",
  "www.perplexity.ai": "Perplexity",
  "copilot.microsoft.com": "Copilot",
  "claude.ai": "Claude",
  "chat.deepseek.com": "DeepSeek",
  "meta.ai": "Meta AI",
  "www.meta.ai": "Meta AI",
}
export const AI_SOURCES_VERSION = "ai-sources-v1"
export const aiProvider = (source: string) => AI_SOURCES[String(source ?? "").trim().toLowerCase()] ?? null

const SUM = ["sessions", "engagedSessions", "keyEvents", "ecommercePurchases", "purchaseRevenue"] as const
type Sums = Record<(typeof SUM)[number], number>
const zero = (): Sums => ({ sessions: 0, engagedSessions: 0, keyEvents: 0, ecommercePurchases: 0, purchaseRevenue: 0 })
const addTo = (a: Sums, m: Record<string, number>) => {
  for (const k of SUM) a[k] += Number(m[k] ?? 0)
  return a
}
const rate = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10000) / 10000 : null)
const money = (v: number) => Math.round(v * 100) / 100

export interface Window {
  days: number
  from: string
  to: string
  prevFrom: string
  prevTo: string
}

/** The last final GA4 day for this site (complete windows end there). */
async function lastFinalDay(siteId: string): Promise<string | null> {
  const { rows } = await seoDb().query(`SELECT MAX(data_date)::text AS d FROM seo.analytics_rows WHERE site_id = $1 AND report = 'site' AND data_state = 'final'`, [siteId])
  return rows[0]?.d ?? null
}

/** The first day GA4 has any data for this site. Days before it were not tracked — never a measured zero. */
async function trackingSince(siteId: string): Promise<string | null> {
  const { rows } = await seoDb().query(`SELECT MIN(data_date)::text AS d FROM seo.analytics_rows WHERE site_id = $1 AND report = 'site'`, [siteId])
  return rows[0]?.d ?? null
}

async function provisionalRows(siteId: string, report: string, after: string) {
  const { rows } = await seoDb().query(
    `SELECT data_date::text AS d, dims, metrics FROM seo.analytics_rows WHERE site_id = $1 AND report = $2 AND data_date > $3 AND data_state = 'provisional'`,
    [siteId, report, after]
  )
  return rows as Array<{ d: string; dims: Record<string, string>; metrics: Record<string, number> }>
}

const pathOf = (u: string) => {
  try {
    return new URL(u, "https://x.invalid").pathname.replace(/\/+$/, "") || "/"
  } catch {
    return u
  }
}

/**
 * 6D — what already exists for each landing page, by reference: the SEO page inventory, GEO
 * opportunities and improvements aimed at it, and AI answers that cited it. Links only; GA4 totals
 * are never copied onto (or added up across) the linked records.
 */
export async function landingLinks(siteId: string, paths: string[]) {
  const want = [...new Set(paths.map(pathOf))]
  const out = new Map<string, { seoPage: { url: string; status: number | null; inSitemap: boolean } | null; opportunities: Array<{ id: string; title: string; status: string }>; improvements: Array<{ id: string; number: number; title: string; status: string }>; citations: number }>()
  for (const p of want) out.set(p, { seoPage: null, opportunities: [], improvements: [], citations: 0 })
  if (!want.length) return out
  const PATH = (col: string) => `COALESCE(NULLIF(regexp_replace(regexp_replace(regexp_replace(${col}, '^https?://[^/]+', ''), '[?#].*$', ''), '/+$', ''), ''), '/')`
  const { rows: pages } = await seoDb().query(`SELECT url, status, in_sitemap, ${PATH("url")} AS p FROM seo.pages WHERE site_id = $1 AND ${PATH("url")} = ANY($2::text[])`, [siteId, want])
  for (const r of pages) out.get(r.p)!.seoPage = { url: r.url, status: r.status ?? null, inSitemap: !!r.in_sitemap }
  const q = async (sql: string) => (await seoDb().query(sql, [siteId, want]).catch(() => ({ rows: [] as any[] }))).rows
  for (const r of await q(`SELECT id, title, status, ${PATH("target_url")} AS p FROM geo.opportunities WHERE site_id = $1 AND current AND target_url IS NOT NULL AND ${PATH("target_url")} = ANY($2::text[])`))
    out.get(r.p)!.opportunities.push({ id: r.id, title: r.title, status: r.status })
  for (const r of await q(
    `SELECT DISTINCT i.id, i.number, i.title, i.status, ${PATH("u")} AS p FROM geo.interventions i, unnest(i.targets || COALESCE(i.affected_urls, '{}')) u WHERE i.site_id = $1 AND ${PATH("u")} = ANY($2::text[])`
  ))
    out.get(r.p)!.improvements.push({ id: r.id, number: r.number, title: r.title, status: r.status })
  for (const r of await q(`SELECT ${PATH("url")} AS p, COUNT(DISTINCT request_id)::int AS n FROM geo.citations WHERE site_id = $1 AND owned AND ${PATH("url")} = ANY($2::text[]) GROUP BY 1`))
    out.get(r.p)!.citations = r.n
  return out
}

export function windowOf(last: string, days: number): Window {
  const from = addDays(last, -(days - 1))
  return { days, from, to: last, prevFrom: addDays(from, -days), prevTo: addDays(from, -1) }
}

async function rowsIn(siteId: string, report: string, from: string, to: string) {
  const { rows } = await seoDb().query(
    `SELECT data_date::text AS d, dims, metrics, data_state FROM seo.analytics_rows WHERE site_id = $1 AND report = $2 AND data_date BETWEEN $3 AND $4 AND data_state = 'final'`,
    [siteId, report, from, to]
  )
  return rows as Array<{ d: string; dims: Record<string, string>; metrics: Record<string, number> }>
}

async function coverage(siteId: string, from: string, to: string, days: number) {
  const { rows } = await seoDb().query(`SELECT COUNT(DISTINCT data_date)::int AS n FROM seo.analytics_rows WHERE site_id = $1 AND report = 'site' AND data_state = 'final' AND data_date BETWEEN $2 AND $3`, [
    siteId,
    from,
    to,
  ])
  const { rows: flags } = await seoDb().query(
    `SELECT BOOL_OR(other_row_loss) AS other, BOOL_OR(thresholded) AS thr, BOOL_OR(sampled) AS smp FROM seo.analytics_reports r
      WHERE r.site_id = $1 AND r.error IS NULL AND r.from_date <= $3 AND r.to_date >= $2`,
    [siteId, from, to]
  )
  return { daysWithData: rows[0].n as number, daysExpected: days, complete: rows[0].n === days, otherRowLoss: !!flags[0]?.other, thresholded: !!flags[0]?.thr, sampled: !!flags[0]?.smp }
}

const withRates = (s: Sums) => ({
  ...s,
  purchaseRevenue: money(s.purchaseRevenue),
  engagementRate: rate(s.engagedSessions, s.sessions),
})

/* ── 6B acquisition ───────────────────────────────────────────────────────────────────────────── */

export async function acquisitionView(siteId: string, days = 28) {
  if (![7, 28, 90].includes(days)) throw new SeoError("Choose 7, 28 or 90 days.")
  const status = await ga4Status(siteId)
  const last = await lastFinalDay(siteId)
  if (!last) return { version: ACQUISITION_VERSION, status, window: null, note: "No final GA4 data is stored yet." }
  const w = windowOf(last, days)
  const since = (await trackingSince(siteId)) ?? w.from
  const hasPrev = since <= w.prevTo
  const sumBy = async (report: string, from: string, to: string, key: (dims: Record<string, string>) => string) => {
    const m = new Map<string, Sums>()
    for (const r of await rowsIn(siteId, report, from, to)) {
      const k = key(r.dims)
      m.set(k, addTo(m.get(k) ?? zero(), r.metrics))
    }
    return m
  }
  const site = addTo(zero(), {})
  for (const r of await rowsIn(siteId, "site", w.from, w.to)) addTo(site, r.metrics)
  const sitePrev = zero()
  for (const r of await rowsIn(siteId, "site", w.prevFrom, w.prevTo)) addTo(sitePrev, r.metrics)

  const ch = await sumBy("channel", w.from, w.to, (d) => d.sessionDefaultChannelGroup ?? "(not set)")
  const chPrev = await sumBy("channel", w.prevFrom, w.prevTo, (d) => d.sessionDefaultChannelGroup ?? "(not set)")
  const channels = [...new Set([...ch.keys(), ...chPrev.keys()])]
    .map((name) => ({ name, ai: AI_CHANNELS.includes(name), current: withRates(ch.get(name) ?? zero()), previous: hasPrev ? withRates(chPrev.get(name) ?? zero()) : null }))
    .sort((a, b) => b.current.sessions - a.current.sessions)

  const src = await rowsIn(siteId, "source", w.from, w.to)
  const aiSources = new Map<string, { provider: string | null; source: string; medium: string; sums: Sums }>()
  const elsewhere = new Map<string, { provider: string; channel: string; source: string; sums: Sums }>()
  const sources = new Map<string, { channel: string; source: string; medium: string; sums: Sums }>()
  for (const r of src) {
    const c = r.dims.sessionDefaultChannelGroup ?? "(not set)"
    const s = r.dims.sessionSource ?? "(not set)"
    const md = r.dims.sessionMedium ?? "(not set)"
    const k = `${c}|${s}|${md}`
    const cur = sources.get(k) ?? { channel: c, source: s, medium: md, sums: zero() }
    addTo(cur.sums, r.metrics)
    sources.set(k, cur)
    const p = aiProvider(s)
    if (AI_CHANNELS.includes(c)) {
      const a = aiSources.get(`${s}|${md}`) ?? { provider: p, source: s, medium: md, sums: zero() }
      addTo(a.sums, r.metrics)
      aiSources.set(`${s}|${md}`, a)
    } else if (p) {
      const e = elsewhere.get(`${c}|${s}`) ?? { provider: p, channel: c, source: s, sums: zero() }
      addTo(e.sums, r.metrics)
      elsewhere.set(`${c}|${s}`, e)
    }
  }
  const aiTotal = ch.get(AI_CHANNELS[0]) ?? null

  const { rows: period } = await seoDb().query(
    `SELECT metrics, dims FROM seo.analytics_rows WHERE site_id = $1 AND report = 'period' AND dims_key = $2 AND data_date = $3`,
    [siteId, `${days}d`, w.to]
  )
  const landing = await sumBy("landing", w.from, w.to, (d) => d.landingPage ?? "(not set)")
  const landingAi = await sumBy("landing", w.from, w.to, (d) => (AI_CHANNELS.includes(d.sessionDefaultChannelGroup) ? d.landingPage ?? "(not set)" : "\u0000"))
  const s = await ga4Settings(siteId)
  const { rows: pages } = await seoDb().query(`SELECT url FROM seo.pages WHERE site_id = $1`, [siteId])
  const known = new Set(pages.map((p) => new URL(p.url).pathname.replace(/\/$/, "") || "/"))
  const top = [...landing.entries()].sort((a, b) => b[1].sessions - a[1].sessions).slice(0, 50)
  const links = await landingLinks(siteId, top.map(([p]) => p))
  const landingPages = top.map(([path, sums]) => ({
    path,
    inInventory: known.has(path.replace(/\/$/, "") || "/"),
    current: withRates(sums),
    aiSessions: landingAi.get(path)?.sessions ?? 0,
    links: links.get(pathOf(path)) ?? null,
  }))

  /* Days after the last final day: shown apart, labelled provisional, never added to the window. */
  const prov = { site: zero(), ai: zero(), aiSources: new Map<string, Sums & { source: string; medium: string; provider: string | null }>(), days: new Set<string>() }
  for (const r of await provisionalRows(siteId, "site", w.to)) {
    addTo(prov.site, r.metrics)
    prov.days.add(r.d)
  }
  for (const r of await provisionalRows(siteId, "source", w.to)) {
    if (!AI_CHANNELS.includes(r.dims.sessionDefaultChannelGroup)) continue
    addTo(prov.ai, r.metrics)
    const k = `${r.dims.sessionSource}|${r.dims.sessionMedium}`
    const a = prov.aiSources.get(k) ?? { ...zero(), source: r.dims.sessionSource ?? "(not set)", medium: r.dims.sessionMedium ?? "(not set)", provider: aiProvider(r.dims.sessionSource) }
    addTo(a, r.metrics)
    prov.aiSources.set(k, a)
  }
  const provDays = [...prov.days].sort()

  return {
    version: ACQUISITION_VERSION,
    aiSourcesVersion: AI_SOURCES_VERSION,
    status,
    window: w,
    coverage: await coverage(siteId, w.from, w.to, days),
    previousCoverage: await coverage(siteId, w.prevFrom, w.prevTo, days),
    trackingSince: since,
    site: { current: withRates(site), previous: hasPrev ? withRates(sitePrev) : null },
    users: period[0] ? { totalUsers: Number(period[0].metrics.totalUsers ?? 0), activeUsers: Number(period[0].metrics.activeUsers ?? 0), from: period[0].dims.from, to: period[0].dims.to } : null,
    channels,
    ai: {
      label: AI_CHANNELS[0],
      native: aiTotal ? withRates(aiTotal) : null,
      observed: !!aiTotal,
      sources: [...aiSources.values()].map((a) => ({ provider: a.provider, source: a.source, medium: a.medium, ...withRates(a.sums) })).sort((x, y) => y.sessions - x.sessions),
      elsewhere: [...elsewhere.values()].map((e) => ({ provider: e.provider, channel: e.channel, source: e.source, ...withRates(e.sums) })).sort((x, y) => y.sessions - x.sessions),
    },
    sources: [...sources.values()].map((x) => ({ channel: x.channel, source: x.source, medium: x.medium, ...withRates(x.sums) })).sort((a, b) => b.sessions - a.sessions).slice(0, 50),
    landingPages,
    provisional: provDays.length
      ? {
          from: provDays[0],
          to: provDays[provDays.length - 1],
          site: withRates(prov.site),
          ai: { sessions: prov.ai.sessions, sources: [...prov.aiSources.values()].map((x) => ({ provider: x.provider, source: x.source, medium: x.medium, sessions: x.sessions })).sort((a, b) => b.sessions - a.sessions) },
        }
      : null,
    host: s.host,
    notes: [
      ...(since > w.from ? [`GA4 began collecting on ${since}. Days before that were not tracked and are not counted as zero.`] : []),
      ...(!hasPrev ? ["No previous period to compare: GA4 was not collecting then."] : []),
      ...(provDays.length ? [`${provDays[0]} to ${provDays[provDays.length - 1]} is provisional (GA4 may still revise it) and is shown apart, not added to the period.`] : []),
      "AI Assistant is GA4's own channel. Visits from AI tools that pass no referrer appear as Direct and are not reassigned.",
      "Google AI Overviews and AI Mode are counted by GA4 as Organic Search; they are not separated here.",
      "Users are GA4's own totals for the whole period; they are not added up across days or channels.",
      "Traffic is observed after the fact; it does not show that an AI citation caused a visit.",
    ],
  }
}

/* ── 6C conversions ───────────────────────────────────────────────────────────────────────────── */

export const STAGES: Array<{ key: string; label: string; events: string[] }> = [
  { key: "interest", label: "Product interest", events: ["view_item_list", "select_item", "view_item"] },
  { key: "intent", label: "Shopping intent", events: ["add_to_cart", "view_cart", "begin_checkout"] },
  { key: "checkout", label: "Checkout", events: ["add_shipping_info", "add_payment_info", "purchase"] },
  { key: "lead", label: "Corporate enquiries", events: ["generate_lead"] },
]
/* "Free-sample requests" (sample_request) was a stage from 8 Dec 2026 until free samples were discontinued
   in Sprint 7B-B. It is no longer an active conversion. GA4 history is still imported (TRACKED_EVENTS) and the
   stored requests stay in support.sample_requests and the OPS Free samples screen. */

export async function conversionsView(siteId: string, days = 28) {
  if (![7, 28, 90].includes(days)) throw new SeoError("Choose 7, 28 or 90 days.")
  const last = await lastFinalDay(siteId)
  if (!last) return { window: null, note: "No final GA4 data is stored yet." }
  const w = windowOf(last, days)
  const count = async (from: string, to: string) => {
    const m: Record<string, number> = Object.fromEntries(TRACKED_EVENTS.map((e) => [e, 0]))
    for (const r of await rowsIn(siteId, "events", from, to)) m[r.dims.eventName] = (m[r.dims.eventName] ?? 0) + Number(r.metrics.eventCount ?? 0)
    return m
  }
  const since = (await trackingSince(siteId)) ?? w.from
  const hasPrev = since <= w.prevTo
  const cur = await count(w.from, w.to)
  const prev = hasPrev ? await count(w.prevFrom, w.prevTo) : null
  const { rows: ever } = await seoDb().query(`SELECT 1 FROM seo.analytics_rows WHERE site_id = $1 AND report = 'events' AND dims->>'eventName' = 'generate_lead' LIMIT 1`, [siteId])
  const site = zero()
  for (const r of await rowsIn(siteId, "site", w.from, w.to)) addTo(site, r.metrics)
  /* Ratios of event COUNTS of the same scope, labelled as such — not people, not an ordered funnel. */
  const ratio = (a: string, b: string) => ({ of: a, to: b, value: rate(cur[b], cur[a]) })
  return {
    window: w,
    coverage: await coverage(siteId, w.from, w.to, days),
    trackingSince: since,
    stages: STAGES.map((s) => ({ ...s, events: s.events.map((e) => ({ event: e, current: cur[e], previous: prev ? prev[e] : null })) })),
    countRatios: [ratio("view_item", "add_to_cart"), ratio("add_to_cart", "begin_checkout"), ratio("begin_checkout", "purchase")],
    lead: ever[0] ? { state: "instrumented" as const, current: cur.generate_lead, previous: prev ? prev.generate_lead : null } : { state: "not_instrumented" as const, current: null, previous: null },
    measured: { purchases: site.ecommercePurchases, revenue: money(site.purchaseRevenue), keyEvents: site.keyEvents },
    notes: [
      ...(since > w.from ? [`GA4 began collecting on ${since}. Days before that were not tracked and are not counted as zero.`] : []),
      "Event counts, not people. A ratio of two counts is not a conversion rate and not an ordered funnel.",
      "Contact clicks (e-mail, phone, WhatsApp) would be intent, not confirmed enquiries; only generate_lead after a successful submission counts.",
    ],
  }
}

/* ── 6C orders, exclusions and reconciliation ─────────────────────────────────────────────────── */

export async function exclusionsView(siteId: string) {
  const { rows } = await seoDb().query(
    `SELECT e.id, e.order_id, e.display_id, e.reason, e.excluded_by, e.excluded_at, e.restored_by, e.restored_at, e.restore_note, o.status, o.payment_method, o.payable_paise, o.created_at AS placed_at
       FROM seo.order_exclusions e LEFT JOIN orders.orders o ON o.id = e.order_id WHERE e.site_id = $1 ORDER BY e.excluded_at DESC`,
    [siteId]
  )
  return rows.map((r) => ({
    id: r.id as string,
    orderId: r.order_id as string,
    displayId: r.display_id as number,
    reason: r.reason as string,
    excludedBy: r.excluded_by as string,
    excludedAt: new Date(r.excluded_at).toISOString(),
    restoredBy: r.restored_by as string | null,
    restoredAt: r.restored_at ? new Date(r.restored_at).toISOString() : null,
    restoreNote: r.restore_note as string | null,
    order: r.status ? { status: r.status as string, method: r.payment_method as string, payablePaise: Number(r.payable_paise), placedAt: new Date(r.placed_at).toISOString() } : null,
  }))
}

/** A person marks one order as a test. Never automatic: a cancelled order is not assumed to be a test. */
export async function excludeOrder(siteId: string, input: { displayId?: unknown; reason?: unknown }, by: string) {
  const s = await ga4Settings(siteId)
  const displayId = Number(input.displayId)
  if (!Number.isInteger(displayId) || displayId <= 0) throw new SeoError("Give the order number.")
  const reason = String(input.reason ?? "").trim().slice(0, 500)
  if (!reason) throw new SeoError("Say why it is a test order (for example, the COD test placed on 28 Nov and cancelled).")
  const { rows } = await seoDb().query(`SELECT id, brand FROM orders.orders WHERE display_id = $1`, [displayId])
  const o = rows.find((r) => r.brand === s.slug)
  if (!o) throw new SeoError(`No ${s.slug} order has that number.`)
  const { rows: live } = await seoDb().query(`SELECT 1 FROM seo.order_exclusions WHERE site_id = $1 AND order_id = $2 AND restored_at IS NULL`, [siteId, o.id])
  if (live[0]) throw new SeoError("That order is already excluded.")
  const { rows: ins } = await seoDb().query(`INSERT INTO seo.order_exclusions (site_id, order_id, display_id, reason, excluded_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
    siteId,
    o.id,
    displayId,
    reason,
    by,
  ])
  return { id: ins[0].id as string }
}

export async function restoreOrder(siteId: string, exclusionId: string, note: unknown, by: string) {
  const why = String(note ?? "").trim().slice(0, 500)
  if (!why) throw new SeoError("Say why it counts again.")
  if (!/^[0-9a-f-]{36}$/i.test(exclusionId)) throw new SeoError("Unknown exclusion.")
  const { rowCount } = await seoDb().query(
    `UPDATE seo.order_exclusions SET restored_by = $3, restored_at = NOW(), restore_note = $4 WHERE id = $1 AND site_id = $2 AND restored_at IS NULL`,
    [exclusionId, siteId, by, why]
  )
  if (!rowCount) throw new SeoError("That exclusion is not active.")
  return { id: exclusionId }
}

/** The brand's orders placed between two local days (inclusive), with excluded test orders left out. */
export async function ordersView(siteId: string, from: string, to: string) {
  const s = await ga4Settings(siteId)
  const tz = s.timeZone ?? "Asia/Kolkata"
  const { rows } = await seoDb()
    .query(
      `SELECT o.status, o.payment_status, o.payment_method, o.payable_paise::bigint AS paise,
              EXISTS (SELECT 1 FROM seo.order_exclusions e WHERE e.site_id = $1 AND e.order_id = o.id AND e.restored_at IS NULL) AS excluded
         FROM orders.orders o
        WHERE o.brand = $2 AND (o.created_at AT TIME ZONE $3)::date BETWEEN $4::date AND $5::date`,
      [siteId, s.slug, tz, from, to]
    )
    .catch(() => ({ rows: [] as any[] }))
  const kept = rows.filter((r) => !r.excluded)
  const sum = (xs: any[]) => ({ orders: xs.length, valueInr: Math.round(xs.reduce((n, r) => n + Number(r.paise), 0)) / 100 })
  return {
    from,
    to,
    timeZone: tz,
    placed: sum(kept),
    cancelled: sum(kept.filter((r) => r.status === "cancelled")),
    delivered: sum(kept.filter((r) => r.status === "delivered")),
    paid: sum(kept.filter((r) => r.payment_status === "paid")),
    refunded: sum(kept.filter((r) => r.payment_status === "refunded")),
    collected: sum(kept.filter((r) => r.payment_status === "paid" && r.status !== "cancelled")),
    cod: sum(kept.filter((r) => r.payment_method === "cod")),
    prepaid: sum(kept.filter((r) => r.payment_method === "razorpay")),
    excludedTests: rows.length - kept.length,
    definitions: {
      placed: "Every order placed in the period (by local day), test orders excluded; cancelled ones included.",
      collected: "Paid and not cancelled (COD counts as paid when delivered and cash is collected; refunds are not collected).",
      value: "Payable amount after wellness credit, in INR.",
    },
  }
}

/** GA4 measured purchases beside OPS orders for the same complete window; differences explained, never forced to match. */
export async function reconciliationView(siteId: string, days = 28, now = new Date()) {
  if (![7, 28, 90].includes(days)) throw new SeoError("Choose 7, 28 or 90 days.")
  const s = await ga4Settings(siteId)
  const last = await lastFinalDay(siteId)
  /* Without GA4 data, OPS orders still show for complete days ending yesterday (property zone, else IST). */
  const w = windowOf(last ?? addDays(localDay(now, s.timeZone ?? "Asia/Kolkata"), -1), days)
  const ops = await ordersView(siteId, w.from, w.to)
  if (!last) return { window: w, ga4: null, ops, difference: null, notes: ["No final GA4 data is stored yet; only OPS orders are shown."] }
  /* Compare only the days GA4 was collecting; OPS orders from before that are shown apart, never as a GA4 gap. */
  const since = (await trackingSince(siteId)) ?? w.from
  const cmpFrom = since > w.from ? since : w.from
  const compared = cmpFrom === w.from ? ops : await ordersView(siteId, cmpFrom, w.to)
  const beforeTracking = cmpFrom === w.from ? null : await ordersView(siteId, w.from, addDays(cmpFrom, -1))
  const site = zero()
  for (const r of await rowsIn(siteId, "site", cmpFrom, w.to)) addTo(site, r.metrics)
  const notes: string[] = [
    ...(beforeTracking ? [`GA4 began collecting on ${since}; the comparison covers ${cmpFrom} to ${w.to}. ${beforeTracking.placed.orders} OPS order(s) placed before that are listed apart.`] : []),
    "GA4 counts purchases only from visitors who accepted analytics cookies and whose browser did not block the tag.",
    "COD orders count in GA4 when placed; OPS collects their cash only on delivery.",
    "Cancelled and refunded orders stay in GA4's purchase total; GA4 is measured analytics, not settled revenue.",
  ]
  if (compared.excludedTests) notes.push(`${compared.excludedTests} test order(s) excluded from OPS totals; GA4 history cannot exclude them.`)
  if (s.currency && s.currency !== "INR") notes.push(`The GA4 property currency is ${s.currency}; OPS orders are INR — not comparable.`)
  return {
    window: w,
    comparedFrom: cmpFrom,
    ga4: { purchases: site.ecommercePurchases, revenueInr: money(site.purchaseRevenue), currency: s.currency },
    ops: compared,
    opsBeforeTracking: beforeTracking,
    difference: { orders: compared.placed.orders - site.ecommercePurchases, valueInr: money(compared.placed.valueInr - site.purchaseRevenue) },
    notes,
  }
}
