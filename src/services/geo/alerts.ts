import { seoDb } from "../seo/db"
import { claimsView } from "./intel/service"
import { resolveKey } from "./keys"
import { trendsView } from "./trends"
import { GeoError } from "./types"

/**
 * Sprint 3F — alerts. Each check yields conditions with a stable dedupe key; an issue seen again only
 * updates its row (last seen, occurrences), and one that no longer holds is resolved automatically.
 * Shown in OPS only: no message is sent anywhere. Off until the owner reviews the thresholds and
 * turns them on (seo.sites.settings.geo.alerts); until then OPS shows a live preview.
 * Debounced by design: visibility alerts need two observations moving the same way within one
 * comparable cohort, so a single stochastic answer never alerts.
 */

export interface AlertThresholds {
  priceMaxAgeDays: number
  connectorLagDays: number
  crawlerSilentHours: number
  crawlerDropPct: number
  crawlerMinWeekly: number
  seoScoreDrop: number
  visibilityPoints: number
}
export const DEFAULT_ALERT_THRESHOLDS: AlertThresholds = {
  priceMaxAgeDays: 90,
  connectorLagDays: 5,
  crawlerSilentHours: 3,
  crawlerDropPct: 50,
  crawlerMinWeekly: 10,
  seoScoreDrop: 10,
  visibilityPoints: 10,
}

export interface AlertCondition {
  key: string
  kind: string
  severity: "info" | "warning" | "critical"
  title: string
  detail: Record<string, unknown>
}

export async function alertSettings(siteId: string) {
  const { rows } = await seoDb().query(`SELECT settings->'geo'->'alerts' AS a FROM seo.sites WHERE id = $1`, [siteId])
  const a = rows[0]?.a ?? {}
  return { enabled: a.enabled === true, thresholds: { ...DEFAULT_ALERT_THRESHOLDS, ...(a.thresholds ?? {}) } as AlertThresholds, enabledBy: a.enabledBy ?? null, enabledAt: a.enabledAt ?? null }
}

export async function saveAlertSettings(siteId: string, input: Record<string, unknown>, by: string) {
  const cur = await alertSettings(siteId)
  const t = { ...cur.thresholds }
  for (const k of Object.keys(DEFAULT_ALERT_THRESHOLDS) as Array<keyof AlertThresholds>) {
    const v = (input.thresholds as any)?.[k]
    if (v === undefined) continue
    const n = Number(v)
    if (!Number.isFinite(n) || n < 0 || n > 10_000) throw new GeoError(`${k} must be a number of 0 or more.`)
    t[k] = n
  }
  const enabled = input.enabled === undefined ? cur.enabled : input.enabled === true
  const next = { enabled, thresholds: t, enabledBy: enabled ? (cur.enabled ? cur.enabledBy : by) : null, enabledAt: enabled ? (cur.enabled ? cur.enabledAt : new Date().toISOString()) : null }
  await seoDb().query(`UPDATE seo.sites SET settings = jsonb_set(settings, '{geo,alerts}', $2::jsonb) WHERE id = $1`, [siteId, JSON.stringify(next)])
  await seoDb().query(
    `INSERT INTO geo.review_log (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, 'alert', 'settings', 'settings_changed', $2, $3, NULL, $4)`,
    [siteId, JSON.stringify(cur), JSON.stringify(next), by]
  )
  return next
}

const quiet = <T>(p: Promise<T>, fallback: T) =>
  p.catch((e) => {
    if (e?.code === "42P01" || e?.code === "42703") return fallback
    throw e
  })

/** Every condition that holds now. Read-only. */
export async function evaluateConditions(siteId: string, now = new Date()): Promise<AlertCondition[]> {
  const { thresholds: T } = await alertSettings(siteId)
  const out: AlertCondition[] = []
  const q = async (sql: string, params: unknown[] = [siteId]) => (await quiet(seoDb().query(sql, params), { rows: [] as any[] } as any)).rows as any[]

  /* Benchmark runs: failed, missed, blocked or budget-blocked weekly dispatches; failed official runs. */
  for (const d of await q(
    `SELECT window_key, provider, state, reason FROM geo.schedule_dispatches WHERE site_id = $1 AND state IN ('failed', 'missed', 'blocked', 'budget_blocked') AND updated_at > NOW() - INTERVAL '14 days'`
  ))
    out.push({
      key: `dispatch:${d.window_key}:${d.provider}`,
      kind: `run_${d.state}`,
      severity: d.state === "budget_blocked" || d.state === "missed" ? "warning" : "critical",
      title: `Weekly ${d.provider} observation for ${d.window_key}: ${String(d.state).replace("_", " ")}`,
      detail: { window: d.window_key, provider: d.provider, reason: d.reason },
    })
  for (const r of await q(`SELECT id, config->>'provider' AS provider, observation_window FROM geo.runs WHERE site_id = $1 AND purpose IN ('baseline', 'weekly') AND status = 'failed' AND created_at > NOW() - INTERVAL '14 days'`))
    out.push({ key: `run:${r.id}`, kind: "run_failed", severity: "critical", title: `The ${r.provider} observation for ${r.observation_window ?? "this week"} failed`, detail: { runId: r.id } })

  /* Prices and keys of the approved engines. */
  const { rows: geo } = await seoDb().query(`SELECT settings->'geo' AS g FROM seo.sites WHERE id = $1`, [siteId])
  const g = geo[0]?.g ?? {}
  const approved: string[] = Array.isArray(g.approvedProviders) ? g.approvedProviders : []
  for (const [k, p] of Object.entries((g.prices ?? {}) as Record<string, any>)) {
    if (!approved.includes(k.split(":")[0])) continue
    const age = p?.checkedOn ? Math.floor((now.getTime() - Date.parse(`${p.checkedOn}T00:00:00Z`)) / 864e5) : null
    if (age == null || age > T.priceMaxAgeDays)
      out.push({ key: `price:${k}`, kind: "stale_price", severity: "warning", title: `The ${k} price was last checked ${age == null ? "never" : `${age} days ago`}`, detail: { price: k, checkedOn: p?.checkedOn ?? null } })
  }
  for (const p of approved) if (!(await resolveKey(p))) out.push({ key: `key:${p}`, kind: "missing_key", severity: "warning", title: `No API key for ${p}`, detail: { provider: p } })

  /* Search-engine imports that are on but failing or behind. */
  const { rows: s } = await seoDb().query(`SELECT settings->'search' AS s FROM seo.sites WHERE id = $1`, [siteId])
  for (const source of ["google", "bing"]) {
    if (s[0]?.s?.[source]?.enabled !== true) continue
    const [last] = await q(`SELECT status, error, finished_at FROM seo.search_syncs WHERE site_id = $1 AND source = $2 AND status <> 'skipped' ORDER BY started_at DESC LIMIT 1`, [siteId, source])
    const [fin] = await q(`SELECT MAX(data_date)::text AS d FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'total' AND data_state = 'final'`, [siteId, source])
    const lag = fin?.d ? Math.floor((now.getTime() - Date.parse(`${fin.d}T00:00:00Z`)) / 864e5) : null
    if (last?.status === "failed" || lag == null || lag > T.connectorLagDays)
      out.push({
        key: `connector:${source}`,
        kind: "connector_lag",
        severity: "warning",
        title: last?.status === "failed" ? `The ${source === "google" ? "Google" : "Bing"} import failed` : `${source === "google" ? "Google" : "Bing"} data is ${lag == null ? "missing" : `${lag} days old`}`,
        detail: { source, lastStatus: last?.status ?? null, error: last?.error ?? null, finalThrough: fin?.d ?? null },
      })
  }

  /* Crawler collector: silent, or trusted AI-crawler visits far below their own baseline. */
  const [b] = await q(`SELECT MAX(received_at) AS last FROM seo.crawler_batches WHERE site_id = $1`)
  if (b?.last && now.getTime() - new Date(b.last).getTime() > T.crawlerSilentHours * 3600_000)
    out.push({ key: "crawler:silent", kind: "crawler_silent", severity: "warning", title: "The crawler collector has not reported", detail: { lastReport: new Date(b.last).toISOString() } })
  const [c] = await q(
    `SELECT COALESCE(SUM(visits) FILTER (WHERE day > CURRENT_DATE - 7), 0)::int AS recent,
            COALESCE(SUM(visits) FILTER (WHERE day <= CURRENT_DATE - 7 AND day > CURRENT_DATE - 35), 0)::int AS before,
            MIN(day)::text AS first
       FROM seo.crawler_daily WHERE site_id = $1 AND category <> 'classic' AND verification IN ('verified', 'unverifiable')`
  )
  if (c?.first && Date.parse(`${c.first}T00:00:00Z`) <= now.getTime() - 35 * 864e5) {
    const weekly = c.before / 4
    if (weekly >= T.crawlerMinWeekly && c.recent < weekly * (1 - T.crawlerDropPct / 100))
      out.push({ key: "crawler:drop", kind: "crawler_drop", severity: "info", title: `AI-crawler visits fell to ${c.recent} this week (about ${Math.round(weekly)} a week before)`, detail: { recent: c.recent, weeklyBaseline: weekly } })
  }

  /* Technical SEO: new errors in the latest daily check, or a sharp score drop. */
  const runs = await q(`SELECT id, score, counts FROM seo.runs WHERE site_id = $1 AND status = 'done' ORDER BY started_at DESC LIMIT 2`)
  if (runs[0]?.counts?.newErrors > 0)
    out.push({ key: `seo:new-errors:${runs[0].id}`, kind: "seo_regression", severity: "critical", title: `${runs[0].counts.newErrors} new SEO error(s) in the latest daily check`, detail: { runId: runs[0].id } })
  if (runs[1] && runs[0].score != null && runs[1].score != null && runs[1].score - runs[0].score >= T.seoScoreDrop)
    out.push({ key: `seo:score:${runs[0].id}`, kind: "seo_regression", severity: "warning", title: `SEO score fell from ${runs[1].score} to ${runs[0].score}`, detail: { runId: runs[0].id } })

  /* Statements in AI answers that conflict with approved facts (current observations). */
  const claims = await quiet(claimsView(siteId, null), { runs: [], claims: [] } as any)
  const conflicts = claims.claims.filter((x: any) => x.verdict === "conflict")
  if (conflicts.length)
    out.push({ key: "claims:conflict", kind: "fact_discrepancy", severity: "warning", title: `${conflicts.length} AI statement(s) conflict with approved facts`, detail: { count: conflicts.length } })

  /* Sustained non-branded visibility change: the last two steps move the same way, within one cohort. */
  const trends = await quiet(trendsView(siteId, now), { engines: [] } as any)
  for (const e of trends.engines) {
    const obs = e.observations.filter((o: any) => o.metrics.usable > 0)
    if (obs.length < 3) continue
    const [a, b2, c2] = obs.slice(-3)
    if (b2.cohortBreak.length || c2.cohortBreak.length) continue
    for (const m of ["mention", "citation"] as const) {
      const v = [a, b2, c2].map((o: any) => o.metrics.nonBranded[m].pct as number | null)
      if (v.some((x) => x == null)) continue
      const [p0, p1, p2] = v as number[]
      if ((p1 - p0) * (p2 - p1) > 0 && Math.abs(p2 - p0) >= T.visibilityPoints)
        out.push({
          key: `visibility:${e.provider}:${m}:${c2.window}`,
          kind: "visibility_change",
          severity: "info",
          title: `${e.provider}: non-branded ${m} ${p2 > p0 ? "rose" : "fell"} two weeks running (${p0}% → ${p1}% → ${p2}%)`,
          detail: { provider: e.provider, metric: m, windows: [a.window, b2.window, c2.window], values: [p0, p1, p2] },
        })
    }
  }
  return out
}

/** Store the current conditions (only when alerts are on): new issues open, repeats update, cleared ones resolve. */
export async function syncAlerts(siteId: string, now = new Date()) {
  const settings = await alertSettings(siteId)
  if (!settings.enabled) return { enabled: false, opened: 0, updated: 0, resolved: 0 }
  const conds = await evaluateConditions(siteId, now)
  let opened = 0
  let updated = 0
  for (const c of conds) {
    const { rowCount } = await seoDb().query(
      `UPDATE geo.alerts SET last_seen_at = $3, occurrences = occurrences + 1, severity = $4, title = $5, detail = $6
        WHERE site_id = $1 AND dedupe_key = $2 AND status <> 'resolved'`,
      [siteId, c.key, now, c.severity, c.title, JSON.stringify(c.detail)]
    )
    if (rowCount) {
      updated++
      continue
    }
    await seoDb().query(
      `INSERT INTO geo.alerts (site_id, kind, dedupe_key, severity, title, detail, first_seen_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7) ON CONFLICT DO NOTHING`,
      [siteId, c.kind, c.key, c.severity, c.title, JSON.stringify(c.detail), now]
    )
    opened++
  }
  const { rowCount: resolved } = await seoDb().query(
    `UPDATE geo.alerts SET status = 'resolved', resolved_at = $3, resolved_by = 'system', note = COALESCE(note, 'Condition cleared')
      WHERE site_id = $1 AND status <> 'resolved' AND NOT (dedupe_key = ANY($2))`,
    [siteId, conds.map((c) => c.key), now]
  )
  return { enabled: true, opened, updated, resolved: resolved ?? 0 }
}

export async function alertsView(siteId: string) {
  const settings = await alertSettings(siteId)
  const { rows } = await seoDb().query(
    `SELECT * FROM geo.alerts WHERE site_id = $1 AND (status <> 'resolved' OR resolved_at > NOW() - INTERVAL '30 days')
      ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END, CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, last_seen_at DESC`,
    [siteId]
  )
  return {
    settings,
    /* While alerts are off, what they would show now (computed live; nothing stored). */
    preview: settings.enabled ? null : await evaluateConditions(siteId),
    alerts: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      severity: r.severity,
      title: r.title,
      detail: r.detail,
      status: r.status,
      firstSeen: new Date(r.first_seen_at).toISOString(),
      lastSeen: new Date(r.last_seen_at).toISOString(),
      occurrences: r.occurrences,
      acknowledgedBy: r.acknowledged_by,
      resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
      resolvedBy: r.resolved_by,
      note: r.note,
    })),
  }
}

export async function setAlertStatus(siteId: string, id: string, status: unknown, note: unknown, by: string) {
  const s = String(status ?? "")
  if (s !== "acknowledged" && s !== "resolved") throw new GeoError("Acknowledge or resolve.")
  const why = String(note ?? "").trim().slice(0, 500)
  if (s === "resolved" && !why) throw new GeoError("Say how it was resolved.")
  const { rows } = await seoDb().query(
    `UPDATE geo.alerts SET status = $3::varchar,
            acknowledged_by = CASE WHEN $3::varchar = 'acknowledged' THEN $4::varchar ELSE acknowledged_by END, acknowledged_at = CASE WHEN $3::varchar = 'acknowledged' THEN NOW() ELSE acknowledged_at END,
            resolved_by = CASE WHEN $3::varchar = 'resolved' THEN $4::varchar ELSE resolved_by END, resolved_at = CASE WHEN $3::varchar = 'resolved' THEN NOW() ELSE resolved_at END,
            note = COALESCE(NULLIF($5::text, ''), note)
      WHERE id = $1 AND site_id = $2 AND status <> 'resolved' RETURNING id`,
    [id, siteId, s, by, why]
  )
  if (!rows[0]) throw new GeoError("That alert was not found or is already resolved.")
  await seoDb().query(`INSERT INTO geo.review_log (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, 'alert', $2, $3, NULL, NULL, $4, $5)`, [siteId, id, `alert_${s}`, why || null, by])
}

/** Hourly from the GEO job: every site with alerts on. */
const lastRun = new Map<string, number>()
export async function runAlerts(now = new Date()) {
  const { rows } = await seoDb().query(`SELECT id FROM seo.sites WHERE settings->'geo'->'alerts'->>'enabled' = 'true'`)
  const out: Array<{ siteId: string; opened: number; resolved: number }> = []
  for (const r of rows) {
    if ((lastRun.get(r.id) ?? 0) + 3600_000 > now.getTime()) continue
    lastRun.set(r.id, now.getTime())
    const x = await syncAlerts(r.id, now)
    if (x.opened || x.resolved) out.push({ siteId: r.id, opened: x.opened, resolved: x.resolved })
  }
  return out
}
