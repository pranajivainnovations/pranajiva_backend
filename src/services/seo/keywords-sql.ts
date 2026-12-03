/**
 * Sprint 6F — Keyword & Content Intelligence. Additive only.
 *
 *   seo.page_links        internal page → page links (with anchor text) from the EXISTING daily crawl;
 *                         replaced on each crawl like seo.pages (no extra crawl, no worker).
 *   geo.keyword_watch     the watchlist: a phrase a person chose to follow (site-scoped, archived not deleted).
 *   geo.keyword_aliases   person-reviewed variants of a watched phrase; the original query evidence is untouched.
 *   geo.keyword_reviews   a person's decision on a discovered candidate (watched / rejected / deferred / proposed).
 *   geo.keyword_clusters  human-confirmed groups of queries (suggestions are worked out on demand, not stored).
 *   geo.keyword_demand    owner-supplied external research rows (Trends index, Keyword Planner ranges) — kept
 *                         apart from Search Console impressions, with source, period, region and unit.
 *   geo.keyword_events    append-only history of every change above.
 */
export const KEYWORDS_SQL = `
CREATE TABLE IF NOT EXISTS seo.page_links (
  site_id UUID NOT NULL REFERENCES seo.sites(id) ON DELETE CASCADE,
  from_url TEXT NOT NULL,
  to_url TEXT NOT NULL,
  anchor TEXT NOT NULL DEFAULT '',
  seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, from_url, to_url, anchor)
);
CREATE INDEX IF NOT EXISTS seo_page_links_to_idx ON seo.page_links (site_id, to_url);

CREATE TABLE IF NOT EXISTS geo.keyword_watch (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  phrase TEXT NOT NULL,
  normalized TEXT NOT NULL,
  language VARCHAR(10) NOT NULL,
  intent VARCHAR(16) NOT NULL,
  priority SMALLINT NOT NULL DEFAULT 1,
  preferred_url TEXT,
  topic TEXT,
  product TEXT,
  goal TEXT,
  notes TEXT,
  owner_id VARCHAR(64),
  origin VARCHAR(10) NOT NULL DEFAULT 'manual',
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_keyword_watch_uq UNIQUE (site_id, normalized),
  CONSTRAINT geo_keyword_watch_len_ck CHECK (char_length(phrase) BETWEEN 1 AND 200),
  CONSTRAINT geo_keyword_watch_lang_ck CHECK (language IN ('en', 'hi', 'hinglish', 'mixed', 'unknown')),
  CONSTRAINT geo_keyword_watch_intent_ck CHECK (intent IN ('informational', 'commercial', 'transactional', 'navigational', 'b2b', 'unknown')),
  CONSTRAINT geo_keyword_watch_priority_ck CHECK (priority BETWEEN 0 AND 2),
  CONSTRAINT geo_keyword_watch_origin_ck CHECK (origin IN ('manual', 'observed', 'discovery')),
  CONSTRAINT geo_keyword_watch_status_ck CHECK (status IN ('active', 'archived'))
);

CREATE TABLE IF NOT EXISTS geo.keyword_aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  watch_id UUID NOT NULL REFERENCES geo.keyword_watch(id),
  phrase TEXT NOT NULL,
  normalized TEXT NOT NULL,
  reviewed_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  removed_at TIMESTAMPTZ,
  removed_by VARCHAR(64)
);
CREATE UNIQUE INDEX IF NOT EXISTS geo_keyword_aliases_live_uq ON geo.keyword_aliases (site_id, normalized) WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS geo.keyword_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  candidate_key TEXT NOT NULL,
  phrase TEXT NOT NULL,
  source VARCHAR(16) NOT NULL,
  decision VARCHAR(10) NOT NULL,
  watch_id UUID REFERENCES geo.keyword_watch(id),
  intervention_id UUID,
  note TEXT,
  decided_by VARCHAR(64) NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_keyword_reviews_uq UNIQUE (site_id, candidate_key),
  CONSTRAINT geo_keyword_reviews_decision_ck CHECK (decision IN ('watched', 'rejected', 'deferred', 'proposed'))
);

CREATE TABLE IF NOT EXISTS geo.keyword_clusters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  name TEXT NOT NULL,
  topic_key TEXT,
  hub_url TEXT,
  members TEXT[] NOT NULL DEFAULT '{}',
  status VARCHAR(10) NOT NULL DEFAULT 'confirmed',
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_keyword_clusters_uq UNIQUE (site_id, name),
  CONSTRAINT geo_keyword_clusters_status_ck CHECK (status IN ('confirmed', 'retired'))
);

CREATE TABLE IF NOT EXISTS geo.keyword_demand (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  batch_id UUID NOT NULL,
  source VARCHAR(20) NOT NULL,
  source_note TEXT NOT NULL,
  period_from DATE NOT NULL,
  period_to DATE NOT NULL,
  region VARCHAR(40) NOT NULL,
  language VARCHAR(10) NOT NULL,
  phrase TEXT NOT NULL,
  normalized TEXT NOT NULL,
  metric VARCHAR(16) NOT NULL,
  value_low NUMERIC NOT NULL,
  value_high NUMERIC NOT NULL,
  imported_by VARCHAR(64) NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_keyword_demand_source_ck CHECK (source IN ('google_trends', 'keyword_planner', 'other')),
  CONSTRAINT geo_keyword_demand_metric_ck CHECK (metric IN ('trends_index', 'volume_range')),
  CONSTRAINT geo_keyword_demand_index_ck CHECK (metric <> 'trends_index' OR (value_low BETWEEN 0 AND 100 AND value_high BETWEEN 0 AND 100)),
  CONSTRAINT geo_keyword_demand_range_ck CHECK (value_low >= 0 AND value_high >= value_low),
  CONSTRAINT geo_keyword_demand_period_ck CHECK (period_to >= period_from)
);
CREATE INDEX IF NOT EXISTS geo_keyword_demand_site_idx ON geo.keyword_demand (site_id, normalized);

CREATE TABLE IF NOT EXISTS geo.keyword_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  object VARCHAR(10) NOT NULL,
  object_id UUID,
  action VARCHAR(24) NOT NULL,
  before JSONB,
  after JSONB,
  note TEXT,
  actor VARCHAR(64) NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_keyword_events_object_ck CHECK (object IN ('watch', 'alias', 'review', 'cluster', 'demand'))
);
CREATE INDEX IF NOT EXISTS geo_keyword_events_obj_idx ON geo.keyword_events (site_id, object, object_id, at);
DROP TRIGGER IF EXISTS geo_keyword_events_kept ON geo.keyword_events;
CREATE TRIGGER geo_keyword_events_kept BEFORE UPDATE OR DELETE ON geo.keyword_events FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();
`
