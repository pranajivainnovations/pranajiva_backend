/**
 * Sprint 3D — Google Search Console and Bing Webmaster search data, read-only (migration 1731000000000).
 *
 *   seo.search_metrics      one row per source, data date, dimension and key: clicks, impressions,
 *                           CTR, position exactly as the provider reports them. Provider definitions
 *                           are kept apart (source); site totals come from the provider's own total
 *                           (dimension 'total'), never from summing query rows (Google drops
 *                           anonymised queries). A re-import that changes a value updates the row,
 *                           bumps revision and keeps the previous values in seo.search_metric_changes.
 *   seo.search_syncs        every import: window, rows read/added/changed, data-through dates, error.
 *   seo.index_inspections   Google URL Inspection results, appended (a page's history), checked on
 *                           a quota-aware rotation — not every page every day.
 */
export const SEO_SEARCH_SQL = `
CREATE TABLE IF NOT EXISTS seo.search_syncs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  source VARCHAR(8) NOT NULL,
  trigger VARCHAR(8) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'running',
  from_date DATE,
  to_date DATE,
  rows_read INTEGER NOT NULL DEFAULT 0,
  rows_added INTEGER NOT NULL DEFAULT 0,
  rows_changed INTEGER NOT NULL DEFAULT 0,
  final_through DATE,
  fresh_through DATE,
  inspections INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  created_by VARCHAR(64),
  CONSTRAINT seo_search_syncs_source_ck CHECK (source IN ('google', 'bing')),
  CONSTRAINT seo_search_syncs_trigger_ck CHECK (trigger IN ('schedule', 'manual')),
  CONSTRAINT seo_search_syncs_status_ck CHECK (status IN ('running', 'done', 'partial', 'failed', 'skipped'))
);
CREATE INDEX IF NOT EXISTS seo_search_syncs_site_idx ON seo.search_syncs (site_id, source, started_at DESC);

CREATE TABLE IF NOT EXISTS seo.search_metrics (
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  source VARCHAR(8) NOT NULL,
  data_date DATE NOT NULL,
  dimension VARCHAR(10) NOT NULL,
  page TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL DEFAULT '',
  clicks INTEGER NOT NULL,
  impressions INTEGER NOT NULL,
  ctr NUMERIC(8, 6),
  position NUMERIC(8, 2),
  data_state VARCHAR(6) NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  retrieved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_id UUID REFERENCES seo.search_syncs(id),
  PRIMARY KEY (site_id, source, data_date, dimension, page, query),
  CONSTRAINT seo_search_metrics_source_ck CHECK (source IN ('google', 'bing')),
  CONSTRAINT seo_search_metrics_dim_ck CHECK (dimension IN ('total', 'page', 'query', 'page_query')),
  CONSTRAINT seo_search_metrics_state_ck CHECK (data_state IN ('final', 'fresh'))
);
CREATE INDEX IF NOT EXISTS seo_search_metrics_page_idx ON seo.search_metrics (site_id, source, dimension, page, data_date);

CREATE TABLE IF NOT EXISTS seo.search_metric_changes (
  id BIGSERIAL PRIMARY KEY,
  site_id UUID NOT NULL,
  source VARCHAR(8) NOT NULL,
  data_date DATE NOT NULL,
  dimension VARCHAR(10) NOT NULL,
  page TEXT NOT NULL,
  query TEXT NOT NULL,
  revision INTEGER NOT NULL,
  clicks INTEGER NOT NULL,
  impressions INTEGER NOT NULL,
  ctr NUMERIC(8, 6),
  position NUMERIC(8, 2),
  data_state VARCHAR(6) NOT NULL,
  replaced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_id UUID
);

CREATE TABLE IF NOT EXISTS seo.index_inspections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  url TEXT NOT NULL,
  inspected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verdict VARCHAR(16),
  coverage_state TEXT,
  indexing_state VARCHAR(40),
  robots_state VARCHAR(24),
  page_fetch_state VARCHAR(40),
  last_crawl_at TIMESTAMPTZ,
  google_canonical TEXT,
  user_canonical TEXT,
  error TEXT,
  sync_id UUID REFERENCES seo.search_syncs(id)
);
CREATE INDEX IF NOT EXISTS seo_index_inspections_url_idx ON seo.index_inspections (site_id, url, inspected_at DESC);
`
