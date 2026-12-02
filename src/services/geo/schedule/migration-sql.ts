/**
 * SQL for migration 1730600000000-GeoSchedule (Sprint 3, stages 3A–3B). Kept out of the migration
 * file on purpose: TypeORM brace-expands every string a migration module exports as a file glob,
 * which hung `medusa migrations run` on 2 Dec 2026. The migration file exports only its class.
 *
 *   runs.purpose            what a run is FOR, set explicitly — never inferred from answer counts:
 *                           baseline (the official first observation), weekly (a scheduled or
 *                           designated weekly observation), smoke (a small test), exploration (any
 *                           other manual run), retry, capture (consumer-app session). Only baseline
 *                           and weekly runs are measurements; changes are written to the review log.
 *   runs.observation_window the week a baseline/weekly run observes (its window key, a local date).
 *   schedules               versioned weekly schedules. A version's scope (engines, models, question
 *                           versions, day, time, time zone, window, maximum reservation) is frozen; a
 *                           change is a new version. Off by default; enabling is a person's act.
 *   schedule_dispatches     one row per site, schedule version, window and engine — the claim that
 *                           makes a scheduled run happen at most once — with its outcome and reason.
 *   report_snapshots        frozen trend reports with every version they were computed with; a
 *                           recalculation is a new revision, never an overwrite.
 *   validation_sets/labels  independent accuracy checks: a frozen sample of fresh answers labelled
 *                           by a person; labels are append-only and a closed set cannot change.
 *
 * Additive: nothing existing is dropped or rewritten except runs.purpose being set once below.
 */

/** The two runs the owner designated as the official baselines (Sprint 3 spec §2). */
const BASELINE_RUNS = ["a9d00be7-84dc-4f12-a1f3-58bd039c1b5f", "8029576a-b351-4521-be86-35fc26d4188f"]

export const GEO_SCHEDULE_SQL = `
ALTER TABLE geo.runs ADD COLUMN IF NOT EXISTS purpose VARCHAR(12);
ALTER TABLE geo.runs ADD COLUMN IF NOT EXISTS observation_window VARCHAR(10);
ALTER TABLE geo.runs DROP CONSTRAINT IF EXISTS geo_runs_purpose_ck;
ALTER TABLE geo.runs ADD CONSTRAINT geo_runs_purpose_ck CHECK (purpose IS NULL OR purpose IN ('baseline', 'weekly', 'smoke', 'exploration', 'retry', 'capture'));
ALTER TABLE geo.runs DROP CONSTRAINT IF EXISTS geo_runs_window_ck;
ALTER TABLE geo.runs ADD CONSTRAINT geo_runs_window_ck CHECK (observation_window IS NULL OR observation_window ~ '^\\d{4}-\\d{2}-\\d{2}$');
CREATE INDEX IF NOT EXISTS geo_runs_observation_idx ON geo.runs (site_id, purpose, observation_window);

ALTER TABLE geo.review_log DROP CONSTRAINT IF EXISTS geo_review_log_object_ck;
ALTER TABLE geo.review_log ADD CONSTRAINT geo_review_log_object_ck
  CHECK (object IN ('competitor', 'source', 'fact', 'snapshot', 'claim', 'opportunity', 'settings', 'run', 'schedule', 'validation', 'report'));

CREATE TABLE IF NOT EXISTS geo.schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  version INTEGER NOT NULL,
  weekday SMALLINT NOT NULL,
  local_time VARCHAR(5) NOT NULL,
  timezone VARCHAR(40) NOT NULL,
  window_hours SMALLINT NOT NULL,
  scope JSONB NOT NULL,
  scope_hash VARCHAR(64) NOT NULL,
  gemini_limitation_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  enabled_by VARCHAR(64),
  enabled_at TIMESTAMPTZ,
  disabled_reason TEXT,
  disabled_at TIMESTAMPTZ,
  superseded_at TIMESTAMPTZ,
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_schedules_site_uq UNIQUE (id, site_id),
  CONSTRAINT geo_schedules_version_uq UNIQUE (site_id, version),
  CONSTRAINT geo_schedules_weekday_ck CHECK (weekday BETWEEN 1 AND 7),
  CONSTRAINT geo_schedules_time_ck CHECK (local_time ~ '^([01]\\d|2[0-3]):[0-5]\\d$'),
  CONSTRAINT geo_schedules_window_ck CHECK (window_hours BETWEEN 1 AND 72),
  CONSTRAINT geo_schedules_live_ck CHECK (NOT (enabled AND superseded_at IS NOT NULL))
);
DROP TRIGGER IF EXISTS geo_schedules_frozen ON geo.schedules;
CREATE TRIGGER geo_schedules_frozen BEFORE UPDATE ON geo.schedules FOR EACH ROW
  WHEN (OLD.scope IS DISTINCT FROM NEW.scope OR OLD.scope_hash IS DISTINCT FROM NEW.scope_hash OR OLD.weekday IS DISTINCT FROM NEW.weekday
        OR OLD.local_time IS DISTINCT FROM NEW.local_time OR OLD.timezone IS DISTINCT FROM NEW.timezone OR OLD.window_hours IS DISTINCT FROM NEW.window_hours
        OR OLD.version IS DISTINCT FROM NEW.version OR OLD.site_id IS DISTINCT FROM NEW.site_id OR OLD.created_by IS DISTINCT FROM NEW.created_by
        OR OLD.gemini_limitation_accepted IS DISTINCT FROM NEW.gemini_limitation_accepted)
  EXECUTE FUNCTION geo.forbid_change();
DROP TRIGGER IF EXISTS geo_schedules_kept ON geo.schedules;
CREATE TRIGGER geo_schedules_kept BEFORE DELETE ON geo.schedules FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.schedule_dispatches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL,
  schedule_id UUID NOT NULL,
  schedule_version INTEGER NOT NULL,
  window_key VARCHAR(10) NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  provider VARCHAR(16) NOT NULL,
  model VARCHAR(64) NOT NULL,
  state VARCHAR(16) NOT NULL,
  run_id UUID,
  reason TEXT,
  plan JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_dispatch_schedule_fk FOREIGN KEY (schedule_id, site_id) REFERENCES geo.schedules(id, site_id),
  CONSTRAINT geo_dispatch_run_fk FOREIGN KEY (run_id, site_id) REFERENCES geo.runs(id, site_id),
  CONSTRAINT geo_dispatch_uq UNIQUE (site_id, schedule_version, window_key, provider),
  CONSTRAINT geo_dispatch_state_ck CHECK (state IN ('claimed', 'waiting', 'dispatched', 'completed', 'partial', 'failed', 'cancelled', 'budget_blocked', 'blocked', 'skipped', 'missed'))
);
CREATE INDEX IF NOT EXISTS geo_dispatch_window_idx ON geo.schedule_dispatches (site_id, window_key, provider);
DROP TRIGGER IF EXISTS geo_dispatch_kept ON geo.schedule_dispatches;
CREATE TRIGGER geo_dispatch_kept BEFORE DELETE ON geo.schedule_dispatches FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.report_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  kind VARCHAR(16) NOT NULL,
  revision INTEGER NOT NULL,
  as_of TIMESTAMPTZ NOT NULL,
  versions JSONB NOT NULL,
  body JSONB NOT NULL,
  sha256 CHAR(64) NOT NULL,
  reason TEXT,
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_reports_rev_uq UNIQUE (site_id, kind, revision),
  CONSTRAINT geo_reports_kind_ck CHECK (kind IN ('trends'))
);
DROP TRIGGER IF EXISTS geo_reports_kept ON geo.report_snapshots;
CREATE TRIGGER geo_reports_kept BEFORE UPDATE OR DELETE ON geo.report_snapshots FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.validation_sets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  name VARCHAR(120) NOT NULL,
  run_ids UUID[] NOT NULL,
  extractor_version VARCHAR(24) NOT NULL,
  generator_version VARCHAR(24) NOT NULL,
  items JSONB NOT NULL,
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_by VARCHAR(64),
  closed_at TIMESTAMPTZ,
  CONSTRAINT geo_validation_sets_site_uq UNIQUE (id, site_id)
);
DROP TRIGGER IF EXISTS geo_validation_sets_frozen ON geo.validation_sets;
CREATE TRIGGER geo_validation_sets_frozen BEFORE UPDATE ON geo.validation_sets FOR EACH ROW
  WHEN (OLD.items IS DISTINCT FROM NEW.items OR OLD.run_ids IS DISTINCT FROM NEW.run_ids OR OLD.extractor_version IS DISTINCT FROM NEW.extractor_version
        OR OLD.generator_version IS DISTINCT FROM NEW.generator_version OR OLD.site_id IS DISTINCT FROM NEW.site_id OR OLD.closed_at IS NOT NULL)
  EXECUTE FUNCTION geo.forbid_change();
DROP TRIGGER IF EXISTS geo_validation_sets_kept ON geo.validation_sets;
CREATE TRIGGER geo_validation_sets_kept BEFORE DELETE ON geo.validation_sets FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.validation_labels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  set_id UUID NOT NULL,
  site_id UUID NOT NULL,
  item_key VARCHAR(200) NOT NULL,
  verdict VARCHAR(20) NOT NULL,
  correct_value TEXT,
  note TEXT,
  labelled_by VARCHAR(64) NOT NULL,
  labelled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_validation_labels_set_fk FOREIGN KEY (set_id, site_id) REFERENCES geo.validation_sets(id, site_id),
  CONSTRAINT geo_validation_labels_verdict_ck CHECK (verdict IN ('correct', 'garbled', 'ambiguous', 'irrelevant', 'not_entity', 'missed', 'wrong_page', 'should_be_new', 'withdrawn'))
);
CREATE INDEX IF NOT EXISTS geo_validation_labels_item_idx ON geo.validation_labels (set_id, item_key, labelled_at DESC);
DROP TRIGGER IF EXISTS geo_validation_labels_kept ON geo.validation_labels;
CREATE TRIGGER geo_validation_labels_kept BEFORE UPDATE OR DELETE ON geo.validation_labels FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();
`

/**
 * Designate every existing run once, explicitly: the owner's two baselines; captures and retries by
 * what they are; every other manual run before this release was a small smoke test. Runs that
 * already have a purpose are left alone, so running this twice changes nothing.
 */
export const GEO_SCHEDULE_SEED_SQL = `
UPDATE geo.runs SET purpose = 'baseline' WHERE purpose IS NULL AND id IN (${BASELINE_RUNS.map((id) => `'${id}'`).join(", ")});
UPDATE geo.runs SET purpose = 'capture' WHERE purpose IS NULL AND trigger = 'capture';
UPDATE geo.runs SET purpose = 'retry' WHERE purpose IS NULL AND trigger = 'retry';
UPDATE geo.runs SET purpose = 'smoke' WHERE purpose IS NULL AND trigger = 'manual';
UPDATE geo.runs SET observation_window = to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')
 WHERE purpose = 'baseline' AND observation_window IS NULL;
`
