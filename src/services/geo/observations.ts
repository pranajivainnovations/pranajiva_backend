import { seoDb } from "../seo/db"
import { EFFECTIVE_ENTITY_SQL } from "./admin"
import { EFFECTIVE_MARKET_SQL } from "./capture"
import { isUsable, type MetricRow } from "./metrics"
import { GeoError, type RunConfig } from "./types"

/**
 * One logical observation, the same everywhere (Trends, Competitors, Sources, Fact review,
 * Opportunities, the accuracy check): a run plus every retry run descended from it, resolved to one
 * answer per planned slot. A retry answers the same slot as the request it retries
 * (requests.retry_of), so a question answered on retry counts once, as the retry's answer, and is
 * never counted twice or missed.
 *
 *   rows        one row per slot for the metrics: the latest usable attempt, else the latest attempt
 *               (so a gap is reported with its real state — never as "not mentioned").
 *   answerIds   the answer per slot that the analysis reads: the latest usable attempt, else the
 *               latest attempt that has answer text at all (a refusal is still read for what it says).
 *   runIds      the run and its retry runs — the runs whose analyses hold those answers' rows.
 */

export interface SlotRow extends MetricRow {
  id: string
  runId: string
  retryOf: string | null
  finishedAt: string | null
}

export interface Resolved {
  rows: SlotRow[]
  answerIds: string[]
  runIds: string[]
  retryRunIds: string[]
  /** Slots whose counted answer came from a retry rather than the original request. */
  fromRetry: number
}

/** A run and every retry run descended from it (the run first). */
export async function family(siteId: string, runId: string): Promise<string[]> {
  const { rows } = await seoDb().query(
    `WITH RECURSIVE f AS (SELECT id, created_at FROM geo.runs WHERE id = $1 AND site_id = $2
                         UNION SELECT u.id, u.created_at FROM geo.runs u JOIN f ON u.retry_of = f.id WHERE u.site_id = $2)
     SELECT id FROM f ORDER BY created_at, id`,
    [runId, siteId]
  )
  const ids = rows.map((r) => r.id as string)
  return [runId, ...ids.filter((id) => id !== runId)]
}

export async function resolvedSlots(siteId: string, runId: string): Promise<Resolved> {
  const runs = await family(siteId, runId)
  const { rows: base } = await seoDb().query(`SELECT config FROM geo.runs WHERE id = $1 AND site_id = $2`, [runId, siteId])
  if (!base[0]) throw new GeoError("That run was not found.")
  const required = (base[0].config as RunConfig).searchMode === "required"
  const { rows } = await seoDb().query(
    `SELECT r.id, r.run_id, r.retry_of, r.finished_at, r.state, r.provider, r.model, r.mode, v.branded, p.category, COALESCE(LENGTH(r.answer), 0) > 0 AS has_answer,
            r.brand_mentioned, r.citations_supported, r.search_observed, ${EFFECTIVE_ENTITY_SQL} AS brand_entity,
            CASE WHEN r.mode = 'app' THEN ${EFFECTIVE_MARKET_SQL} END AS market,
            EXISTS (SELECT 1 FROM geo.citations c WHERE c.request_id = r.id AND c.site_id = r.site_id AND c.kind = 'inline' AND c.owned) AS cites_own
       FROM geo.requests r
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
       JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE r.site_id = $1 AND r.run_id = ANY($2)`,
    [siteId, runs]
  )
  const all: SlotRow[] = rows.map((r) => ({
    id: r.id,
    runId: r.run_id,
    retryOf: r.retry_of,
    finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
    state: r.state,
    provider: r.provider,
    model: r.model,
    mode: r.mode,
    branded: r.branded,
    category: r.category,
    hasAnswer: r.has_answer,
    brandMentioned: r.brand_mentioned,
    brandEntity: r.brand_entity,
    searchObserved: r.search_observed,
    citationsSupported: r.citations_supported,
    citesOwn: r.cites_own,
    searchRequired: required,
    market: r.market,
  }))
  const byId = new Map(all.map((r) => [r.id, r]))
  const rootOf = (r: SlotRow): string => {
    let cur = r
    const seen = new Set<string>()
    while (cur.retryOf && byId.has(cur.retryOf) && !seen.has(cur.id)) {
      seen.add(cur.id)
      cur = byId.get(cur.retryOf)!
    }
    return cur.id
  }
  const groups = new Map<string, SlotRow[]>()
  for (const r of all) groups.set(rootOf(r), [...(groups.get(rootOf(r)) ?? []), r])
  const latest = (list: SlotRow[]) => [...list].sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? "") || (a.id < b.id ? 1 : -1))[0]
  const out: SlotRow[] = []
  const answerIds: string[] = []
  let fromRetry = 0
  for (const [root, list] of groups) {
    if (byId.get(root)!.runId !== runId) continue
    const usable = latest(list.filter(isUsable))
    const pick = usable ?? latest(list)
    if (pick.id !== root) fromRetry++
    out.push(pick)
    const read = usable ?? latest(list.filter((r) => r.hasAnswer && r.state !== "cancelled"))
    if (read) answerIds.push(read.id)
  }
  return { rows: out, answerIds, runIds: runs, retryRunIds: runs.filter((r) => r !== runId), fromRetry }
}
