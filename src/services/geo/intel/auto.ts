import { seoDb } from "../../seo/db"
import { snapshotTrends } from "../trends"
import { snapshotWeekly } from "../weekly"
import { analyse, generate } from "./service"

/**
 * Sprint 3 — after a weekly observation finishes, the free rule-based analysis runs by itself: no
 * button, and no provider is called (this only reads stored answers).
 *
 *   when     an official observation (baseline or weekly; not a capture) whose run and retry runs have
 *            all settled — nothing queued, running or waiting to retry — and one of those runs has never
 *            been analysed. Fresh answers only: a new extractor version is still applied by a person
 *            (labels are frozen before tuning), so a rules upgrade never re-analyses history on its own.
 *   what     analyse the observation (the run and its retries) and the rest of the current scope,
 *            regenerate opportunities (persisting tasks are updated, not duplicated; decisions kept),
 *            and once every engine of that week has settled, freeze the week's trend report.
 *   safety   one pass per site at a time (advisory lock); a failure is logged and retried after 30
 *            minutes, never in a tight loop.
 */

export const AUTO_ACTOR = "system:auto-analysis"
const RETRY_AFTER_MS = 30 * 60_000
const failedAt = new Map<string, number>()

export interface AutoEvent {
  siteId: string
  runIds: string[]
  outcome: "analysed" | "snapshot" | "failed"
  detail: string
}

async function due(siteId: string | null) {
  const { rows } = await seoDb().query(
    `WITH RECURSIVE fam AS (
       SELECT u.id AS root, u.id, u.site_id FROM geo.runs u
        WHERE u.purpose IN ('baseline', 'weekly') AND u.trigger <> 'capture' AND u.status IN ('completed', 'partial', 'failed')
          AND u.created_at > NOW() - INTERVAL '120 days' AND ($1::uuid IS NULL OR u.site_id = $1)
       UNION
       SELECT f.root, x.id, x.site_id FROM geo.runs x JOIN fam f ON x.retry_of = f.id AND x.site_id = f.site_id
     ), flags AS (
       SELECT f.root, f.site_id,
              NOT EXISTS (SELECT 1 FROM geo.analyses a WHERE a.run_id = f.id AND a.site_id = f.site_id AND a.extractor_version LIKE 'rules-%') AS unanalysed,
              EXISTS (SELECT 1 FROM geo.requests q WHERE q.run_id = f.id AND q.state IN ('queued', 'running', 'retry_wait')) AS pending,
              EXISTS (SELECT 1 FROM geo.runs z WHERE z.id = f.id AND z.status IN ('queued', 'running')) AS active
         FROM fam f
     )
     SELECT root, site_id FROM flags GROUP BY root, site_id
     HAVING bool_or(unanalysed) AND NOT bool_or(pending) AND NOT bool_or(active)`,
    [siteId]
  )
  return rows as Array<{ root: string; site_id: string }>
}

/** Weeks whose weekly runs have all settled and been analysed, every scheduled engine has an outcome, and no report was frozen yet. */
async function weeksToFreeze(siteId: string, now: Date): Promise<string[]> {
  const { rows } = await seoDb().query(
    `WITH w AS (SELECT DISTINCT observation_window AS key FROM geo.runs
                 WHERE site_id = $1 AND purpose = 'weekly' AND observation_window IS NOT NULL AND created_at > NOW() - INTERVAL '21 days')
     SELECT w.key FROM w
      WHERE NOT EXISTS (SELECT 1 FROM geo.review_log l WHERE l.site_id = $1 AND l.object = 'report' AND l.object_id = w.key AND l.action = 'weekly_snapshot')
        AND NOT EXISTS (SELECT 1 FROM geo.schedule_dispatches d WHERE d.site_id = $1 AND d.window_key = w.key AND d.state IN ('claimed', 'waiting', 'dispatched'))
        AND NOT EXISTS (
          SELECT 1 FROM geo.runs u WHERE u.site_id = $1 AND u.purpose = 'weekly' AND u.observation_window = w.key
             AND (u.status IN ('queued', 'running')
                  OR NOT EXISTS (SELECT 1 FROM geo.analyses a WHERE a.run_id = u.id AND a.site_id = u.site_id AND a.extractor_version LIKE 'rules-%')
                  OR EXISTS (SELECT 1 FROM geo.runs x JOIN geo.requests q ON q.run_id = x.id WHERE x.retry_of = u.id AND q.state IN ('queued', 'running', 'retry_wait'))))
        AND (
          NOT EXISTS (SELECT 1 FROM geo.schedule_dispatches d WHERE d.site_id = $1 AND d.window_key = w.key)
          OR (SELECT COUNT(DISTINCT d.provider) FROM geo.schedule_dispatches d WHERE d.site_id = $1 AND d.window_key = w.key)
             >= (SELECT jsonb_array_length(s.scope->'engines') FROM geo.schedules s JOIN geo.schedule_dispatches d ON d.schedule_id = s.id
                  WHERE d.site_id = $1 AND d.window_key = w.key ORDER BY s.version DESC LIMIT 1)
          OR (SELECT MAX(d.window_end) FROM geo.schedule_dispatches d WHERE d.site_id = $1 AND d.window_key = w.key) < $2)
      ORDER BY w.key`,
    [siteId, now]
  )
  return rows.map((r) => r.key)
}

async function note(siteId: string, object: string, objectId: string, action: string, after: unknown, text: string | null) {
  await seoDb().query(
    `INSERT INTO geo.review_log (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)`,
    [siteId, object, objectId, action, JSON.stringify(after), text, AUTO_ACTOR]
  )
}

async function forSite(siteId: string, roots: string[], now: Date): Promise<AutoEvent[]> {
  const events: AutoEvent[] = []
  if (roots.length) {
    const a = await analyse(siteId, roots, AUTO_ACTOR)
    /* The rest of the scope (other engines, app captures) is analysed too, so the regeneration reads
       every current observation; already-analysed runs return their existing analysis. */
    await analyse(siteId, null, AUTO_ACTOR).catch(() => null)
    let opportunities: Awaited<ReturnType<typeof generate>> | null = null
    let generationError: string | null = null
    try {
      opportunities = await generate(siteId, AUTO_ACTOR)
    } catch (e) {
      generationError = e instanceof Error ? e.message : String(e)
    }
    for (const r of a.results) {
      const after = { window: r.window, answers: r.answers, fromRetry: r.fromRetry, retriesAnalysed: r.retriesAnalysed, counts: r.counts, opportunities, generationError }
      await note(siteId, "run", r.runId, "auto_analysed", after, null)
    }
    const opp = opportunities
      ? `opportunities: ${opportunities.added} new, ${opportunities.refreshed} still found, ${opportunities.noLongerFound} no longer found`
      : `opportunities not regenerated: ${generationError}`
    events.push({ siteId, runIds: a.results.map((r) => r.runId), outcome: "analysed", detail: `${a.results.map((r) => `${r.label} ${r.window}: ${r.answers} answers`).join("; ")} — ${opp}` })
  }
  for (const week of await weeksToFreeze(siteId, now)) {
    const snap = await snapshotTrends(siteId, `Automatic: week of ${week} — every engine settled and analysed`, AUTO_ACTOR, now)
    /* The consolidated weekly report is frozen at the same moment, from the same data. */
    /* A problem in the weekly report never blocks the trend snapshot: it is recorded, and the report can be frozen by hand. */
    const weekly = await snapshotWeekly(siteId, `Automatic: week of ${week} — every engine settled and analysed`, AUTO_ACTOR, now).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }))
    await note(siteId, "report", week, "weekly_snapshot", { snapshotId: snap.id, revision: snap.revision, weekly }, null)
    events.push({
      siteId,
      runIds: [],
      outcome: "snapshot",
      detail: `trend report revision ${snap.revision} frozen for the week of ${week}; ${"error" in weekly ? `weekly report not frozen: ${weekly.error}` : `weekly report revision ${weekly.revision}`}`,
    })
  }
  return events
}

/** Called by the per-minute GEO job. With nothing due this is two cheap queries and nothing else. */
export async function autoAnalyse(now = new Date(), siteId: string | null = null): Promise<AutoEvent[]> {
  const candidates = (await due(siteId)).filter((c) => (failedAt.get(c.root) ?? 0) + RETRY_AFTER_MS <= now.getTime())
  const sites = new Map<string, string[]>()
  for (const c of candidates) sites.set(c.site_id, [...(sites.get(c.site_id) ?? []), c.root])
  if (siteId && !sites.has(siteId)) sites.set(siteId, [])
  if (!siteId) {
    const { rows } = await seoDb().query(`SELECT DISTINCT site_id FROM geo.runs WHERE purpose = 'weekly' AND created_at > NOW() - INTERVAL '21 days'`)
    for (const r of rows) if (!sites.has(r.site_id)) sites.set(r.site_id, [])
  }
  const events: AutoEvent[] = []
  for (const [site, roots] of sites) {
    if (!roots.length && (failedAt.get(`site:${site}`) ?? 0) + RETRY_AFTER_MS > now.getTime()) continue
    const client = await seoDb().connect()
    try {
      const { rows } = await client.query(`SELECT pg_try_advisory_lock(hashtext('geo-auto:' || $1::text)) AS ok`, [site])
      if (!rows[0].ok) continue
      try {
        events.push(...(await forSite(site, roots, now)))
        for (const r of roots) failedAt.delete(r)
        failedAt.delete(`site:${site}`)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        for (const r of roots) failedAt.set(r, now.getTime())
        failedAt.set(`site:${site}`, now.getTime())
        events.push({ siteId: site, runIds: roots, outcome: "failed", detail: msg })
      } finally {
        await client.query(`SELECT pg_advisory_unlock(hashtext('geo-auto:' || $1::text))`, [site]).catch(() => undefined)
      }
    } finally {
      client.release()
    }
  }
  return events
}
