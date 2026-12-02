/**
 * Sprint 3 — opportunities tracked across weekly observations (migration 1730700000000).
 *
 *   opportunities.first_window / last_window   the first and latest observation week (window key) the
 *                                               task was found in
 *   opportunities.weeks                         every week (its Monday) it was found in
 *   opportunities.cleared_window / _reason      when it stopped being found, and whether the answers
 *                                               stopped showing it (not_found) or the rules that found it
 *                                               changed (rules_changed)
 *   geo.opportunity_evidence                    each week's evidence for each task, append-only; the
 *                                               task's own evidence stays what it was decided on
 *
 * Backfill: existing tasks are dated from the observations their evidence answers come from (runs.
 * observation_window, or the run's local date for a capture), else the date they were generated. Their
 * current evidence becomes the first history record. Nothing existing is changed apart from adding these.
 */
export const GEO_TRACKING_SQL = `
ALTER TABLE geo.opportunities ADD COLUMN IF NOT EXISTS first_window VARCHAR(10);
ALTER TABLE geo.opportunities ADD COLUMN IF NOT EXISTS last_window VARCHAR(10);
ALTER TABLE geo.opportunities ADD COLUMN IF NOT EXISTS weeks TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE geo.opportunities ADD COLUMN IF NOT EXISTS cleared_window VARCHAR(10);
ALTER TABLE geo.opportunities ADD COLUMN IF NOT EXISTS cleared_reason VARCHAR(16);
ALTER TABLE geo.opportunities DROP CONSTRAINT IF EXISTS geo_opportunities_cleared_ck;
ALTER TABLE geo.opportunities ADD CONSTRAINT geo_opportunities_cleared_ck CHECK (cleared_reason IS NULL OR cleared_reason IN ('not_found', 'rules_changed'));

CREATE TABLE IF NOT EXISTS geo.opportunity_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  opportunity_id UUID NOT NULL REFERENCES geo.opportunities(id),
  window_key VARCHAR(10) NOT NULL,
  week VARCHAR(10) NOT NULL,
  generator_version VARCHAR(16) NOT NULL,
  evidence JSONB NOT NULL,
  sha256 CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_opp_evidence_uq UNIQUE (opportunity_id, window_key, sha256)
);
CREATE INDEX IF NOT EXISTS geo_opp_evidence_opp_idx ON geo.opportunity_evidence (opportunity_id, window_key DESC);
DROP TRIGGER IF EXISTS geo_opp_evidence_kept ON geo.opportunity_evidence;
CREATE TRIGGER geo_opp_evidence_kept BEFORE UPDATE OR DELETE ON geo.opportunity_evidence FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();
`

export const GEO_TRACKING_SEED_SQL = `
WITH win AS (
  SELECT o.id,
         COALESCE(
           (SELECT MAX(COALESCE(u.observation_window, to_char(u.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')))
              FROM jsonb_array_elements(COALESCE(o.evidence->'answers', '[]'::jsonb)) a
              JOIN geo.runs u ON u.id::text = a->>'runId'),
           to_char(o.generated_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')) AS w
    FROM geo.opportunities o
   WHERE o.first_window IS NULL
)
UPDATE geo.opportunities o
   SET first_window = win.w,
       last_window = win.w,
       weeks = ARRAY[to_char(date_trunc('week', win.w::date), 'YYYY-MM-DD')],
       cleared_window = CASE WHEN o.current THEN NULL ELSE to_char(o.generated_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') END,
       cleared_reason = CASE WHEN o.current THEN NULL WHEN o.generator_version = 'opps-v2' THEN 'not_found' ELSE 'rules_changed' END
  FROM win
 WHERE o.id = win.id;

INSERT INTO geo.opportunity_evidence (site_id, opportunity_id, window_key, week, generator_version, evidence, sha256)
SELECT o.site_id, o.id, o.last_window, o.weeks[1], o.generator_version, o.evidence, encode(sha256(convert_to(o.evidence::text, 'UTF8')), 'hex')
  FROM geo.opportunities o
 WHERE o.last_window IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM geo.opportunity_evidence e WHERE e.opportunity_id = o.id)
ON CONFLICT DO NOTHING;
`
