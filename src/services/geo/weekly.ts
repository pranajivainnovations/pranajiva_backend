import { createHash } from "crypto"

import { resolveConnectorKey } from "../seo/connector-keys"
import { freshnessView } from "../seo/freshness"
import { googleCredentials, searchSettings } from "../seo/search-data"
import { acquisitionView, conversionsView, reconciliationView } from "../seo/business"
import { isMissingSchema, seoDb } from "../seo/db"
import { keywordWeek } from "../seo/keywords"
import { ga4Status } from "../seo/ga4"
import { alertsView } from "./alerts"
import { externalAuthority } from "./authority-report"
import { readinessDigest } from "./readiness"
import { isNavigation } from "./intel/sources"
import { improvementsDigest } from "./intervention-impact"
import { claimsView, coverageView, opportunitiesView } from "./intel/service"
import { resolvedSlots } from "./observations"
import { trendsView } from "./trends"
import { GeoError } from "./types"

/**
 * Sprint 3F — the weekly report, in OPS. It assembles what the detail screens already compute — same
 * definitions, same evidence — and adds nothing of its own: trends (observations), sources, coverage,
 * claims, Google/Bing, crawler visits, freshness, opportunities and alerts. Missing data is N/A with
 * the reason, never zero. It can be frozen (geo.report_snapshots kind 'weekly'); later revisions need
 * a reason and never overwrite an earlier one.
 */

/* v2 (Sprint 5E): External Authority section; new/lost sources leave out map and search links, as Sources does.
   v3: Readiness section (summary, new unresolved and overdue dependencies).
   v4 (Sprint 6E): Business Impact section (GA4 last 7 complete days, OPS orders, reconciliation). */
export const WEEKLY_VERSION = "weekly-v5"

const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}` : JSON.stringify(v ?? null)
const sha = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex")

async function citedHosts(siteId: string, runId: string): Promise<Set<string>> {
  const { answerIds } = await resolvedSlots(siteId, runId)
  if (!answerIds.length) return new Set()
  const { rows } = await seoDb().query(`SELECT host, url FROM geo.citations WHERE site_id = $1 AND request_id = ANY($2) AND kind = 'inline'`, [siteId, answerIds])
  return new Set(rows.filter((r) => !isNavigation(String(r.url ?? ""))).map((r) => r.host))
}

async function searchWeek(siteId: string) {
  const { rows } = await seoDb()
    .query(
      `WITH ends AS (SELECT source, MAX(data_date) AS d FROM seo.search_metrics WHERE site_id = $1 AND dimension = 'total' AND data_state = 'final' GROUP BY source)
       SELECT m.source, e.d::text AS through,
              SUM(m.clicks) FILTER (WHERE m.data_date > e.d - 7)::int AS clicks, SUM(m.impressions) FILTER (WHERE m.data_date > e.d - 7)::int AS impressions,
              SUM(m.clicks) FILTER (WHERE m.data_date <= e.d - 7)::int AS prev_clicks, SUM(m.impressions) FILTER (WHERE m.data_date <= e.d - 7)::int AS prev_impressions
         FROM seo.search_metrics m JOIN ends e ON e.source = m.source
        WHERE m.site_id = $1 AND m.dimension = 'total' AND m.data_state = 'final' AND m.data_date > e.d - 14
        GROUP BY m.source, e.d`,
      [siteId]
    )
    .catch((e) => (e?.code === "42P01" ? { rows: [] as any[] } : Promise.reject(e)))
  return Object.fromEntries(
    (["google", "bing"] as const).map((s) => {
      const r = rows.find((x) => x.source === s)
      return [s, r ? { through: r.through, clicks: r.clicks ?? 0, impressions: r.impressions ?? 0, prevClicks: r.prev_clicks, prevImpressions: r.prev_impressions } : null]
    })
  ) as Record<"google" | "bing", { through: string; clicks: number; impressions: number; prevClicks: number | null; prevImpressions: number | null } | null>
}

async function crawlerWeek(siteId: string) {
  const { rows } = await seoDb()
    .query(
      `SELECT family, SUM(visits) FILTER (WHERE day > CURRENT_DATE - 7)::int AS recent, SUM(visits) FILTER (WHERE day <= CURRENT_DATE - 7 AND day > CURRENT_DATE - 14)::int AS prev
         FROM seo.crawler_daily WHERE site_id = $1 AND category <> 'classic' AND verification IN ('verified', 'unverifiable') AND day > CURRENT_DATE - 14
        GROUP BY family ORDER BY 2 DESC NULLS LAST`,
      [siteId]
    )
    .catch((e) => (e?.code === "42P01" ? { rows: [] as any[] } : Promise.reject(e)))
  const { rows: first } = await seoDb()
    .query(`SELECT MIN(day)::text AS d FROM seo.crawler_daily WHERE site_id = $1`, [siteId])
    .catch((e) => (e?.code === "42P01" ? { rows: [] as any[] } : Promise.reject(e)))
  return {
    countingSince: first[0]?.d ?? null,
    recent: rows.reduce((n, r) => n + (r.recent ?? 0), 0),
    prev: rows.some((r) => r.prev != null) ? rows.reduce((n, r) => n + (r.prev ?? 0), 0) : null,
    families: rows.map((r) => ({ family: r.family, recent: r.recent ?? 0, prev: r.prev })),
  }
}

export type ConnectionState = "not_configured" | "not_verified" | "off" | "awaiting_first_import" | "failing" | "ready"

/**
 * Whether each search import can actually deliver data, worked out from the live state every time the
 * report is built (never stored): the credential (server setting, or for Bing a key saved in OPS), Bing's
 * own check of that key, the on/off switch, and how the most recent import went.
 */
export async function searchConnections(siteId: string) {
  const settings = await searchSettings(siteId)
  const { rows: syncs } = await seoDb()
    .query(
      `SELECT DISTINCT ON (source) source, status, error, final_through, finished_at FROM seo.search_syncs
        WHERE site_id = $1 AND status <> 'skipped' ORDER BY source, started_at DESC`,
      [siteId]
    )
    .catch(() => ({ rows: [] as any[] }))
  const last = (src: string) => syncs.find((r) => r.source === src) ?? null
  const day = (v: unknown) => (v ? new Date(v as string).toISOString().slice(0, 10) : null)
  const out: Array<{ source: "google" | "bing"; state: ConnectionState; note: string; lastImport: string | null; dataThrough: string | null }> = []
  for (const source of ["google", "bing"] as const) {
    const name = source === "google" ? "Google Search Console" : "Bing Webmaster"
    const sync = last(source)
    let state: ConnectionState
    let note: string
    let credential = true
    let check: string | null = null
    if (source === "google") credential = googleCredentials() !== null
    else {
      credential = (await resolveConnectorKey(siteId, "bing_webmaster").catch(() => null)) !== null
      const { rows } = await seoDb().query(`SELECT check_status FROM seo.connector_keys WHERE site_id = $1 AND connector = 'bing_webmaster'`, [siteId]).catch(() => ({ rows: [] as any[] }))
      check = rows[0]?.check_status ?? null
    }
    if (!credential)
      [state, note] = ["not_configured", source === "google" ? "The Google Search Console credentials are not configured on the backend, so Google search data cannot be imported." : "No Bing Webmaster API key is saved, so Bing search data cannot be imported."]
    else if (check === "site_not_verified") [state, note] = ["not_verified", "Bing accepted the API key, but the site is not verified on that Bing account yet."]
    else if (!settings[source].enabled) [state, note] = ["off", `The ${name} import is off (turn it on in SEO Health → Search performance).`]
    else if (sync?.status === "failed") [state, note] = ["failing", `The last ${name} import failed: ${String(sync.error ?? "no reason recorded").slice(0, 200)}`]
    else if (!sync || !sync.finished_at) [state, note] = ["awaiting_first_import", `The ${name} import is on; its first daily import has not run yet.`]
    else [state, note] = ["ready", `${name} is connected; last imported ${day(sync.finished_at)}.`]
    out.push({ source, state, note, lastImport: day(sync?.finished_at), dataThrough: day(sync?.final_through) })
  }
  return out
}

async function blockers(siteId: string) {
  const out: string[] = []
  const { rows: sched } = await seoDb().query(`SELECT enabled FROM geo.schedules WHERE site_id = $1 AND superseded_at IS NULL ORDER BY version DESC LIMIT 1`, [siteId]).catch(() => ({ rows: [] as any[] }))
  if (!sched[0]?.enabled) out.push("The weekly benchmark schedule is off: no new observations are made (enable it after the Gemini bill is reconciled).")
  const { rows: gem } = await seoDb().query(`SELECT 1 FROM geo.reconciliations WHERE site_id = $1 AND provider = 'gemini' LIMIT 1`, [siteId]).catch(() => ({ rows: [] as any[] }))
  if (!gem[0]) out.push("No Gemini bill is entered: Gemini costs stay provisional, and Gemini cannot be scheduled.")
  const { rows: s } = await seoDb().query(`SELECT settings->'search' AS s, settings->'geo'->'alerts'->>'enabled' AS alerts FROM seo.sites WHERE id = $1`, [siteId])
  for (const c of await searchConnections(siteId)) if (c.state !== "ready") out.push(c.note)
  if (s[0]?.alerts !== "true") out.push("Alerts are off: they are shown as a preview only.")
  return out
}

/**
 * 6E — Business Impact for the last 7 complete GA4 days. The same views as GEO → Business Impact
 * (same definitions, so totals agree with the detail page). Absent data carries its state — not
 * connected, no data yet, not measured — and is never shown as zero.
 */
export async function businessWeek(siteId: string, now = new Date()) {
  const g = await ga4Status(siteId, now).catch(() => null)
  const state = !g || g.state === "not_configured" ? "not_connected" : ["not_verified", "no_access"].includes(g.state) ? "blocked" : g.state === "failing" ? "failing" : g.state === "off" ? "off" : "connected"
  const recon = await reconciliationView(siteId, 7, now)
  const ops = { window: recon.window, comparedFrom: (recon as any).comparedFrom ?? null, orders: recon.ops, ga4: recon.ga4, difference: recon.difference, notes: recon.notes }
  if (state !== "connected" && state !== "failing") return { state, note: g ? `GA4 is ${g.state.replace(/_/g, " ")}.` : "GA4 status could not be read.", ga4: null, ops }
  const acq = await acquisitionView(siteId, 7)
  if (!acq.window) return { state: "no_data" as const, note: acq.note ?? "No final GA4 data yet.", ga4: null, ops }
  const conv = await conversionsView(siteId, 7)
  const channel = (name: string) => acq.channels?.find((c) => c.name === name) ?? null
  const pick = (c: ReturnType<typeof channel>) => (c ? { sessions: c.current.sessions, previous: c.previous ? c.previous.sessions : null } : { sessions: 0, previous: acq.site?.previous ? 0 : null })
  const ivs = await improvementsDigest(siteId, now)
  return {
    state,
    note: state === "failing" ? `The last GA4 import failed: ${g?.lastRun?.error ?? ""}`.trim() : null,
    ga4: {
      window: acq.window,
      coverage: acq.coverage,
      trackingSince: acq.trackingSince,
      sessions: { current: acq.site!.current.sessions, previous: acq.site!.previous ? acq.site!.previous.sessions : null },
      engagementRate: acq.site!.current.engagementRate,
      users: acq.users,
      aiAssistant: acq.ai!.observed ? { sessions: acq.ai!.native!.sessions, sources: acq.ai!.sources.map((x) => ({ source: x.source, provider: x.provider, sessions: x.sessions })) } : { sessions: 0, sources: [], observed: false },
      aiElsewhere: acq.ai!.elsewhere.map((x) => ({ source: x.source, channel: x.channel, sessions: x.sessions })),
      organicSearch: pick(channel("Organic Search")),
      organicSocial: pick(channel("Organic Social")),
      landingPages: (acq.landingPages ?? []).slice(0, 5).map((p) => ({
        path: p.path,
        sessions: p.current.sessions,
        aiSessions: p.aiSessions,
        improvements: p.links?.improvements.map((i) => i.number) ?? [],
        opportunities: p.links?.opportunities.length ?? 0,
      })),
      shopping: (conv.stages ?? []).filter((st) => st.key !== "lead").flatMap((st) => st.events.map((e) => ({ event: e.event, current: e.current, previous: e.previous }))),
      leads: conv.lead ?? null,
      measured: conv.measured ?? null,
      provisional: acq.provisional ?? null,
      notes: acq.notes ?? [],
    },
    ops,
    improvementsWithGa4: ivs.outcomes.filter((o: any) => o.labels.ga4).map((o: any) => ({ number: o.number, title: o.title, milestone: o.milestone, ga4: o.labels.ga4 })),
  }
}

export async function weeklyReport(siteId: string, now = new Date()) {
  const trends = await trendsView(siteId, now)
  const engines = []
  for (const e of trends.engines) {
    const valid = e.observations.filter((o) => (o.status === "completed" || o.status === "partial") && o.metrics.usable > 0)
    const latest = valid[valid.length - 1] ?? null
    const prev = valid[valid.length - 2] ?? null
    let sources: { added: string[]; lost: string[]; comparable: boolean } | null = null
    if (latest && prev) {
      const [a, b] = [await citedHosts(siteId, latest.runId), await citedHosts(siteId, prev.runId)]
      sources = { added: [...a].filter((h) => !b.has(h)).sort(), lost: [...b].filter((h) => !a.has(h)).sort(), comparable: latest.cohortBreak.length === 0 }
    }
    engines.push({
      provider: e.provider,
      latest: latest && { runId: latest.runId, window: latest.window, purpose: latest.purpose, metrics: latest.metrics, intel: latest.intel, cost: latest.cost, cohortBreak: latest.cohortBreak },
      previous: prev && { runId: prev.runId, window: prev.window, metrics: prev.metrics, intel: prev.intel },
      sources,
    })
  }
  const coverage = await coverageView(siteId)
  const classes = coverage.questions.reduce<Record<string, number>>((m, q) => ((m[q.class] = (m[q.class] ?? 0) + 1), m), {})
  const claims = await claimsView(siteId, null)
  const opps = (await opportunitiesView(siteId)).opportunities
  const proposals = opps
    .filter((o) => o.current && (o.status === "proposed" || o.status === "approved"))
    .sort((a, b) => a.priority - b.priority || (b.tracking?.weeks ?? 0) - (a.tracking?.weeks ?? 0) || a.ruleKey.localeCompare(b.ruleKey))
    .slice(0, 8)
    .map((o) => ({ id: o.id, title: o.title, priority: o.priority, status: o.status, gapType: o.gapType, weeks: o.tracking?.weeks ?? null, cohort: (o.evidence as any)?.cohort ?? "api" }))
  const alerts = await alertsView(siteId)
  const fresh = await freshnessView(siteId, now)
  return {
    version: WEEKLY_VERSION,
    asOf: now.toISOString(),
    engines,
    competitors: { approved: (await seoDb().query(`SELECT COUNT(*)::int AS n FROM geo.competitors WHERE site_id = $1 AND status = 'active'`, [siteId])).rows[0].n },
    coverage: {
      classes,
      gaps: coverage.questions.filter((q) => !q.branded && q.class !== "covered").map((q) => ({ key: q.key, class: q.class, page: q.page?.url ?? null })),
      observedQueries: coverage.questions.reduce((n, q) => n + q.observed.reduce((m, o) => m + o.queries.length, 0), 0),
    },
    facts: { needReview: claims.claims.filter((c) => !c.review && c.verdict === "needs_review").length, conflicts: claims.claims.filter((c) => c.verdict === "conflict").length },
    search: await searchWeek(siteId),
    crawlers: await crawlerWeek(siteId),
    freshness: fresh.summary,
    proposals,
    alerts: alerts.settings.enabled ? alerts.alerts.filter((a) => a.status !== "resolved").map((a) => ({ severity: a.severity, title: a.title, status: a.status })) : null,
    alertPreview: alerts.preview?.map((a) => ({ severity: a.severity, title: a.title })) ?? null,
    improvements: await improvementsDigest(siteId, now),
    externalAuthority: await externalAuthority(siteId, now),
    businessImpact: await businessWeek(siteId, now),
    keywordContent: await keywordWeek(siteId, now).catch((e) => {
      if (isMissingSchema(e)) return null /* keyword tables not installed yet */
      throw e
    }),
    readiness: await readinessDigest(siteId, now),
    connections: await searchConnections(siteId),
    blockers: await blockers(siteId),
  }
}

/** Freeze this week's report. The first is revision 1; later revisions must say why; nothing is overwritten. */
export async function snapshotWeekly(siteId: string, reason: unknown, by: string, now = new Date()) {
  const why = String(reason ?? "").trim().slice(0, 500)
  const body = await weeklyReport(siteId, now)
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('geo-report:' || $1::text))`, [siteId])
    const { rows: last } = await client.query(`SELECT revision FROM geo.report_snapshots WHERE site_id = $1 AND kind = 'weekly' ORDER BY revision DESC LIMIT 1`, [siteId])
    if (last[0] && !why) throw new GeoError("Say why the report is frozen again; earlier revisions are kept.")
    const versions = { weekly: WEEKLY_VERSION }
    const { rows } = await client.query(
      `INSERT INTO geo.report_snapshots (site_id, kind, revision, as_of, versions, body, sha256, reason, created_by) VALUES ($1, 'weekly', $2, $3, $4, $5, $6, $7, $8) RETURNING id, revision`,
      [siteId, (last[0]?.revision ?? 0) + 1, now, JSON.stringify(versions), JSON.stringify(body), sha(body), why || null, by]
    )
    await client.query(`INSERT INTO geo.review_log (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, 'report', $2, 'weekly_frozen', NULL, $3, $4, $5)`, [
      siteId,
      rows[0].id,
      JSON.stringify({ revision: rows[0].revision }),
      why || null,
      by,
    ])
    await client.query("COMMIT")
    return { id: rows[0].id, revision: rows[0].revision }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

export async function listWeeklySnapshots(siteId: string) {
  const { rows } = await seoDb().query(
    `SELECT id, revision, as_of, reason, created_by, created_at, sha256 FROM geo.report_snapshots WHERE site_id = $1 AND kind = 'weekly' ORDER BY revision DESC`,
    [siteId]
  )
  return rows.map((r) => ({ id: r.id, revision: r.revision, asOf: new Date(r.as_of).toISOString(), reason: r.reason, createdBy: r.created_by, createdAt: new Date(r.created_at).toISOString() }))
}
