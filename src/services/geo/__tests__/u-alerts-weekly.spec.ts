import { close, db, rebuild, reset, siteId } from "../__testkit__"
import { alertsView, evaluateConditions, saveAlertSettings, setAlertStatus, syncAlerts } from "../alerts"
import { searchConnections, snapshotWeekly, weeklyReport } from "../weekly"

/** Suite U — Sprint 3F: alerts (off by default, deduplicated, auto-resolving) and the weekly report (N/A, never zero). */

let pj: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
})
afterAll(close)
beforeEach(async () => {
  await reset({ provider: "openai", model: "gpt-4.1-mini", approvedProviders: ["openai"], monthlyCapUsd: 10, runCapUsd: 2.5, prices: { "openai:gpt-4.1-mini": { input: 0.4, output: 1.6, perSearchCall: 10, checkedOn: "2026-01-01", source: "t" } } })
  await db().query(`UPDATE seo.sites SET settings = settings #- '{geo,alerts}' WHERE id = $1`, [pj])
  process.env.GEO_OPENAI_API_KEY = "sk-test-key-for-alerts-0000000000"
})

const BY = "44444444-4444-4444-8444-444444444444"
const NOW = new Date("2026-12-10T00:00:00Z")

it("off by default: a live preview, nothing stored", async () => {
  const v = await alertsView(pj)
  expect(v.settings.enabled).toBe(false)
  expect(v.preview?.map((c) => c.key)).toContain("price:openai:gpt-4.1-mini")
  expect(await syncAlerts(pj, NOW)).toMatchObject({ enabled: false })
  expect((await db().query(`SELECT COUNT(*)::int AS n FROM geo.alerts`)).rows[0].n).toBe(0)
})

it("on: one row per issue however often it is seen; cleared issues resolve themselves; a person's resolution needs a reason", async () => {
  await saveAlertSettings(pj, { enabled: true }, BY)
  expect(await syncAlerts(pj, NOW)).toMatchObject({ enabled: true, opened: 1, resolved: 0 })
  expect(await syncAlerts(pj, NOW)).toMatchObject({ opened: 0, updated: 1 })
  const { rows } = await db().query(`SELECT dedupe_key, occurrences, status FROM geo.alerts`)
  expect(rows).toEqual([{ dedupe_key: "price:openai:gpt-4.1-mini", occurrences: 2, status: "open" }])
  delete process.env.GEO_OPENAI_API_KEY
  expect((await evaluateConditions(pj, NOW)).map((c) => c.key).sort()).toEqual(["key:openai", "price:openai:gpt-4.1-mini"])
  await syncAlerts(pj, NOW)
  const keyAlert = (await db().query(`SELECT id FROM geo.alerts WHERE dedupe_key = 'key:openai'`)).rows[0].id
  await expect(setAlertStatus(pj, keyAlert, "resolved", "", BY)).rejects.toThrow(/how it was resolved/)
  await setAlertStatus(pj, keyAlert, "acknowledged", "", BY)
  /* The price is checked again: that alert resolves itself; the key one stays (acknowledged, still true). */
  await db().query(`UPDATE seo.sites SET settings = jsonb_set(settings, '{geo,prices,openai:gpt-4.1-mini,checkedOn}', '"2026-12-01"') WHERE id = $1`, [pj])
  expect(await syncAlerts(pj, NOW)).toMatchObject({ resolved: 1 })
  expect((await db().query(`SELECT dedupe_key, status, resolved_by FROM geo.alerts ORDER BY dedupe_key`)).rows).toEqual([
    { dedupe_key: "key:openai", status: "acknowledged", resolved_by: null },
    { dedupe_key: "price:openai:gpt-4.1-mini", status: "resolved", resolved_by: "system" },
  ])
  /* Seen again after resolving: a new row, the old one kept as history. */
  await db().query(`UPDATE seo.sites SET settings = jsonb_set(settings, '{geo,prices,openai:gpt-4.1-mini,checkedOn}', '"2026-01-01"') WHERE id = $1`, [pj])
  await syncAlerts(pj, NOW)
  expect((await db().query(`SELECT status FROM geo.alerts WHERE dedupe_key = 'price:openai:gpt-4.1-mini' ORDER BY first_seen_at, status`)).rows.map((r) => r.status).sort()).toEqual(["open", "resolved"])
})

it("the weekly report: N/A where there is no data, the blockers in words, frozen with a reason after the first revision", async () => {
  const r = await weeklyReport(pj, NOW)
  expect(r.engines).toEqual([])
  expect(r.search).toEqual({ google: null, bing: null })
  expect(r.crawlers).toMatchObject({ countingSince: null, recent: 0, prev: null })
  expect(r.competitors.approved).toBe(0)
  expect(r.blockers.join(" ")).toMatch(/schedule is off/)
  expect(r.blockers.join(" ")).toMatch(/No Gemini bill/)
  expect(r.blockers.join(" ")).toMatch(/Google Search Console credentials are not configured/)
  expect(r.blockers.join(" ")).toMatch(/No Bing Webmaster API key/)
  expect(r.alerts).toBeNull()
  expect((await snapshotWeekly(pj, "", BY, NOW)).revision).toBe(1)
  await expect(snapshotWeekly(pj, "", BY, NOW)).rejects.toThrow(/Say why/)
  expect((await snapshotWeekly(pj, "Recalculated after the Google import", BY, NOW)).revision).toBe(2)
})

it("search connection readiness is worked out live: credential, switch, last import", async () => {
  const saved = { e: process.env.SEO_GOOGLE_CLIENT_EMAIL, k: process.env.SEO_GOOGLE_PRIVATE_KEY, g: process.env.GOOGLE_DRIVE_CLIENT_EMAIL, gk: process.env.GOOGLE_DRIVE_PRIVATE_KEY, b: process.env.SEO_BING_WEBMASTER_API_KEY }
  for (const k of ["SEO_GOOGLE_CLIENT_EMAIL", "SEO_GOOGLE_PRIVATE_KEY", "GOOGLE_DRIVE_CLIENT_EMAIL", "GOOGLE_DRIVE_PRIVATE_KEY", "SEO_BING_WEBMASTER_API_KEY"]) delete process.env[k]
  await db().query(`DELETE FROM seo.search_syncs`)
  await db().query(`DELETE FROM seo.connector_keys`)
  await db().query(`UPDATE seo.sites SET settings = settings #- '{search}' WHERE id = $1`, [pj])
  try {
    const state = async () => Object.fromEntries((await searchConnections(pj)).map((c) => [c.source, c.state]))
    expect(await state()).toEqual({ google: "not_configured", bing: "not_configured" })
    process.env.SEO_GOOGLE_CLIENT_EMAIL = "sa@example.iam.gserviceaccount.com"
    process.env.SEO_GOOGLE_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----"
    process.env.SEO_BING_WEBMASTER_API_KEY = "bing-test-key-000000000000"
    expect(await state()).toEqual({ google: "off", bing: "off" })
    await db().query(`UPDATE seo.sites SET settings = jsonb_set(COALESCE(settings, '{}'), '{search}', '{"google":{"enabled":true},"bing":{"enabled":true}}') WHERE id = $1`, [pj])
    expect(await state()).toEqual({ google: "awaiting_first_import", bing: "awaiting_first_import" })
    await db().query(
      `INSERT INTO seo.search_syncs (site_id, source, trigger, status, error, started_at, finished_at) VALUES
        ($1, 'google', 'manual', 'failed', 'Google did not issue a token (400 invalid_grant).', NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day'),
        ($1, 'google', 'schedule', 'done', NULL, NOW(), NOW()),
        ($1, 'bing', 'schedule', 'failed', 'Bing refused the request (401).', NOW(), NOW())`,
      [pj]
    )
    const c = await searchConnections(pj)
    expect(c.map((x) => [x.source, x.state])).toEqual([["google", "ready"], ["bing", "failing"]])
    expect(c[1].note).toMatch(/401/)
    const r = await weeklyReport(pj, NOW)
    expect(r.blockers.some((b) => /Bing.*failed/.test(b))).toBe(true)
    expect(r.blockers.some((b) => /Google/.test(b))).toBe(false)
  } finally {
    for (const [k, v] of Object.entries({ SEO_GOOGLE_CLIENT_EMAIL: saved.e, SEO_GOOGLE_PRIVATE_KEY: saved.k, GOOGLE_DRIVE_CLIENT_EMAIL: saved.g, GOOGLE_DRIVE_PRIVATE_KEY: saved.gk, SEO_BING_WEBMASTER_API_KEY: saved.b }))
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
  }
})
