import { close, db, makeDue, rebuild, reset, setGeo, siteId, token } from "../__testkit__"
import { createRun, monthHeld, planRun } from "../plan"
import { setProviderForTests } from "../providers"
import { fakeCalls } from "../providers/fake"
import { OPENAI_CAPABILITIES } from "../providers/openai"
import { cancelRun, runGeo } from "../runner"
import type { Provider, ProviderResult } from "../types"

/** Suite D — queue and spend: no duplicate sends, bounded retries, caps, reservations held, cancellation, nothing runs on its own. */

let site: string
beforeAll(async () => {
  await rebuild()
  site = await siteId()
})
beforeEach(() => reset())
afterAll(close)

/** A provider that answers from a script and counts its calls. */
function scripted(results: Array<ProviderResult | (() => ProviderResult)>): Provider & { calls: number } {
  const p = {
    id: "fake" as const,
    mode: "api" as const,
    capabilities: OPENAI_CAPABILITIES,
    citations: true,
    calls: 0,
    needsKey: false,
    unavailable: () => null,
    async call() {
      const r = results[Math.min(p.calls, results.length - 1)]
      p.calls++
      return typeof r === "function" ? r() : r
    },
  }
  setProviderForTests("fake", p)
  return p
}
const ok = (over: Partial<Extract<ProviderResult, { ok: true }>> = {}): ProviderResult => ({
  ok: true,
  status: "succeeded",
  answer: "An answer.",
  actualModel: "x",
  requestId: "r",
  searchObserved: true,
  evidence: [],
  usage: { inputTokens: 1000, outputTokens: 200, searchCalls: 1 },
  ...over,
})
const PER = 0.054 // the reservation per request under the seeded limits and prices

const start = (keys: string[], extra: Record<string, unknown> = {}) => createRun({ siteId: site, keys, clientToken: token(), confirmedMaxCost: 99, by: "t", ...extra })
const requests = async (runId: string) =>
  (
    await db().query(
      `SELECT r.id, r.state, r.attempts, r.reserved_cost::float, r.actual_cost::float, r.error_code, r.attempt_log, r.not_before, r.retry_of
         FROM geo.requests r JOIN geo.prompt_versions v ON v.id = r.prompt_version_id JOIN geo.prompts p ON p.id = v.prompt_id
        WHERE r.run_id = $1 ORDER BY r.replicate, p.key`,
      [runId]
    )
  ).rows
const run = async (runId: string) => (await db().query(`SELECT status, cost::float, trigger, retry_of FROM geo.runs WHERE id = $1`, [runId])).rows[0]

describe("no duplicates", () => {
  it("the same confirmation twice is one run", async () => {
    const t = token()
    const a = await createRun({ siteId: site, keys: ["PJ-01", "PJ-07"], clientToken: t, confirmedMaxCost: 99, by: "t" })
    const b = await createRun({ siteId: site, keys: ["PJ-01", "PJ-07"], clientToken: t, confirmedMaxCost: 99, by: "t" })
    expect(b).toMatchObject({ runId: a.runId, existing: true })
    const { rows } = await db().query(`SELECT COUNT(*)::int AS n FROM geo.requests`)
    expect(rows[0].n).toBe(2)
  })

  it("two runners at once send each request exactly once", async () => {
    const p = scripted([ok()])
    const r = await start(["PJ-01", "PJ-06", "PJ-07", "PJ-08", "PJ-09"])
    const [x, y] = await Promise.all([runGeo(), runGeo()])
    expect([x, y].filter((v) => v === null)).toHaveLength(1)
    expect(p.calls).toBe(5)
    expect((await requests(r.runId)).every((q) => q.state === "succeeded" && q.attempts === 1)).toBe(true)
    expect(await runGeo()).toEqual({ sent: 0 })
    expect(p.calls).toBe(5)
  })

  it("the database refuses a second copy of the same logical request", async () => {
    const r = await start(["PJ-07"])
    await expect(
      db().query(
        `INSERT INTO geo.requests (run_id, site_id, prompt_version_id, provider, mode, model, replicate, reserved_cost)
         SELECT run_id, site_id, prompt_version_id, provider, mode, model, replicate, reserved_cost FROM geo.requests WHERE run_id = $1`,
        [r.runId]
      )
    ).rejects.toMatchObject({ code: "23505" })
  })
})

describe("retries", () => {
  it("retries a transient error at most maxAttempts times, honouring Retry-After, at no cost", async () => {
    const p = scripted([{ ok: false, retry: "transient", code: "rate_limited", message: "429", retryAfterMs: 120_000 }])
    const r = await start(["PJ-07"])
    await runGeo()
    let [q] = await requests(r.runId)
    expect(q.state).toBe("retry_wait")
    expect(new Date(q.not_before).getTime() - Date.now()).toBeGreaterThan(110_000)
    await makeDue()
    await runGeo()
    await makeDue()
    await runGeo()
    await makeDue()
    await runGeo()
    ;[q] = await requests(r.runId)
    expect(p.calls).toBe(3)
    expect(q).toMatchObject({ state: "failed", attempts: 3, actual_cost: 0 })
    expect(q.attempt_log).toHaveLength(3)
    expect(await run(r.runId)).toMatchObject({ status: "failed", cost: 0 })
  })

  it("a rejected key fails once and skips the rest of the run instead of hammering the provider", async () => {
    const p = scripted([{ ok: false, retry: "never", code: "invalid_api_key", message: "The GEO OpenAI key was rejected.", stopProvider: true }])
    const r = await start(["PJ-01", "PJ-06", "PJ-07"])
    await runGeo()
    expect(p.calls).toBe(1)
    const qs = await requests(r.runId)
    expect(qs.map((q) => q.state)).toEqual(["failed", "skipped", "skipped"])
    expect(qs.every((q) => q.actual_cost === 0)).toBe(true)
    expect(await run(r.runId)).toMatchObject({ status: "failed", cost: 0 })
  })
})

describe("budget", () => {
  it("refuses a run whose maximum is above the per-run cap — nothing is created or sent", async () => {
    await setGeo({ runCapUsd: 0.1 })
    const plan = await planRun({ siteId: site, keys: ["PJ-01", "PJ-06"] })
    expect(plan.maxCost).toBeCloseTo(2 * PER, 6)
    expect(plan.blockers.join(" ")).toMatch(/per-run cap/)
    await expect(start(["PJ-01", "PJ-06"])).rejects.toThrow(/per-run cap/)
    const { rows } = await db().query(`SELECT COUNT(*)::int AS n FROM geo.runs`)
    expect(rows[0].n).toBe(0)
    expect(fakeCalls).toHaveLength(0)
  })

  it("refuses a run that would take the month past its cap, counting what is already held", async () => {
    await setGeo({ monthlyCapUsd: 0.15, runCapUsd: 0.15 })
    scripted([ok()])
    await start(["PJ-01", "PJ-06"]) // reserves 2 × 0.054
    await expect(start(["PJ-07"])).rejects.toThrow(/monthly cap/)
    await runGeo() // metered: 9,000 input × $0.40/M + 200 output × $1.60/M + 1 search × $0.01 = $0.01392 each
    expect((await monthHeld(db(), site)).held).toBeCloseTo(2 * 0.01392, 6)
    await expect(start(["PJ-07"])).resolves.toMatchObject({ requests: 1 })
  })

  it("two runs started at the same moment cannot both fit under the cap", async () => {
    await setGeo({ monthlyCapUsd: 0.1, runCapUsd: 0.1 })
    const results = await Promise.allSettled([start(["PJ-01"]), start(["PJ-06"])])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    expect((await monthHeld(db(), site)).held).toBeCloseTo(PER, 6)
  })

  it("starts nothing if the operator confirmed a lower maximum than the current one", async () => {
    await expect(createRun({ siteId: site, keys: ["PJ-01", "PJ-06"], clientToken: token(), confirmedMaxCost: PER, by: "t" })).rejects.toThrow(/Check the preview again/)
  })

  it("stops sending when metered costs overrun the cap, and keeps what was answered", async () => {
    await setGeo({ monthlyCapUsd: 0.2, runCapUsd: 0.2 })
    const p = scripted([ok({ usage: { inputTokens: 400_000, outputTokens: 1000, searchCalls: 1 } })]) // ≈ $0.175, far above the $0.054 reserved
    const r = await start(["PJ-01", "PJ-06", "PJ-07"])
    await runGeo()
    /* After the first answer the run holds 0.175 + 2 × 0.054 > 0.2: the other two are never sent. */
    expect(p.calls).toBe(1)
    const qs = await requests(r.runId)
    expect(qs.map((q) => q.state)).toEqual(["succeeded", "skipped", "skipped"])
    expect(qs[1].error_code).toBe("budget")
    expect((await run(r.runId)).status).toBe("budget_blocked")
  })

  it("fails closed without a price for the model", async () => {
    await setGeo({ model: "fixture-v2" })
    const plan = await planRun({ siteId: site })
    expect(plan.blockers.join(" ")).toMatch(/No price is recorded for fake:fixture-v2/)
  })
})

describe("uncertain requests and manual retries", () => {
  it("an uncertain request keeps its full reservation, is never retried automatically, and a manual retry is budgeted on its own", async () => {
    scripted([{ ok: false, retry: "uncertain", code: "timeout", message: "No answer within the time limit." }])
    const first = await start(["PJ-07"])
    await runGeo()
    await makeDue()
    await runGeo()
    const [q] = await requests(first.runId)
    expect(q).toMatchObject({ state: "uncertain", attempts: 1, actual_cost: null })
    expect(await run(first.runId)).toMatchObject({ status: "failed", cost: PER })
    expect((await monthHeld(db(), site)).held).toBeCloseTo(PER, 6)

    /* Retry needs its own room under the caps: the uncertain one stays held. */
    await setGeo({ monthlyCapUsd: 0.1, runCapUsd: 0.1 })
    const blocked = await planRun({ siteId: site, retryOf: first.runId })
    expect(blocked.requests).toBe(1)
    expect(blocked.maxCost).toBeCloseTo(PER, 6)
    expect(blocked.blockers.join(" ")).toMatch(/monthly cap/)

    await setGeo({ monthlyCapUsd: 10, runCapUsd: 2 })
    scripted([ok()])
    const retry = await createRun({ siteId: site, retryOf: first.runId, clientToken: token(), confirmedMaxCost: PER, by: "t" })
    await runGeo()
    expect(await run(retry.runId)).toMatchObject({ trigger: "retry", retry_of: first.runId, status: "completed" })
    const [rq] = await requests(retry.runId)
    expect(rq).toMatchObject({ state: "succeeded", retry_of: q.id })
    /* The original still holds its reservation; the retry holds its own metered cost. */
    expect((await requests(first.runId))[0].state).toBe("uncertain")
    expect((await monthHeld(db(), site)).held).toBeGreaterThan(PER)
    /* Already retried successfully: nothing left to retry. */
    expect((await planRun({ siteId: site, retryOf: first.runId })).blockers.join(" ")).toMatch(/Nothing in that run needs retrying/)
  })

  it("a retry run asks the same question versions and replicate, with the original provider and model", async () => {
    scripted([{ ok: false, retry: "never", code: "bad_request", message: "no" }])
    const first = await start(["PJ-07"], { repeats: 2 })
    await runGeo()
    scripted([ok()])
    const plan = await planRun({ siteId: site, retryOf: first.runId, requestIds: [(await requests(first.runId))[1].id] })
    expect(plan.requests).toBe(1)
    expect(plan.prompts[0]).toMatchObject({ key: "PJ-07", version: 1, replicate: 2 })
    expect(plan.provider).toBe("fake")
  })
})

describe("cancel and schedule", () => {
  it("cancelling stops everything not yet sent and releases its reservation", async () => {
    const r = await start(["PJ-01", "PJ-06", "PJ-07"])
    expect(await cancelRun(site, r.runId, "t")).toEqual({ cancelled: 3 })
    expect(await runGeo()).toEqual({ sent: 0 })
    expect(fakeCalls).toHaveLength(0)
    expect(await run(r.runId)).toMatchObject({ status: "cancelled", cost: 0 })
    expect((await monthHeld(db(), site)).held).toBe(0)
    await expect(cancelRun(site, r.runId, "t")).rejects.toThrow(/already finished/)
  })

  it("nothing is sent unless someone started a run, even with GEO switched on", async () => {
    expect(await runGeo()).toEqual({ sent: 0 })
    expect(fakeCalls).toHaveLength(0)
  })
})
