/**
 * Sources, permission and QR scans, against a throwaway Postgres (never a real one):
 *   docker run -d --name pj-join-pg -e POSTGRES_PASSWORD=pjtest -e POSTGRES_DB=pj_test -p 55435:5432 postgres:16-alpine
 *   PJ_TEST_DATABASE_URL=postgres://postgres:pjtest@localhost:55435/pj_test npx jest services/customers --runInBand
 */
import { Client } from "pg"

const url = process.env.PJ_TEST_DATABASE_URL
if (url && !/localhost|127\.0\.0\.1/.test(url)) throw new Error("Refusing to run against a database that is not local")
if (url) process.env.DATABASE_URL = url
process.env.QR_SCAN_SECRET = "test-secret"

import { getBakerNetworkDbPool } from "../../baker-network/db"
import { buildAttribution, classifyTouch, sanitizeTouch } from "../../orders/attribution"
import { ConsentError, currentChoices, parseChoices, recordChoices } from "../consent"
import customerJoining from "../../../jobs/customer-joining"
import { CF_CROSS_EN, CF_CROSS_HI, CF_CROSS_REWORD_DOWN_SQL, CF_CROSS_REWORD_SQL, CONSENT_BACKFILL_SQL, CONSENT_WORDING_DRAFTS_SQL, INTEL_DOWN_SQL, INTEL_SQL } from "../intel-sql"
import { JOINING_SQL } from "../joining-sql"
import { dayHash, destination, isAutomated, scan } from "../qr"
import { recordTouch, touchRow } from "../touches"

const at = new Date("2026-12-22T10:00:00Z")
const visit = (o: Record<string, unknown>) => ({ host: null, utmSource: null, utmMedium: null, utmCampaign: null, landingPath: "/", landedAt: "2026-12-22T09:00:00Z", ...o })

describe("sources (no database)", () => {
  it("names each source the owner listed, and keeps Direct, Unknown and Not captured apart", () => {
    const cls = (o: Record<string, unknown>) => {
      const c = classifyTouch(sanitizeTouch(visit(o), at)!)
      return `${c.cls}:${c.provider ?? ""}`
    }
    expect(cls({ host: "www.google.com" })).toBe("search:Google")
    expect(cls({ host: "www.bing.com" })).toBe("search:Bing")
    expect(cls({ host: "chatgpt.com" })).toBe("ai:ChatGPT")
    expect(cls({ host: "gemini.google.com" })).toBe("ai:Gemini")
    expect(cls({ host: "perplexity.ai" })).toBe("ai:Perplexity")
    expect(cls({ host: "claude.ai" })).toBe("ai:Claude")
    expect(cls({ host: "l.instagram.com" })).toBe("social:Instagram")
    expect(cls({ host: "m.facebook.com" })).toBe("social:Facebook")
    expect(cls({ host: "www.youtube.com" })).toBe("social:YouTube")
    expect(cls({ host: "wa.me" })).toBe("social:WhatsApp")
    expect(cls({ utmSource: "print_kit", utmMedium: "product_guide", utmCampaign: "pilot", utmContent: "0123456789abcdef" })).toBe("qr:Printed QR code")
    expect(cls({ utmSource: "sample", utmMedium: "print_kit" })).toBe("qr:Printed QR code")
    expect(cls({ utmSource: "diwali_flyer" })).toBe("campaign:diwali_flyer")
    expect(cls({ host: "fforfree.net" })).toBe("referral:fforfree.net")
    expect(cls({ host: "crossfriend.in" })).toBe("direct:")
    expect(cls({})).toBe("direct:")
    expect(buildAttribution({ consent: "granted" }, at).primaryClass).toBe("unknown")
    expect(buildAttribution({ consent: "declined", primary: visit({ host: "chatgpt.com" }) }, at).primaryClass).toBe("not_captured")
  })

  it("keeps the first touch (up to 90 days) beside the latest visit, and nothing without consent", () => {
    const input = { consent: "granted", first: visit({ host: "chatgpt.com", landedAt: "2026-10-01T00:00:00Z" }), primary: visit({ host: "l.instagram.com" }) }
    const r = touchRow(input, at)
    expect(r.first[0]).toBe("ai")
    expect(r.latest[0]).toBe("social")
    expect(touchRow({ ...input, first: visit({ host: "chatgpt.com", landedAt: "2026-08-01T00:00:00Z" }) }, at).first[0]).toBeNull()
    const none = touchRow({ consent: "declined", ...input, consent2: 1 }, at)
    expect(touchRow({ consent: "unset", first: input.first, primary: input.primary }, at)).toEqual({ consent: "unset", latest: ["not_captured", null, null, null, null, null, null, null, null], first: Array(9).fill(null), assist: Array(9).fill(null) })
    expect(none.consent).toBe("granted")
  })

  it("QR links keep the Print Kit's own tags, add only the token, and never leave the shop", () => {
    expect(destination("sample", "guide", "herbal-body-ubtan", "0123456789abcdef", "pilot-dec")).toBe(
      "https://pranajiva.in/shop/herbal-body-ubtan?utm_source=print_kit&utm_medium=product_guide&utm_campaign=pilot-dec&utm_content=0123456789abcdef"
    )
    expect(destination("order", "guide", "beetroot-lip-tint", "0123456789abcdef", null)).toContain("utm_campaign=order&utm_content=")
    expect(destination("sample", "full_size", "herbal-body-ubtan", "0123456789abcdef", "pilot-dec")).toContain("utm_source=sample&utm_medium=print_kit&utm_campaign=pilot-dec")
    expect(isAutomated("WhatsApp/2.23")).toBe(true)
    expect(isAutomated("Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile")).toBe(false)
    expect(isAutomated("Mozilla/5.0", "HEAD")).toBe(true)
    expect(dayHash("1.2.3.4", "ua", "s", at)).not.toBe(dayHash("1.2.3.4", "ua", "s", new Date("2026-12-23T10:00:00Z")))
  })

  it("rejects permission choices that are out of shape", () => {
    expect(() => parseChoices([{ brand: "pranajiva", scope: "brand", channel: "fax", allowed: true }])).toThrow(ConsentError)
    expect(() => parseChoices([{ brand: "other", scope: "brand", channel: "sms", allowed: true }])).toThrow(ConsentError)
    expect(() => parseChoices([{ brand: "pranajiva", scope: "brand", channel: "sms", allowed: "yes" }])).toThrow(ConsentError)
  })
})

const d = url ? describe : describe.skip
d("with a database", () => {
  let c: Client
  const q = (sql: string, p: unknown[] = []) => c.query(sql, p).then((r) => r.rows)
  const db = () => getBakerNetworkDbPool()

  beforeAll(async () => {
    c = new Client({ connectionString: url })
    await c.connect()
    await c.query(`
      DROP SCHEMA IF EXISTS crm CASCADE; DROP SCHEMA IF EXISTS crossfriend CASCADE; DROP SCHEMA IF EXISTS support CASCADE;
      DROP SCHEMA IF EXISTS orders CASCADE; DROP SCHEMA IF EXISTS ai_studio CASCADE; DROP SCHEMA IF EXISTS wallet CASCADE;
      DROP TABLE IF EXISTS public.customer;
      CREATE SCHEMA crossfriend; CREATE SCHEMA support; CREATE SCHEMA orders; CREATE SCHEMA ai_studio; CREATE SCHEMA wallet;
      CREATE TABLE public.customer (id varchar primary key, phone varchar, created_at timestamptz not null default now(), deleted_at timestamptz);
      CREATE TABLE crossfriend.otp_attempts (id uuid primary key default gen_random_uuid(), mobile varchar(15) not null, flow_key varchar(64) not null,
        status varchar(24) not null default 'requested', requested_at timestamptz not null default now(), verified_at timestamptz, expires_at timestamptz not null);
      CREATE TABLE orders.orders (id uuid primary key default gen_random_uuid(), customer_id varchar, brand text, created_at timestamptz default now());
      CREATE TABLE orders.order_attribution (order_id uuid primary key, primary_class varchar(16) not null, assist_class varchar(16),
        CONSTRAINT order_attribution_class_ck CHECK (primary_class IN ('ai', 'search', 'social', 'email', 'campaign', 'referral', 'direct', 'internal', 'not_captured')),
        CONSTRAINT order_attribution_assist_ck CHECK (assist_class IS NULL OR assist_class IN ('ai', 'search', 'social', 'email', 'campaign', 'referral')));
      CREATE TABLE support.sample_campaigns (id uuid primary key, ref text);
      CREATE TABLE support.sample_requests (id uuid primary key default gen_random_uuid(), customer_id varchar, brand text, campaign_id uuid, marketing_opt_in boolean default false, created_at timestamptz default now());
      CREATE TABLE support.newsletter_subscribers (id uuid primary key default gen_random_uuid(), customer_id varchar, brand text, source text, unsubscribed_at timestamptz, created_at timestamptz default now());
      CREATE TABLE ai_studio.generations (customer_id varchar, created_at timestamptz default now());
      CREATE TABLE crossfriend.push_subscribers (id uuid primary key default gen_random_uuid(), customer_id varchar, consented_at timestamptz, consent_context text, revoked_at timestamptz, created_at timestamptz default now());
      CREATE TABLE wallet.referrals (customer_id varchar, brand text, created_at timestamptz default now());
      INSERT INTO public.customer (id, phone, created_at) VALUES ('a', '9800000001', NOW() - interval '30 days'), ('b', '9800000002', NOW());
      INSERT INTO support.sample_campaigns VALUES ('11111111-1111-4111-8111-111111111111', 'pilot-dec');
      INSERT INTO support.sample_requests (id, customer_id, brand, campaign_id, marketing_opt_in, created_at) VALUES
        ('22222222-2222-4222-8222-222222222222', 'a', 'pranajiva', '11111111-1111-4111-8111-111111111111', true, '2026-11-20T10:00:00Z'),
        ('33333333-3333-4333-8333-333333333333', NULL, 'pranajiva', NULL, true, '2026-11-21T10:00:00Z');
      INSERT INTO orders.orders (customer_id, brand) VALUES ('a', 'pranajiva');
      INSERT INTO orders.order_attribution VALUES ('44444444-4444-4444-8444-444444444444', 'campaign', NULL);
      INSERT INTO support.newsletter_subscribers (customer_id, brand, source, created_at, unsubscribed_at) VALUES ('a', 'pranajiva', 'footer', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z'), (NULL, 'pranajiva', 'footer', NOW(), NULL);
      INSERT INTO crossfriend.push_subscribers (customer_id, consented_at, consent_context) VALUES ('b', '2026-12-10T00:00:00Z', 'order');`)
    await c.query(JOINING_SQL)
    for (let i = 0; i < 2; i++) {
      await c.query(INTEL_SQL)
      await c.query(CONSENT_WORDING_DRAFTS_SQL)
      await c.query(CONSENT_BACKFILL_SQL)
    }
  })
  afterAll(async () => {
    await c.end()
    await db().end()
  })

  it("gives every existing parcel a distinct random token", async () => {
    const rows = await q(`SELECT qr_token FROM support.sample_requests UNION ALL SELECT qr_token FROM orders.orders`)
    expect(rows).toHaveLength(3)
    expect(new Set(rows.map((r) => r.qr_token)).size).toBe(3)
    for (const r of rows) expect(r.qr_token).toMatch(/^[0-9a-f]{16}$/)
    const fresh = await q(`INSERT INTO support.sample_requests (brand) VALUES ('pranajiva') RETURNING qr_token`)
    expect(fresh[0].qr_token).toMatch(/^[0-9a-f]{16}$/)
  })

  it("moves existing permissions only within their scope and with their own dates", async () => {
    const ev = await q(`SELECT customer_id, brand, channel, action, source, occurred_at FROM crm.consent_events ORDER BY customer_id, occurred_at`)
    expect(ev.map((e) => [e.customer_id, e.brand, e.channel, e.action, e.source, new Date(e.occurred_at).toISOString()])).toEqual([
      ["a", "pranajiva", "email", "granted", "newsletter_footer", "2026-11-01T00:00:00.000Z"],
      ["a", "pranajiva", "unspecified", "granted", "sample_form_2026_11", "2026-11-20T10:00:00.000Z"],
      ["a", "pranajiva", "email", "withdrawn", "newsletter_unsubscribe", "2026-12-01T00:00:00.000Z"],
      ["b", "crossfriend", "push", "granted", "push_order", "2026-12-10T00:00:00.000Z"],
    ])
    expect(await currentChoices("a")).toEqual([expect.objectContaining({ brand: "pranajiva", channel: "email", scope: "brand", allowed: false })])
  })

  it("records a yes only against approved words, a withdrawal always, and silence never", async () => {
    const yes = [{ brand: "pranajiva", scope: "brand" as const, channel: "whatsapp" as const, allowed: true }]
    await expect(recordChoices("a", "account", yes)).rejects.toThrow("not approved")
    await q(`UPDATE crm.consent_wording SET status = 'approved', approved_by = 'test', approved_at = NOW() WHERE version = 'pj-brand-v1'`)
    expect(await recordChoices("a", "account", yes)).toBe(1)
    expect(await recordChoices("a", "account", yes)).toBe(0)
    expect(await recordChoices("a", "account", [{ ...yes[0], channel: "sms", allowed: false }])).toBe(0)
    await expect(recordChoices("a", "account", [{ brand: "pranajiva", scope: "cross_brand", channel: "sms", allowed: true }])).rejects.toThrow("not approved")
    expect(await recordChoices("a", "account", [{ ...yes[0], allowed: false }])).toBe(1)
    const h = await q(`SELECT action, wording_version FROM crm.consent_events WHERE customer_id = 'a' AND channel = 'whatsapp' ORDER BY recorded_at`)
    expect(h).toEqual([{ action: "granted", wording_version: "pj-brand-v1" }, { action: "withdrawn", wording_version: null }])
  })

  it("records a registration once, only for a first sign-in on the brand, and never overwrites it", async () => {
    const input = { consent: "granted", primary: visit({ host: "chatgpt.com" }) }
    expect(await recordTouch({ customerId: "b", brand: "pranajiva", event: "registration", input, mobile: "9800000002" })).toBe(true)
    expect(await recordTouch({ customerId: "b", brand: "pranajiva", event: "registration", input: { consent: "granted", primary: visit({ host: "l.instagram.com" }) }, mobile: "9800000002" })).toBe(false)
    await q(`INSERT INTO crossfriend.otp_attempts (mobile, flow_key, verified_at, expires_at) VALUES ('9800000001', 'pranajiva_login', NOW() - interval '20 days', NOW() + interval '1 day')`)
    expect(await recordTouch({ customerId: "a", brand: "pranajiva", event: "registration", input, mobile: "9800000001" })).toBe(false)
    expect(await recordTouch({ customerId: "a", brand: "pranajiva", event: "sample_request", ref: "s1", input: { consent: "declined" } })).toBe(true)
    expect(await q(`SELECT customer_id, event, consent, latest_class, latest_provider FROM crm.customer_touches ORDER BY customer_id`)).toEqual([
      { customer_id: "a", event: "sample_request", consent: "declined", latest_class: "not_captured", latest_provider: null },
      { customer_id: "b", event: "registration", consent: "granted", latest_class: "ai", latest_provider: "ChatGPT" },
    ])
  })

  it("counts a scan and sends the visitor on; bad or unknown links still reach the shop", async () => {
    const [{ qr_token }] = await q(`SELECT qr_token FROM support.sample_requests WHERE id = '22222222-2222-4222-8222-222222222222'`)
    const to = await scan({ token: qr_token, handle: "herbal-body-ubtan", link: "guide", ip: "1.2.3.4", ua: "Mozilla/5.0 Mobile" })
    expect(to).toBe(`https://pranajiva.in/shop/herbal-body-ubtan?utm_source=print_kit&utm_medium=product_guide&utm_campaign=pilot-dec&utm_content=${qr_token}`)
    await scan({ token: qr_token, handle: "herbal-body-ubtan", link: "guide", ip: "1.2.3.4", ua: "WhatsApp/2.23" })
    expect(await q(`SELECT parcel_kind, automated, length(visitor_day_hash) AS h FROM crm.qr_scans ORDER BY id`)).toEqual([
      { parcel_kind: "sample", automated: false, h: 16 },
      { parcel_kind: "sample", automated: true, h: 16 },
    ])
    expect(await scan({ token: "ffffffffffffffff", handle: "herbal-body-ubtan", link: "guide", ip: "", ua: "" })).toBe("https://pranajiva.in/shop/herbal-body-ubtan")
    expect(await scan({ token: "x'; drop", handle: "../../evil.com", link: "guide", ip: "", ua: "" })).toBe("https://pranajiva.in/shop")
  })

  it("clears visitor keys older than 35 days in the hourly job, not on a scan", async () => {
    const [{ qr_token }] = await q(`SELECT qr_token FROM support.sample_requests WHERE id = '22222222-2222-4222-8222-222222222222'`)
    await q(`INSERT INTO crm.qr_scans (token, parcel_kind, product_handle, link, visitor_day_hash, automated, scanned_at) VALUES ($1, 'sample', 'x', 'guide', 'oldkey0123456789', false, NOW() - interval '36 days')`, [qr_token])
    await scan({ token: qr_token, handle: "herbal-body-ubtan", link: "guide", ip: "1.2.3.4", ua: "Mozilla/5.0 Mobile" })
    expect(await q(`SELECT count(*)::int AS n FROM crm.qr_scans WHERE visitor_day_hash = 'oldkey0123456789'`)).toEqual([{ n: 1 }])
    const error = jest.fn()
    await customerJoining({ container: { resolve: () => ({ error }) } } as any)
    expect(error).not.toHaveBeenCalled()
    expect(await q(`SELECT count(*)::int AS n FROM crm.qr_scans WHERE visitor_day_hash IS NULL`)).toEqual([{ n: 1 }])
    expect(await q(`SELECT count(*)::int AS n FROM crm.qr_scans WHERE visitor_day_hash IS NOT NULL`)).toEqual([{ n: 3 }])
  })

  it("rewords only the unapproved CrossFriend sister-brand draft", async () => {
    await c.query(CF_CROSS_REWORD_DOWN_SQL)
    expect((await q(`SELECT text_en FROM crm.consent_wording WHERE version = 'cf-cross-v1'`))[0].text_en).toContain("Ayurvedic personal care")
    await c.query(CF_CROSS_REWORD_SQL)
    await c.query(CF_CROSS_REWORD_SQL)
    expect(await q(`SELECT text_en, text_hi, status FROM crm.consent_wording WHERE version = 'cf-cross-v1'`)).toEqual([{ text_en: CF_CROSS_EN, text_hi: CF_CROSS_HI, status: "draft" }])
    await q(`UPDATE crm.consent_wording SET status = 'approved', approved_by = 'test', approved_at = NOW() WHERE version = 'cf-cross-v1'`)
    await c.query(CF_CROSS_REWORD_DOWN_SQL)
    expect((await q(`SELECT text_en FROM crm.consent_wording WHERE version = 'cf-cross-v1'`))[0].text_en).toBe(CF_CROSS_EN)
  })

  it("rolls back cleanly", async () => {
    await c.query(INTEL_DOWN_SQL)
    expect(await q(`SELECT to_regclass('crm.consent_events') AS e, to_regclass('crm.qr_scans') AS s`)).toEqual([{ e: null, s: null }])
    expect(await q(`SELECT count(*)::int AS n FROM information_schema.columns WHERE column_name = 'qr_token'`)).toEqual([{ n: 0 }])
    expect(await q(`SELECT primary_class FROM orders.order_attribution`)).toEqual([{ primary_class: "campaign" }])
  })
})
