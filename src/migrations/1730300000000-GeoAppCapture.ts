import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * GEO: answers captured by hand from the consumer apps (ChatGPT, Gemini, Perplexity, Claude,
 * Copilot) — services/geo/capture.ts.
 *
 *   runs.trigger 'capture'   one capture session per app: the questions it covers are frozen on the
 *                            run, like an API run; nothing is sent and nothing is spent
 *   requests (mode 'app')    one captured answer: the full text as seen, its SHA-256, the app, the
 *                            model label where the app shows one, when it was seen and who saw it.
 *                            Once stored, none of that can change (trigger); a mistaken capture is
 *                            voided (recorded in geo.corrections), never edited
 *   attachments              screenshots as evidence: a private S3 object, its SHA-256 and size,
 *                            who uploaded it; rows cannot be changed or deleted
 *
 * Additive.
 */
export const GEO_CAPTURE_SQL = `
ALTER TABLE geo.runs DROP CONSTRAINT IF EXISTS geo_runs_trigger_ck;
ALTER TABLE geo.runs ADD CONSTRAINT geo_runs_trigger_ck CHECK (trigger IN ('manual', 'retry', 'schedule', 'capture'));

ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS observed_at TIMESTAMPTZ;
ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS observer VARCHAR(64);
ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS capture_note TEXT;
ALTER TABLE geo.requests ADD COLUMN IF NOT EXISTS answer_sha256 CHAR(64);
DO $$ BEGIN
  ALTER TABLE geo.requests ADD CONSTRAINT geo_requests_mode_ck CHECK (mode IN ('api', 'app'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DROP TRIGGER IF EXISTS geo_requests_capture_frozen ON geo.requests;
CREATE TRIGGER geo_requests_capture_frozen BEFORE UPDATE ON geo.requests FOR EACH ROW
  WHEN (OLD.mode = 'app' AND OLD.answer IS NOT NULL AND (
        OLD.provider IS DISTINCT FROM NEW.provider OR OLD.model IS DISTINCT FROM NEW.model OR OLD.mode IS DISTINCT FROM NEW.mode
     OR OLD.observed_at IS DISTINCT FROM NEW.observed_at OR OLD.observer IS DISTINCT FROM NEW.observer
     OR OLD.answer_sha256 IS DISTINCT FROM NEW.answer_sha256 OR OLD.prompt_version_id IS DISTINCT FROM NEW.prompt_version_id
     OR OLD.search_observed IS DISTINCT FROM NEW.search_observed OR OLD.citations_supported IS DISTINCT FROM NEW.citations_supported
     OR OLD.capture_note IS DISTINCT FROM NEW.capture_note OR OLD.run_id IS DISTINCT FROM NEW.run_id))
  EXECUTE FUNCTION geo.forbid_change();

ALTER TABLE geo.corrections DROP CONSTRAINT IF EXISTS geo_corrections_field_ck;
ALTER TABLE geo.corrections ADD CONSTRAINT geo_corrections_field_ck CHECK (field IN ('brand_entity', 'capture'));
ALTER TABLE geo.corrections DROP CONSTRAINT IF EXISTS geo_corrections_value_ck;
ALTER TABLE geo.corrections ADD CONSTRAINT geo_corrections_value_ck CHECK (to_value IN ('brand', 'other', 'void'));

CREATE TABLE IF NOT EXISTS geo.attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL,
  site_id UUID NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'screenshot',
  storage_key TEXT NOT NULL UNIQUE,
  content_type VARCHAR(40) NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 CHAR(64) NOT NULL,
  uploaded_by VARCHAR(64) NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_attachments_request_fk FOREIGN KEY (request_id, site_id) REFERENCES geo.requests(id, site_id),
  CONSTRAINT geo_attachments_kind_ck CHECK (kind IN ('screenshot')),
  CONSTRAINT geo_attachments_type_ck CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  CONSTRAINT geo_attachments_bytes_ck CHECK (bytes > 0 AND bytes <= 8388608)
);
CREATE INDEX IF NOT EXISTS geo_attachments_request_idx ON geo.attachments (request_id);
DROP TRIGGER IF EXISTS geo_attachments_kept ON geo.attachments;
CREATE TRIGGER geo_attachments_kept BEFORE UPDATE OR DELETE ON geo.attachments FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();
`

export class GeoAppCapture1730300000000 implements MigrationInterface {
  name = "GeoAppCapture1730300000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_CAPTURE_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE IF EXISTS geo.attachments;
      DROP TRIGGER IF EXISTS geo_requests_capture_frozen ON geo.requests;
      ALTER TABLE geo.requests DROP CONSTRAINT IF EXISTS geo_requests_mode_ck;
      ALTER TABLE geo.requests DROP COLUMN IF EXISTS answer_sha256, DROP COLUMN IF EXISTS capture_note, DROP COLUMN IF EXISTS observer, DROP COLUMN IF EXISTS observed_at;
    `)
  }
}
