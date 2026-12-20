/**
 * SMS guard tables (Dec 2026). Kept here, not in the migration, because a migration file may export
 * only its class. Additive and safe to run twice; nothing existing is rewritten.
 *
 *   otp_attempts.purpose    which page asked for the code: 'login' (account, checkout, CrossFriend) or
 *                           'sample' (the free-sample page). Older rows read as 'login'.
 *   otp_guard_settings      one row of limits OPS can change.
 *   otp_alerts              one open row per kind; repeats raise its count instead of adding rows.
 */
export const OTP_GUARD_SQL = `
ALTER TABLE crossfriend.otp_attempts
  ADD COLUMN IF NOT EXISTS purpose VARCHAR(16) NOT NULL DEFAULT 'login';

CREATE TABLE IF NOT EXISTS crossfriend.otp_guard_settings (
  id                    BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  sample_codes_per_day  INTEGER NOT NULL DEFAULT 40 CHECK (sample_codes_per_day BETWEEN 0 AND 5000),
  unusual_per_hour      INTEGER NOT NULL DEFAULT 30 CHECK (unusual_per_hour BETWEEN 5 AND 5000),
  low_balance_at        INTEGER NOT NULL DEFAULT 200 CHECK (low_balance_at >= 0),
  balance               NUMERIC,
  balance_checked_at    TIMESTAMPTZ,
  /* False when the last reading was 0 or failed: MSG91 can answer 0 on an account whose credit is
     held elsewhere, so that is shown as unknown. */
  balance_trusted       BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by            TEXT,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO crossfriend.otp_guard_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS crossfriend.otp_alerts (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind           VARCHAR(32) NOT NULL CHECK (kind IN ('balance_empty', 'balance_low', 'unusual_volume', 'codes_not_used', 'sample_codes_used_up')),
  detail         TEXT NOT NULL,
  occurrences    INTEGER NOT NULL DEFAULT 1,
  first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at    TIMESTAMPTZ,
  resolved_by    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS otp_alerts_open_uq ON crossfriend.otp_alerts (kind) WHERE resolved_at IS NULL;
`

export const OTP_GUARD_DOWN_SQL = `
DROP TABLE IF EXISTS crossfriend.otp_alerts;
DROP TABLE IF EXISTS crossfriend.otp_guard_settings;
ALTER TABLE crossfriend.otp_attempts DROP COLUMN IF EXISTS purpose;
`
