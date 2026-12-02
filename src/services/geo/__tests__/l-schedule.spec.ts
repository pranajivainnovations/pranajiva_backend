import { close, db, rebuild, reset, setGeo, siteId } from "../__testkit__"
import { addReconciliation } from "../admin"
import { createRun, planRun } from "../plan"
import { setProviderForTests } from "../providers"
import { GEMINI_CAPABILITIES } from "../providers/gemini"
import { OPENAI_CAPABILITIES } from "../providers/openai"
import { runGeo } from "../runner"
import { designateRun, disableSchedule, dispatchDue, enableSchedule, projectSchedule, saveSchedule, scheduleView } from "../schedule/service"
import { upcomingWindows, windowAt, type WindowSpec } from "../schedule/window"
import type { Provider, ProviderCapabilities, ProviderResult } from "../types"

/**
 * Suite L — Sprint 3A: the weekly schedule. Fake engines and an explicit clock; nothing is sent to a
 * real provider. Money rules are the same as for runs started by hand (plan.ts): the dispatcher only
 * ever reserves through createRun, under the per-site budget lock.
 */

let pj: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
})
afterAll(close)

const BY = "77777777-7777-4777-8777-777777777777"
const TODAY = new Date().toISOString().slice(0, 10)
const GEMINI_PRICE = { input: 0.3, output: 2.5, perSearchCall: 14, searchBlockTokens: 0, assumedMaxSearchQueries: 5, checkedOn: TODAY, source: "test" }
const SPEC: WindowSpec = { weekday: 1, localTime: "10:30", timezone: "Asia/Kolkata", windowHours: 24 }

let sent: Record<string, number> = {}
let failFor: Record<string, ProviderResult | undefined> = {}
function engine(id: "openai" | "gemini", capabilities: ProviderCapabilities): Provider {
  return {
    id,
    mode: "api",
    citations: true,
    capabilities,
    needsKey: false,
    unavailable: () => null,
    call: async (): Promise<ProviderResult> => {
      sent[id] = (sent[id] ?? 0) + 1
      const f = failFor[id]
      if (f) return f
      return { ok: true, status: "succeeded", answer: "Kama Ayurveda and Khadi Natural offer herbal powders.", actualModel: "fixture", requestId: null, searchObserved: true, evidence: [], usage: { inputTokens: 900, outputTokens: 200, searchCalls: 1 } }
    },
  }
}

beforeEach(async () => {
  await reset({
    provider: "openai",
    model: "gpt-4.1-mini",
    approvedProviders: ["openai", "gemini"],
    monthlyCapUsd: 10,
    runCapUsd: 2.5,
    searchMode: "required",
    prices: { "gemini:gemini-3.5-flash-lite": GEMINI_PRICE },
  })
  sent = {}
  failFor = {}
  setProviderForTests("openai", engine("openai", OPENAI_CAPABILITIES))
  setProviderForTests("gemini", engine("gemini", GEMINI_CAPABILITIES))
})

const BOTH = [
  { provider: "openai", model: "gpt-4.1-mini" },
  { provider: "gemini", model: "gemini-3.5-flash-lite" },
]
/** The first window that opens after the schedule is enabled (now), and a moment inside it. */
const nextWindow = () => upcomingWindows(SPEC, new Date(), 1, false)[0]
const inside = (w = nextWindow(), minutes = 1) => new Date(w.start.getTime() + minutes * 60_000)
const runs = async () => (await db().query(`SELECT id, trigger, purpose, observation_window, status, config->>'provider' AS provider FROM geo.runs ORDER BY created_at`)).rows
const dispatches = async () => (await db().query(`SELECT provider, window_key, state, reason, run_id FROM geo.schedule_dispatches ORDER BY created_at`)).rows

async function scheduled(engines = BOTH, accept = true) {
  const s = await saveSchedule(pj, { ...SPEC, engines, geminiLimitationAccepted: accept }, BY)
  if (engines.some((e) => e.provider === "gemini"))
    await addReconciliation(pj, { provider: "gemini", periodStart: "2026-12-02", periodEnd: "2026-12-02", amountUsd: "1.2", provenance: "Gemini billing export (test)" }, BY)
  return enableSchedule(pj, { version: s.version, scopeHash: s.scopeHash }, BY)
}

describe("weekly windows", () => {
  it("Monday 10:30 IST opens at 05:00 UTC for 24 hours and is named by its local date", () => {
    const w = windowAt(SPEC, new Date("2026-12-07T05:00:00Z"))
    expect(w).toEqual({ key: "2026-12-07", start: new Date("2026-12-07T05:00:00Z"), end: new Date("2026-12-08T05:00:00Z") })
    expect(windowAt(SPEC, new Date("2026-12-07T04:59:59Z")).key).toBe("2026-11-30")
    expect(windowAt(SPEC, new Date("2026-12-13T18:00:00Z")).key).toBe("2026-12-07")
    expect(upcomingWindows(SPEC, new Date("2026-12-07T06:00:00Z"), 3).map((x) => x.key)).toEqual(["2026-12-07", "2026-12-14", "2026-12-21"])
    expect(upcomingWindows(SPEC, new Date("2026-12-08T06:00:00Z"), 2).map((x) => x.key)).toEqual(["2026-12-14", "2026-12-21"])
  })
})

describe("the schedule is off until a person enables it", () => {
  it("a saved schedule sends nothing, in or out of its window", async () => {
    const s = await saveSchedule(pj, { ...SPEC, engines: BOTH, geminiLimitationAccepted: true }, BY)
    expect(s).toMatchObject({ enabled: false, version: 1 })
    expect(s.scope.questions).toHaveLength(25)
    expect(s.scope.engines.map((e) => [e.provider, e.searchMode])).toEqual([
      ["openai", "required"],
      ["gemini", "auto"],
    ])
    expect(await dispatchDue(inside())).toEqual([])
    expect(await runs()).toEqual([])
    expect(sent).toEqual({})
  })

  it("Gemini needs its limitation accepted to be scheduled, and a reconciled Gemini bill to be enabled", async () => {
    await expect(saveSchedule(pj, { ...SPEC, engines: BOTH }, BY)).rejects.toThrow(/Accept this limitation/)
    const s = await saveSchedule(pj, { ...SPEC, engines: BOTH, geminiLimitationAccepted: true }, BY)
    await expect(enableSchedule(pj, { version: s.version, scopeHash: s.scopeHash }, BY)).rejects.toThrow(/Gemini bill/)
    await expect(enableSchedule(pj, { version: s.version, scopeHash: "x" }, BY)).rejects.toThrow(/scope changed/)
  })

  it("only OpenAI and Gemini, an approved maximum at or above the reservation and within the run cap", async () => {
    await expect(saveSchedule(pj, { ...SPEC, engines: [{ provider: "perplexity", model: "sonar" }] }, BY)).rejects.toThrow(/openai and gemini only/)
    await expect(saveSchedule(pj, { ...SPEC, engines: [{ provider: "openai", model: "gpt-4.1-mini", maxReservationUsd: 1 }] }, BY)).rejects.toThrow(/cannot be lower/)
    await expect(saveSchedule(pj, { ...SPEC, engines: [{ provider: "openai", model: "gpt-4.1-mini", maxReservationUsd: 3 }] }, BY)).rejects.toThrow(/per-run cap/)
  })
})

describe("dispatch", () => {
  it("one run per engine per week, OpenAI first, Gemini once OpenAI's run has finished; nothing more that week", async () => {
    await scheduled()
    const at = inside()
    const first = await dispatchDue(at, { load: 0 })
    expect(first.map((e) => [e.provider, e.outcome])).toEqual([["openai", "dispatched"]])
    expect(await dispatchDue(inside(undefined, 2), { load: 0 })).toEqual([])
    await runGeo()
    expect(sent.openai).toBe(25)
    const second = await dispatchDue(inside(undefined, 3), { load: 0 })
    expect(second.map((e) => [e.provider, e.outcome])).toEqual([["gemini", "dispatched"]])
    await runGeo()
    expect(await dispatchDue(inside(undefined, 4), { load: 0 })).toEqual([])
    const r = await runs()
    expect(r.map((x) => [x.provider, x.trigger, x.purpose, x.observation_window, x.status])).toEqual([
      ["openai", "schedule", "weekly", nextWindow().key, "completed"],
      ["gemini", "schedule", "weekly", nextWindow().key, "completed"],
    ])
    expect((await dispatches()).map((d) => d.state)).toEqual(["completed", "completed"])
  })

  it("two dispatchers at the same moment create one run, and a restart between claim and run resumes it", async () => {
    await scheduled([BOTH[0]])
    await Promise.all([dispatchDue(inside(), { load: 0 }), dispatchDue(inside(), { load: 0 })])
    expect(await runs()).toHaveLength(1)
    /* As if the process died after the claim but before recording the run. */
    await db().query(`UPDATE geo.schedule_dispatches SET state = 'claimed', run_id = NULL`)
    const again = await dispatchDue(inside(undefined, 2), { load: 0 })
    expect(again.map((e) => e.outcome)).toEqual(["dispatched"])
    expect(await runs()).toHaveLength(1)
    expect((await dispatches())[0].reason).toMatch(/Resumed/)
  })

  it("short of budget: blocked, nothing sent, the schedule stays on and says when it next fits", async () => {
    await scheduled()
    await setGeo({ monthlyCapUsd: 1, prices: { "gemini:gemini-3.5-flash-lite": GEMINI_PRICE } })
    const ev = await dispatchDue(inside(), { load: 0 })
    expect(ev.map((e) => [e.provider, e.outcome])).toEqual([
      ["openai", "budget_blocked"],
      ["gemini", "budget_blocked"],
    ])
    expect(await runs()).toEqual([])
    expect(sent).toEqual({})
    expect((await dispatches())[0].reason).toMatch(/monthly cap.*Nothing was sent/)
    expect((await scheduleView(pj)).schedule!.enabled).toBe(true)
  })

  it("one engine's problem does not stop the other; once the week settles the schedule switches itself off with the reason", async () => {
    await scheduled()
    await setGeo({ prices: { "openai:gpt-4.1-mini": { input: 0.4, output: 1.6, perSearchCall: 10, searchBlockTokens: 8000, checkedOn: "2026-01-01", source: "old" }, "gemini:gemini-3.5-flash-lite": GEMINI_PRICE } })
    const ev = await dispatchDue(inside(), { load: 0 })
    expect(ev.map((e) => [e.provider, e.outcome])).toEqual([
      ["openai", "blocked"],
      ["gemini", "dispatched"],
    ])
    await runGeo()
    const ev2 = await dispatchDue(inside(undefined, 2), { load: 0 })
    expect(ev2.map((e) => e.outcome)).toEqual(["disabled"])
    const v = await scheduleView(pj)
    expect(v.schedule).toMatchObject({ enabled: false })
    expect(v.schedule!.disabledReason).toMatch(/openai — .*checked on 2026-01-01/)
    expect((await runs()).map((r) => [r.provider, r.status])).toEqual([["gemini", "completed"]])
  })

  it("a failed OpenAI run does not keep Gemini from running", async () => {
    await scheduled()
    failFor.openai = { ok: false, retry: "never", code: "invalid_api_key", message: "Bad key", stopProvider: true }
    await dispatchDue(inside(), { load: 0 })
    await runGeo()
    const ev = await dispatchDue(inside(undefined, 2), { load: 0 })
    expect(ev.map((e) => [e.provider, e.outcome])).toEqual([["gemini", "dispatched"]])
    expect((await dispatches()).map((d) => [d.provider, d.state])).toEqual([
      ["openai", "failed"],
      ["gemini", "dispatched"],
    ])
  })

  it("a window that closes without a dispatch is missed — recorded, never caught up", async () => {
    await scheduled()
    const w = nextWindow()
    const after = new Date(w.end.getTime() + 60_000)
    const ev = await dispatchDue(after, { load: 0 })
    expect(ev.map((e) => [e.provider, e.outcome])).toEqual([
      ["openai", "missed"],
      ["gemini", "missed"],
    ])
    expect(await dispatchDue(new Date(after.getTime() + 3600_000), { load: 0 })).toEqual([])
    expect(await runs()).toEqual([])
  })

  it("under server pressure it waits inside the window; if the window closes while waiting, it is missed with the reason", async () => {
    await scheduled([BOTH[0]])
    expect((await dispatchDue(inside(), { load: 99 })).map((e) => e.outcome)).toEqual(["waiting"])
    expect(await runs()).toEqual([])
    const w = nextWindow()
    await dispatchDue(new Date(w.end.getTime() + 1000), { load: 99 })
    const [d] = await dispatches()
    expect(d.state).toBe("missed")
    expect(d.reason).toMatch(/server busy/)
  })

  it("a week already observed by hand is skipped by the schedule, and a second full manual run needs an explicit 'run anyway'", async () => {
    await scheduled([BOTH[0]])
    const key = nextWindow().key
    const keys = null
    const p = await planRun({ siteId: pj, keys, purpose: "weekly", observationWindow: key })
    expect(p.ok).toBe(true)
    await createRun({ siteId: pj, purpose: "weekly", observationWindow: key, clientToken: "00000000-0000-4000-8000-00000000a001", confirmedMaxCost: p.maxCost, by: BY })
    await runGeo()
    expect((await dispatchDue(inside(), { load: 0 })).map((e) => e.outcome)).toEqual(["skipped"])
    expect(await runs()).toHaveLength(1)
    const dup = await planRun({ siteId: pj, keys, purpose: "weekly", observationWindow: key })
    expect(dup.blockers.join(" ")).toMatch(/already has a weekly observation/)
    const explore = await planRun({ siteId: pj, keys, observationWindow: key })
    expect(explore.blockers.join(" ")).toMatch(/run anyway/)
    const anyway = await planRun({ siteId: pj, keys, observationWindow: key, allowDuplicate: true })
    expect(anyway.ok).toBe(true)
    expect(anyway.purpose).toBe("exploration")
  })

  it("switching off stops every scheduled request not yet sent; answered ones stay", async () => {
    await scheduled([BOTH[0]])
    await dispatchDue(inside(), { load: 0 })
    const { stopped } = await disableSchedule(pj, "Owner paused weekly runs", BY)
    expect(stopped).toBe(25)
    expect(sent).toEqual({})
    expect((await runs())[0].status).toBe("cancelled")
    expect((await dispatches())[0].state).toBe("cancelled")
    expect(await dispatchDue(inside(undefined, 5), { load: 0 })).toEqual([])
  })

  it("changed question wording blocks that engine's week: save a new version so it is a labelled cohort break", async () => {
    await scheduled([BOTH[0]])
    const { rows } = await db().query(`SELECT id FROM geo.prompts WHERE site_id = $1 AND key = 'PJ-07'`, [pj])
    await db().query(`INSERT INTO geo.prompt_versions (prompt_id, site_id, version, text, branded) SELECT id, site_id, 2, 'Where can I buy herbal hair wash powder?', FALSE FROM geo.prompts WHERE id = $1`, [rows[0].id])
    const ev = await dispatchDue(inside(), { load: 0 })
    expect(ev[0]).toMatchObject({ provider: "openai", outcome: "blocked" })
    expect(ev[0].reason).toMatch(/PJ-07 v1→v2/)
  })

  it("saving a new version switches the old one off and stops its unsent runs", async () => {
    const first = await scheduled([BOTH[0]])
    await dispatchDue(inside(), { load: 0 })
    const second = await saveSchedule(pj, { ...SPEC, localTime: "11:00", engines: [BOTH[0]] }, BY)
    expect(second).toMatchObject({ version: first.version + 1, enabled: false })
    expect((await runs())[0].status).toBe("cancelled")
    const { rows } = await db().query(`SELECT version, enabled, superseded_at FROM geo.schedules ORDER BY version`)
    expect(rows.map((r) => [r.version, r.enabled, r.superseded_at != null])).toEqual([
      [1, false, true],
      [2, false, false],
    ])
    await expect(db().query(`UPDATE geo.schedules SET scope = '{}' WHERE version = 1`)).rejects.toThrow()
  })
})

describe("budget projection", () => {
  it("simulates the real reservation sequence week by week, and the month resets", async () => {
    await scheduled()
    const p = (await projectSchedule(pj, new Date("2026-12-07T05:01:00Z"), 5))!
    const O = 1.35
    const G = 2.06875
    const view = p.rows.map((r) => [r.window, r.provider, r.status])
    /* No earlier observation: the full reservation is assumed as the cost (conservative). */
    expect(p.expected.map((e) => [e.provider, e.cost])).toEqual([
      ["openai", O],
      ["gemini", G],
    ])
    expect(view).toEqual([
      ["2026-12-07", "openai", "ok"],
      ["2026-12-07", "gemini", "ok"],
      ["2026-12-14", "openai", "ok"],
      ["2026-12-14", "gemini", "ok"],
      ["2026-12-21", "openai", "ok"],
      ["2026-12-21", "gemini", "budget_blocked"],
      ["2026-12-28", "openai", "ok"],
      ["2026-12-28", "gemini", "budget_blocked"],
      ["2027-01-04", "openai", "ok"],
      ["2027-01-04", "gemini", "ok"],
    ])
    const blocked = p.rows.find((r) => r.window === "2026-12-21" && r.provider === "gemini")!
    expect(blocked.heldBefore).toBeCloseTo(2 * (O + G) + O, 6)
    expect(blocked.heldPeak).toBeCloseTo(2 * (O + G) + O + G, 6)
    expect(blocked.note).toMatch(/monthly cap/)
    expect(p.rows.find((r) => r.window === "2027-01-04" && r.provider === "openai")!.heldBefore).toBe(0)
  })

  it("an observation's measured cost replaces the assumption; open reservations and uncertain charges count as held", async () => {
    await scheduled([BOTH[0]])
    await dispatchDue(inside(), { load: 0 })
    const during = (await projectSchedule(pj, inside(undefined, 2), 2))!
    expect(during.currentHeld).toBeCloseTo(1.35, 6)
    expect(during.rows[0]).toMatchObject({ provider: "openai", status: "sent" })
    await runGeo()
    const after = (await projectSchedule(pj, inside(undefined, 3), 2))!
    expect(after.expected[0].cost).toBeLessThan(1.35)
    expect(after.expected[0].basis).toMatch(/last full observation/)
  })
})

describe("run designation", () => {
  it("needs a note, is logged, refuses a second observation of the same week, and leaves captures and retries alone", async () => {
    const p = await planRun({ siteId: pj, keys: ["PJ-02"] })
    const r1 = await createRun({ siteId: pj, keys: ["PJ-02"], clientToken: "00000000-0000-4000-8000-00000000b001", confirmedMaxCost: p.maxCost, by: BY })
    const r2 = await createRun({ siteId: pj, keys: ["PJ-02"], clientToken: "00000000-0000-4000-8000-00000000b002", confirmedMaxCost: p.maxCost, by: BY })
    expect((await runs()).map((r) => r.purpose)).toEqual(["exploration", "exploration"])
    await expect(designateRun(pj, r1.runId, { purpose: "weekly", window: "2026-12-07" }, BY)).rejects.toThrow(/Say why/)
    await designateRun(pj, r1.runId, { purpose: "weekly", window: "2026-12-07", note: "Owner ran the week by hand" }, BY)
    await expect(designateRun(pj, r2.runId, { purpose: "weekly", window: "2026-12-07", note: "x" }, BY)).rejects.toThrow(/already has a weekly observation/)
    const { rows } = await db().query(`SELECT action, before, after, note FROM geo.review_log WHERE object = 'run'`)
    expect(rows).toEqual([{ action: "purpose", before: { purpose: "exploration", window: null }, after: { purpose: "weekly", window: "2026-12-07" }, note: "Owner ran the week by hand" }])
    await expect(planRun({ siteId: pj, keys: ["PJ-02"], purpose: "baseline" as any })).rejects.toThrow(/only ever designated/)
  })
})
