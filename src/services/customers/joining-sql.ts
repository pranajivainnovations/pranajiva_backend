/**
 * How each customer joined, kept per customer instead of in the sign-in log (Dec 2026).
 *
 * The sign-in log (crossfriend.otp_attempts) is deleted after 90 days, and for most customers it is
 * the only record of which brand they signed up through. This keeps the conclusion, not the log:
 * no mobile number, code, provider reply or anything else from the log is copied. Rows live as long
 * as the customer account does (deleted with it).
 *
 *   crm.customer_joining           one row per customer
 *     joining_brand                set only when CONFIRMED: the account was created by a verified
 *                                  sign-in on that brand (sign-in within 10 minutes of the account)
 *     joining_confidence           confirmed | earliest_observed | unknown
 *     earliest_observed_*          the earliest thing on record for the customer, any kind; this is
 *                                  NOT a joining brand and must not be shown as one
 *     first_verified_sign_in_*     earliest verified sign-in still on record when captured
 *   crm.customer_brand_first_seen  one row per customer and brand: first interaction with that brand
 *
 * Kept here, not in the migration, because a migration file may export only its class.
 * Values only ever move earlier or to stronger evidence; nothing recorded is overwritten by a
 * weaker or later reading, so the record survives the log being deleted.
 */
export const JOINING_SQL = `
CREATE SCHEMA IF NOT EXISTS crm;

CREATE TABLE IF NOT EXISTS crm.customer_joining (
  customer_id                   VARCHAR PRIMARY KEY REFERENCES public.customer (id) ON DELETE CASCADE,
  customer_created_at           TIMESTAMPTZ NOT NULL,
  joining_brand                 VARCHAR(16) CHECK (joining_brand IN ('crossfriend', 'pranajiva')),
  joining_confidence            VARCHAR(20) NOT NULL CHECK (joining_confidence IN ('confirmed', 'earliest_observed', 'unknown')),
  joining_evidence              VARCHAR(40),
  joined_at                     TIMESTAMPTZ,
  earliest_observed_brand       VARCHAR(16) CHECK (earliest_observed_brand IN ('crossfriend', 'pranajiva')),
  earliest_observed_at          TIMESTAMPTZ,
  earliest_observed_evidence    VARCHAR(40),
  first_verified_sign_in_at     TIMESTAMPTZ,
  first_verified_sign_in_brand  VARCHAR(16) CHECK (first_verified_sign_in_brand IN ('crossfriend', 'pranajiva')),
  recorded_by                   VARCHAR(40) NOT NULL,
  recorded_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((joining_confidence = 'confirmed') = (joining_brand IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS crm.customer_brand_first_seen (
  customer_id                VARCHAR NOT NULL REFERENCES public.customer (id) ON DELETE CASCADE,
  brand                      VARCHAR(16) NOT NULL CHECK (brand IN ('crossfriend', 'pranajiva')),
  first_seen_at              TIMESTAMPTZ NOT NULL,
  first_seen_evidence        VARCHAR(40) NOT NULL,
  first_verified_sign_in_at  TIMESTAMPTZ,
  recorded_by                VARCHAR(40) NOT NULL,
  recorded_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (customer_id, brand)
);
`

export const JOINING_DOWN_SQL = `
DROP TABLE IF EXISTS crm.customer_brand_first_seen;
DROP TABLE IF EXISTS crm.customer_joining;
`

/**
 * Everything on record that shows a customer used a brand, with when. Customers made in the last
 * 15 minutes are left for the next run, so a sign-in still being written is not missed.
 */
const EVENTS = `
  WITH cust AS (
    SELECT c.id, c.created_at, right(regexp_replace(COALESCE(c.phone, ''), '\\D', '', 'g'), 10) AS mobile
      FROM public.customer c
     WHERE c.deleted_at IS NULL AND c.created_at < NOW() - INTERVAL '15 minutes'
  ), ev AS (
    SELECT cust.id AS customer_id, CASE a.flow_key WHEN 'pranajiva_login' THEN 'pranajiva' ELSE 'crossfriend' END AS brand,
           a.verified_at AS at, 'verified_sign_in' AS evidence
      FROM crossfriend.otp_attempts a JOIN cust ON cust.mobile = a.mobile AND length(cust.mobile) = 10
     WHERE a.verified_at IS NOT NULL AND a.flow_key IN ('pranajiva_login', 'ai_studio_login')
    UNION ALL
    SELECT o.customer_id, o.brand, o.created_at, 'order' FROM orders.orders o WHERE o.brand IN ('crossfriend', 'pranajiva')
    UNION ALL
    SELECT s.customer_id, s.brand, s.created_at, 'sample_request' FROM support.sample_requests s WHERE s.brand IN ('crossfriend', 'pranajiva')
    UNION ALL
    SELECT g.customer_id, 'crossfriend', g.created_at, 'ai_studio' FROM ai_studio.generations g
    UNION ALL
    SELECT n.customer_id, n.brand, n.created_at, 'newsletter' FROM support.newsletter_subscribers n WHERE n.brand IN ('crossfriend', 'pranajiva')
    UNION ALL
    SELECT p.customer_id, 'crossfriend', p.created_at, 'push_subscription' FROM crossfriend.push_subscribers p
    UNION ALL
    SELECT r.customer_id, r.brand, r.created_at, 'referral' FROM wallet.referrals r WHERE r.brand IN ('crossfriend', 'pranajiva')
  ), e AS (
    SELECT ev.* FROM ev JOIN cust ON cust.id = ev.customer_id WHERE ev.at IS NOT NULL
  )`

/** $1 = who recorded it ('backfill', 'hourly', 'before_log_purge'). Safe to run any number of times. */
export const CAPTURE_BRAND_FIRST_SEEN_SQL = `${EVENTS}
  INSERT INTO crm.customer_brand_first_seen AS f (customer_id, brand, first_seen_at, first_seen_evidence, first_verified_sign_in_at, recorded_by)
  SELECT DISTINCT ON (customer_id, brand) customer_id, brand, at, evidence,
         MIN(at) FILTER (WHERE evidence = 'verified_sign_in') OVER (PARTITION BY customer_id, brand), $1
    FROM e ORDER BY customer_id, brand, at, evidence
  ON CONFLICT (customer_id, brand) DO UPDATE SET
    first_seen_at       = LEAST(f.first_seen_at, EXCLUDED.first_seen_at),
    first_seen_evidence = CASE WHEN EXCLUDED.first_seen_at < f.first_seen_at THEN EXCLUDED.first_seen_evidence ELSE f.first_seen_evidence END,
    first_verified_sign_in_at = LEAST(f.first_verified_sign_in_at, EXCLUDED.first_verified_sign_in_at),
    updated_at          = CASE WHEN EXCLUDED.first_seen_at < f.first_seen_at
                                 OR EXCLUDED.first_verified_sign_in_at < f.first_verified_sign_in_at
                                 OR (f.first_verified_sign_in_at IS NULL AND EXCLUDED.first_verified_sign_in_at IS NOT NULL)
                               THEN NOW() ELSE f.updated_at END`

/** $1 = who recorded it. Confidence only goes up; earliest dates only move earlier. */
export const CAPTURE_JOINING_SQL = `${EVENTS},
  made AS (
    SELECT cust.id AS customer_id, count(DISTINCT e.brand) AS brands, min(e.brand) AS brand, min(e.at) AS at
      FROM cust JOIN e ON e.customer_id = cust.id
     WHERE e.evidence = 'verified_sign_in' AND abs(extract(epoch FROM e.at - cust.created_at)) <= 600
     GROUP BY cust.id
  ), earliest AS (
    SELECT DISTINCT ON (customer_id) customer_id, brand, at, evidence FROM e ORDER BY customer_id, at, evidence
  ), signin AS (
    SELECT DISTINCT ON (customer_id) customer_id, brand, at FROM e WHERE evidence = 'verified_sign_in' ORDER BY customer_id, at
  ), r_ AS (
    SELECT cust.id AS customer_id, cust.created_at,
           CASE WHEN made.brands = 1 THEN made.brand END AS joining_brand,
           CASE WHEN made.brands = 1 THEN 'confirmed' WHEN earliest.customer_id IS NOT NULL THEN 'earliest_observed' ELSE 'unknown' END AS confidence,
           CASE WHEN made.brands = 1 THEN 'verified_sign_in_created_account' END AS joining_evidence,
           CASE WHEN made.brands = 1 THEN made.at END AS joined_at,
           earliest.brand AS e_brand, earliest.at AS e_at, earliest.evidence AS e_evidence,
           signin.at AS s_at, signin.brand AS s_brand
      FROM cust
      LEFT JOIN made ON made.customer_id = cust.id
      LEFT JOIN earliest ON earliest.customer_id = cust.id
      LEFT JOIN signin ON signin.customer_id = cust.id
  )
  INSERT INTO crm.customer_joining AS j (customer_id, customer_created_at, joining_brand, joining_confidence, joining_evidence, joined_at,
         earliest_observed_brand, earliest_observed_at, earliest_observed_evidence, first_verified_sign_in_at, first_verified_sign_in_brand, recorded_by)
  SELECT customer_id, created_at, joining_brand, confidence, joining_evidence, joined_at, e_brand, e_at, e_evidence, s_at, s_brand, $1 FROM r_
  ON CONFLICT (customer_id) DO UPDATE SET
    joining_brand      = CASE WHEN j.joining_confidence <> 'confirmed' AND EXCLUDED.joining_confidence = 'confirmed' THEN EXCLUDED.joining_brand ELSE j.joining_brand END,
    joining_evidence   = CASE WHEN j.joining_confidence <> 'confirmed' AND EXCLUDED.joining_confidence = 'confirmed' THEN EXCLUDED.joining_evidence ELSE j.joining_evidence END,
    joined_at          = CASE WHEN j.joining_confidence <> 'confirmed' AND EXCLUDED.joining_confidence = 'confirmed' THEN EXCLUDED.joined_at ELSE j.joined_at END,
    joining_confidence = CASE WHEN j.joining_confidence = 'confirmed' OR EXCLUDED.joining_confidence = 'unknown' THEN j.joining_confidence ELSE EXCLUDED.joining_confidence END,
    earliest_observed_brand    = CASE WHEN EXCLUDED.earliest_observed_at < j.earliest_observed_at OR j.earliest_observed_at IS NULL THEN EXCLUDED.earliest_observed_brand ELSE j.earliest_observed_brand END,
    earliest_observed_evidence = CASE WHEN EXCLUDED.earliest_observed_at < j.earliest_observed_at OR j.earliest_observed_at IS NULL THEN EXCLUDED.earliest_observed_evidence ELSE j.earliest_observed_evidence END,
    earliest_observed_at       = COALESCE(LEAST(j.earliest_observed_at, EXCLUDED.earliest_observed_at), j.earliest_observed_at, EXCLUDED.earliest_observed_at),
    first_verified_sign_in_brand = CASE WHEN EXCLUDED.first_verified_sign_in_at < j.first_verified_sign_in_at OR j.first_verified_sign_in_at IS NULL THEN EXCLUDED.first_verified_sign_in_brand ELSE j.first_verified_sign_in_brand END,
    first_verified_sign_in_at    = COALESCE(LEAST(j.first_verified_sign_in_at, EXCLUDED.first_verified_sign_in_at), j.first_verified_sign_in_at, EXCLUDED.first_verified_sign_in_at),
    updated_at = NOW()
  WHERE (j.joining_confidence <> 'confirmed' AND EXCLUDED.joining_confidence <> 'unknown' AND EXCLUDED.joining_confidence <> j.joining_confidence)
     OR EXCLUDED.earliest_observed_at < j.earliest_observed_at OR (j.earliest_observed_at IS NULL AND EXCLUDED.earliest_observed_at IS NOT NULL)
     OR EXCLUDED.first_verified_sign_in_at < j.first_verified_sign_in_at OR (j.first_verified_sign_in_at IS NULL AND EXCLUDED.first_verified_sign_in_at IS NOT NULL)`
