/**
 * How customers joined, against a throwaway Postgres (never a real one):
 *   docker run -d --name pj-join-pg -e POSTGRES_PASSWORD=pjtest -e POSTGRES_DB=pj_test -p 55435:5432 postgres:16-alpine
 *   PJ_TEST_DATABASE_URL=postgres://postgres:pjtest@localhost:55435/pj_test npx jest services/customers --runInBand
 */
import { Client } from "pg"

const url = process.env.PJ_TEST_DATABASE_URL
if (url && !/localhost|127\.0\.0\.1/.test(url)) throw new Error("Refusing to run against a database that is not local")
if (url) process.env.DATABASE_URL = url

import { getBakerNetworkDbPool } from "../../baker-network/db"
import { purgeExpiredAttempts } from "../../messaging/otp-log"
import { captureJoining } from "../joining"
import { JOINING_DOWN_SQL, JOINING_SQL } from "../joining-sql"

const d = url ? describe : describe.skip
d("customer joining", () => {
  let c: Client
  const q = (sql: string, p: unknown[] = []) => c.query(sql, p).then((r) => r.rows)
  const customer = (id: string, phone: string | null, made: string) =>
    q(`INSERT INTO public.customer (id, phone, created_at) VALUES ($1, $2, NOW() - $3::interval)`, [id, phone, made])
  const signin = (mobile: string, flow: string, at: string, expires = "80 days") =>
    q(`INSERT INTO crossfriend.otp_attempts (mobile, flow_key, status, requested_at, verified_at, expires_at)
       VALUES ($1, $2, 'verified', NOW() - $3::interval, NOW() - $3::interval, NOW() + $4::interval)`, [mobile, flow, at, expires])
  const joining = () => q(`SELECT customer_id, joining_brand, joining_confidence, earliest_observed_brand, earliest_observed_evidence,
    first_verified_sign_in_brand, (first_verified_sign_in_at IS NOT NULL) AS has_signin FROM crm.customer_joining ORDER BY customer_id`)
  const seen = () => q(`SELECT customer_id, brand, first_seen_evidence FROM crm.customer_brand_first_seen ORDER BY customer_id, brand`)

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
      CREATE TABLE orders.orders (customer_id varchar, brand text, created_at timestamptz default now());
      CREATE TABLE support.sample_requests (customer_id varchar, brand text, created_at timestamptz default now());
      CREATE TABLE support.newsletter_subscribers (customer_id varchar, brand text, created_at timestamptz default now());
      CREATE TABLE ai_studio.generations (customer_id varchar, created_at timestamptz default now());
      CREATE TABLE crossfriend.push_subscribers (customer_id varchar, created_at timestamptz default now());
      CREATE TABLE wallet.referrals (customer_id varchar, brand text, created_at timestamptz default now());`)
    await c.query(JOINING_SQL)
    await c.query(JOINING_SQL)
  })
  afterAll(async () => {
    await c.end()
    await getBakerNetworkDbPool().end()
  })
  beforeEach(async () => {
    await c.query(`TRUNCATE crm.customer_joining, crm.customer_brand_first_seen, crossfriend.otp_attempts, orders.orders, support.sample_requests,
      support.newsletter_subscribers, ai_studio.generations, crossfriend.push_subscribers, wallet.referrals; DELETE FROM public.customer;`)
  })

  it("confirms the brand only when a verified sign-in created the account, and never invents one", async () => {
    await customer("a", "+91 98000 00001", "30 days")
    await signin("9800000001", "pranajiva_login", "30 days")
    await signin("9800000001", "ai_studio_login", "2 days")
    await customer("b", "9800000002", "60 days") // made long before any sign-in on record
    await signin("9800000002", "ai_studio_login", "10 days")
    await customer("c", "9800000003", "50 days") // AI Studio only
    await q(`INSERT INTO ai_studio.generations VALUES ('c', NOW() - interval '49 days')`)
    await customer("d", null, "40 days") // nothing at all
    await customer("e", "9800000005", "5 minutes") // too new: left for the next run
    await signin("9800000005", "pranajiva_login", "5 minutes")
    await captureJoining(getBakerNetworkDbPool(), "backfill")
    expect(await joining()).toEqual([
      { customer_id: "a", joining_brand: "pranajiva", joining_confidence: "confirmed", earliest_observed_brand: "pranajiva", earliest_observed_evidence: "verified_sign_in", first_verified_sign_in_brand: "pranajiva", has_signin: true },
      { customer_id: "b", joining_brand: null, joining_confidence: "earliest_observed", earliest_observed_brand: "crossfriend", earliest_observed_evidence: "verified_sign_in", first_verified_sign_in_brand: "crossfriend", has_signin: true },
      { customer_id: "c", joining_brand: null, joining_confidence: "earliest_observed", earliest_observed_brand: "crossfriend", earliest_observed_evidence: "ai_studio", first_verified_sign_in_brand: null, has_signin: false },
      { customer_id: "d", joining_brand: null, joining_confidence: "unknown", earliest_observed_brand: null, earliest_observed_evidence: null, first_verified_sign_in_brand: null, has_signin: false },
    ])
    expect(await seen()).toEqual([
      { customer_id: "a", brand: "crossfriend", first_seen_evidence: "verified_sign_in" },
      { customer_id: "a", brand: "pranajiva", first_seen_evidence: "verified_sign_in" },
      { customer_id: "b", brand: "crossfriend", first_seen_evidence: "verified_sign_in" },
      { customer_id: "c", brand: "crossfriend", first_seen_evidence: "ai_studio" },
    ])
  })

  it("keeps what it recorded after the sign-in log is deleted, and running again changes nothing", async () => {
    await customer("a", "9800000001", "95 days")
    await signin("9800000001", "pranajiva_login", "95 days", "-5 days")
    await q(`INSERT INTO orders.orders VALUES ('a', 'crossfriend', NOW() - interval '3 days')`)
    await purgeExpiredAttempts() // copies first, then deletes the expired log row
    expect(await q(`SELECT count(*)::int AS n FROM crossfriend.otp_attempts`)).toEqual([{ n: 0 }])
    const before = await q(`SELECT * FROM crm.customer_joining`)
    expect(before[0]).toMatchObject({ joining_brand: "pranajiva", joining_confidence: "confirmed", recorded_by: "before_log_purge" })
    await captureJoining(getBakerNetworkDbPool(), "hourly")
    await captureJoining(getBakerNetworkDbPool(), "hourly")
    expect(await q(`SELECT * FROM crm.customer_joining`)).toEqual(before)
    expect(await seen()).toEqual([
      { customer_id: "a", brand: "crossfriend", first_seen_evidence: "order" },
      { customer_id: "a", brand: "pranajiva", first_seen_evidence: "verified_sign_in" },
    ])
  })

  it("does not delete the log when the copy fails", async () => {
    await customer("a", "9800000001", "95 days")
    await signin("9800000001", "pranajiva_login", "95 days", "-5 days")
    await c.query(`ALTER TABLE crm.customer_joining RENAME TO customer_joining_x`)
    try {
      await purgeExpiredAttempts()
    } finally {
      await c.query(`ALTER TABLE crm.customer_joining_x RENAME TO customer_joining`)
    }
    expect(await q(`SELECT count(*)::int AS n FROM crossfriend.otp_attempts`)).toEqual([{ n: 1 }])
  })

  it("moves up from unknown when evidence appears, but never down", async () => {
    await customer("a", "9800000001", "20 days")
    await captureJoining(getBakerNetworkDbPool(), "hourly")
    expect((await joining())[0].joining_confidence).toBe("unknown")
    await q(`INSERT INTO support.sample_requests VALUES ('a', 'pranajiva', NOW() - interval '1 day')`)
    await captureJoining(getBakerNetworkDbPool(), "hourly")
    expect((await joining())[0]).toMatchObject({ joining_confidence: "earliest_observed", earliest_observed_brand: "pranajiva" })
    await q(`DELETE FROM support.sample_requests`)
    await captureJoining(getBakerNetworkDbPool(), "hourly")
    expect((await joining())[0]).toMatchObject({ joining_confidence: "earliest_observed", earliest_observed_brand: "pranajiva" })
  })

  it("rolls back cleanly", async () => {
    await c.query(JOINING_DOWN_SQL)
    expect(await q(`SELECT to_regclass('crm.customer_joining') AS t, to_regclass('crm.customer_brand_first_seen') AS u`)).toEqual([{ t: null, u: null }])
    await c.query(JOINING_SQL)
  })
})
