import { seoDb } from "../seo/db"
import { classifyBrand, ENTITY_VERSION } from "./evidence"
import { computeMetrics, type Metrics, type MetricRow } from "./metrics"
import { validateGeoSettings } from "./settings"
import { GeoError, type RunConfig } from "./types"

/** The latest correction of an answer's brand verdict, else the automatic one. */
export const EFFECTIVE_ENTITY_SQL = `COALESCE((SELECT c.to_value FROM geo.corrections c WHERE c.request_id = r.id AND c.site_id = r.site_id
  AND c.field = 'brand_entity' ORDER BY c.at DESC LIMIT 1), r.brand_entity)`

/** Answers stored before the current extractor get its verdict (the answer itself is never touched). */
export async function backfillEntities(siteId: string, runId: string): Promise<number> {
  const { rows } = await seoDb().query(
    `SELECT r.id, r.answer, u.config FROM geo.requests r JOIN geo.runs u ON u.id = r.run_id AND u.site_id = r.site_id
      WHERE r.run_id = $1 AND r.site_id = $2 AND COALESCE(LENGTH(r.answer), 0) > 0 AND r.extractor_version IS DISTINCT FROM $3`,
    [runId, siteId, ENTITY_VERSION]
  )
  for (const r of rows) {
    const config = r.config as RunConfig
    const { rows: cites } = await seoDb().query(`SELECT kind, owned FROM geo.citations WHERE request_id = $1 AND site_id = $2`, [r.id, siteId])
    const v = classifyBrand(r.answer, config.brandAliases, config.brandDomains, cites)
    await seoDb().query(`UPDATE geo.requests SET brand_entity = $2, brand_signals = $3, extractor_version = $4 WHERE id = $1`, [
      r.id,
      v.entity,
      JSON.stringify(v.signals),
      ENTITY_VERSION,
    ])
  }
  return rows.length
}

/** A person's verdict on whether an answer names the brand. Kept forever; the latest one counts. */
export async function reviewBrand(siteId: string, requestId: string, value: unknown, reason: unknown, by: string): Promise<void> {
  if (value !== "brand" && value !== "other") throw new GeoError("Choose whether this is the brand or another meaning.")
  const { rows } = await seoDb().query(
    `SELECT r.id, ${EFFECTIVE_ENTITY_SQL} AS current FROM geo.requests r WHERE r.id = $1 AND r.site_id = $2 AND COALESCE(LENGTH(r.answer), 0) > 0`,
    [requestId, siteId]
  )
  if (!rows[0]) throw new GeoError("That answer was not found.")
  if (rows[0].current === value) throw new GeoError("That is already the verdict.")
  await seoDb().query(
    `INSERT INTO geo.corrections (request_id, site_id, field, from_value, to_value, reason, actor) VALUES ($1, $2, 'brand_entity', $3, $4, $5, $6)`,
    [requestId, siteId, rows[0].current, value, String(reason ?? "").trim().slice(0, 500) || null, by]
  )
}

/** Save a site's GEO settings into its existing SEO settings record (settings.geo). */
export async function saveGeoSettings(siteId: string, input: unknown): Promise<void> {
  const geo = validateGeoSettings(input)
  const { rowCount } = await seoDb().query(
    `UPDATE seo.sites SET settings = jsonb_set(settings, '{geo}', $2::jsonb, true), updated_at = NOW() WHERE id = $1`,
    [siteId, JSON.stringify(geo)]
  )
  if (!rowCount) throw new GeoError("That site was not found.")
}

/** The measurements of one run, counted from its stored answers (metrics.ts). */
export async function runMetrics(siteId: string, runId: string): Promise<Metrics> {
  const { rows: run } = await seoDb().query(`SELECT planned FROM geo.runs WHERE id = $1 AND site_id = $2`, [runId, siteId])
  if (!run[0]) throw new GeoError("That run was not found.")
  await backfillEntities(siteId, runId)
  const { rows } = await seoDb().query(
    `SELECT r.state, r.provider, r.model, r.mode, v.branded, COALESCE(LENGTH(r.answer), 0) > 0 AS has_answer,
            r.brand_mentioned, r.citations_supported, r.search_observed, ${EFFECTIVE_ENTITY_SQL} AS brand_entity,
            EXISTS (SELECT 1 FROM geo.citations c WHERE c.request_id = r.id AND c.site_id = r.site_id AND c.kind = 'inline' AND c.owned) AS cites_own
       FROM geo.requests r JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
      WHERE r.run_id = $1 AND r.site_id = $2`,
    [runId, siteId]
  )
  const metricRows: MetricRow[] = rows.map((r) => ({
    state: r.state,
    provider: r.provider,
    model: r.model,
    mode: r.mode,
    branded: r.branded,
    hasAnswer: r.has_answer,
    brandMentioned: r.brand_mentioned,
    brandEntity: r.brand_entity,
    searchObserved: r.search_observed,
    citationsSupported: r.citations_supported,
    citesOwn: r.cites_own,
  }))
  return computeMetrics(metricRows, run[0].planned)
}
