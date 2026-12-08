/**
 * Sprint 7B-B: AI-assistant referral counts RECONSTRUCTED from nginx logs (scripts/ai-referral-reconstruct.py),
 * preserved before the 14-day log rotation. Counts only: no IP, user agent, visitor hash or full referrer.
 *
 * Deliberately a table of its own. Live attribution (Sprint 8, captured at order time) must never be
 * mixed with these rows; a report that shows both labels them apart. A day captured while its logs were
 * still being written has complete_day = false and may be replaced once, by a later complete capture.
 */
export const AI_REFERRAL_RECONSTRUCTION_SQL = `
CREATE TABLE IF NOT EXISTS seo.ai_referral_reconstruction (
  day_ist DATE NOT NULL,
  brand VARCHAR(32) NOT NULL,
  ai_provider VARCHAR(32) NOT NULL,
  landing_path TEXT NOT NULL,
  evidence VARCHAR(10) NOT NULL CHECK (evidence IN ('referrer', 'utm', 'both')),
  landings INTEGER NOT NULL CHECK (landings >= 0),
  browser_loads INTEGER NOT NULL CHECK (browser_loads >= 0 AND browser_loads <= landings),
  complete_day BOOLEAN NOT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'nginx_log_reconstruction',
  rules_version VARCHAR(32) NOT NULL,
  log_span_from TIMESTAMPTZ NOT NULL,
  log_span_to TIMESTAMPTZ NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  captured_by VARCHAR(64) NOT NULL,
  note TEXT,
  PRIMARY KEY (day_ist, brand, ai_provider, landing_path, evidence, rules_version)
);
COMMENT ON TABLE seo.ai_referral_reconstruction IS
  'Historical reconstruction from nginx logs (counts only). Not live attribution; never merge with order-time capture.';
`
