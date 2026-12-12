/**
 * GEO Readiness & Pending Actions (owner-approved, 3 Dec 2026).
 *
 *   geo.readiness_items    one row per readiness item and site: the people-maintained details (owner,
 *                          due date, next action, Board task, note) and, for manual items, the status.
 *                          Derived items carry the last status the system worked out, so a change can
 *                          be noticed and recorded; the live status is always recomputed from the source.
 *   geo.readiness_events   append-only history of every status change and edit (who, when, before/after).
 *
 * Nothing here copies SEO Problems, GEO Opportunities, Improvements or Board tasks: items only point at them.
 */
export const GEO_READINESS_SQL = `
CREATE TABLE IF NOT EXISTS geo.readiness_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  key VARCHAR(64) NOT NULL,
  source VARCHAR(8) NOT NULL,
  area VARCHAR(40) NOT NULL,
  title TEXT NOT NULL,
  priority SMALLINT NOT NULL DEFAULT 1,
  status VARCHAR(12) NOT NULL,
  status_detail TEXT,
  status_since TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  owner_id VARCHAR(64),
  due_on DATE,
  next_action TEXT,
  link_path TEXT,
  board_task_id UUID,
  note TEXT,
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by VARCHAR(64),
  updated_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  retired_by VARCHAR(64),
  CONSTRAINT geo_readiness_key_uq UNIQUE (site_id, key),
  CONSTRAINT geo_readiness_source_ck CHECK (source IN ('derived', 'manual')),
  CONSTRAINT geo_readiness_status_ck CHECK (status IN ('completed', 'in_progress', 'pending', 'blocked', 'scheduled', 'deferred')),
  CONSTRAINT geo_readiness_priority_ck CHECK (priority BETWEEN 0 AND 2)
);

CREATE TABLE IF NOT EXISTS geo.readiness_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  item_id UUID NOT NULL REFERENCES geo.readiness_items(id),
  kind VARCHAR(12) NOT NULL,
  before JSONB,
  after JSONB,
  note TEXT,
  actor VARCHAR(64) NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_readiness_events_kind_ck CHECK (kind IN ('created', 'status', 'details', 'retired'))
);
CREATE INDEX IF NOT EXISTS geo_readiness_events_item_ix ON geo.readiness_events (item_id, at);

DROP TRIGGER IF EXISTS geo_readiness_events_kept ON geo.readiness_events;
CREATE TRIGGER geo_readiness_events_kept BEFORE UPDATE OR DELETE ON geo.readiness_events FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();
`

/**
 * Sprint 8 Phase C (12 Dec 2026): findings worked out elsewhere and recorded here — first, PranaJiva
 * content gaps (OPS compares the approved ingredient links with what the daily crawl saw).
 *   - status 'unknown': the evidence needed to decide is unavailable (for example, a page the last
 *     crawl did not see). Never set by hand.
 *   - default_next_action: the suggested next step a finding carries; a person's next_action wins.
 * Idempotent.
 */
export const READINESS_FINDINGS_SQL = `
ALTER TABLE geo.readiness_items DROP CONSTRAINT IF EXISTS geo_readiness_status_ck;
ALTER TABLE geo.readiness_items ADD CONSTRAINT geo_readiness_status_ck
  CHECK (status IN ('completed', 'in_progress', 'pending', 'blocked', 'scheduled', 'deferred', 'unknown'));
ALTER TABLE geo.readiness_items ADD COLUMN IF NOT EXISTS default_next_action TEXT;
`
