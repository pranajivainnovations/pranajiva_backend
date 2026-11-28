import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * GEO, after the first live test (29 Nov 2026):
 *
 *   - OpenAI read "Pranajiva" as a Buddhist term, and the keyword match still counted it. Requests
 *     now carry an entity verdict beside the keyword hit — brand_entity: brand / other / unclear,
 *     with the signals behind it and the extractor version (services/geo/evidence.ts).
 *   - geo.corrections: a person's verdict on an answer (field, from, to, reason, who, when). The
 *     automatic verdict and the answer stay as recorded; the latest correction is what counts.
 *   - Only one of three answers searched the web. Runs can now require search (settings.geo
 *     .searchMode = "required", frozen on each run); PranaJiva is set to required.
 *
 * Additive.
 */
export const GEO_ENTITY_SQL = `
ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS brand_entity VARCHAR(8);
ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS brand_signals JSONB;
ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS extractor_version VARCHAR(16);
DO $$ BEGIN
  ALTER TABLE geo.requests ADD CONSTRAINT geo_requests_brand_entity_ck CHECK (brand_entity IS NULL OR brand_entity IN ('brand', 'other', 'unclear'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS geo.corrections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL,
  site_id UUID NOT NULL,
  field VARCHAR(24) NOT NULL,
  from_value VARCHAR(16),
  to_value VARCHAR(16) NOT NULL,
  reason TEXT,
  actor VARCHAR(64) NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_corrections_request_fk FOREIGN KEY (request_id, site_id) REFERENCES geo.requests(id, site_id),
  CONSTRAINT geo_corrections_field_ck CHECK (field IN ('brand_entity')),
  CONSTRAINT geo_corrections_value_ck CHECK (to_value IN ('brand', 'other'))
);
CREATE INDEX IF NOT EXISTS geo_corrections_request_idx ON geo.corrections (request_id, at DESC);
DROP TRIGGER IF EXISTS geo_corrections_kept ON geo.corrections;
CREATE TRIGGER geo_corrections_kept BEFORE UPDATE OR DELETE ON geo.corrections FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

UPDATE seo.sites
   SET settings = jsonb_set(settings, '{geo,searchMode}', '"required"'::jsonb), updated_at = NOW()
 WHERE slug = 'pranajiva' AND settings ? 'geo' AND NOT (settings->'geo' ? 'searchMode');
`

export class GeoEntitySearch1730200000000 implements MigrationInterface {
  name = "GeoEntitySearch1730200000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_ENTITY_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE IF EXISTS geo.corrections;
      ALTER TABLE geo.requests DROP CONSTRAINT IF EXISTS geo_requests_brand_entity_ck;
      ALTER TABLE geo.requests DROP COLUMN IF EXISTS extractor_version, DROP COLUMN IF EXISTS brand_signals, DROP COLUMN IF EXISTS brand_entity;
      UPDATE seo.sites SET settings = settings #- '{geo,searchMode}' WHERE slug = 'pranajiva';
    `)
  }
}
