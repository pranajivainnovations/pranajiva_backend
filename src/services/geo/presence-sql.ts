/**
 * Sprint 5A + 5B — citation-source intelligence and the verified external presence register.
 * Additive only: no citation, answer, opportunity or review row is changed.
 *
 *   source_labels          two more kinds of website (directory, partner or event, navigation, name
 *                          clash) and a separate "who it belongs to" (affiliation). Existing labels keep
 *                          their meaning; every change stays in geo.review_log (append-only).
 *   presences              one row per external account, listing, page or mention that refers to the
 *                          brand, identified by its normalised address or platform id (one per site).
 *                          Holds references (Instagram/Facebook connection, Catalogue products, question
 *                          and Research topic keys), never copies of what those systems own. Its status
 *                          is the latest observation's; the history is in presence_observations.
 *   presence_observations  append-only: each check (when, whether the page was public, the evidence a
 *                          person saw, the identity facts observed and how they compare with the approved
 *                          fact snapshot), each correction and each status change. Never updated or deleted.
 *   review_log             may also record presence decisions.
 */
export const GEO_PRESENCE_SQL = `
ALTER TABLE geo.source_labels ADD COLUMN IF NOT EXISTS affiliation VARCHAR(12);
ALTER TABLE geo.source_labels DROP CONSTRAINT IF EXISTS geo_source_labels_label_ck;
ALTER TABLE geo.source_labels ADD CONSTRAINT geo_source_labels_label_ck
  CHECK (label IN ('owned', 'editorial', 'marketplace', 'competitor', 'institution', 'community', 'directory', 'partner', 'navigation', 'name_clash', 'unknown'));
ALTER TABLE geo.source_labels DROP CONSTRAINT IF EXISTS geo_source_labels_affiliation_ck;
ALTER TABLE geo.source_labels ADD CONSTRAINT geo_source_labels_affiliation_ck
  CHECK (affiliation IS NULL OR affiliation IN ('owned', 'partner', 'commercial', 'independent', 'unrelated', 'unknown'));

ALTER TABLE geo.review_log DROP CONSTRAINT IF EXISTS geo_review_log_object_ck;
ALTER TABLE geo.review_log ADD CONSTRAINT geo_review_log_object_ck
  CHECK (object IN ('competitor', 'source', 'fact', 'snapshot', 'claim', 'opportunity', 'settings', 'run', 'schedule', 'validation', 'report', 'alert', 'presence'));

CREATE TABLE IF NOT EXISTS geo.presences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  channel VARCHAR(20) NOT NULL,
  kind VARCHAR(10) NOT NULL,
  identity_key TEXT NOT NULL,
  url TEXT,
  host VARCHAR(255),
  display_name VARCHAR(200) NOT NULL,
  source_type VARCHAR(12) NOT NULL DEFAULT 'unknown',
  affiliation VARCHAR(12) NOT NULL DEFAULT 'unknown',
  disclosure VARCHAR(10) NOT NULL DEFAULT 'unknown',
  links_to_site VARCHAR(8) NOT NULL DEFAULT 'unknown',
  topics TEXT[] NOT NULL DEFAULT '{}',
  product_ids TEXT[] NOT NULL DEFAULT '{}',
  meta_account_id UUID,
  status VARCHAR(12) NOT NULL DEFAULT 'proposed',
  lookalike BOOLEAN NOT NULL DEFAULT FALSE,
  published_on DATE,
  first_observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_verified_at TIMESTAMPTZ,
  note TEXT,
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_presences_site_uq UNIQUE (id, site_id),
  CONSTRAINT geo_presences_identity_uq UNIQUE (site_id, identity_key),
  CONSTRAINT geo_presences_channel_ck CHECK (channel IN ('website', 'instagram', 'facebook', 'youtube', 'linkedin', 'x', 'google_business',
    'amazon', 'flipkart', 'meesho', 'nykaa', 'marketplace', 'publication', 'podcast', 'event', 'directory', 'other')),
  CONSTRAINT geo_presences_kind_ck CHECK (kind IN ('profile', 'listing', 'mention', 'content')),
  CONSTRAINT geo_presences_type_ck CHECK (source_type IN ('owned', 'editorial', 'marketplace', 'competitor', 'institution', 'community', 'directory', 'partner', 'navigation', 'name_clash', 'unknown')),
  CONSTRAINT geo_presences_affiliation_ck CHECK (affiliation IN ('owned', 'partner', 'commercial', 'independent', 'unrelated', 'unknown')),
  CONSTRAINT geo_presences_disclosure_ck CHECK (disclosure IN ('none', 'sponsored', 'affiliate', 'gifted', 'unknown')),
  CONSTRAINT geo_presences_links_ck CHECK (links_to_site IN ('yes', 'no', 'unknown')),
  CONSTRAINT geo_presences_status_ck CHECK (status IN ('proposed', 'verified', 'needs_review', 'unavailable', 'retired'))
);
CREATE INDEX IF NOT EXISTS geo_presences_site_idx ON geo.presences (site_id, channel, status);
CREATE INDEX IF NOT EXISTS geo_presences_host_idx ON geo.presences (site_id, host);

CREATE TABLE IF NOT EXISTS geo.presence_observations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL,
  presence_id UUID NOT NULL,
  kind VARCHAR(12) NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  access VARCHAR(10),
  evidence_url TEXT,
  excerpt TEXT,
  identity JSONB NOT NULL DEFAULT '{}',
  comparison JSONB NOT NULL DEFAULT '[]',
  fact_snapshot_version INTEGER,
  status_before VARCHAR(12),
  status_after VARCHAR(12),
  changes JSONB,
  note TEXT,
  actor VARCHAR(64) NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_presence_obs_presence_fk FOREIGN KEY (presence_id, site_id) REFERENCES geo.presences(id, site_id),
  CONSTRAINT geo_presence_obs_kind_ck CHECK (kind IN ('created', 'check', 'correction', 'status', 'details')),
  CONSTRAINT geo_presence_obs_access_ck CHECK (access IS NULL OR access IN ('public', 'login', 'blocked', 'not_found', 'unknown'))
);
CREATE INDEX IF NOT EXISTS geo_presence_obs_idx ON geo.presence_observations (presence_id, at DESC);
DROP TRIGGER IF EXISTS geo_presence_obs_kept ON geo.presence_observations;
CREATE TRIGGER geo_presence_obs_kept BEFORE UPDATE OR DELETE ON geo.presence_observations FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();
`
