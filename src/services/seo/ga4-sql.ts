/**
 * Sprint 6A–6C storage. Additive only; nothing existing is rewritten.
 *
 *   seo.search_syncs            reused for GA4 import runs: source 'ga4', trigger 'csv' for a dated manual file.
 *   seo.analytics_rows          GA4 daily aggregates, one row per site / report / date / dimension values.
 *                               Only aggregates: no user IDs, client IDs, IPs, e-mail addresses, raw events
 *                               or query strings. A changed value bumps the revision; the old one is kept.
 *   seo.analytics_row_changes   the previous values of every revised row (late corrections never overwrite).
 *   seo.analytics_reports       what each report call returned: definition version, dates, rows, GA4's
 *                               row count, "(other)" data loss, thresholding, sampling, quota, currency/zone.
 *   seo.analytics_audits        the read-only property / stream / event-quality audit results (kept, dated).
 *   seo.order_exclusions        test orders a person excluded from operational totals, with who/why; a
 *                               restore is recorded on the same row, nothing is deleted. Never automatic.
 */
export const SEO_GA4_SQL = `
ALTER TABLE seo.search_syncs DROP CONSTRAINT IF EXISTS seo_search_syncs_source_ck;
ALTER TABLE seo.search_syncs ADD CONSTRAINT seo_search_syncs_source_ck CHECK (source IN ('google', 'bing', 'ga4'));
ALTER TABLE seo.search_syncs DROP CONSTRAINT IF EXISTS seo_search_syncs_trigger_ck;
ALTER TABLE seo.search_syncs ADD CONSTRAINT seo_search_syncs_trigger_ck CHECK (trigger IN ('schedule', 'manual', 'csv'));

CREATE TABLE IF NOT EXISTS seo.analytics_rows (
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  report VARCHAR(24) NOT NULL,
  report_version VARCHAR(16) NOT NULL,
  data_date DATE NOT NULL,
  dims_key TEXT NOT NULL,
  dims JSONB NOT NULL,
  metrics JSONB NOT NULL,
  data_state VARCHAR(12) NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  retrieved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_id UUID REFERENCES seo.search_syncs(id),
  PRIMARY KEY (site_id, report, data_date, dims_key),
  CONSTRAINT seo_analytics_rows_state_ck CHECK (data_state IN ('final', 'provisional'))
);
CREATE INDEX IF NOT EXISTS seo_analytics_rows_date_idx ON seo.analytics_rows (site_id, report, data_date);

CREATE TABLE IF NOT EXISTS seo.analytics_row_changes (
  id BIGSERIAL PRIMARY KEY,
  site_id UUID NOT NULL,
  report VARCHAR(24) NOT NULL,
  data_date DATE NOT NULL,
  dims_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  metrics JSONB NOT NULL,
  data_state VARCHAR(12) NOT NULL,
  replaced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_id UUID
);

CREATE TABLE IF NOT EXISTS seo.analytics_reports (
  id BIGSERIAL PRIMARY KEY,
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  sync_id UUID NOT NULL REFERENCES seo.search_syncs(id),
  report VARCHAR(24) NOT NULL,
  report_version VARCHAR(16) NOT NULL,
  from_date DATE NOT NULL,
  to_date DATE NOT NULL,
  rows_read INTEGER NOT NULL DEFAULT 0,
  row_count INTEGER,
  other_row_loss BOOLEAN NOT NULL DEFAULT FALSE,
  thresholded BOOLEAN NOT NULL DEFAULT FALSE,
  sampled BOOLEAN NOT NULL DEFAULT FALSE,
  currency VARCHAR(8),
  time_zone VARCHAR(64),
  quota JSONB,
  error TEXT,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS seo_analytics_reports_sync_idx ON seo.analytics_reports (site_id, sync_id);

CREATE TABLE IF NOT EXISTS seo.analytics_audits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  property_id VARCHAR(24),
  status VARCHAR(10) NOT NULL,
  result JSONB NOT NULL,
  created_by VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_analytics_audits_status_ck CHECK (status IN ('verified', 'warnings', 'failed'))
);

CREATE TABLE IF NOT EXISTS seo.order_exclusions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  order_id UUID NOT NULL,
  display_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  excluded_by VARCHAR(64) NOT NULL,
  excluded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  restored_by VARCHAR(64),
  restored_at TIMESTAMPTZ,
  restore_note TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS seo_order_exclusions_live_uq ON seo.order_exclusions (site_id, order_id) WHERE restored_at IS NULL;
`
