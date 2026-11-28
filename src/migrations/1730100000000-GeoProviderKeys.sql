-- Manual equivalent of 1730100000000-GeoProviderKeys.ts
--
-- GEO provider keys entered in OPS (services/geo/keys.ts): provider_keys (sealed with AES-256-GCM,
-- last four, who saved it, the save-time check) and provider_key_events (who saved, replaced or
-- removed which key, when — never the key). Used only when the server environment has no
-- GEO_<PROVIDER>_API_KEY. The final INSERT registers it in TypeORM's ledger.
--
-- To undo:
--   DROP TABLE IF EXISTS geo.provider_key_events, geo.provider_keys;
--   DELETE FROM migrations WHERE timestamp = 1730100000000;

BEGIN;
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

INSERT INTO migrations ("timestamp", name) VALUES (1730100000000, 'GeoProviderKeys1730100000000');

COMMIT;
