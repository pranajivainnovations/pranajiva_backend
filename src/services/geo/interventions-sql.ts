/**
 * Sprint 4 — improvements (interventions): the change PranaJiva decides to make, kept apart from the
 * opportunity (the weakness found). Additive only; nothing existing is altered.
 *
 *   geo.interventions               one row per planned change: what, where, who, its working status
 *   geo.intervention_opportunities  which opportunities it answers (many-to-many; unlinking keeps the row)
 *   geo.intervention_events         append-only history: every status change, scope change and note
 *   geo.intervention_snapshots      append-only frozen evidence: the baseline before the change, then
 *                                   verification and later evaluation points (4E)
 *
 * Opportunity decisions (geo.opportunities.status) are untouched: an approved improvement never
 * rewrites the opportunity it came from, and weekly analysis keeps tracking that opportunity.
 */
export const GEO_INTERVENTIONS_SQL = `
CREATE TABLE IF NOT EXISTS geo.interventions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  action_type VARCHAR(20) NOT NULL,
  priority SMALLINT NOT NULL DEFAULT 1,
  status VARCHAR(12) NOT NULL DEFAULT 'proposed',
  targets TEXT[] NOT NULL DEFAULT '{}',
  prompt_keys TEXT[] NOT NULL DEFAULT '{}',
  plan TEXT,
  expected_outcome TEXT,
  owner_id UUID,
  target_date DATE,
  refs JSONB NOT NULL DEFAULT '{}',
  implemented_at TIMESTAMPTZ,
  change_summary TEXT,
  revision TEXT,
  affected_urls TEXT[] NOT NULL DEFAULT '{}',
  verified_at TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ,
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_interventions_number_uq UNIQUE (site_id, number),
  CONSTRAINT geo_interventions_type_ck CHECK (action_type IN ('content', 'factual', 'technical', 'catalogue', 'internal_links', 'external_authority', 'marketplace', 'social', 'business_decision')),
  CONSTRAINT geo_interventions_status_ck CHECK (status IN ('proposed', 'approved', 'in_progress', 'implemented', 'verified', 'closed')),
  CONSTRAINT geo_interventions_priority_ck CHECK (priority BETWEEN 0 AND 2)
);
CREATE INDEX IF NOT EXISTS geo_interventions_site_idx ON geo.interventions (site_id, status);

CREATE TABLE IF NOT EXISTS geo.intervention_opportunities (
  intervention_id UUID NOT NULL REFERENCES geo.interventions(id),
  opportunity_id UUID NOT NULL REFERENCES geo.opportunities(id),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  linked_by VARCHAR(64) NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unlinked_by VARCHAR(64),
  unlinked_at TIMESTAMPTZ,
  PRIMARY KEY (intervention_id, opportunity_id)
);
CREATE INDEX IF NOT EXISTS geo_intervention_opps_opp_idx ON geo.intervention_opportunities (opportunity_id);

CREATE TABLE IF NOT EXISTS geo.intervention_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  intervention_id UUID NOT NULL REFERENCES geo.interventions(id),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  kind VARCHAR(16) NOT NULL,
  from_status VARCHAR(12),
  to_status VARCHAR(12),
  before JSONB,
  after JSONB,
  note TEXT,
  actor VARCHAR(64) NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_intervention_events_kind_ck CHECK (kind IN ('created', 'status', 'scope', 'details', 'link', 'unlink', 'baseline', 'snapshot', 'rollback', 'reopened', 'note'))
);
CREATE INDEX IF NOT EXISTS geo_intervention_events_idx ON geo.intervention_events (intervention_id, at);
DROP TRIGGER IF EXISTS geo_intervention_events_kept ON geo.intervention_events;
CREATE TRIGGER geo_intervention_events_kept BEFORE UPDATE OR DELETE ON geo.intervention_events FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.intervention_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  intervention_id UUID NOT NULL REFERENCES geo.interventions(id),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  milestone VARCHAR(12) NOT NULL,
  revision INTEGER NOT NULL,
  retrospective BOOLEAN NOT NULL DEFAULT FALSE,
  as_of TIMESTAMPTZ NOT NULL,
  versions JSONB NOT NULL,
  body JSONB NOT NULL,
  sha256 CHAR(64) NOT NULL,
  reason TEXT,
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_intervention_snapshots_uq UNIQUE (intervention_id, milestone, revision),
  CONSTRAINT geo_intervention_snapshots_ms_ck CHECK (milestone IN ('baseline', 'verification', 'day7', 'day14', 'day28'))
);
DROP TRIGGER IF EXISTS geo_intervention_snapshots_kept ON geo.intervention_snapshots;
CREATE TRIGGER geo_intervention_snapshots_kept BEFORE UPDATE OR DELETE ON geo.intervention_snapshots FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();
`
