/**
 * SMS guard, against a throwaway Postgres (never a real one):
 *   docker run -d --name pj-test-pg -e POSTGRES_PASSWORD=pjtest -e POSTGRES_DB=pj_test -p 55434:5432 postgres:16-alpine
 *   PJ_TEST_DATABASE_URL=postgres://postgres:pjtest@localhost:55434/pj_test npx jest services/messaging --runInBand
 * The text-message provider is a stub: no test can send an SMS.
 */
import { Client } from "pg"

const url = process.env.PJ_TEST_DATABASE_URL
if (url && !/localhost|127\.0\.0\.1/.test(url)) throw new Error("Refusing to run against a database that is not local")
if (url) process.env.DATABASE_URL = url

const sendOtp = jest.fn()
jest.mock("../msg91-otp", () => ({ isProviderConfigured: () => true, sendOtp: (...a: unknown[]) => sendOtp(...a), verifyOtp: jest.fn() }))
jest.mock("../rate-limit", () => ({ reserveSend: async () => ({ ok: true }), releaseSend: async () => undefined, countAttempt: jest.fn(), clearAttempts: jest.fn(), attemptsRemaining: jest.fn() }))
jest.mock("../purge-throttle", () => ({ maybePurgeAttemptLog: () => undefined }))
jest.mock("../../crossfriend/customer-session", () => ({ issueCustomerSession: jest.fn() }))
jest.mock("../../wallet/signup-bonus", () => ({ issueSignupBonus: jest.fn() }))
const pushed: string[] = []
jest.mock("../team-push", () => ({ pushToTeam: async (_: unknown, p: { tag: string }) => void pushed.push(p.tag) }))

import { getBakerNetworkDbPool } from "../../baker-network/db"
import { samplesBackTomorrow } from "../../support/sample-campaigns"
import { checkBalance, isBalanceError, otpPurpose, raiseAlert, watchSend, watchVerified } from "../otp-guard"
import { OTP_GUARD_DOWN_SQL, OTP_GUARD_SQL } from "../otp-guard-sql"
import { handleOtpSend } from "../otp-endpoints"

describe("pure rules", () => {
  it("recognises MSG91's own wording for an empty balance, and nothing else", () => {
    expect(isBalanceError("sendOtp: error — Insufficient Balance to process request")).toBe(true)
    expect(isBalanceError("sendOtp: error — template not approved")).toBe(false)
    expect(isBalanceError(null)).toBe(false)
  })
  it("treats anything but exactly 'sample' as ordinary sign-in", () => {
    expect(otpPurpose("sample")).toBe("sample")
    for (const v of [undefined, "login", "SAMPLE", 1, { a: 1 }]) expect(otpPurpose(v)).toBe("login")
  })
})

const d = url ? describe : describe.skip
d("with a database", () => {
  let c: Client
  const CAMP = "11111111-1111-4111-8111-111111111111"
  const q = (sql: string, p: unknown[] = []) => c.query(sql, p).then((r) => r.rows)
  const open = () => q(`SELECT kind, occurrences FROM crossfriend.otp_alerts WHERE resolved_at IS NULL ORDER BY kind`)
  const settle = () => new Promise((r) => setTimeout(r, 150))
  const attempt = (n: number, o: { ago?: string; status?: string; purpose?: string } = {}) =>
    q(
      `INSERT INTO crossfriend.otp_attempts (mobile, flow_key, status, purpose, requested_at, expires_at)
       SELECT '98' || lpad(g::text, 8, '0'), 'pranajiva_login', $2, $3, NOW() - $4::interval, NOW() + INTERVAL '1 day' FROM generate_series(1, $1::int) g`,
      [n, o.status ?? "sent", o.purpose ?? "login", o.ago ?? "0"]
    )
  const claim = (n: number, at = "NOW()") =>
    q(`INSERT INTO support.sample_requests (campaign_id, created_at) SELECT $1::uuid, ${at} FROM generate_series(1, $2::int)`, [CAMP, n])
  const send = async (purpose?: string) => {
    const out: { code: number; body: any } = { code: 0, body: null }
    const res: any = { status: (s: number) => ((out.code = s), res), json: (b: unknown) => ((out.body = b), res) }
    await handleOtpSend({ body: { mobile: "9876543210", brand: "pranajiva", purpose } } as any, res)
    await settle()
    return out
  }

  beforeAll(async () => {
    c = new Client({ connectionString: url })
    await c.connect()
    await c.query(`
      DROP SCHEMA IF EXISTS crossfriend CASCADE; DROP SCHEMA IF EXISTS support CASCADE;
      CREATE SCHEMA crossfriend; CREATE SCHEMA support;
      CREATE TABLE crossfriend.otp_attempts (id uuid primary key default gen_random_uuid(), mobile varchar(15) not null, flow_key varchar(64) not null,
        status varchar(24) not null default 'requested', provider_error text, provider_request_id varchar(120), sender_header varchar(16), provider_template_id varchar(64),
        verify_attempts smallint not null default 0, last_failure_kind varchar(32), requested_at timestamptz not null default now(), sent_at timestamptz,
        verified_at timestamptz, updated_at timestamptz not null default now(), expires_at timestamptz not null);
      CREATE TABLE crossfriend.sms_templates (id uuid primary key default gen_random_uuid(), label text, sender_header text, dlt_template_id text, provider_template_id text, is_active boolean);
      CREATE TABLE crossfriend.message_flows (flow_key text primary key, label text, otp_length int, otp_ttl_seconds int, max_attempts int, resend_cooldown_seconds int, daily_send_limit int, is_enabled boolean, template_id uuid);
      WITH t AS (INSERT INTO crossfriend.sms_templates (label, sender_header, dlt_template_id, provider_template_id, is_active) VALUES ('t','H','1','2',true) RETURNING id)
        INSERT INTO crossfriend.message_flows SELECT 'pranajiva_login','l',6,600,5,30,10,true,id FROM t;
      CREATE TABLE support.sample_campaigns (id uuid primary key, brand text default 'pranajiva', name text, offer_text text, state text, total_cap int, daily_cap int, starts_on date, ends_on date, created_at timestamptz default now());
      CREATE TABLE support.sample_campaign_products (campaign_id uuid, product_handle text);
      CREATE TABLE support.sample_requests (id uuid default gen_random_uuid(), campaign_id uuid, created_at timestamptz default now(), released_at timestamptz);
      INSERT INTO crossfriend.otp_attempts (mobile, flow_key, expires_at) VALUES ('9000000000', 'pranajiva_login', now() + interval '1 day');`)
    await c.query(OTP_GUARD_SQL)
    await c.query(OTP_GUARD_SQL)
  })
  afterAll(async () => {
    await c.end()
    await getBakerNetworkDbPool().end()
  })
  beforeEach(async () => {
    await c.query(`TRUNCATE crossfriend.otp_attempts, crossfriend.otp_alerts, support.sample_requests, support.sample_campaigns, support.sample_campaign_products;
      UPDATE crossfriend.otp_guard_settings SET sample_codes_per_day = 40, unusual_per_hour = 30, low_balance_at = 200, balance = NULL, balance_trusted = false`)
    await q(`INSERT INTO support.sample_campaigns (id, name, state, total_cap, daily_cap) VALUES ($1, 'Pilot', 'active', 100, 10)`, [CAMP])
    await q(`INSERT INTO support.sample_campaign_products VALUES ($1, 'herbal-body-ubtan')`, [CAMP])
    sendOtp.mockReset().mockResolvedValue({ ok: true, requestId: "r" })
    pushed.length = 0
  })

  it("sends a sample code while samples are left, and records which page asked", async () => {
    expect((await send("sample")).code).toBe(200)
    expect(await q(`SELECT purpose FROM crossfriend.otp_attempts`)).toEqual([{ purpose: "sample" }])
  })

  it("sends no sample code once today's samples are claimed; ordinary sign-in still works", async () => {
    await claim(10)
    const r = await send("sample")
    expect([r.code, r.body.samplesUnavailable, sendOtp.mock.calls.length]).toEqual([409, true, 0])
    expect(await samplesBackTomorrow()).toBe(true)
    expect((await send()).code).toBe(200)
  })

  it("says 'ended', not 'tomorrow', when the whole campaign is claimed", async () => {
    await claim(100, "NOW() - INTERVAL '3 days'")
    expect((await send("sample")).code).toBe(409)
    expect(await samplesBackTomorrow()).toBe(false)
  })

  it("stops at the sample allowance without counting other sign-ins or failed sends", async () => {
    await q(`UPDATE crossfriend.otp_guard_settings SET sample_codes_per_day = 3`)
    await attempt(20)
    await attempt(5, { purpose: "sample", status: "send_failed" })
    await attempt(2, { purpose: "sample" })
    expect((await send("sample")).code).toBe(200)
    expect((await send("sample")).code).toBe(409)
    expect((await send()).code).toBe(200)
    expect(pushed).toEqual(["sms-sample_codes_used_up"])
  })

  it("opens one alert and one push for an empty balance, then pauses samples but still tries customers", async () => {
    sendOtp.mockResolvedValue({ ok: false, error: "sendOtp: error — Insufficient Balance to process request" })
    for (let i = 0; i < 3; i++) expect((await send()).code).toBe(502)
    expect(await open()).toEqual([{ kind: "balance_empty", occurrences: 3 }])
    expect(pushed).toEqual(["sms-balance_empty"])
    const before = sendOtp.mock.calls.length
    expect((await send("sample")).code).toBe(409)
    expect(sendOtp.mock.calls.length).toBe(before)
    await send()
    expect(sendOtp.mock.calls.length).toBe(before + 1)
  })

  it("closes the empty-balance alert only when a code sent afterwards is entered", async () => {
    await attempt(1, { ago: "5 minutes", status: "verified" })
    await q(`UPDATE crossfriend.otp_attempts SET verified_at = NOW()`)
    await raiseAlert("balance_empty", "x")
    await watchVerified("9800000001", "pranajiva_login")
    expect((await open()).length).toBe(1)
    await q(`UPDATE crossfriend.otp_attempts SET requested_at = NOW() + INTERVAL '1 second'`)
    await watchVerified("9800000001", "pranajiva_login")
    expect(await open()).toEqual([])
  })

  it("flags an unusual hour once, and stays quiet for an hour after someone deals with it", async () => {
    await attempt(29)
    await watchSend({ ok: true })
    expect(await open()).toEqual([])
    await attempt(1)
    await watchSend({ ok: true })
    await watchSend({ ok: true })
    expect(await open()).toEqual([{ kind: "unusual_volume", occurrences: 2 }])
    await q(`UPDATE crossfriend.otp_alerts SET resolved_at = NOW()`)
    await watchSend({ ok: true })
    expect(await open()).toEqual([])
    expect(pushed).toEqual(["sms-unusual_volume"])
  })

  it("flags codes nobody enters, but not while they are fresh or if one was used", async () => {
    await attempt(8, { ago: "5 minutes" })
    await watchSend({ ok: true })
    expect(await open()).toEqual([])
    await q(`UPDATE crossfriend.otp_attempts SET requested_at = NOW() - INTERVAL '3 hours'`)
    await watchSend({ ok: true })
    expect(await open()).toEqual([{ kind: "codes_not_used", occurrences: 1 }])
    await q(`DELETE FROM crossfriend.otp_alerts`)
    await q(`UPDATE crossfriend.otp_attempts SET status = 'verified' WHERE mobile = '9800000001'`)
    await watchSend({ ok: true })
    expect(await open()).toEqual([])
  })

  it("a balance reading only warns: 0 or a failed reading is unknown, and no reading pauses samples", async () => {
    const trusted = async () => (await q(`SELECT balance_trusted AS t FROM crossfriend.otp_guard_settings`))[0].t
    await checkBalance(async () => 0)
    expect(await open()).toEqual([])
    await checkBalance(async () => 900)
    expect(await trusted()).toBe(true)
    await checkBalance(async () => 0)
    expect([await trusted(), await open()]).toEqual([false, []])
    expect((await send("sample")).code).toBe(200)
    await checkBalance(async () => 150)
    expect(await open()).toEqual([{ kind: "balance_low", occurrences: 1 }])
    expect((await send("sample")).code).toBe(200)
    await checkBalance(async () => null)
    expect([await trusted(), (await open()).length]).toEqual([false, 1])
    await checkBalance(async () => 5000)
    expect(await open()).toEqual([])
  })

  it("sends no sample code if the check itself fails, while sign-in carries on", async () => {
    await c.query(`ALTER TABLE crossfriend.otp_alerts RENAME TO otp_alerts_x`)
    const quiet = jest.spyOn(console, "error").mockImplementation(() => undefined)
    expect((await send("sample")).code).toBe(409)
    expect((await send()).code).toBe(200)
    quiet.mockRestore()
    await c.query(`ALTER TABLE crossfriend.otp_alerts_x RENAME TO otp_alerts`)
  })

  it("rolls back and comes back cleanly", async () => {
    await c.query(OTP_GUARD_DOWN_SQL)
    await c.query(OTP_GUARD_SQL)
    expect((await q(`SELECT count(*)::int AS n FROM crossfriend.otp_guard_settings`))[0].n).toBe(1)
  })
})
