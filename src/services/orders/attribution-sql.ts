/**
 * Sprint 8 Phase E — attribution and money, SQL only (migration OrderAttribution1733000000000).
 *
 *   orders.order_attribution      one row per order: the visit that placed it (primary) and at most one
 *                                 earlier visit within 30 days (assist). Written at checkout, only with
 *                                 analytics consent; otherwise the row says "not_captured". Never holds an
 *                                 IP address, user agent, device data or visitor id. Kept 12 months, then
 *                                 rolled into orders.attribution_monthly and deleted (the order itself is
 *                                 kept on its own schedule).
 *   orders.attribution_monthly    the aggregate totals that outlive the per-order rows.
 *   orders.payment_entries        money that actually moved: collections and refunds, each with an amount
 *                                 and the date it moved. A reference is unique per kind, so a repeated
 *                                 Razorpay notification or a double-pressed OPS button cannot record the
 *                                 same money twice. Existing payment_status values are left as they are;
 *                                 paid orders from before this table have no entry and read "unknown".
 *   seo.ai_referral_capture_days  one row per IST day the AI referral counts were captured, so a verified
 *                                 zero (no rows in seo.ai_referral_reconstruction) is told apart from a day
 *                                 nobody captured.
 *
 * Idempotent: safe to run again.
 */
export const ORDER_ATTRIBUTION_SQL = `
CREATE TABLE IF NOT EXISTS orders.order_attribution (
  order_id UUID PRIMARY KEY REFERENCES orders.orders(id) ON DELETE CASCADE,
  brand VARCHAR(32) NOT NULL,
  consent VARCHAR(10) NOT NULL,
  primary_class VARCHAR(16) NOT NULL,
  primary_provider VARCHAR(40),
  primary_host VARCHAR(253),
  primary_utm_source VARCHAR(100),
  primary_utm_medium VARCHAR(100),
  primary_utm_campaign VARCHAR(100),
  primary_landing_path VARCHAR(300),
  primary_landed_at TIMESTAMPTZ,
  assist_class VARCHAR(16),
  assist_provider VARCHAR(40),
  assist_host VARCHAR(253),
  assist_utm_source VARCHAR(100),
  assist_utm_medium VARCHAR(100),
  assist_utm_campaign VARCHAR(100),
  assist_landing_path VARCHAR(300),
  assist_landed_at TIMESTAMPTZ,
  evidence VARCHAR(20) NOT NULL,
  evidence_note TEXT,
  rules_version VARCHAR(16) NOT NULL,
  set_by VARCHAR(64) NOT NULL,
  set_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT order_attribution_consent_ck CHECK (consent IN ('granted', 'declined', 'unset', 'unknown')),
  CONSTRAINT order_attribution_class_ck CHECK (primary_class IN ('ai', 'search', 'social', 'email', 'campaign', 'referral', 'direct', 'internal', 'not_captured')),
  CONSTRAINT order_attribution_assist_ck CHECK (assist_class IS NULL OR assist_class IN ('ai', 'search', 'social', 'email', 'campaign', 'referral')),
  CONSTRAINT order_attribution_evidence_ck CHECK (evidence IN ('captured', 'log_reconstruction', 'manual', 'none')),
  CONSTRAINT order_attribution_note_ck CHECK (evidence IN ('captured', 'none') OR LENGTH(COALESCE(evidence_note, '')) >= 5),
  CONSTRAINT order_attribution_consent_fields_ck CHECK (consent = 'granted' OR evidence <> 'captured' OR (primary_class = 'not_captured' AND assist_class IS NULL))
);
CREATE INDEX IF NOT EXISTS order_attribution_brand_idx ON orders.order_attribution (brand, primary_class);

CREATE TABLE IF NOT EXISTS orders.attribution_monthly (
  month DATE NOT NULL,
  brand VARCHAR(32) NOT NULL,
  primary_class VARCHAR(16) NOT NULL,
  primary_provider VARCHAR(40) NOT NULL DEFAULT '',
  assist_class VARCHAR(16) NOT NULL DEFAULT '',
  assist_provider VARCHAR(40) NOT NULL DEFAULT '',
  orders INTEGER NOT NULL DEFAULT 0,
  placed_paise BIGINT NOT NULL DEFAULT 0,
  collected_paise BIGINT NOT NULL DEFAULT 0,
  refunded_paise BIGINT NOT NULL DEFAULT 0,
  rolled_up_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (month, brand, primary_class, primary_provider, assist_class, assist_provider)
);

CREATE TABLE IF NOT EXISTS orders.payment_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders.orders(id) ON DELETE CASCADE,
  kind VARCHAR(10) NOT NULL,
  amount_paise INTEGER NOT NULL,
  occurred_on DATE NOT NULL,
  method VARCHAR(16) NOT NULL,
  reference VARCHAR(120),
  source VARCHAR(16) NOT NULL,
  note TEXT,
  recorded_by VARCHAR(64) NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT payment_entries_kind_ck CHECK (kind IN ('collection', 'refund')),
  CONSTRAINT payment_entries_amount_ck CHECK (amount_paise > 0),
  CONSTRAINT payment_entries_method_ck CHECK (method IN ('razorpay', 'cash', 'upi', 'bank', 'other')),
  CONSTRAINT payment_entries_source_ck CHECK (source IN ('razorpay', 'ops'))
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_entries_reference_uniq ON orders.payment_entries (kind, reference) WHERE reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_entries_order_idx ON orders.payment_entries (order_id, occurred_on);

CREATE TABLE IF NOT EXISTS seo.ai_referral_capture_days (
  day_ist DATE NOT NULL,
  brand VARCHAR(32) NOT NULL,
  landings INTEGER NOT NULL CHECK (landings >= 0),
  rules_version VARCHAR(32) NOT NULL,
  log_span_from TIMESTAMPTZ,
  log_span_to TIMESTAMPTZ,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  captured_by VARCHAR(64) NOT NULL,
  note TEXT,
  PRIMARY KEY (day_ist, brand)
);
COMMENT ON TABLE seo.ai_referral_capture_days IS
  'One row per IST day whose AI referral counts were captured. landings = 0 is a verified zero; a missing day was not captured.';

/* Days already captured (complete days only), then 9 Dec 2026: checked against the logs on 12 Dec, zero. */
INSERT INTO seo.ai_referral_capture_days (day_ist, brand, landings, rules_version, log_span_from, log_span_to, captured_at, captured_by, note)
SELECT day_ist, brand, SUM(landings)::int, MIN(rules_version), MIN(log_span_from), MAX(log_span_to), MAX(captured_at), MIN(captured_by),
       'Backfilled from seo.ai_referral_reconstruction'
  FROM seo.ai_referral_reconstruction
 WHERE complete_day
 GROUP BY day_ist, brand
ON CONFLICT (day_ist, brand) DO NOTHING;
INSERT INTO seo.ai_referral_capture_days (day_ist, brand, landings, rules_version, log_span_from, log_span_to, captured_by, note)
VALUES ('2026-12-09', 'pranajiva', 0, 'ai-recon-v1', '2026-11-28T00:00:25Z', '2026-12-12T15:51:52Z', 'claude (owner-approved, Sprint 8 Phase E)',
        'Verified zero: nginx log check on 12 Dec 2026 found no AI-assistant landings on 9 Dec IST')
ON CONFLICT (day_ist, brand) DO NOTHING;
`
