/**
 * Sprint 3F — weekly report and alerts (migration 1731400000000).
 *
 *   geo.alerts               one row per issue while it is open (partial unique key per site and
 *                            dedupe key): the same issue seen again only moves last_seen_at and the
 *                            count; it is resolved automatically when the condition clears, or by a
 *                            person. Statuses open → acknowledged → resolved. Shown in OPS only — no
 *                            message is sent anywhere until the owner chooses a channel.
 *   geo.report_snapshots     gains kind 'weekly' (the consolidated weekly report, frozen like trends).
 *   geo.opportunities        gains gap type 'indexing_gap' (a page that answers a question but cannot
 *                            be found: not 200, noindex, outside the sitemap, or not indexed by Google).
 */
export const GEO_REPORTS_SQL = `
CREATE TABLE IF NOT EXISTS geo.alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  kind VARCHAR(32) NOT NULL,
  dedupe_key TEXT NOT NULL,
  severity VARCHAR(8) NOT NULL,
  title TEXT NOT NULL,
  detail JSONB,
  status VARCHAR(12) NOT NULL DEFAULT 'open',
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  occurrences INTEGER NOT NULL DEFAULT 1,
  acknowledged_by VARCHAR(64),
  acknowledged_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  resolved_by VARCHAR(64),
  note TEXT,
  CONSTRAINT geo_alerts_severity_ck CHECK (severity IN ('info', 'warning', 'critical')),
  CONSTRAINT geo_alerts_status_ck CHECK (status IN ('open', 'acknowledged', 'resolved'))
);
CREATE UNIQUE INDEX IF NOT EXISTS geo_alerts_live_uq ON geo.alerts (site_id, dedupe_key) WHERE status <> 'resolved';
CREATE INDEX IF NOT EXISTS geo_alerts_site_idx ON geo.alerts (site_id, status, last_seen_at DESC);

ALTER TABLE geo.report_snapshots DROP CONSTRAINT IF EXISTS geo_reports_kind_ck;
ALTER TABLE geo.report_snapshots ADD CONSTRAINT geo_reports_kind_ck CHECK (kind IN ('trends', 'weekly'));

ALTER TABLE geo.opportunities DROP CONSTRAINT IF EXISTS geo_opportunities_gap_ck;
ALTER TABLE geo.opportunities ADD CONSTRAINT geo_opportunities_gap_ck CHECK (gap_type IN ('common_gap', 'provider_gap', 'citation_gap', 'recognition_gap', 'authority_gap', 'commercial_availability', 'geography', 'unresolved_claim', 'indexing_gap'));

ALTER TABLE geo.review_log DROP CONSTRAINT IF EXISTS geo_review_log_object_ck;
ALTER TABLE geo.review_log ADD CONSTRAINT geo_review_log_object_ck
  CHECK (object IN ('competitor', 'source', 'fact', 'snapshot', 'claim', 'opportunity', 'settings', 'run', 'schedule', 'validation', 'report', 'alert'));
`
