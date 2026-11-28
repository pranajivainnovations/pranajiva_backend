import { seoDb } from "../seo/db"
import { computeMetrics, type Metrics, type MetricRow } from "./metrics"
import { validateGeoSettings } from "./settings"
import { GeoError } from "./types"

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
  const { rows } = await seoDb().query(
    `SELECT r.state, r.provider, r.model, r.mode, v.branded, COALESCE(LENGTH(r.answer), 0) > 0 AS has_answer,
            r.brand_mentioned, r.citations_supported,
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
    citationsSupported: r.citations_supported,
    citesOwn: r.cites_own,
  }))
  return computeMetrics(metricRows, run[0].planned)
}
