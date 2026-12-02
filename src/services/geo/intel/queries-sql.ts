/**
 * Sprint 3C — the search queries an engine itself reports it ran (migration 1730800000000).
 *
 *   geo.search_queries        one row per reported query, in the provider's order, with the exact
 *                             response field it came from. provenance 'observed' only here: curated
 *                             (a person's research query) and inferred (a candidate, never executed)
 *                             are kept apart by that column and are never written by the runner.
 *                             Append-only.
 *   geo.requests.queries_reported
 *                             TRUE   the response carried the field (zero rows = it reported none)
 *                             FALSE  the response did not say what it searched for
 *                             NULL   answered before capture existed (all earlier answers: N/A)
 */
export const GEO_QUERIES_SQL = `
ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS queries_reported BOOLEAN;

CREATE TABLE IF NOT EXISTS geo.search_queries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  request_id UUID NOT NULL REFERENCES geo.requests(id),
  provider VARCHAR(16) NOT NULL,
  model VARCHAR(80),
  position SMALLINT NOT NULL,
  query TEXT NOT NULL,
  source_field VARCHAR(64) NOT NULL,
  provenance VARCHAR(10) NOT NULL DEFAULT 'observed',
  parser_version VARCHAR(16) NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_search_queries_uq UNIQUE (request_id, position),
  CONSTRAINT geo_search_queries_prov_ck CHECK (provenance IN ('observed', 'curated', 'inferred')),
  CONSTRAINT geo_search_queries_len_ck CHECK (char_length(query) BETWEEN 1 AND 500)
);
CREATE INDEX IF NOT EXISTS geo_search_queries_site_idx ON geo.search_queries (site_id, request_id);
DROP TRIGGER IF EXISTS geo_search_queries_kept ON geo.search_queries;
CREATE TRIGGER geo_search_queries_kept BEFORE UPDATE OR DELETE ON geo.search_queries FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();
`
