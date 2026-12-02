import { createHash } from "crypto"

import { seoDb } from "../seo/db"
import { runCosts } from "./admin"
import { EXTRACTOR_VERSION } from "./intel/entities"
import { GENERATOR_VERSION } from "./intel/opportunities"
import { computeMetrics, isMismatch, isUsable, METRICS_VERSION, rate, type Metrics, type Rate } from "./metrics"
import { resolvedSlots, type SlotRow } from "./observations"
import { localDateKey } from "./schedule/window"
import { GeoError, type RunConfig } from "./types"

/**
 * Sprint 3B — trends over the official observations only: the designated baselines and the weekly
 * runs (runs.purpose). Smoke tests, explorations, retries and consumer-app captures are never in a
 * trend (captures are compared on their own in Compare).
 *
 *   slots       an observation is its run's planned questions. A retry answers the same logical slot
 *               (requests.retry_of): the latest valid answer counts, once. A slot with no valid
 *               answer is a coverage gap — never "not mentioned".
 *   metrics     metrics.ts (metrics-v2) on the resolved slots: coverage, search observed, brand
 *               mention, own citation — branded and non-branded apart, numerator / denominator, N/A
 *               when there is nothing to divide by. No combined score.
 *   intel       from the latest rule-based analysis of each run: recommendation rate, competitive
 *               share against APPROVED competitors only (N/A while none is approved), and claims
 *               needing review — each with the extractor, roster and fact-snapshot versions it used.
 *   cohorts     an engine's observations are only comparable while the model, question versions,
 *               locale, repeats, search policy and instruction stay the same; a change is shown as a
 *               cohort break, never smoothed over. 25 questions a week is a small sample: raw counts
 *               are shown and no change is called significant.
 *   snapshots   a trend report can be frozen with every version it used; recalculating makes a new,
 *               labelled revision and never overwrites an earlier one.
 */

export const TRENDS_VERSION = "trends-v1"

/** Keys sorted at every level, so a hash survives Postgres's JSONB key reordering. */
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}` : JSON.stringify(v ?? null)
const sha = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex")

export interface CohortKey {
  provider: string
  model: string
  mode: string
  searchPolicy: string
  country: string | null
  language: string | null
  repeats: number
  questions: number
  promptSet: string
  instruction: string
}

export interface IntelFigures {
  analysed: number
  extractor: string | null
  rosterVersion: number | null
  factSnapshotVersion: number | null
  factBasis: string | null
  recommendation: { branded: Rate; nonBranded: Rate }
  /** Own non-branded mentions against approved competitors' mentions; null while none is approved. */
  share: { own: number; competitors: number; pct: number | null; approved: number }
  claims: { conflict: number; needsReview: number }
}

export interface Observation {
  runId: string
  retryRunIds: string[]
  purpose: string
  window: string
  at: string
  status: string
  cohort: CohortKey
  cohortBreak: string[]
  metrics: Metrics
  /** Slots answered by a retry rather than the original request. */
  fromRetry: number
  intel: IntelFigures | null
  cost: { reserved: number; held: number; costV1: number | null; costV2: number | null; reconciled: boolean; reason: string | null }
  capabilities: { searchForcing: boolean | null; searchCountReported: boolean | null; searchCeilingEnforced: boolean | null }
}

function cohortOf(run: { config: RunConfig & { searchNotForceable?: boolean }; prompts: Array<{ key: string; version: number; repeats?: number }> }): CohortKey {
  const c = run.config
  const prompts = [...run.prompts].sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }))
  return {
    provider: c.provider,
    model: c.model,
    mode: c.mode,
    searchPolicy: c.searchNotForceable ? "observed only (cannot be forced)" : c.searchMode === "required" ? "required" : "auto",
    country: c.country ?? null,
    language: c.language ?? null,
    repeats: Math.max(1, ...prompts.map((p) => p.repeats ?? 1)),
    questions: prompts.length,
    promptSet: sha(prompts.map((p) => `${p.key}:v${p.version}`)).slice(0, 12),
    instruction: sha(c.instruction ?? null).slice(0, 12),
  }
}

const LABELS: Record<keyof CohortKey, string> = {
  provider: "engine",
  model: "model",
  mode: "mode",
  searchPolicy: "search policy",
  country: "country",
  language: "language",
  repeats: "repeats",
  questions: "number of questions",
  promptSet: "question wording/versions",
  instruction: "instruction",
}

/** What changed between two observations' cohorts, in words; empty when comparable. */
export function cohortBreak(prev: CohortKey | null, cur: CohortKey): string[] {
  if (!prev) return []
  return (Object.keys(LABELS) as Array<keyof CohortKey>).filter((k) => prev[k] !== cur[k]).map((k) => `${LABELS[k]}: ${prev[k]} → ${cur[k]}`)
}

export { resolvedSlots } from "./observations"

async function intelFor(siteId: string, runIds: string[], slots: SlotRow[]): Promise<IntelFigures | null> {
  const { rows: analyses } = await seoDb().query(
    `SELECT DISTINCT ON (a.run_id) a.id, a.run_id, a.extractor_version, a.fact_basis, a.roster_id, ro.version AS roster_version, ro.entries, fs.version AS snapshot_version
       FROM geo.analyses a JOIN geo.rosters ro ON ro.id = a.roster_id LEFT JOIN geo.fact_snapshots fs ON fs.id = a.fact_snapshot_id
      WHERE a.site_id = $1 AND a.run_id = ANY($2) AND a.extractor_version LIKE 'rules-%'
      ORDER BY a.run_id, a.created_at DESC, a.id DESC`,
    [siteId, runIds]
  ).catch((e) => {
    if (e?.code === "42P01") return { rows: [] as any[] }
    throw e
  })
  if (!analyses.length) return null
  const byRun = new Map(analyses.map((a) => [a.run_id, a]))
  const comparable = slots.filter((r) => isUsable(r) && !isMismatch(r))
  const analysed = comparable.filter((r) => byRun.has(r.runId))
  const ids = analysed.map((r) => r.id)
  const { rows: ms } = await seoDb().query(
    `SELECT m.request_id, m.entity_type, m.competitor_id, m.kind FROM geo.mentions m WHERE m.site_id = $1 AND m.analysis_id = ANY($2) AND m.request_id = ANY($3)`,
    [siteId, analyses.map((a) => a.id), ids]
  )
  const { rows: cl } = await seoDb().query(
    `SELECT c.verdict, COUNT(*)::int AS n FROM geo.claims c WHERE c.site_id = $1 AND c.analysis_id = ANY($2) AND c.request_id = ANY($3) AND c.verdict IN ('conflict', 'needs_review') GROUP BY c.verdict`,
    [siteId, analyses.map((a) => a.id), ids]
  )
  const recommended = new Set(ms.filter((m) => m.entity_type === "own" && m.kind === "recommended").map((m) => m.request_id))
  const rec = (rows: SlotRow[]) => rate(rows.filter((r) => recommended.has(r.id)).length, rows.length)
  const main = byRun.get(slots[0]?.runId) ?? analyses[0]
  const approved = new Set(((main.entries ?? []) as Array<{ id: string; status: string }>).filter((e) => e.status === "active").map((e) => e.id))
  const nb = analysed.filter((r) => !r.branded)
  const own = nb.filter((r) => r.brandEntity === "brand").length
  const comp = new Set(ms.filter((m) => m.competitor_id && approved.has(m.competitor_id) && m.kind !== "cited_only" && nb.some((r) => r.id === m.request_id)).map((m) => `${m.request_id}|${m.competitor_id}`)).size
  return {
    analysed: analysed.length,
    extractor: main.extractor_version,
    rosterVersion: main.roster_version,
    factSnapshotVersion: main.snapshot_version ?? null,
    factBasis: main.fact_basis,
    recommendation: { branded: rec(analysed.filter((r) => r.branded)), nonBranded: rec(nb) },
    share: { own, competitors: comp, pct: approved.size && own + comp > 0 ? Math.round((own / (own + comp)) * 1000) / 10 : null, approved: approved.size },
    claims: { conflict: cl.find((c) => c.verdict === "conflict")?.n ?? 0, needsReview: cl.find((c) => c.verdict === "needs_review")?.n ?? 0 },
  }
}

/** The official observations of a site, per engine, oldest first, each with what changed since the previous one. */
export async function trendsView(siteId: string, asOf = new Date()) {
  const { rows: runs } = await seoDb().query(
    `SELECT id, purpose, observation_window, status, config, prompts, planned, created_at FROM geo.runs
      WHERE site_id = $1 AND purpose IN ('baseline', 'weekly') AND trigger <> 'capture' ORDER BY created_at`,
    [siteId]
  )
  const engines = new Map<string, Observation[]>()
  for (const run of runs) {
    const cohort = cohortOf(run)
    const { rows: slots, retryRunIds, fromRetry } = await resolvedSlots(siteId, run.id)
    const metrics = computeMetrics(slots, run.planned, asOf)
    const costs = await runCosts(siteId, run.id)
    let held = costs.held
    let v1 = costs.recordedV1
    let v2 = costs.provisionalV2
    for (const r of retryRunIds) {
      const c = await runCosts(siteId, r)
      held += c.held
      v1 = (v1 ?? 0) + (c.recordedV1 ?? 0)
      v2 = (v2 ?? 0) + (c.provisionalV2 ?? 0)
    }
    const list = engines.get(cohort.provider) ?? []
    const prev = list.length ? list[list.length - 1].cohort : null
    const caps = (run.config as RunConfig).capabilities
    list.push({
      runId: run.id,
      retryRunIds,
      purpose: run.purpose,
      window: run.observation_window ?? localDateKey(new Date(run.created_at), "Asia/Kolkata"),
      at: new Date(run.created_at).toISOString(),
      status: run.status,
      cohort,
      cohortBreak: cohortBreak(prev, cohort),
      metrics,
      fromRetry,
      intel: await intelFor(siteId, [run.id, ...retryRunIds], slots),
      cost: { reserved: Number(costs.reserved), held: Math.round(held * 1e6) / 1e6, costV1: v1, costV2: v2, reconciled: costs.reconciliation.status === "reconciled", reason: costs.reconciliation.reason },
      capabilities: { searchForcing: caps?.searchForcing ?? null, searchCountReported: caps?.searchCountReported ?? null, searchCeilingEnforced: caps?.searchCeilingEnforced ?? null },
    })
    engines.set(cohort.provider, list)
  }
  const { rows: captures } = await seoDb().query(`SELECT COUNT(*)::int AS n FROM geo.runs WHERE site_id = $1 AND purpose = 'capture'`, [siteId])
  const { rows: excluded } = await seoDb().query(
    `SELECT COALESCE(purpose, 'unlabelled') AS purpose, COUNT(*)::int AS n FROM geo.runs WHERE site_id = $1 AND (purpose IS NULL OR purpose NOT IN ('baseline', 'weekly', 'capture')) GROUP BY 1 ORDER BY 1`,
    [siteId]
  )
  return {
    version: TRENDS_VERSION,
    asOf: asOf.toISOString(),
    metricsVersion: METRICS_VERSION,
    engines: [...engines.entries()].map(([provider, observations]) => ({
      provider,
      observations,
      /** The newest observation with at least one usable answer — what an overview should show. */
      latestValid: [...observations].reverse().find((o) => (o.status === "completed" || o.status === "partial") && o.metrics.usable > 0)?.runId ?? null,
    })),
    excluded: { captures: captures[0].n, other: excluded },
  }
}

/* ── Frozen reports ────────────────────────────────────────────────────────────────────────── */

async function versionsNow(siteId: string) {
  const one = async (sql: string) => (await seoDb().query(sql, [siteId]).catch(() => ({ rows: [] as any[] }))).rows[0]?.v ?? null
  return {
    trends: TRENDS_VERSION,
    metrics: METRICS_VERSION,
    extractor: EXTRACTOR_VERSION,
    generator: GENERATOR_VERSION,
    roster: await one(`SELECT MAX(version) AS v FROM geo.rosters WHERE site_id = $1`),
    factSnapshot: await one(`SELECT MAX(version) AS v FROM geo.fact_snapshots WHERE site_id = $1`),
  }
}

/**
 * Freeze the trend report as it stands. The first is revision 1; any later one is a recalculation and
 * must say why. Earlier revisions are never changed (geo.report_snapshots cannot be updated).
 */
export async function snapshotTrends(siteId: string, reason: unknown, by: string, asOf = new Date()) {
  const why = String(reason ?? "").trim().slice(0, 500)
  const body = await trendsView(siteId, asOf)
  const versions = await versionsNow(siteId)
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('geo-report:' || $1::text))`, [siteId])
    const { rows: last } = await client.query(`SELECT revision, sha256 FROM geo.report_snapshots WHERE site_id = $1 AND kind = 'trends' ORDER BY revision DESC LIMIT 1`, [siteId])
    if (last[0] && !why) throw new GeoError("Say why this report is being recalculated; the earlier revision is kept.")
    const { rows } = await client.query(
      `INSERT INTO geo.report_snapshots (site_id, kind, revision, as_of, versions, body, sha256, reason, created_by) VALUES ($1, 'trends', $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, revision, sha256, as_of`,
      [siteId, (last[0]?.revision ?? 0) + 1, asOf, JSON.stringify(versions), JSON.stringify(body), sha(body), why || null, by]
    )
    await client.query(
      `INSERT INTO geo.review_log (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, 'report', $2, 'snapshot', NULL, $3, $4, $5)`,
      [siteId, rows[0].id, JSON.stringify({ revision: rows[0].revision, versions }), why || null, by]
    )
    await client.query("COMMIT")
    return { id: rows[0].id, revision: rows[0].revision, sha256: rows[0].sha256, asOf: new Date(rows[0].as_of).toISOString(), versions }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

export async function listTrendSnapshots(siteId: string) {
  const { rows } = await seoDb().query(
    `SELECT id, revision, as_of, versions, sha256, reason, created_by, created_at FROM geo.report_snapshots WHERE site_id = $1 AND kind = 'trends' ORDER BY revision DESC`,
    [siteId]
  )
  return rows.map((r) => ({ id: r.id, revision: r.revision, asOf: new Date(r.as_of).toISOString(), versions: r.versions, sha256: r.sha256, reason: r.reason, createdBy: r.created_by, createdAt: new Date(r.created_at).toISOString() }))
}

export async function getTrendSnapshot(siteId: string, id: string) {
  const { rows } = await seoDb().query(`SELECT * FROM geo.report_snapshots WHERE id = $1 AND site_id = $2`, [id, siteId])
  if (!rows[0]) throw new GeoError("That report was not found.")
  const r = rows[0]
  return { id: r.id, revision: r.revision, asOf: new Date(r.as_of).toISOString(), versions: r.versions, sha256: r.sha256, reason: r.reason, body: r.body, intact: sha(r.body) === r.sha256 }
}
