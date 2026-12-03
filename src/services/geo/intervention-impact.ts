import { createHash } from "crypto"

import { seoDb } from "../seo/db"
import { buildEvidence } from "./interventions"
import { GeoError } from "./types"

/**
 * 4E — did the observed signals change after the change went live? Only data OPS already collects:
 * the weekly benchmark (never a rerun, an extra question or a paid call), the daily Google/Bing
 * imports, Google inspections and crawler visits.
 *
 *   Windows     7, 14 and 28 days. Search: N final days starting the day AFTER the go-live day,
 *               against the N final days ending the day BEFORE it (the go-live day itself straddles
 *               the change and is left out). AI answers: the 1st, 2nd and 4th eligible weekly
 *               observation after the change, against the frozen baseline — never forced.
 *   Frozen      each window is frozen once (an hourly check, after its final data is in or a week
 *               after it was due, with what is missing named). Re-evaluating needs a reason and adds
 *               a revision; the first stays.
 *   Labels      improved observed signal, unchanged, worse, mixed, insufficient data — always with
 *               the counts. Never a claim that the change caused it; overlapping changes are named.
 *   Kept apart  API and consumer-app answers; page and site figures (query rows never summed into
 *               totals); exact-page citations and domain-only (Gemini redirect) citations; a cohort
 *               change (model, search policy) is shown as a break, not compared through.
 */

export const IMPACT_VERSION = "impact-v2" /* v2 adds GA4 landing-page signals (6D); v1 snapshots stay as frozen */
export const WINDOWS = [7, 14, 28] as const
const OBSERVATION_FOR: Record<number, number> = { 7: 1, 14: 2, 28: 4 }

export type Label = "improved" | "unchanged" | "worse" | "mixed" | "insufficient"

const day = (d: Date) => d.toISOString().slice(0, 10)
const addDays = (d: string, n: number) => day(new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000))
const KEY = (col: string) => `regexp_replace(regexp_replace(${col}, '^https?://(www\\.)?', 'https://'), '/+$', '')`
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}` : JSON.stringify(v ?? null)
const sha = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex")

/** Two directions → one label. Equal on both → unchanged. */
export function combine(dirs: Array<-1 | 0 | 1>): Label {
  if (!dirs.length) return "insufficient"
  const up = dirs.includes(1)
  const down = dirs.includes(-1)
  return up && down ? "mixed" : up ? "improved" : down ? "worse" : "unchanged"
}
const dir = (before: number, after: number): -1 | 0 | 1 => (after > before ? 1 : after < before ? -1 : 0)

/** A rate compared by its own denominator; nothing to compare when either side has no answers. */
export function rateDir(b: { num: number; den: number }, a: { num: number; den: number }): -1 | 0 | 1 | null {
  if (!b.den || !a.den) return null
  const x = b.num / b.den
  const y = a.num / a.den
  return y > x ? 1 : y < x ? -1 : 0
}

async function finalThrough(siteId: string, source: string) {
  const { rows } = await seoDb().query(`SELECT MAX(data_date)::text AS d FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'total' AND data_state = 'final'`, [siteId, source])
  return (rows[0]?.d as string) ?? null
}

async function pageWindow(siteId: string, source: string, url: string, from: string, to: string) {
  const { rows } = await seoDb().query(
    `SELECT COUNT(DISTINCT data_date)::int AS days, COALESCE(SUM(clicks), 0)::int AS clicks, COALESCE(SUM(impressions), 0)::int AS impressions,
            SUM(position * impressions) FILTER (WHERE position IS NOT NULL) / NULLIF(SUM(impressions) FILTER (WHERE position IS NOT NULL), 0) AS position
       FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'page' AND data_state = 'final' AND ${KEY("page")} = $3 AND data_date BETWEEN $4::date AND $5::date`,
    [siteId, source, url, from, to]
  )
  const r = rows[0]
  return { from, to, daysWithData: r.days, clicks: r.clicks, impressions: r.impressions, position: r.position == null ? null : Math.round(Number(r.position) * 100) / 100 }
}

/**
 * 6D — GA4 sessions that STARTED on this page (landing page), final days only, all channels added
 * (sessions, engaged sessions, key events and purchases are additive across days and channels).
 * AI Assistant landings are shown apart. Days GA4 had no data are counted, never treated as zero.
 */
async function analyticsWindow(siteId: string, path: string, from: string, to: string) {
  const { rows } = await seoDb().query(
    `SELECT COALESCE(SUM((metrics->>'sessions')::numeric), 0) AS sessions, COALESCE(SUM((metrics->>'engagedSessions')::numeric), 0) AS engaged,
            COALESCE(SUM((metrics->>'keyEvents')::numeric), 0) AS key_events, COALESCE(SUM((metrics->>'ecommercePurchases')::numeric), 0) AS purchases,
            COALESCE(SUM((metrics->>'sessions')::numeric) FILTER (WHERE dims->>'sessionDefaultChannelGroup' = 'AI Assistant'), 0) AS ai
       FROM seo.analytics_rows WHERE site_id = $1 AND report = 'landing' AND data_state = 'final' AND data_date BETWEEN $3::date AND $4::date
        AND (COALESCE(NULLIF(regexp_replace(dims->>'landingPage', '/+$', ''), ''), '/')) = $2`,
    [siteId, path, from, to]
  )
  const { rows: d } = await seoDb().query(`SELECT COUNT(DISTINCT data_date)::int AS n FROM seo.analytics_rows WHERE site_id = $1 AND report = 'site' AND data_state = 'final' AND data_date BETWEEN $2::date AND $3::date`, [
    siteId,
    from,
    to,
  ])
  const r = rows[0]
  return { from, to, daysWithData: d[0].n as number, sessions: Number(r.sessions), engagedSessions: Number(r.engaged), keyEvents: Number(r.key_events), purchases: Number(r.purchases), aiAssistantSessions: Number(r.ai) }
}

/** The comparison for one window, worked out now. `asOf` bounds every source (nothing after it is used). */
export async function evaluate(siteId: string, interventionId: string, n: number, asOf = new Date()) {
  if (!(WINDOWS as readonly number[]).includes(n)) throw new GeoError("Windows are 7, 14 and 28 days.")
  const { rows } = await seoDb().query(`SELECT * FROM geo.interventions WHERE id = $1 AND site_id = $2`, [interventionId, siteId])
  const iv = rows[0]
  if (!iv) throw new GeoError("That improvement was not found.")
  if (!iv.implemented_at) return { window: n, live: false as const }
  const changeAt = new Date(iv.implemented_at)
  const changeDay = day(changeAt)
  const urls: string[] = iv.affected_urls?.length ? iv.affected_urls : iv.targets
  const { rows: bl } = await seoDb().query(
    `SELECT id, revision, retrospective, as_of, sha256, body FROM geo.intervention_snapshots WHERE intervention_id = $1 AND milestone = 'baseline' ORDER BY revision DESC LIMIT 1`,
    [interventionId]
  )
  const baseline = bl[0] ?? null

  /* Search engines, per page, equal final-day windows either side of the go-live day. */
  const search: Record<string, unknown> = {}
  for (const source of ["google", "bing"] as const) {
    const through = await finalThrough(siteId, source)
    const postTo = addDays(changeDay, n)
    const complete = Boolean(through && through >= postTo)
    const pages = []
    for (const url of urls) {
      const before = await pageWindow(siteId, source, url, addDays(changeDay, -n), addDays(changeDay, -1))
      const after = await pageWindow(siteId, source, url, addDays(changeDay, 1), through && through < postTo ? through : postTo)
      const enough = complete && before.impressions + after.impressions >= 10
      pages.push({
        url,
        before,
        after,
        label: (!enough ? "insufficient" : combine([dir(before.impressions, after.impressions), dir(before.clicks, after.clicks)])) as Label,
        why: !through ? "No final data imported." : !complete ? `Final data only reaches ${through}; the window ends ${postTo}.` : !enough ? "Fewer than 10 impressions across both windows — too few to read." : null,
      })
    }
    search[source] = { finalThrough: through, complete, pages }
  }

  /* GA4 landing-page signals (6D): the same equal windows either side of the go-live day. */
  const { rows: g } = await seoDb().query(`SELECT MAX(data_date)::text AS d FROM seo.analytics_rows WHERE site_id = $1 AND report = 'site' AND data_state = 'final'`, [siteId])
  const gaThrough = (g[0]?.d as string) ?? null
  const gaPages = []
  for (const url of urls) {
    const path = new URL(url).pathname.replace(/\/+$/, "") || "/"
    const postTo = addDays(changeDay, n)
    const before = await analyticsWindow(siteId, path, addDays(changeDay, -n), addDays(changeDay, -1))
    const after = await analyticsWindow(siteId, path, addDays(changeDay, 1), gaThrough && gaThrough < postTo ? gaThrough : postTo)
    const why = !gaThrough
      ? "No final GA4 data imported."
      : before.daysWithData < n
        ? `No comparable baseline: GA4 has ${before.daysWithData} of the ${n} days before the change.`
        : after.daysWithData < n
          ? `GA4 final data covers ${after.daysWithData} of the ${n} days after the change so far.`
          : before.sessions + after.sessions < 10
            ? "Fewer than 10 landing sessions across both windows — too few to read."
            : null
    gaPages.push({ url, path, before, after, label: (why ? "insufficient" : combine([dir(before.sessions, after.sessions), dir(before.engagedSessions, after.engagedSessions)])) as Label, why })
  }
  const analytics = {
    finalThrough: gaThrough,
    pages: gaPages,
    definition: "GA4 sessions that began on the page (landing page), final days only, property time zone. Key events and purchases are those sessions' counts, not attributed sales.",
  }

  /* AI answers: the Nth eligible weekly observation after the change, per engine, against the baseline. */
  const { rows: runs } = await seoDb().query(
    `SELECT id, config->>'provider' AS provider, created_at FROM geo.runs
      WHERE site_id = $1 AND retry_of IS NULL AND purpose IN ('baseline', 'weekly') AND trigger <> 'capture' AND status IN ('completed', 'partial') AND created_at > $2 AND created_at <= $3
      ORDER BY created_at`,
    [siteId, changeAt, asOf]
  )
  const want = OBSERVATION_FOR[n]
  const baseObs = ((baseline?.body?.geo?.observations ?? []) as any[]).filter((o) => o.cohort === "api")
  const providers = [...new Set([...baseObs.map((o) => o.provider), ...runs.map((r) => r.provider)])].sort()
  const geo = []
  for (const provider of providers) {
    const mine = runs.filter((r) => r.provider === provider)
    const before = baseObs.find((o) => o.provider === provider) ?? null
    if (mine.length < want) {
      geo.push({ provider, before: before ? summary(before) : null, after: null, label: "insufficient" as Label, why: `Needs the ${ordinal(want)} weekly observation after the change; ${mine.length} so far.` })
      continue
    }
    const run = mine[want - 1]
    const after = (await buildEvidence(siteId, { targets: iv.targets, promptKeys: iv.prompt_keys, runIds: [run.id] }, asOf, asOf)).geo.observations.find(
      (o: any) => o.cohort === "api" && o.runId === run.id
    )
    if (!before || !after) {
      geo.push({ provider, before: before ? summary(before) : null, after: after ? summary(after) : null, label: "insufficient" as Label, why: before ? "That observation did not answer these questions." : "No baseline observation for this engine." })
      continue
    }
    const cohortBreak = before.model !== after.model || before.searchPolicy !== after.searchPolicy ? `Model or search policy changed (${before.model} → ${after.model})` : null
    const b = summary(before)
    const a = summary(after)
    const dirs = [rateDir(b.citesTarget, a.citesTarget), rateDir(b.brandNamed, a.brandNamed), rateDir(b.citesOwnSite, a.citesOwnSite)].filter((x): x is -1 | 0 | 1 => x !== null)
    geo.push({ provider, before: b, after: a, afterRunId: run.id, label: cohortBreak ? ("insufficient" as Label) : combine(dirs), why: cohortBreak })
  }
  const { rows: apps } = await seoDb().query(
    `SELECT COUNT(*)::int AS n FROM geo.runs WHERE site_id = $1 AND trigger = 'capture' AND retry_of IS NULL AND created_at > $2 AND created_at <= $3`,
    [siteId, changeAt, asOf]
  )

  /* Google index and verified crawler visits, per page. */
  const pages = []
  for (const url of urls) {
    const bPage = ((baseline?.body?.pages ?? []) as any[]).find((p) => p.url === url) ?? null
    const { rows: ins } = await seoDb().query(
      `SELECT inspected_at, verdict, coverage_state, last_crawl_at FROM seo.index_inspections WHERE site_id = $1 AND ${KEY("url")} = $2 AND inspected_at > $3 AND inspected_at <= $4 ORDER BY inspected_at DESC LIMIT 1`,
      [siteId, url, changeAt, asOf]
    )
    const path = new URL(url).pathname.replace(/\/+$/, "") || "/"
    const visits = async (from: string, to: string) =>
      (
        await seoDb().query(
          `SELECT COALESCE(SUM(visits), 0)::int AS n FROM seo.crawler_daily WHERE site_id = $1 AND verification = 'verified'
            AND (CASE WHEN path = '/' THEN '/' ELSE regexp_replace(path, '/+$', '') END) = $2 AND day BETWEEN $3::date AND $4::date`,
          [siteId, path, from, to]
        )
      ).rows[0].n as number
    const vb = await visits(addDays(changeDay, -n), addDays(changeDay, -1))
    const va = await visits(addDays(changeDay, 1), addDays(changeDay, n))
    pages.push({
      url,
      index: { before: bPage?.googleIndex ?? null, after: ins[0] ? { inspectedAt: new Date(ins[0].inspected_at).toISOString(), verdict: ins[0].verdict, coverage: ins[0].coverage_state, lastCrawl: ins[0].last_crawl_at ? new Date(ins[0].last_crawl_at).toISOString() : null } : null },
      crawlerVisits: { before: vb, after: va, label: (vb + va === 0 ? "insufficient" : combine([dir(vb, va)])) as Label, note: "Verified crawler visits; a visit is not a citation." },
    })
  }

  /* Overlapping changes on the same pages, open in this window. */
  const { rows: overlap } = await seoDb().query(
    `SELECT number, title, implemented_at FROM geo.interventions WHERE site_id = $1 AND id <> $2 AND targets && $3::text[]
       AND (implemented_at IS NULL OR implemented_at < $4::date + 1 + $5::int) AND status <> 'closed'`,
    [siteId, interventionId, urls, changeDay, n]
  )
  const { rows: sched } = await seoDb().query(`SELECT enabled FROM geo.schedules WHERE site_id = $1 AND superseded_at IS NULL ORDER BY version DESC LIMIT 1`, [siteId]).catch(() => ({ rows: [] as any[] }))

  return {
    window: n,
    live: true as const,
    version: IMPACT_VERSION,
    changeAt: changeAt.toISOString(),
    asOf: asOf.toISOString(),
    due: addDays(changeDay, n + 1),
    baseline: baseline ? { id: baseline.id, revision: baseline.revision, retrospective: baseline.retrospective, asOf: new Date(baseline.as_of).toISOString(), sha256: baseline.sha256 } : null,
    search,
    analytics,
    geo,
    consumerAppCapturesSinceChange: apps[0].n,
    pages,
    overlaps: overlap.map((o) => ({ number: o.number, title: o.title, implementedAt: o.implemented_at ? new Date(o.implemented_at).toISOString() : null })),
    blockers: [
      ...(sched[0]?.enabled ? [] : ["The weekly benchmark schedule is off, so no AI answers are observed after the change."]),
      ...(iv.verified_at ? [] : ["Not verified yet: the change has not been confirmed on the live page."]),
    ],
    note: "Observed signals, not proof of cause. Counts are small; read them with the overlaps and blockers.",
  }
}

function summary(o: any) {
  const den = o.counts.answers
  return {
    runId: o.runId,
    model: o.model,
    window: o.window,
    citesTarget: { num: o.counts.citesTarget, den },
    ownDomainOnly: { num: o.counts.ownDomainOnly, den },
    citesOwnSite: { num: o.counts.citesOwnSite, den },
    brandNamed: { num: o.counts.brandNamed, den },
    claims: o.claims ?? null,
  }
}

const ordinal = (k: number) => (k === 1 ? "1st" : k === 2 ? "2nd" : k === 3 ? "3rd" : `${k}th`)

/** All three windows, worked out now (not frozen), with which ones are already frozen. */
export async function impactView(siteId: string, interventionId: string, now = new Date()) {
  const windows = []
  for (const n of WINDOWS) windows.push(await evaluate(siteId, interventionId, n, now))
  const { rows } = await seoDb().query(
    `SELECT milestone, revision, as_of, sha256, reason, created_at, body FROM geo.intervention_snapshots WHERE intervention_id = $1 AND milestone IN ('day7', 'day14', 'day28') ORDER BY milestone, revision`,
    [interventionId]
  )
  return { windows, frozen: rows.map((r) => ({ milestone: r.milestone, revision: r.revision, asOf: new Date(r.as_of).toISOString(), sha256: r.sha256, reason: r.reason, createdAt: new Date(r.created_at).toISOString(), body: r.body })) }
}

/** Freeze one window. A second freeze of the same window is a revision and needs a reason. */
export async function freezeEvaluation(siteId: string, interventionId: string, n: number, reason: string | null, by: string, now = new Date()) {
  const body = await evaluate(siteId, interventionId, n, now)
  if (!body.live) throw new GeoError("The change is not live yet.")
  const milestone = `day${n}`
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('geo-ivsnap:' || $1::text))`, [interventionId])
    const { rows: last } = await client.query(`SELECT COALESCE(MAX(revision), 0) AS r FROM geo.intervention_snapshots WHERE intervention_id = $1 AND milestone = $2`, [interventionId, milestone])
    if (Number(last[0].r) > 0 && !reason) {
      await client.query("ROLLBACK")
      return { frozen: false as const, revision: Number(last[0].r) }
    }
    const revision = Number(last[0].r) + 1
    await client.query(
      `INSERT INTO geo.intervention_snapshots (intervention_id, site_id, milestone, revision, retrospective, as_of, versions, body, sha256, reason, created_by) VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $9, $10)`,
      [interventionId, siteId, milestone, revision, now, JSON.stringify({ impact: IMPACT_VERSION }), JSON.stringify(body), sha(body), reason, by]
    )
    await client.query(`INSERT INTO geo.intervention_events (intervention_id, site_id, kind, after, note, actor) VALUES ($1, $2, 'evaluation', $3, $4, $5)`, [
      interventionId,
      siteId,
      JSON.stringify({ milestone, revision, labels: labelsOf(body) }),
      reason,
      by,
    ])
    await client.query("COMMIT")
    return { frozen: true as const, revision }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

export function labelsOf(body: any) {
  return {
    search: Object.fromEntries((["google", "bing"] as const).map((s) => [s, (body.search?.[s]?.pages ?? []).map((p: any) => p.label)])),
    ...(body.analytics ? { ga4: (body.analytics.pages ?? []).map((p: any) => p.label) } : {}),
    geo: Object.fromEntries((body.geo ?? []).map((g: any) => [g.provider, g.label])),
    crawlers: (body.pages ?? []).map((p: any) => p.crawlerVisits.label),
  }
}

/**
 * Hourly, from the GEO job: freeze each window that is due. Due = its final search data is in, or a
 * week after the window ended regardless (then frozen with what is missing named). Idempotent: an
 * already-frozen window is left alone. Reads only stored data.
 */
export async function freezeDueEvaluations(now = new Date()) {
  const { rows } = await seoDb().query(
    `SELECT i.id, i.site_id, i.implemented_at FROM geo.interventions i
      WHERE i.implemented_at IS NOT NULL AND i.status IN ('implemented', 'verified', 'closed') AND i.implemented_at > NOW() - INTERVAL '60 days'`
  )
  const out: Array<{ id: string; milestone: string }> = []
  for (const r of rows) {
    const changeDay = day(new Date(r.implemented_at))
    for (const n of WINDOWS) {
      const end = addDays(changeDay, n)
      if (day(now) <= end) continue
      const { rows: have } = await seoDb().query(`SELECT 1 FROM geo.intervention_snapshots WHERE intervention_id = $1 AND milestone = $2 LIMIT 1`, [r.id, `day${n}`])
      if (have[0]) continue
      const through = await finalThrough(r.site_id, "google")
      if ((!through || through < end) && day(now) <= addDays(end, 7)) continue
      const f = await freezeEvaluation(r.site_id, r.id, n, null, "system", now)
      if (f.frozen) out.push({ id: r.id, milestone: `day${n}` })
    }
  }
  return out
}

/** For the weekly report: changes gone live recently, follow-ups due, and the latest frozen outcomes. */
export async function improvementsDigest(siteId: string, now = new Date()) {
  const { rows } = await seoDb()
    .query(
      `SELECT i.id, i.number, i.title, i.status, i.implemented_at, i.verified_at,
              (SELECT json_build_object('milestone', s.milestone, 'body', s.body) FROM geo.intervention_snapshots s WHERE s.intervention_id = i.id AND s.milestone IN ('day7','day14','day28') ORDER BY s.created_at DESC LIMIT 1) AS latest
         FROM geo.interventions i WHERE i.site_id = $1 AND i.status <> 'closed' ORDER BY i.number`,
      [siteId]
    )
    .catch(() => ({ rows: [] as any[] }))
  const recent = rows.filter((r) => r.implemented_at && now.getTime() - new Date(r.implemented_at).getTime() <= 28 * 86400000)
  const followUps = rows
    .filter((r) => r.implemented_at)
    .flatMap((r) => {
      const items: string[] = []
      if (!r.verified_at) items.push("verify the change on the live page")
      const changeDay = day(new Date(r.implemented_at))
      for (const n of WINDOWS) if (day(now) > addDays(changeDay, n) && !(r.latest && Number(String(r.latest.milestone).slice(3)) >= n)) items.push(`${n}-day comparison due`)
      return items.length ? [{ number: r.number as number, title: r.title as string, items }] : []
    })
  return {
    open: rows.length,
    recentlyLive: recent.map((r) => ({ number: r.number as number, title: r.title as string, implementedAt: new Date(r.implemented_at).toISOString(), verified: Boolean(r.verified_at) })),
    followUps,
    outcomes: rows.filter((r) => r.latest).map((r) => ({ number: r.number as number, title: r.title as string, milestone: r.latest.milestone as string, labels: labelsOf(r.latest.body) })),
  }
}
