/**
 * Sprint 3E — AI and search crawler visits from the server's own nginx log (migration 1731200000000).
 * Only daily aggregates arrive (ops/crawler-collector): no IP addresses, query strings or user data.
 *
 *   seo.crawler_batches   one row per uploaded batch (a byte range of one log file). The primary key
 *                         is the batch id, so a resent batch is recognised and ignored. Append-only.
 *   seo.crawler_daily     visits per UTC day, crawler, verification, public path and status class.
 *                         Visits only: never linked to, or counted as, an AI citation.
 */
export const SEO_CRAWLERS_SQL = `
CREATE TABLE IF NOT EXISTS seo.crawler_batches (
  batch_id CHAR(64) PRIMARY KEY,
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  collector VARCHAR(24) NOT NULL,
  rows_in INTEGER NOT NULL,
  visits INTEGER NOT NULL,
  stats JSONB,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS seo_crawler_batches_site_idx ON seo.crawler_batches (site_id, received_at DESC);

CREATE TABLE IF NOT EXISTS seo.crawler_daily (
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  day DATE NOT NULL,
  family VARCHAR(40) NOT NULL,
  category VARCHAR(10) NOT NULL,
  verification VARCHAR(14) NOT NULL,
  path TEXT NOT NULL,
  status_class VARCHAR(3) NOT NULL,
  visits INTEGER NOT NULL,
  last_seen TIMESTAMPTZ,
  PRIMARY KEY (site_id, day, family, verification, path, status_class),
  CONSTRAINT seo_crawler_daily_cat_ck CHECK (category IN ('search', 'user', 'training', 'classic')),
  CONSTRAINT seo_crawler_daily_ver_ck CHECK (verification IN ('verified', 'not_in_list', 'spoofed', 'unverified', 'unverifiable')),
  CONSTRAINT seo_crawler_daily_status_ck CHECK (status_class ~ '^[1-5]xx$')
);

CREATE OR REPLACE FUNCTION seo.crawler_batches_kept() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'seo.crawler_batches is append-only';
END
$fn$;
DROP TRIGGER IF EXISTS seo_crawler_batches_kept ON seo.crawler_batches;
CREATE TRIGGER seo_crawler_batches_kept BEFORE UPDATE OR DELETE ON seo.crawler_batches FOR EACH ROW EXECUTE FUNCTION seo.crawler_batches_kept();
`
