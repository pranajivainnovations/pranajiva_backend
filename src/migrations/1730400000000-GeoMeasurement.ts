import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * GEO Sprint 2, stage 1 — measurement integrity and cost accounting.
 *
 *   geo.effective_entity   one definition of an answer's brand verdict: the latest person's
 *                          correction, else the automatic verdict. Every count, list and screen
 *                          reads this view, so they cannot disagree.
 *   geo.entity_verdicts    every automatic verdict ever made, one row per answer and extractor
 *                          version. A newer extractor adds a row; the earlier one is kept. Existing
 *                          verdicts are copied in here as their original version.
 *   geo.cost_revisions     what a request cost, per costing algorithm: "cost-v1" is what OPS
 *                          recorded at the time (copied in, never changed); a later algorithm is a
 *                          new row marked provisional until the provider's bill confirms it.
 *   geo.reconciliations    the provider's own figure for a period, entered by a person with where it
 *                          came from, at full decimal precision, with the time zone its days are
 *                          counted in (provider exports count UTC days). Kept forever; a correction
 *                          is a new entry. Whether a run's cost is "reconciled" is worked out when it
 *                          is read (services/geo/admin.ts), never written over a cost record.
 *   requests.sources_status / market   for captured answers: whether the sources list is complete,
 *                          and whether the app answered for India — frozen once stored, correctable
 *                          only through geo.corrections (field "market").
 *   settings.geo.unrelatedEntities     names that are not the brand (pranajiva.com, an Italian
 *                          studio), used by the brand verdict.
 *
 * Additive: nothing is dropped or rewritten. Raw answers, original verdicts and recorded costs stay
 * as they were.
 */
export const GEO_MEASURE_SQL = `
CREATE TABLE IF NOT EXISTS geo.entity_verdicts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL,
  site_id UUID NOT NULL,
  extractor_version VARCHAR(16) NOT NULL,
  entity VARCHAR(8),
  signals JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_entity_verdicts_request_fk FOREIGN KEY (request_id, site_id) REFERENCES geo.requests(id, site_id),
  CONSTRAINT geo_entity_verdicts_uq UNIQUE (request_id, extractor_version),
  CONSTRAINT geo_entity_verdicts_entity_ck CHECK (entity IS NULL OR entity IN ('brand', 'other', 'unclear'))
);
DROP TRIGGER IF EXISTS geo_entity_verdicts_kept ON geo.entity_verdicts;
CREATE TRIGGER geo_entity_verdicts_kept BEFORE UPDATE OR DELETE ON geo.entity_verdicts FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

INSERT INTO geo.entity_verdicts (request_id, site_id, extractor_version, entity, signals, created_at)
SELECT r.id, r.site_id, r.extractor_version, r.brand_entity, r.brand_signals, COALESCE(r.finished_at, r.created_at)
  FROM geo.requests r
 WHERE r.extractor_version IS NOT NULL
ON CONFLICT (request_id, extractor_version) DO NOTHING;

CREATE OR REPLACE VIEW geo.effective_entity AS
SELECT r.id AS request_id,
       r.site_id,
       r.brand_entity AS auto_entity,
       r.extractor_version,
       c.to_value AS corrected_entity,
       c.actor AS corrected_by,
       c.at AS corrected_at,
       COALESCE(c.to_value, r.brand_entity) AS entity
  FROM geo.requests r
  LEFT JOIN LATERAL (
    SELECT x.to_value, x.actor, x.at FROM geo.corrections x
     WHERE x.request_id = r.id AND x.site_id = r.site_id AND x.field = 'brand_entity'
     ORDER BY x.at DESC, x.id DESC LIMIT 1
  ) c ON TRUE;

CREATE TABLE IF NOT EXISTS geo.cost_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL,
  site_id UUID NOT NULL,
  algorithm VARCHAR(16) NOT NULL,
  amount_micros BIGINT NOT NULL,
  status VARCHAR(12) NOT NULL,
  basis JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_cost_revisions_request_fk FOREIGN KEY (request_id, site_id) REFERENCES geo.requests(id, site_id),
  CONSTRAINT geo_cost_revisions_uq UNIQUE (request_id, algorithm),
  CONSTRAINT geo_cost_revisions_status_ck CHECK (status IN ('recorded', 'provisional')),
  CONSTRAINT geo_cost_revisions_amount_ck CHECK (amount_micros >= 0)
);
DROP TRIGGER IF EXISTS geo_cost_revisions_kept ON geo.cost_revisions;
CREATE TRIGGER geo_cost_revisions_kept BEFORE UPDATE OR DELETE ON geo.cost_revisions FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

INSERT INTO geo.cost_revisions (request_id, site_id, algorithm, amount_micros, status, basis, created_at)
SELECT r.id, r.site_id, 'cost-v1', ROUND(r.actual_cost * 1000000)::bigint, 'recorded',
       jsonb_build_object('usage', r.usage, 'price', u.config->'price', 'note', 'As recorded by OPS when the answer arrived.'),
       COALESCE(r.finished_at, r.created_at)
  FROM geo.requests r JOIN geo.runs u ON u.id = r.run_id AND u.site_id = r.site_id
 WHERE r.mode = 'api' AND r.actual_cost IS NOT NULL AND r.usage->>'basis' = 'metered'
ON CONFLICT (request_id, algorithm) DO NOTHING;

CREATE TABLE IF NOT EXISTS geo.reconciliations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  provider VARCHAR(16) NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  period_tz VARCHAR(16) NOT NULL DEFAULT 'UTC',
  amount NUMERIC(24, 12) NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  search_calls INTEGER,
  provenance TEXT NOT NULL,
  note TEXT,
  entered_by VARCHAR(64) NOT NULL,
  entered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_reconciliations_period_ck CHECK (period_end >= period_start),
  CONSTRAINT geo_reconciliations_amount_ck CHECK (amount >= 0),
  CONSTRAINT geo_reconciliations_tz_ck CHECK (period_tz IN ('UTC', 'Asia/Kolkata')),
  CONSTRAINT geo_reconciliations_calls_ck CHECK (search_calls IS NULL OR search_calls >= 0)
);
CREATE INDEX IF NOT EXISTS geo_reconciliations_site_idx ON geo.reconciliations (site_id, provider, period_start);
DROP TRIGGER IF EXISTS geo_reconciliations_kept ON geo.reconciliations;
CREATE TRIGGER geo_reconciliations_kept BEFORE UPDATE OR DELETE ON geo.reconciliations FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS sources_status VARCHAR(10);
ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS market VARCHAR(10);
DO $$ BEGIN
  ALTER TABLE geo.requests ADD CONSTRAINT geo_requests_sources_status_ck CHECK (sources_status IS NULL OR sources_status IN ('complete', 'none', 'incomplete'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE geo.requests ADD CONSTRAINT geo_requests_market_ck CHECK (market IS NULL OR market IN ('in', 'elsewhere', 'unknown'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DROP TRIGGER IF EXISTS geo_requests_capture_extra_frozen ON geo.requests;
CREATE TRIGGER geo_requests_capture_extra_frozen BEFORE UPDATE ON geo.requests FOR EACH ROW
  WHEN (OLD.mode = 'app' AND OLD.observed_at IS NOT NULL AND (
        OLD.sources_status IS DISTINCT FROM NEW.sources_status OR OLD.market IS DISTINCT FROM NEW.market))
  EXECUTE FUNCTION geo.forbid_change();

ALTER TABLE geo.corrections DROP CONSTRAINT IF EXISTS geo_corrections_field_ck;
ALTER TABLE geo.corrections ADD CONSTRAINT geo_corrections_field_ck CHECK (field IN ('brand_entity', 'capture', 'market'));
ALTER TABLE geo.corrections DROP CONSTRAINT IF EXISTS geo_corrections_value_ck;
ALTER TABLE geo.corrections ADD CONSTRAINT geo_corrections_value_ck CHECK (to_value IN ('brand', 'other', 'void', 'in', 'elsewhere', 'unknown'));

UPDATE seo.sites
   SET settings = jsonb_set(settings, '{geo,unrelatedEntities}',
         '[{"name": "Pranajiva Studio (Italy)", "hosts": ["pranajiva.com"], "cues": ["italy", "italian", "italia", "milan", "milano", "rome", "roma"]}]'::jsonb, true),
       updated_at = NOW()
 WHERE slug = 'pranajiva' AND settings ? 'geo' AND NOT (settings->'geo' ? 'unrelatedEntities');
`

export class GeoMeasurement1730400000000 implements MigrationInterface {
  name = "GeoMeasurement1730400000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_MEASURE_SQL)
  }

  /* Rolling back is done by switching the feature off, not by deleting history; down() exists
     for a disposable database only. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER IF EXISTS geo_requests_capture_extra_frozen ON geo.requests;
      DROP VIEW IF EXISTS geo.effective_entity;
      DROP TABLE IF EXISTS geo.reconciliations;
      DROP TABLE IF EXISTS geo.cost_revisions;
      DROP TABLE IF EXISTS geo.entity_verdicts;
      ALTER TABLE geo.requests DROP CONSTRAINT IF EXISTS geo_requests_market_ck, DROP CONSTRAINT IF EXISTS geo_requests_sources_status_ck;
      ALTER TABLE geo.requests DROP COLUMN IF EXISTS market, DROP COLUMN IF EXISTS sources_status;
    `)
  }
}
