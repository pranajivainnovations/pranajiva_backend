/**
 * Sprint 4 (4A–4E) additions to the improvements register. Additive only.
 *
 *   brief           the concise brief (intent, existing coverage, user benefit, editorial
 *                   requirements, validation checklist, outcome metrics) — editable, rules-made default
 *   close_decision  what the owner decided on closing: kept, extended, revisit, rolled_back, withdrawn
 *   events          two more history kinds: 'refs' (links to Research, CMS, Catalogue, Board, website
 *                   work) and 'evaluation' (a frozen 7/14/28-day comparison)
 *   settings.cms    where the site's published Knowledge CMS content can be read (published only)
 */
export const GEO_IMPROVEMENTS_SQL = `
ALTER TABLE geo.interventions ADD COLUMN IF NOT EXISTS brief JSONB NOT NULL DEFAULT '{}';
ALTER TABLE geo.interventions ADD COLUMN IF NOT EXISTS close_decision VARCHAR(12);
ALTER TABLE geo.interventions DROP CONSTRAINT IF EXISTS geo_interventions_close_ck;
ALTER TABLE geo.interventions ADD CONSTRAINT geo_interventions_close_ck CHECK (close_decision IS NULL OR close_decision IN ('kept', 'extended', 'revisit', 'rolled_back', 'withdrawn'));
ALTER TABLE geo.intervention_events DROP CONSTRAINT IF EXISTS geo_intervention_events_kind_ck;
ALTER TABLE geo.intervention_events ADD CONSTRAINT geo_intervention_events_kind_ck CHECK (kind IN ('created', 'status', 'scope', 'details', 'link', 'unlink', 'baseline', 'snapshot', 'rollback', 'reopened', 'note', 'refs', 'evaluation'));
UPDATE seo.sites SET settings = settings || '{"cms": {"provider": "sanity", "projectId": "dlrwy20z", "dataset": "production"}}'::jsonb, updated_at = NOW()
 WHERE slug = 'pranajiva' AND NOT (settings ? 'cms');
`
