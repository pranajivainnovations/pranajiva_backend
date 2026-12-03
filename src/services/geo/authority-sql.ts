/**
 * Sprint 5C + 5D (migration 1731800000000). Additive only; nothing existing is altered or rewritten.
 *
 *   geo.asset_links          5C — links a published piece of content to what it is about. The content
 *                            itself stays where it lives (an imported Instagram/Facebook post, a
 *                            published CMS document, a YouTube/LinkedIn entry in the presence register);
 *                            no stats or text are copied here. A link is never deleted: unlinking stamps
 *                            it, so what was linked when stays readable.
 *   intervention events      5D — one more history kind, 'external': a step of outside work recorded by
 *                            a person (contacted, replied, agreed, declined, published, follow-up). The
 *                            six improvement statuses stay the only workflow.
 *   intervention refs        5D — 'presence' (a register entry) joins the reference kinds; refs is JSONB,
 *                            so no column change is needed.
 */
export const GEO_AUTHORITY_SQL = `
CREATE TABLE IF NOT EXISTS geo.asset_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  asset_kind VARCHAR(12) NOT NULL,
  asset_key TEXT NOT NULL,
  asset_label TEXT,
  target_kind VARCHAR(12) NOT NULL,
  target_key TEXT NOT NULL,
  target_label TEXT,
  note TEXT,
  linked_by VARCHAR(64) NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unlinked_by VARCHAR(64),
  unlinked_at TIMESTAMPTZ,
  unlink_note TEXT,
  CONSTRAINT geo_asset_links_asset_ck CHECK (asset_kind IN ('meta_media', 'cms', 'presence')),
  CONSTRAINT geo_asset_links_target_ck CHECK (target_kind IN ('research', 'question', 'page', 'product'))
);
CREATE UNIQUE INDEX IF NOT EXISTS geo_asset_links_live_uq ON geo.asset_links (site_id, asset_kind, asset_key, target_kind, target_key) WHERE unlinked_at IS NULL;
CREATE INDEX IF NOT EXISTS geo_asset_links_target_idx ON geo.asset_links (site_id, target_kind, target_key);

ALTER TABLE geo.intervention_events DROP CONSTRAINT IF EXISTS geo_intervention_events_kind_ck;
ALTER TABLE geo.intervention_events ADD CONSTRAINT geo_intervention_events_kind_ck CHECK (kind IN ('created', 'status', 'scope', 'details', 'link', 'unlink', 'baseline', 'snapshot', 'rollback', 'reopened', 'note', 'refs', 'evaluation', 'external'));
`
