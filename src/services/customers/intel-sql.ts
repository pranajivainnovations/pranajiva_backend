/**
 * Customer intelligence (Dec 2026): parcel QR tokens and scans, where customers came from, and one
 * record of marketing permission. Kept here, not in the migration, because a migration file may export
 * only its class. Additive and safe to run twice: existing tables only gain columns, nothing is rewritten.
 *
 *   qr_token (sample_requests, orders)  a random 16-character token per parcel, printed in its QR codes.
 *                                       It says nothing about the person; only our database links it.
 *   crm.qr_scans                        one row per scan of a printed QR code: no IP, no user agent, only
 *                                       a per-day hashed visitor key (for an estimate of unique scans,
 *                                       cleared after 35 days) and whether it looked automated.
 *   crm.customer_touches                where a visit came from at registration and at each sample
 *                                       request, per brand: first touch, latest visit and one assist.
 *                                       Insert-only: an earlier record is never overwritten. Orders keep
 *                                       theirs in orders.order_attribution (not duplicated here).
 *   crm.consent_wording                 each version of the words a customer is shown, English and Hindi.
 *                                       Nothing can be recorded against a draft.
 *   crm.consent_events                  every yes and every withdrawal, per brand, channel and scope, with
 *                                       where it was given and the wording version. Insert-only.
 *   crm.consent_current                 the latest event per customer, brand, channel and scope.
 */
export const INTEL_SQL = `
CREATE SCHEMA IF NOT EXISTS crm;

ALTER TABLE support.sample_requests ADD COLUMN IF NOT EXISTS qr_token VARCHAR(16) DEFAULT substr(md5(gen_random_uuid()::text), 1, 16);
ALTER TABLE orders.orders ADD COLUMN IF NOT EXISTS qr_token VARCHAR(16) DEFAULT substr(md5(gen_random_uuid()::text), 1, 16);
CREATE UNIQUE INDEX IF NOT EXISTS sample_requests_qr_token_uq ON support.sample_requests (qr_token);
CREATE UNIQUE INDEX IF NOT EXISTS orders_qr_token_uq ON orders.orders (qr_token);

CREATE TABLE IF NOT EXISTS crm.qr_scans (
  id                BIGSERIAL PRIMARY KEY,
  token             VARCHAR(16) NOT NULL,
  parcel_kind       VARCHAR(8) NOT NULL CHECK (parcel_kind IN ('sample', 'order')),
  product_handle    VARCHAR(200),
  link              VARCHAR(12) NOT NULL CHECK (link IN ('guide', 'full_size')),
  scanned_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  visitor_day_hash  CHAR(16),
  automated         BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS qr_scans_token_idx ON crm.qr_scans (token, scanned_at);

CREATE TABLE IF NOT EXISTS crm.customer_touches (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id           VARCHAR NOT NULL REFERENCES public.customer (id) ON DELETE CASCADE,
  brand                 VARCHAR(16) NOT NULL CHECK (brand IN ('crossfriend', 'pranajiva')),
  event                 VARCHAR(16) NOT NULL CHECK (event IN ('registration', 'sample_request')),
  event_ref             VARCHAR(64) NOT NULL DEFAULT '',
  event_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consent               VARCHAR(10) NOT NULL CHECK (consent IN ('granted', 'declined', 'unset', 'unknown')),
  latest_class          VARCHAR(16) NOT NULL,
  latest_provider VARCHAR(40), latest_host VARCHAR(253), latest_utm_source VARCHAR(100), latest_utm_medium VARCHAR(100),
  latest_utm_campaign VARCHAR(100), latest_utm_content VARCHAR(100), latest_landing_path VARCHAR(300), latest_landed_at TIMESTAMPTZ,
  first_class           VARCHAR(16),
  first_provider VARCHAR(40), first_host VARCHAR(253), first_utm_source VARCHAR(100), first_utm_medium VARCHAR(100),
  first_utm_campaign VARCHAR(100), first_utm_content VARCHAR(100), first_landing_path VARCHAR(300), first_landed_at TIMESTAMPTZ,
  assist_class          VARCHAR(16),
  assist_provider VARCHAR(40), assist_host VARCHAR(253), assist_utm_source VARCHAR(100), assist_utm_medium VARCHAR(100),
  assist_utm_campaign VARCHAR(100), assist_utm_content VARCHAR(100), assist_landing_path VARCHAR(300), assist_landed_at TIMESTAMPTZ,
  rules_version         VARCHAR(16) NOT NULL,
  UNIQUE (customer_id, brand, event, event_ref),
  CHECK (consent = 'granted' OR (latest_class = 'not_captured' AND first_class IS NULL AND assist_class IS NULL))
);
CREATE INDEX IF NOT EXISTS customer_touches_brand_idx ON crm.customer_touches (brand, event, event_at);

ALTER TABLE orders.order_attribution
  ADD COLUMN IF NOT EXISTS primary_utm_content VARCHAR(100),
  ADD COLUMN IF NOT EXISTS assist_utm_content VARCHAR(100),
  ADD COLUMN IF NOT EXISTS first_class VARCHAR(16),
  ADD COLUMN IF NOT EXISTS first_provider VARCHAR(40),
  ADD COLUMN IF NOT EXISTS first_host VARCHAR(253),
  ADD COLUMN IF NOT EXISTS first_utm_source VARCHAR(100),
  ADD COLUMN IF NOT EXISTS first_utm_medium VARCHAR(100),
  ADD COLUMN IF NOT EXISTS first_utm_campaign VARCHAR(100),
  ADD COLUMN IF NOT EXISTS first_utm_content VARCHAR(100),
  ADD COLUMN IF NOT EXISTS first_landing_path VARCHAR(300),
  ADD COLUMN IF NOT EXISTS first_landed_at TIMESTAMPTZ;
ALTER TABLE orders.order_attribution DROP CONSTRAINT IF EXISTS order_attribution_class_ck;
ALTER TABLE orders.order_attribution ADD CONSTRAINT order_attribution_class_ck
  CHECK (primary_class IN ('ai', 'search', 'social', 'email', 'qr', 'campaign', 'referral', 'direct', 'internal', 'unknown', 'not_captured'));
ALTER TABLE orders.order_attribution DROP CONSTRAINT IF EXISTS order_attribution_assist_ck;
ALTER TABLE orders.order_attribution ADD CONSTRAINT order_attribution_assist_ck
  CHECK (assist_class IS NULL OR assist_class IN ('ai', 'search', 'social', 'email', 'qr', 'campaign', 'referral'));

CREATE TABLE IF NOT EXISTS crm.consent_wording (
  version       VARCHAR(32) PRIMARY KEY,
  brand         VARCHAR(16) NOT NULL CHECK (brand IN ('crossfriend', 'pranajiva')),
  scope         VARCHAR(12) NOT NULL CHECK (scope IN ('brand', 'cross_brand')),
  text_en       TEXT NOT NULL,
  text_hi       TEXT NOT NULL,
  status        VARCHAR(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'retired')),
  approved_by   TEXT,
  approved_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (status = 'draft' OR approved_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS consent_wording_live_uq ON crm.consent_wording (brand, scope) WHERE status = 'approved';

CREATE TABLE IF NOT EXISTS crm.consent_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     VARCHAR NOT NULL REFERENCES public.customer (id) ON DELETE CASCADE,
  brand           VARCHAR(16) NOT NULL CHECK (brand IN ('crossfriend', 'pranajiva')),
  channel         VARCHAR(12) NOT NULL CHECK (channel IN ('whatsapp', 'sms', 'email', 'push', 'unspecified')),
  scope           VARCHAR(12) NOT NULL CHECK (scope IN ('brand', 'cross_brand')),
  action          VARCHAR(10) NOT NULL CHECK (action IN ('granted', 'withdrawn')),
  source          VARCHAR(32) NOT NULL,
  wording_version VARCHAR(32) REFERENCES crm.consent_wording (version),
  legacy_wording  TEXT,
  occurred_at     TIMESTAMPTZ NOT NULL,
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  migrated_from   VARCHAR(80),
  CHECK (channel <> 'unspecified' OR migrated_from IS NOT NULL),
  CHECK (action = 'withdrawn' OR wording_version IS NOT NULL OR migrated_from IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS consent_events_migrated_uq ON crm.consent_events (migrated_from, channel, action) WHERE migrated_from IS NOT NULL;
CREATE INDEX IF NOT EXISTS consent_events_customer_idx ON crm.consent_events (customer_id, brand, channel, scope, occurred_at DESC);

CREATE OR REPLACE VIEW crm.consent_current AS
  SELECT DISTINCT ON (customer_id, brand, channel, scope)
         customer_id, brand, channel, scope, action = 'granted' AS allowed, action, source, wording_version, occurred_at
    FROM crm.consent_events
   ORDER BY customer_id, brand, channel, scope, occurred_at DESC, recorded_at DESC;
`

/**
 * Existing permissions, moved only within their original scope, with their own timestamps:
 *   sample form tick (Nov 2026)   PranaJiva, channel not stated: "Send me the occasional note about new
 *                                 products and what is in the Knowledge Center." Counts for no channel.
 *   newsletter sign-up            email for that brand, from its sign-up time; unsubscribing is a withdrawal.
 *   CrossFriend notifications     push for CrossFriend, from consented_at; revoked_at is a withdrawal.
 * Only rows already linked to a customer; nothing is matched by phone or email. Safe to run twice.
 */
export const CONSENT_BACKFILL_SQL = `
INSERT INTO crm.consent_events (customer_id, brand, channel, scope, action, source, legacy_wording, occurred_at, migrated_from)
SELECT s.customer_id, 'pranajiva', 'unspecified', 'brand', 'granted', 'sample_form_2026_11',
       'Send me the occasional note about new products and what is in the Knowledge Center. Not required to get a sample, and we will not pass your details to anyone.',
       s.created_at, 'support.sample_requests:' || s.id
  FROM support.sample_requests s JOIN public.customer c ON c.id = s.customer_id
 WHERE s.marketing_opt_in AND s.brand = 'pranajiva'
ON CONFLICT DO NOTHING;

INSERT INTO crm.consent_events (customer_id, brand, channel, scope, action, source, occurred_at, migrated_from)
SELECT n.customer_id, n.brand, 'email', 'brand', 'granted', 'newsletter_' || COALESCE(n.source, 'form'), n.created_at, 'support.newsletter_subscribers:' || n.id
  FROM support.newsletter_subscribers n JOIN public.customer c ON c.id = n.customer_id
 WHERE n.brand IN ('crossfriend', 'pranajiva')
ON CONFLICT DO NOTHING;
INSERT INTO crm.consent_events (customer_id, brand, channel, scope, action, source, occurred_at, migrated_from)
SELECT n.customer_id, n.brand, 'email', 'brand', 'withdrawn', 'newsletter_unsubscribe', n.unsubscribed_at, 'support.newsletter_subscribers:' || n.id
  FROM support.newsletter_subscribers n JOIN public.customer c ON c.id = n.customer_id
 WHERE n.brand IN ('crossfriend', 'pranajiva') AND n.unsubscribed_at IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO crm.consent_events (customer_id, brand, channel, scope, action, source, occurred_at, migrated_from)
SELECT p.customer_id, 'crossfriend', 'push', 'brand', 'granted', 'push_' || COALESCE(p.consent_context, 'prompt'), p.consented_at, 'crossfriend.push_subscribers:' || p.id
  FROM crossfriend.push_subscribers p JOIN public.customer c ON c.id = p.customer_id
 WHERE p.consented_at IS NOT NULL
ON CONFLICT DO NOTHING;
INSERT INTO crm.consent_events (customer_id, brand, channel, scope, action, source, occurred_at, migrated_from)
SELECT p.customer_id, 'crossfriend', 'push', 'brand', 'withdrawn', 'push_revoked', p.revoked_at, 'crossfriend.push_subscribers:' || p.id
  FROM crossfriend.push_subscribers p JOIN public.customer c ON c.id = p.customer_id
 WHERE p.consented_at IS NOT NULL AND p.revoked_at IS NOT NULL
ON CONFLICT DO NOTHING;
`

/** CrossFriend's sister-brand box. Describes PranaJiva by all four pillars (owner, 22 Dec 2026). */
export const CF_CROSS_EN = "Also tell me about relevant offers from PranaJiva, our sister brand for everyday Ayurveda and holistic wellness. Optional, and separate from the box above."
export const CF_CROSS_HI = "मुझे हमारे सहयोगी ब्रांड PranaJiva (रोज़मर्रा का आयुर्वेद और समग्र स्वास्थ्य) के उपयोगी ऑफ़र के बारे में भी बताएँ। यह वैकल्पिक है और ऊपर वाले विकल्प से अलग है।"
const CF_CROSS_OLD_EN = "Also tell me about relevant offers from PranaJiva, our sister brand for Ayurvedic personal care. Optional, and separate from the box above."
const CF_CROSS_OLD_HI = "मुझे हमारे सहयोगी ब्रांड PranaJiva (आयुर्वेदिक पर्सनल केयर) के उपयोगी ऑफ़र के बारे में भी बताएँ। यह वैकल्पिक है और ऊपर वाले विकल्प से अलग है।"

/** Rewords the unapproved draft in place: it was never shown or recorded against, so no new version is needed. */
export const CF_CROSS_REWORD_SQL = `UPDATE crm.consent_wording SET text_en = '${CF_CROSS_EN}', text_hi = '${CF_CROSS_HI}' WHERE version = 'cf-cross-v1' AND status = 'draft'`
export const CF_CROSS_REWORD_DOWN_SQL = `UPDATE crm.consent_wording SET text_en = '${CF_CROSS_OLD_EN}', text_hi = '${CF_CROSS_OLD_HI}' WHERE version = 'cf-cross-v1' AND status = 'draft'`

/** Drafts for the owner to review: nothing can be recorded against them until approved in OPS. */
export const CONSENT_WORDING_DRAFTS_SQL = `
INSERT INTO crm.consent_wording (version, brand, scope, text_en, text_hi) VALUES
 ('pj-brand-v1', 'pranajiva', 'brand',
  'Yes, PranaJiva may send me offers, new products and Knowledge Center updates on the channels I tick. Optional. I can stop any time from My account.',
  'हाँ, PranaJiva मुझे मेरे चुने हुए माध्यमों पर ऑफ़र, नए उत्पादों और नॉलेज सेंटर की जानकारी भेज सकता है। यह वैकल्पिक है। मैं जब चाहूँ "मेरा खाता" से इसे बंद कर सकता/सकती हूँ।'),
 ('pj-cross-v1', 'pranajiva', 'cross_brand',
  'Also tell me about relevant offers from CrossFriend, our sister brand for celebration cakes. Optional, and separate from the box above.',
  'मुझे हमारे सहयोगी ब्रांड CrossFriend (उत्सव के केक) के उपयोगी ऑफ़र के बारे में भी बताएँ। यह वैकल्पिक है और ऊपर वाले विकल्प से अलग है।'),
 ('cf-brand-v1', 'crossfriend', 'brand',
  'Yes, CrossFriend may send me offers, new designs and order reminders I ask for on the channels I tick. Optional. I can stop any time from My account.',
  'हाँ, CrossFriend मुझे मेरे चुने हुए माध्यमों पर ऑफ़र, नए डिज़ाइन और मेरे माँगे हुए रिमाइंडर भेज सकता है। यह वैकल्पिक है। मैं जब चाहूँ "मेरा खाता" से इसे बंद कर सकता/सकती हूँ।'),
 ('cf-cross-v1', 'crossfriend', 'cross_brand',
  '${CF_CROSS_EN}',
  '${CF_CROSS_HI}')
ON CONFLICT (version) DO NOTHING;
`

export const INTEL_DOWN_SQL = `
DROP VIEW IF EXISTS crm.consent_current;
DROP TABLE IF EXISTS crm.consent_events;
DROP TABLE IF EXISTS crm.consent_wording;
DROP TABLE IF EXISTS crm.customer_touches;
DROP TABLE IF EXISTS crm.qr_scans;
ALTER TABLE orders.order_attribution DROP CONSTRAINT IF EXISTS order_attribution_assist_ck;
ALTER TABLE orders.order_attribution DROP CONSTRAINT IF EXISTS order_attribution_class_ck;
UPDATE orders.order_attribution SET primary_class = 'campaign' WHERE primary_class = 'qr';
UPDATE orders.order_attribution SET primary_class = 'not_captured' WHERE primary_class = 'unknown';
UPDATE orders.order_attribution SET assist_class = 'campaign' WHERE assist_class = 'qr';
ALTER TABLE orders.order_attribution ADD CONSTRAINT order_attribution_class_ck
  CHECK (primary_class IN ('ai', 'search', 'social', 'email', 'campaign', 'referral', 'direct', 'internal', 'not_captured'));
ALTER TABLE orders.order_attribution ADD CONSTRAINT order_attribution_assist_ck
  CHECK (assist_class IS NULL OR assist_class IN ('ai', 'search', 'social', 'email', 'campaign', 'referral'));
ALTER TABLE orders.order_attribution
  DROP COLUMN IF EXISTS primary_utm_content, DROP COLUMN IF EXISTS assist_utm_content, DROP COLUMN IF EXISTS first_class,
  DROP COLUMN IF EXISTS first_provider, DROP COLUMN IF EXISTS first_host, DROP COLUMN IF EXISTS first_utm_source,
  DROP COLUMN IF EXISTS first_utm_medium, DROP COLUMN IF EXISTS first_utm_campaign, DROP COLUMN IF EXISTS first_utm_content,
  DROP COLUMN IF EXISTS first_landing_path, DROP COLUMN IF EXISTS first_landed_at;
DROP INDEX IF EXISTS orders.orders_qr_token_uq;
DROP INDEX IF EXISTS support.sample_requests_qr_token_uq;
ALTER TABLE orders.orders DROP COLUMN IF EXISTS qr_token;
ALTER TABLE support.sample_requests DROP COLUMN IF EXISTS qr_token;
`
