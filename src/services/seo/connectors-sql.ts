/**
 * Sprint 3D — credentials for read-only search-engine reporting connectors (migration 1730900000000).
 *
 *   seo.connector_keys         one sealed secret per site and connector (AES-256-GCM, the scheme of
 *                              services/geo/keys.ts under its own HKDF label). Only the last four
 *                              characters are ever shown again; read APIs never return the secret.
 *   seo.connector_key_events   who saved, replaced or removed a key, and what the save-time check
 *                              found. Append-only.
 */
export const SEO_CONNECTORS_SQL = `
CREATE TABLE IF NOT EXISTS seo.connector_keys (
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  connector VARCHAR(24) NOT NULL,
  sealed TEXT NOT NULL,
  last4 VARCHAR(4) NOT NULL DEFAULT '',
  check_status VARCHAR(24),
  check_note TEXT,
  saved_by VARCHAR(64),
  saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, connector),
  CONSTRAINT seo_connector_keys_connector_ck CHECK (connector IN ('bing_webmaster'))
);

CREATE TABLE IF NOT EXISTS seo.connector_key_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  connector VARCHAR(24) NOT NULL,
  action VARCHAR(12) NOT NULL,
  last4 VARCHAR(4) NOT NULL DEFAULT '',
  check_status VARCHAR(24),
  actor VARCHAR(64) NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_connector_key_events_action_ck CHECK (action IN ('saved', 'replaced', 'removed'))
);
CREATE INDEX IF NOT EXISTS seo_connector_key_events_idx ON seo.connector_key_events (site_id, connector, at DESC);
CREATE OR REPLACE FUNCTION seo.connector_events_kept() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'seo.connector_key_events is append-only';
END
$fn$;
DROP TRIGGER IF EXISTS seo_connector_key_events_kept ON seo.connector_key_events;
CREATE TRIGGER seo_connector_key_events_kept BEFORE UPDATE OR DELETE ON seo.connector_key_events FOR EACH ROW EXECUTE FUNCTION seo.connector_events_kept();
`
