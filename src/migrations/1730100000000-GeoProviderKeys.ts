import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * GEO provider keys entered in OPS (services/geo/keys.ts):
 *
 *   provider_keys        one row per provider: the key sealed with AES-256-GCM, its last four
 *                        characters, who saved it, and what the save-time check found
 *   provider_key_events  who saved, replaced or removed which provider's key, when — last four
 *                        characters only, never the key
 *
 * Used only when the server's environment has no GEO_<PROVIDER>_API_KEY. Additive.
 */
export const GEO_KEYS_SQL = `
CREATE TABLE IF NOT EXISTS geo.provider_keys (
  provider VARCHAR(16) PRIMARY KEY,
  sealed TEXT NOT NULL,
  last4 VARCHAR(4) NOT NULL DEFAULT '',
  saved_by VARCHAR(64),
  saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  check_status VARCHAR(24),
  check_note TEXT,
  checked_at TIMESTAMPTZ,
  CONSTRAINT geo_provider_keys_provider_ck CHECK (provider IN ('openai', 'gemini', 'anthropic', 'perplexity'))
);

CREATE TABLE IF NOT EXISTS geo.provider_key_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider VARCHAR(16) NOT NULL,
  action VARCHAR(10) NOT NULL,
  last4 VARCHAR(4) NOT NULL DEFAULT '',
  check_status VARCHAR(24),
  actor VARCHAR(64) NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_provider_key_events_action_ck CHECK (action IN ('saved', 'replaced', 'removed'))
);
CREATE INDEX IF NOT EXISTS geo_provider_key_events_idx ON geo.provider_key_events (provider, at DESC);
`

export class GeoProviderKeys1730100000000 implements MigrationInterface {
  name = "GeoProviderKeys1730100000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_KEYS_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS geo.provider_key_events; DROP TABLE IF EXISTS geo.provider_keys;`)
  }
}
