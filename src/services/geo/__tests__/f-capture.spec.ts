import { close, db, rebuild, reset, siteId, token } from "../__testkit__"
import { runMetrics } from "../admin"
import { attachScreenshot, captureAnswer, closeCapture, parseSources, startCapture, voidCapture } from "../capture"
import { computeMetrics, type MetricRow } from "../metrics"
import { createRun, monthHeld, planRun } from "../plan"
import { fakeCalls } from "../providers/fake"
import { runGeo } from "../runner"

/** Suite F — answers captured by hand from consumer apps: immutable evidence, same analysis, reported apart. */

let pj: string
let cf: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  cf = await siteId("crossfriend")
})
beforeEach(() => reset())
afterAll(close)

const BY = "33333333-3333-4333-8333-333333333333"
const BUDDHIST = "Pranajiva is a Sanskrit term in Buddhist philosophy for the life force of a being."
const BRAND = "For herbal hair wash powders, PranaJiva sells a reetha, shikakai and amla blend online.\n\nOther options include Nat Habit."
const SOURCES = "1. PranaJiva Herbal Hair Wash — https://www.pranajiva.in/shop/herbal-hair-wash?utm_source=chatgpt.com\nNat Habit https://nathabit.in/hair\nno url on this line"

const session = (keys = ["PJ-01", "PJ-07"], app = "chatgpt") => startCapture(pj, { app, keys, note: "Logged out, fresh chat, Delhi" }, BY)
const save = (runId: string, key: string, answer: string, extra: Record<string, unknown> = {}) =>
  captureAnswer(pj, runId, { key, answer, model: "GPT-5", observedAt: new Date(Date.now() - 60_000).toISOString(), searched: true, sources: SOURCES, ...extra }, BY)

describe("capture sessions", () => {
  it("freeze the chosen questions, send nothing and spend nothing", async () => {
    const s = await session()
    expect(s.questions).toBe(2)
    const { rows } = await db().query(`SELECT trigger, status, planned, max_cost::float, config, prompts FROM geo.runs WHERE id = $1`, [s.runId])
    expect(rows[0]).toMatchObject({ trigger: "capture", status: "running", planned: 2, max_cost: 0 })
    expect(rows[0].config).toMatchObject({ provider: "chatgpt", mode: "app", brandDomains: ["pranajiva.in"], note: "Logged out, fresh chat, Delhi" })
    expect(rows[0].prompts.map((p: any) => p.key)).toEqual(["PJ-01", "PJ-07"])
    await save(s.runId, "PJ-07", BRAND)
    expect(await runGeo()).toEqual({ sent: 0 })
    expect(fakeCalls).toHaveLength(0)
    expect((await monthHeld(db(), pj)).held).toBe(0)
  })

  it("refuse unknown apps, questions and other sites' sessions", async () => {
    await expect(startCapture(pj, { app: "bing" }, BY)).rejects.toThrow(/Choose the app/)
    await expect(startCapture(pj, { app: "gemini", keys: ["PJ-99"] }, BY)).rejects.toThrow(/PJ-99/)
    const s = await session(["PJ-01"])
    await expect(save(s.runId, "PJ-07", BRAND)).rejects.toThrow(/not part of this capture session/)
    await expect(captureAnswer(cf, s.runId, { key: "PJ-01", answer: BRAND }, BY)).rejects.toThrow(/not found/)
  })
})

describe("a captured answer", () => {
  it("is stored complete with its fingerprint, app, model, time and observer — and goes through the same analysis", async () => {
    const s = await session()
    const seenAt = new Date(Date.now() - 3_600_000).toISOString()
    const r = await save(s.runId, "PJ-07", BRAND, { observedAt: seenAt })
    expect(r.brandEntity).toBe("brand")
    const { rows } = await db().query(`SELECT * FROM geo.requests WHERE id = $1`, [r.requestId])
    const q = rows[0]
    expect(q).toMatchObject({ mode: "app", provider: "chatgpt", model: "GPT-5", observer: BY, state: "succeeded", answer: BRAND, search_observed: true, citations_supported: true, brand_mentioned: true, brand_entity: "brand", extractor_version: "entity-v1" })
    expect(new Date(q.observed_at).toISOString()).toBe(seenAt)
    expect(q.answer_sha256).toBe(require("crypto").createHash("sha256").update(BRAND, "utf8").digest("hex"))
    expect(Number(q.actual_cost)).toBe(0)
    const { rows: c } = await db().query(`SELECT kind, host, owned, title FROM geo.citations WHERE request_id = $1 ORDER BY host`, [r.requestId])
    expect(c).toEqual([
      { kind: "inline", host: "nathabit.in", owned: false, title: "Nat Habit" },
      { kind: "inline", host: "pranajiva.in", owned: true, title: "PranaJiva Herbal Hair Wash" },
    ])
  })

  it("reads a Buddhist-term answer as another meaning, exactly as for API answers", async () => {
    const s = await session()
    expect((await save(s.runId, "PJ-01", BUDDHIST, { sources: "" })).brandEntity).toBe("other")
  })

  it("cannot be changed afterwards — answer, app, model, time, observer or sources-shown", async () => {
    const s = await session()
    const { requestId } = await save(s.runId, "PJ-07", BRAND)
    for (const set of ["answer = 'x'", "model = 'GPT-4o'", "provider = 'gemini'", "observed_at = NOW()", "observer = 'someone'", "search_observed = false", "answer_sha256 = repeat('0', 64)"])
      await expect(db().query(`UPDATE geo.requests SET ${set} WHERE id = $1`, [requestId])).rejects.toThrow(/not allowed/)
    await expect(db().query(`DELETE FROM geo.requests WHERE id = $1`, [requestId])).rejects.toThrow(/not allowed/)
  })

  it("keeps the model 'not shown' when the app does not show one, and checks the time it was seen", async () => {
    const s = await session()
    const { requestId } = await save(s.runId, "PJ-07", BRAND, { model: "" })
    expect((await db().query(`SELECT model FROM geo.requests WHERE id = $1`, [requestId])).rows[0].model).toBe("not shown")
    await expect(save(s.runId, "PJ-01", BRAND, { observedAt: new Date(Date.now() + 3_600_000).toISOString() })).rejects.toThrow(/future/)
    await expect(save(s.runId, "PJ-01", BRAND, { observedAt: "yesterday-ish" })).rejects.toThrow(/not valid/)
    await expect(save(s.runId, "PJ-01", "   ")).rejects.toThrow(/complete answer/)
  })

  it("is captured once per question per session; a mistake is voided (recorded) and captured again", async () => {
    const s = await session()
    const first = await save(s.runId, "PJ-07", BRAND)
    await expect(save(s.runId, "PJ-07", BRAND)).rejects.toThrow(/already captured/)
    await expect(voidCapture(pj, first.requestId, "", BY)).rejects.toThrow(/why/)
    await voidCapture(pj, first.requestId, "Pasted from the wrong chat", BY)
    const again = await save(s.runId, "PJ-07", BUDDHIST, { sources: "" })
    const { rows } = await db().query(`SELECT replicate, state, answer FROM geo.requests WHERE run_id = $1 ORDER BY replicate`, [s.runId])
    expect(rows.map((r) => [r.replicate, r.state])).toEqual([
      [1, "cancelled"],
      [2, "succeeded"],
    ])
    expect(rows[0].answer).toBe(BRAND)
    const { rows: c } = await db().query(`SELECT field, to_value, reason, actor FROM geo.corrections WHERE request_id = $1`, [first.requestId])
    expect(c[0]).toEqual({ field: "capture", to_value: "void", reason: "Pasted from the wrong chat", actor: BY })
    expect(again.brandEntity).toBe("other")
  })

  it("takes sources a line at a time, with titles, ignoring lines without a URL", () => {
    expect(parseSources(SOURCES)).toEqual([
      { kind: "inline", url: "https://www.pranajiva.in/shop/herbal-hair-wash?utm_source=chatgpt.com", title: "PranaJiva Herbal Hair Wash" },
      { kind: "inline", url: "https://nathabit.in/hair", title: "Nat Habit" },
    ])
  })
})

describe("screenshots", () => {
  const shot = (siteId: string, requestId: string, over: Record<string, unknown> = {}) =>
    attachScreenshot(siteId, requestId, { key: `geo/evidence/${siteId}/${requestId}/11111111-2222-4333-8444-555555555555.png`, contentType: "image/png", bytes: 120_000, sha256: "a".repeat(64), ...over }, BY)

  it("are recorded with their fingerprint, only under the answer's own evidence path, and kept", async () => {
    const s = await session()
    const { requestId } = await save(s.runId, "PJ-07", BRAND)
    await shot(pj, requestId)
    await expect(shot(pj, requestId, { key: `geo/evidence/${pj}/someone-else/11111111-2222-4333-8444-555555555555.png` })).rejects.toThrow(/where evidence belongs/)
    await expect(shot(pj, requestId, { key: `geo/evidence/${pj}/${requestId}/11111111-2222-4333-8444-666666666666.gif`, contentType: "image/gif" })).rejects.toThrow()
    await expect(shot(pj, requestId, { key: `geo/evidence/${pj}/${requestId}/11111111-2222-4333-8444-777777777777.png`, bytes: 9 * 1024 * 1024 })).rejects.toThrow(/8 MB/)
    await expect(shot(pj, requestId, { key: `geo/evidence/${pj}/${requestId}/11111111-2222-4333-8444-888888888888.png`, sha256: "nope" })).rejects.toThrow(/fingerprint/)
    await expect(shot(cf, requestId)).rejects.toThrow(/not found/)
    const { rows } = await db().query(`SELECT sha256, bytes, uploaded_by FROM geo.attachments WHERE request_id = $1`, [requestId])
    expect(rows).toEqual([{ sha256: "a".repeat(64), bytes: 120_000, uploaded_by: BY }])
    await expect(db().query(`UPDATE geo.attachments SET sha256 = repeat('b', 64)`)).rejects.toThrow(/not allowed/)
    await expect(db().query(`DELETE FROM geo.attachments`)).rejects.toThrow(/not allowed/)
  })

  it("are limited to five per answer, and only for captured answers", async () => {
    const s = await session()
    const { requestId } = await save(s.runId, "PJ-07", BRAND)
    for (let i = 0; i < 5; i++) await shot(pj, requestId, { key: `geo/evidence/${pj}/${requestId}/11111111-2222-4333-8444-00000000000${i}.png` })
    await expect(shot(pj, requestId, { key: `geo/evidence/${pj}/${requestId}/11111111-2222-4333-8444-000000000009.png` })).rejects.toThrow(/At most 5/)
    const api = await createRun({ siteId: pj, keys: ["PJ-01"], clientToken: token(), confirmedMaxCost: 9, by: "t" })
    await runGeo()
    const { rows } = await db().query(`SELECT id FROM geo.requests WHERE run_id = $1`, [api.runId])
    await expect(shot(pj, rows[0].id, { key: `geo/evidence/${pj}/${rows[0].id}/11111111-2222-4333-8444-555555555555.png` })).rejects.toThrow(/not found/)
  })
})

describe("reported apart from the API", () => {
  it("a capture session has its own numbers, by app, whatever model label the app showed", async () => {
    const s = await session(["PJ-01", "PJ-07", "PJ-13"])
    await save(s.runId, "PJ-01", BUDDHIST, { sources: "" })
    await save(s.runId, "PJ-07", BRAND, { model: "GPT-5 Thinking" })
    expect(await closeCapture(pj, s.runId)).toEqual({ status: "partial", captured: 2, planned: 3 })
    const m = await runMetrics(pj, s.runId)
    expect(m.coverage).toEqual({ num: 2, den: 3, pct: 66.7 })
    expect(m.branded).toMatchObject({ mention: { num: 0, den: 1, pct: 0 }, otherMeaning: 1 })
    expect(m.nonBranded.mention).toEqual({ num: 1, den: 1, pct: 100 })
    expect(m.nonBranded.citation).toEqual({ num: 1, den: 1, pct: 100 })
    await expect(save(s.runId, "PJ-13", BRAND)).rejects.toThrow(/closed/)
  })

  it("API and consumer-app answers are never counted together", () => {
    const row = (mode: string, provider: string): MetricRow => ({
      state: "succeeded",
      provider,
      model: "m",
      mode,
      branded: false,
      hasAnswer: true,
      brandMentioned: false,
      brandEntity: null,
      searchObserved: true,
      citationsSupported: true,
      citesOwn: false,
    })
    expect(() => computeMetrics([row("api", "openai"), row("app", "chatgpt")])).toThrow(/consumer app/)
    expect(() => computeMetrics([row("app", "chatgpt"), row("app", "gemini")])).toThrow(/more than one/)
    expect(() => computeMetrics([row("app", "chatgpt"), { ...row("app", "chatgpt"), model: "GPT-4o" }])).not.toThrow()
  })

  it("a capture session cannot be retried through the API", async () => {
    const s = await session(["PJ-01"])
    await expect(planRun({ siteId: pj, retryOf: s.runId })).rejects.toThrow(/capture the question again/)
  })
})
