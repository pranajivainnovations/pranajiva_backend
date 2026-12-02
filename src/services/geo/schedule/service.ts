import { createHash } from "crypto"
import { cpus, loadavg } from "os"

import { seoDb } from "../../seo/db"
import { listReconciliations, runCosts } from "../admin"
import { existingObservation, monthHeld, planRun, createRun, type Plan } from "../plan"
import { cancelRun } from "../runner"
import { priceFor, readGeoSettings } from "../settings"
import { GeoError } from "../types"
import { budgetMonthOf, upcomingWindows, windowAt, type Window, type WindowSpec } from "./window"

/**
 * Sprint 3A — the weekly GEO observation. Off by default; nothing here spends money unless a person
 * has saved a schedule version AND enabled it, and every dispatch goes through the same planning,
 * reservation and budget lock as a run started by hand (plan.ts).
 *
 *   window     the schedule's weekday and local time open a window of `windowHours`; a run is sent
 *              only inside it. A window that closes without a dispatch is "missed" — never caught up.
 *              Only windows that open after the schedule was enabled count.
 *   claim      one dispatch row per site, schedule version, window and engine (unique), inserted
 *              before anything else; the run's client token is derived from that row, so a restart
 *              between claim and run resumes the same run instead of creating a second one.
 *   sequence   engines are sent one after another (OpenAI, then Gemini): their reservations together
 *              exceed the per-run cap's headroom. Each is independent: one engine failing, being
 *              blocked or out of budget does not stop the next.
 *   preflight  immediately before each dispatch: site enabled, engine approved, key, price age,
 *              capability, frozen question versions and search mode, the approved maximum
 *              reservation, the per-run and monthly caps (held spend, open reservations and
 *              uncertain charges included), and that the week is not already observed.
 *   outcomes   budget short → "budget_blocked" (the schedule stays on; the next feasible week is
 *              shown). Anything a person must fix (key, price, changed questions, scope) → that
 *              engine is "blocked" for the week and, once the week is settled, the schedule is
 *              switched off with the reason. A week already observed by hand → "skipped".
 *   pressure   when the server's load is high the dispatch waits inside the window; it is never
 *              skipped silently (a window that closes while waiting is recorded as missed, with why).
 *   off        disabling stops every scheduled request not yet sent; answered ones stay.
 */

export const SCHEDULE_ENGINES = ["openai", "gemini"] as const
export const DEFAULT_SPEC: WindowSpec = { weekday: 1, localTime: "10:30", timezone: "Asia/Kolkata", windowHours: 24 }
const TERMINAL = new Set(["completed", "partial", "failed", "cancelled", "budget_blocked", "blocked", "skipped", "missed"])
const LOAD_LIMIT = () => Number(process.env.GEO_SCHEDULE_LOAD_LIMIT) || cpus().length * 1.5
const SYSTEM = "schedule"

export interface ScopeEngine {
  provider: string
  model: string
  searchMode: string
  maxReservationUsd: number
}

export interface ScheduleScope {
  engines: ScopeEngine[]
  questions: Array<{ key: string; version: number }>
  repeats: 1
}

export interface ScheduleRow {
  id: string
  version: number
  spec: WindowSpec
  scope: ScheduleScope
  scopeHash: string
  geminiLimitationAccepted: boolean
  enabled: boolean
  enabledBy: string | null
  enabledAt: string | null
  disabledReason: string | null
  disabledAt: string | null
  supersededAt: string | null
  createdBy: string
  createdAt: string
}

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex")
const money = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null)

function rowOut(r: any): ScheduleRow {
  return {
    id: r.id,
    version: r.version,
    spec: { weekday: r.weekday, localTime: r.local_time, timezone: r.timezone, windowHours: r.window_hours },
    scope: r.scope,
    scopeHash: r.scope_hash,
    geminiLimitationAccepted: r.gemini_limitation_accepted,
    enabled: r.enabled,
    enabledBy: r.enabled_by,
    enabledAt: iso(r.enabled_at),
    disabledReason: r.disabled_reason,
    disabledAt: iso(r.disabled_at),
    supersededAt: iso(r.superseded_at),
    createdBy: r.created_by,
    createdAt: iso(r.created_at)!,
  }
}

async function log(siteId: string, objectId: string, action: string, before: unknown, after: unknown, note: string | null, by: string) {
  await seoDb().query(
    `INSERT INTO geo.review_log (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, 'schedule', $2, $3, $4, $5, $6, $7)`,
    [siteId, objectId, action, before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after), note, by]
  )
}

export async function latestSchedule(siteId: string): Promise<ScheduleRow | null> {
  const { rows } = await seoDb().query(`SELECT * FROM geo.schedules WHERE site_id = $1 ORDER BY version DESC LIMIT 1`, [siteId])
  return rows[0] ? rowOut(rows[0]) : null
}

function validSpec(input: Record<string, unknown>): WindowSpec {
  const weekday = Number(input.weekday ?? DEFAULT_SPEC.weekday)
  const localTime = String(input.localTime ?? DEFAULT_SPEC.localTime)
  const timezone = String(input.timezone ?? DEFAULT_SPEC.timezone)
  const windowHours = Number(input.windowHours ?? DEFAULT_SPEC.windowHours)
  if (!(Number.isInteger(weekday) && weekday >= 1 && weekday <= 7)) throw new GeoError("Choose a weekday.")
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(localTime)) throw new GeoError("Give the time as HH:MM (24-hour).")
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: timezone })
  } catch {
    throw new GeoError("That time zone is not recognised.")
  }
  if (!(Number.isInteger(windowHours) && windowHours >= 1 && windowHours <= 72)) throw new GeoError("The window must be 1–72 hours.")
  return { weekday, localTime, timezone, windowHours }
}

async function activeQuestions(siteId: string): Promise<Array<{ key: string; version: number }>> {
  const { rows } = await seoDb().query(
    `SELECT p.key, MAX(v.version)::int AS version FROM geo.prompts p JOIN geo.prompt_versions v ON v.prompt_id = p.id AND v.site_id = p.site_id
      WHERE p.site_id = $1 AND p.active GROUP BY p.key ORDER BY p.key`,
    [siteId]
  )
  return rows.map((r) => ({ key: r.key, version: r.version })).sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }))
}

/**
 * Save a new schedule version (always off). The scope — engines, models, the current question
 * versions, one repeat, and each engine's maximum reservation — is frozen with it. Saving switches
 * any earlier version off: there is only ever one live schedule per site.
 */
export async function saveSchedule(siteId: string, input: Record<string, unknown>, by: string): Promise<ScheduleRow> {
  const spec = validSpec(input)
  const raw = Array.isArray(input.engines) ? (input.engines as Array<Record<string, unknown>>) : []
  if (!raw.length) throw new GeoError("Choose at least one engine.")
  const questions = await activeQuestions(siteId)
  if (!questions.length) throw new GeoError("There are no active questions.")
  const { rows: site } = await seoDb().query(`SELECT settings FROM seo.sites WHERE id = $1`, [siteId])
  if (!site[0]) throw new GeoError("That site was not found.")
  const s = readGeoSettings(site[0].settings?.geo)
  const engines: ScopeEngine[] = []
  for (const e of raw) {
    const provider = String(e.provider ?? "")
    if (!(SCHEDULE_ENGINES as readonly string[]).includes(provider)) throw new GeoError(`Weekly runs are for ${SCHEDULE_ENGINES.join(" and ")} only.`)
    if (engines.some((x) => x.provider === provider)) throw new GeoError(`${provider} is listed twice.`)
    const model = String(e.model ?? "").trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/.test(model)) throw new GeoError(`Give the exact ${provider} model.`)
    if (!priceFor({ ...s, provider: provider as any, model })) throw new GeoError(`No price is recorded for ${provider}:${model}.`)
    const plan = await planRun({ siteId, keys: questions.map((q) => q.key), repeats: 1, provider, model, purpose: "exploration" })
    if (!plan.config) throw new GeoError(plan.blockers.join(" ") || `${provider} cannot be planned.`)
    const max = e.maxReservationUsd == null || e.maxReservationUsd === "" ? Math.ceil(plan.maxCost * 100) / 100 : Number(e.maxReservationUsd)
    if (!(max > 0)) throw new GeoError(`Give ${provider}'s maximum reservation.`)
    if (max + 1e-9 < plan.maxCost) throw new GeoError(`${provider}'s run currently reserves ${money(plan.maxCost)}; the approved maximum cannot be lower.`)
    if (max > s.runCapUsd + 1e-9) throw new GeoError(`${provider}'s maximum ${money(max)} is above the per-run cap of ${money(s.runCapUsd)}.`)
    engines.push({ provider, model, searchMode: plan.config.searchMode, maxReservationUsd: Math.round(max * 1e6) / 1e6 })
  }
  /* OpenAI first, then Gemini: a stable order the dispatcher and the projection both follow. */
  engines.sort((a, b) => SCHEDULE_ENGINES.indexOf(a.provider as any) - SCHEDULE_ENGINES.indexOf(b.provider as any))
  const gemini = engines.some((e) => e.provider === "gemini")
  const accepted = input.geminiLimitationAccepted === true
  if (gemini && !accepted)
    throw new GeoError("Gemini cannot be capped or report the searches it bills: each answer is reserved and charged at the assumed maximum, and the bill can differ. Accept this limitation to schedule Gemini.")
  const scope: ScheduleScope = { engines, questions, repeats: 1 }
  const scopeHash = sha({ spec, scope, gemini: gemini && accepted })
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('geo-schedule:' || $1::text))`, [siteId])
    const { rows: prev } = await client.query(`SELECT * FROM geo.schedules WHERE site_id = $1 AND superseded_at IS NULL ORDER BY version DESC`, [siteId])
    const { rows: max } = await client.query(`SELECT COALESCE(MAX(version), 0)::int AS v FROM geo.schedules WHERE site_id = $1`, [siteId])
    await client.query(`UPDATE geo.schedules SET enabled = FALSE, superseded_at = NOW() WHERE site_id = $1 AND superseded_at IS NULL`, [siteId])
    const { rows } = await client.query(
      `INSERT INTO geo.schedules (site_id, version, weekday, local_time, timezone, window_hours, scope, scope_hash, gemini_limitation_accepted, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [siteId, max[0].v + 1, spec.weekday, spec.localTime, spec.timezone, spec.windowHours, JSON.stringify(scope), scopeHash, gemini && accepted, by]
    )
    await client.query("COMMIT")
    const out = rowOut(rows[0])
    await log(siteId, out.id, "saved", prev[0] ? rowOut(prev[0]) : null, out, prev[0]?.enabled ? "The previous version was switched off; enable this one to resume." : null, by)
    if (prev.some((p) => p.enabled)) await stopUnsent(siteId, by)
    return out
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

/* ── Preflight ─────────────────────────────────────────────────────────────────────────────── */

export interface Preflight {
  provider: string
  kind: "ok" | "budget" | "duplicate" | "block"
  reasons: string[]
  warnings: string[]
  maxCost: number
  plan: Plan | null
}

const BUDGET = /per-run cap|monthly cap|already holds/i
const DUPLICATE = /already has a .* observation/i

/** Everything checked immediately before an engine's weekly run is sent. Read-only. */
export async function preflight(siteId: string, sched: ScheduleRow, engine: ScopeEngine, windowKey: string): Promise<Preflight> {
  const plan = await planRun({ siteId, keys: sched.scope.questions.map((q) => q.key), repeats: 1, provider: engine.provider, model: engine.model, scheduled: true, observationWindow: windowKey })
  const reasons: string[] = []
  const budget = plan.blockers.filter((b) => BUDGET.test(b))
  const dup = plan.blockers.filter((b) => DUPLICATE.test(b))
  reasons.push(...plan.blockers.filter((b) => !BUDGET.test(b) && !DUPLICATE.test(b)))
  /* The frozen scope: same questions and versions, same search mode, within the approved maximum. */
  const now = new Map(plan.prompts.map((p) => [p.key, p.version]))
  const changed = sched.scope.questions.filter((q) => now.get(q.key) !== q.version)
  if (changed.length)
    reasons.push(`Questions changed since this schedule was saved (${changed.map((q) => `${q.key} v${q.version}→${now.get(q.key) ? `v${now.get(q.key)}` : "off"}`).join(", ")}). Save a new schedule version so the change is a labelled cohort break.`)
  if (plan.config && plan.config.searchMode !== engine.searchMode) reasons.push(`${engine.provider}'s search mode is now “${plan.config.searchMode}”, not the scheduled “${engine.searchMode}”.`)
  if (plan.config && plan.maxCost > engine.maxReservationUsd + 1e-9)
    reasons.push(`${engine.provider}'s run would now reserve ${money(plan.maxCost)}, above the approved maximum of ${money(engine.maxReservationUsd)} (has the price changed?).`)
  const kind = reasons.length ? "block" : dup.length ? "duplicate" : budget.length ? "budget" : "ok"
  return { provider: engine.provider, kind, reasons: [...reasons, ...dup, ...budget], warnings: plan.warnings, maxCost: plan.maxCost, plan }
}

/* ── Enable / disable ──────────────────────────────────────────────────────────────────────── */

/** A current Gemini bill entry exists (the owner reconciled real Gemini charges at least once). */
async function geminiBilled(siteId: string): Promise<boolean> {
  return (await listReconciliations(siteId)).some((e) => e.provider === "gemini" && e.current)
}

/**
 * Switch the latest version on. The person confirms the exact scope they saw (its hash); every engine
 * must pass preflight apart from budget (a short month is shown and simply blocks that week); a
 * scheduled Gemini needs at least one reconciled Gemini bill.
 */
export async function enableSchedule(siteId: string, input: { version?: unknown; scopeHash?: unknown }, by: string, now = new Date()): Promise<ScheduleRow> {
  const sched = await latestSchedule(siteId)
  if (!sched || sched.version !== Number(input.version)) throw new GeoError("That is not the latest schedule version; open the Schedule page again.")
  if (sched.scopeHash !== String(input.scopeHash ?? "")) throw new GeoError("The scope changed since you looked at it; check it again before enabling.")
  if (sched.enabled) return sched
  if (sched.scope.engines.some((e) => e.provider === "gemini") && !(await geminiBilled(siteId)))
    throw new GeoError("Enter at least one Gemini bill (Settings → Bills) before enabling weekly Gemini runs, so their cost is reconciled, not only assumed.")
  const w = upcomingWindows(sched.spec, now, 1, false)[0]
  const checks = await Promise.all(sched.scope.engines.map((e) => preflight(siteId, sched, e, w.key)))
  const blocked = checks.filter((c) => c.kind === "block")
  if (blocked.length) throw new GeoError(blocked.map((c) => `${c.provider}: ${c.reasons.join(" ")}`).join(" "))
  const { rows } = await seoDb().query(
    `UPDATE geo.schedules SET enabled = TRUE, enabled_by = $3, enabled_at = NOW(), disabled_reason = NULL, disabled_at = NULL
      WHERE id = $1 AND site_id = $2 AND superseded_at IS NULL RETURNING *`,
    [sched.id, siteId, by]
  )
  if (!rows[0]) throw new GeoError("That schedule version was replaced; open the Schedule page again.")
  const out = rowOut(rows[0])
  await log(siteId, out.id, "enabled", null, { version: out.version, scopeHash: out.scopeHash, firstWindow: w.key }, null, by)
  return out
}

/** Stop every scheduled request not yet sent (answered ones stay). */
async function stopUnsent(siteId: string, by: string): Promise<number> {
  const { rows } = await seoDb().query(
    `SELECT d.run_id FROM geo.schedule_dispatches d JOIN geo.runs u ON u.id = d.run_id AND u.site_id = d.site_id
      WHERE d.site_id = $1 AND d.state = 'dispatched' AND u.status IN ('queued', 'running')`,
    [siteId]
  )
  let n = 0
  for (const r of rows) n += (await cancelRun(siteId, r.run_id, by).catch(() => ({ cancelled: 0 }))).cancelled
  await syncDispatches(siteId)
  return n
}

export async function disableSchedule(siteId: string, reason: unknown, by: string): Promise<{ stopped: number }> {
  const why = String(reason ?? "").trim().slice(0, 500) || "Switched off"
  const sched = await latestSchedule(siteId)
  if (!sched) throw new GeoError("There is no schedule.")
  await seoDb().query(`UPDATE geo.schedules SET enabled = FALSE, disabled_reason = $3, disabled_at = NOW() WHERE id = $1 AND site_id = $2`, [sched.id, siteId, why])
  const stopped = await stopUnsent(siteId, by)
  await log(siteId, sched.id, "disabled", null, { version: sched.version, stopped }, why, by)
  return { stopped }
}

/* ── Dispatch ──────────────────────────────────────────────────────────────────────────────── */

/** A dispatch's outcome follows its run once the run is finished. */
async function syncDispatches(siteId: string | null): Promise<void> {
  await seoDb().query(
    `UPDATE geo.schedule_dispatches d SET updated_at = NOW(),
            state = CASE u.status WHEN 'completed' THEN 'completed' WHEN 'partial' THEN 'partial' WHEN 'failed' THEN 'failed'
                                  WHEN 'cancelled' THEN 'cancelled' ELSE 'budget_blocked' END
       FROM geo.runs u
      WHERE u.id = d.run_id AND u.site_id = d.site_id AND d.state = 'dispatched'
        AND u.status IN ('completed', 'partial', 'failed', 'cancelled', 'budget_blocked') AND ($1::uuid IS NULL OR d.site_id = $1)`,
    [siteId]
  )
}

/** A stable client token for a dispatch: a restart resumes the same run instead of making another. */
const tokenFor = (dispatchId: string) => {
  const h = createHash("sha256").update(`geo-dispatch:${dispatchId}`).digest("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

async function setDispatch(id: string, state: string, reason: string | null, extra: { runId?: string; plan?: unknown } = {}) {
  await seoDb().query(
    `UPDATE geo.schedule_dispatches SET state = $2, reason = $3, run_id = COALESCE($4, run_id), plan = COALESCE($5, plan), updated_at = NOW() WHERE id = $1`,
    [id, state, reason, extra.runId ?? null, extra.plan == null ? null : JSON.stringify(extra.plan)]
  )
}

export interface DispatchEvent {
  siteId: string
  window: string
  provider: string
  outcome: string
  reason?: string | null
}

/**
 * Called every minute by the GEO job. Cheap when nothing is due (one query). Sends at most one
 * engine's run per site per call; the next engine goes once the previous run has finished.
 */
export async function dispatchDue(now = new Date(), opts: { load?: number } = {}): Promise<DispatchEvent[]> {
  const events: DispatchEvent[] = []
  const { rows } = await seoDb().query(`SELECT * FROM geo.schedules WHERE enabled AND superseded_at IS NULL`)
  for (const raw of rows) {
    const sched = rowOut(raw)
    try {
      events.push(...(await dispatchSite(sched, raw.site_id, now, opts)))
    } catch (e) {
      events.push({ siteId: raw.site_id, window: "", provider: "", outcome: "error", reason: e instanceof Error ? e.message : String(e) })
    }
  }
  return events
}

async function dispatchSite(sched: ScheduleRow, siteId: string, now: Date, opts: { load?: number }): Promise<DispatchEvent[]> {
  await syncDispatches(siteId)
  const events: DispatchEvent[] = []
  const w = windowAt(sched.spec, now)
  /* Only weeks that open after the person enabled the schedule. */
  if (!sched.enabledAt || new Date(sched.enabledAt) > w.start) return events
  const open = now < w.end
  const get = async (provider: string) =>
    (
      await seoDb().query(`SELECT * FROM geo.schedule_dispatches WHERE site_id = $1 AND schedule_version = $2 AND window_key = $3 AND provider = $4`, [
        siteId,
        sched.version,
        w.key,
        provider,
      ])
    ).rows[0] as any
  const claim = async (e: ScopeEngine, state = "claimed", reason: string | null = null) =>
    (
      await seoDb().query(
        `INSERT INTO geo.schedule_dispatches (site_id, schedule_id, schedule_version, window_key, window_start, window_end, provider, model, state, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (site_id, schedule_version, window_key, provider) DO NOTHING RETURNING *`,
        [siteId, sched.id, sched.version, w.key, w.start, w.end, e.provider, e.model, state, reason]
      )
    ).rows[0] as any

  for (const e of sched.scope.engines) {
    let row = await get(e.provider)
    if (!open) {
      /* The window closed. An engine never sent this week is missed — recorded, not caught up. */
      if (!row) {
        if (await claim(e, "missed", "Not sent within the window; weekly runs are not caught up later.")) events.push({ siteId, window: w.key, provider: e.provider, outcome: "missed" })
      } else if (row.state === "claimed" || row.state === "waiting") {
        await setDispatch(row.id, "missed", `Not sent within the window${row.reason ? ` (${row.reason})` : ""}; not caught up later.`)
        events.push({ siteId, window: w.key, provider: e.provider, outcome: "missed" })
      }
      continue
    }
    if (row && TERMINAL.has(row.state)) continue
    /* One engine at a time: wait for the previous engine's run to finish. */
    if (row?.state === "dispatched") break
    if (!row) {
      row = await claim(e)
      if (!row) break
    }
    const load = opts.load ?? loadavg()[0]
    if (load > LOAD_LIMIT()) {
      await setDispatch(row.id, "waiting", `Waiting: server busy (load ${load.toFixed(2)}).`)
      events.push({ siteId, window: w.key, provider: e.provider, outcome: "waiting" })
      break
    }
    /* A run this very dispatch already created (the process stopped before recording it): resume it. */
    const { rows: mine } = await seoDb().query(`SELECT id FROM geo.runs WHERE site_id = $1 AND client_token = $2`, [siteId, tokenFor(row.id)])
    if (mine[0]) {
      await setDispatch(row.id, "dispatched", "Resumed after a restart.", { runId: mine[0].id })
      events.push({ siteId, window: w.key, provider: e.provider, outcome: "dispatched" })
      break
    }
    const seen = await existingObservation(seoDb(), siteId, e.provider, w.key)
    if (seen) {
      await setDispatch(row.id, "skipped", `This week already has a ${seen.purpose} observation for ${e.provider} (run ${seen.runId.slice(0, 8)}).`)
      events.push({ siteId, window: w.key, provider: e.provider, outcome: "skipped" })
      continue
    }
    const pf = await preflight(siteId, sched, e, w.key)
    const summary = { maxCost: pf.maxCost, warnings: pf.warnings, checkedAt: new Date().toISOString() }
    if (pf.kind === "budget") {
      await setDispatch(row.id, "budget_blocked", `${pf.reasons.join(" ")} Nothing was sent.${await nextFeasibleNote(siteId, e.provider, now)}`, { plan: summary })
      events.push({ siteId, window: w.key, provider: e.provider, outcome: "budget_blocked" })
      continue
    }
    if (pf.kind !== "ok") {
      await setDispatch(row.id, "blocked", pf.reasons.join(" "), { plan: summary })
      events.push({ siteId, window: w.key, provider: e.provider, outcome: "blocked", reason: pf.reasons.join(" ") })
      continue
    }
    try {
      const run = await createRun({
        siteId,
        keys: sched.scope.questions.map((q) => q.key),
        repeats: 1,
        provider: e.provider,
        model: e.model,
        scheduled: true,
        observationWindow: w.key,
        clientToken: tokenFor(row.id),
        confirmedMaxCost: Math.min(pf.maxCost, e.maxReservationUsd),
        by: SYSTEM,
      })
      await setDispatch(row.id, "dispatched", run.existing ? "Resumed after a restart." : null, { runId: run.runId, plan: { ...summary, runMaxCost: run.maxCost } })
      events.push({ siteId, window: w.key, provider: e.provider, outcome: "dispatched" })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await setDispatch(row.id, BUDGET.test(msg) ? "budget_blocked" : "blocked", msg, { plan: summary })
      events.push({ siteId, window: w.key, provider: e.provider, outcome: BUDGET.test(msg) ? "budget_blocked" : "blocked", reason: msg })
      continue
    }
    break
  }
  /* Once every engine's week is settled: anything a person must fix switches the schedule off. */
  const { rows: settled } = await seoDb().query(`SELECT provider, state, reason FROM geo.schedule_dispatches WHERE site_id = $1 AND schedule_version = $2 AND window_key = $3`, [
    siteId,
    sched.version,
    w.key,
  ])
  const allDone = sched.scope.engines.every((e) => settled.some((d) => d.provider === e.provider && TERMINAL.has(d.state)))
  const blocked = settled.filter((d) => d.state === "blocked")
  if (allDone && blocked.length) {
    const why = `Switched off automatically: ${blocked.map((d) => `${d.provider} — ${d.reason}`).join(" ")}`
    await seoDb().query(`UPDATE geo.schedules SET enabled = FALSE, disabled_reason = $3, disabled_at = NOW() WHERE id = $1 AND site_id = $2 AND enabled`, [sched.id, siteId, why.slice(0, 2000)])
    await log(siteId, sched.id, "disabled", null, { version: sched.version, window: w.key }, why.slice(0, 2000), SYSTEM)
    events.push({ siteId, window: w.key, provider: "", outcome: "disabled", reason: why })
  }
  return events
}

async function nextFeasibleNote(siteId: string, provider: string, now: Date): Promise<string> {
  try {
    const p = await projectSchedule(siteId, now, 8)
    const next = p?.rows.find((r) => r.provider === provider && r.window > windowAt((p.spec as WindowSpec), now).key && r.status === "ok")
    return next ? ` Next week that fits the budget: ${next.window}.` : " No week in the next eight fits the current budget."
  } catch {
    return ""
  }
}

/* ── Budget projection ─────────────────────────────────────────────────────────────────────── */

export interface ProjectionRow {
  window: string
  month: string
  provider: string
  status: "ok" | "budget_blocked" | "run_cap" | "sent" | "settled"
  /** What the run reserves before it is sent. */
  reservation: number
  /** The month's held amount just before this run, and at its peak while it runs. */
  heldBefore: number
  heldPeak: number
  /** After it finishes: held minus its reservation plus its expected cost. */
  heldAfter: number
  expectedCost: number
  note: string | null
}

export interface Projection {
  spec: WindowSpec
  monthlyCap: number
  runCap: number
  currentMonth: string
  /** Held now: finished costs, open reservations, uncertain charges and AI extraction. */
  currentHeld: number
  expected: Array<{ provider: string; cost: number; basis: string; fromRun: string | null }>
  rows: ProjectionRow[]
  notes: string[]
}

/** What an engine's last full observation cost, on the basis the budget now charges, and how sure that is. */
async function expectedCost(siteId: string, provider: string, questions: number, fallback: number): Promise<{ cost: number; basis: string; fromRun: string | null }> {
  const { rows: site } = await seoDb().query(`SELECT settings FROM seo.sites WHERE id = $1`, [siteId])
  const s = readGeoSettings(site[0]?.settings?.geo)
  const { rows } = await seoDb().query(
    `SELECT u.id, u.planned, u.config FROM geo.runs u WHERE u.site_id = $1 AND u.config->>'provider' = $2 AND u.purpose IN ('baseline', 'weekly')
        AND u.status IN ('completed', 'partial') ORDER BY u.created_at DESC LIMIT 1`,
    [siteId, provider]
  )
  if (!rows[0]) return { cost: fallback, basis: "no earlier run — the full reservation is assumed", fromRun: null }
  const price = priceFor({ ...s, provider: provider as any, model: rows[0].config.model })
  const algorithm = price?.searchTokensInUsage ? "cost-v2" : "cost-v1"
  const costs = await runCosts(siteId, rows[0].id)
  const total = algorithm === "cost-v2" ? costs.provisionalV2 ?? costs.recordedV1 ?? fallback : costs.recordedV1 ?? fallback
  const scaled = Math.round(((total * questions) / Math.max(1, rows[0].planned)) * 1e6) / 1e6
  const sure =
    costs.reconciliation.status === "reconciled"
      ? "matches the provider's bill"
      : price?.assumedMaxSearchQueries
        ? `provisional: charged at the assumed ${price.assumedMaxSearchQueries} searches per answer, not yet matched to a bill`
        : "provisional: not yet matched to a bill"
  return { cost: scaled, basis: `${algorithm}, last full observation — ${sure}`, fromRun: rows[0].id }
}

/**
 * The next weeks as the dispatcher would meet them, simulated with the real reservation sequence:
 * each engine in order reserves its full maximum on top of everything the month already holds
 * (finished costs, open reservations, uncertain charges, extraction); if that passes the monthly cap
 * or the run is above the per-run cap, that engine's week is blocked; otherwise, once it finishes,
 * its reservation is replaced by its expected cost. Months restart at zero in the budget's time zone.
 * Expected costs come from the last full observation, so they are an estimate — the blocking checks
 * use full reservations and are not.
 */
export async function projectSchedule(siteId: string, now = new Date(), weeks = 5, draft: ScheduleRow | null = null): Promise<Projection | null> {
  const sched = draft ?? (await latestSchedule(siteId))
  if (!sched) return null
  const { rows: site } = await seoDb().query(`SELECT settings FROM seo.sites WHERE id = $1`, [siteId])
  const s = readGeoSettings(site[0]?.settings?.geo)
  const { month: currentMonth, held: currentHeld } = await monthHeld(seoDb(), siteId)
  const windows = upcomingWindows(sched.spec, now, weeks)
  const questions = sched.scope.questions.length
  const reservation = new Map<string, number>()
  const expected: Projection["expected"] = []
  for (const e of sched.scope.engines) {
    const plan = await planRun({ siteId, keys: sched.scope.questions.map((q) => q.key), repeats: 1, provider: e.provider, model: e.model, purpose: "exploration" })
    reservation.set(e.provider, plan.maxCost)
    expected.push({ provider: e.provider, ...(await expectedCost(siteId, e.provider, questions, plan.maxCost)) })
  }
  const { rows: sent } = await seoDb().query(
    `SELECT window_key, provider, state FROM geo.schedule_dispatches WHERE site_id = $1 AND schedule_version = $2 AND window_key = ANY($3)`,
    [siteId, sched.version, windows.map((w) => w.key)]
  )
  const held = new Map<string, number>([[currentMonth.slice(0, 10), currentHeld]])
  const rows: ProjectionRow[] = []
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6
  for (const w of windows) {
    const month = budgetMonthOf(w, "Asia/Kolkata")
    let h = held.get(month) ?? 0
    for (const e of sched.scope.engines) {
      const R = reservation.get(e.provider) ?? 0
      const E = expected.find((x) => x.provider === e.provider)!.cost
      const done = sent.find((d) => d.window_key === w.key && d.provider === e.provider)
      if (done) {
        /* Already sent or settled this week: its cost is in the month's held figure already. */
        rows.push({ window: w.key, month, provider: e.provider, status: done.state === "dispatched" ? "sent" : "settled", reservation: R, heldBefore: h, heldPeak: h, heldAfter: h, expectedCost: 0, note: done.state })
        continue
      }
      if (R > s.runCapUsd + 1e-9) {
        rows.push({ window: w.key, month, provider: e.provider, status: "run_cap", reservation: R, heldBefore: h, heldPeak: h, heldAfter: h, expectedCost: E, note: `Reserves ${money(R)}, above the per-run cap of ${money(s.runCapUsd)}.` })
        continue
      }
      if (h + R > s.monthlyCapUsd + 1e-9) {
        rows.push({
          window: w.key,
          month,
          provider: e.provider,
          status: "budget_blocked",
          reservation: R,
          heldBefore: r6(h),
          heldPeak: r6(h + R),
          heldAfter: r6(h),
          expectedCost: E,
          note: `${money(h)} held + ${money(R)} reservation would pass the ${money(s.monthlyCapUsd)} monthly cap.`,
        })
        continue
      }
      rows.push({ window: w.key, month, provider: e.provider, status: "ok", reservation: R, heldBefore: r6(h), heldPeak: r6(h + R), heldAfter: r6(h + E), expectedCost: E, note: null })
      h += E
    }
    held.set(month, h)
  }
  const notes = [
    "Each week is checked with the engine's full reservation on top of what the month holds; expected costs only estimate what remains held afterwards.",
    "Uncertain answers keep their full reservation held until a bill or a person settles them.",
  ]
  if (sched.scope.engines.some((e) => e.provider === "gemini"))
    notes.push("Gemini's expected cost is charged at the assumed searches per answer; its bill may be lower or higher. Enter Gemini bills to see the difference.")
  return { spec: sched.spec, monthlyCap: s.monthlyCapUsd, runCap: s.runCapUsd, currentMonth: currentMonth.slice(0, 10), currentHeld, expected, rows, notes }
}

/* ── Run designation ───────────────────────────────────────────────────────────────────────── */

const DESIGNABLE = ["baseline", "weekly", "smoke", "exploration"]

/**
 * Say what a run is for — the only way a run becomes (or stops being) a measurement. A note is
 * required and the change is written to the review log; captures and retries keep their purpose; a
 * week cannot get a second observation for the same engine.
 */
export async function designateRun(siteId: string, runId: string, input: { purpose?: unknown; window?: unknown; note?: unknown }, by: string) {
  const purpose = String(input.purpose ?? "")
  const note = String(input.note ?? "").trim().slice(0, 500)
  if (!DESIGNABLE.includes(purpose)) throw new GeoError("Choose baseline, weekly, smoke or exploration.")
  if (!note) throw new GeoError("Say why this run's purpose is being set; it is recorded.")
  const { rows } = await seoDb().query(`SELECT id, trigger, status, purpose, observation_window, config->>'provider' AS provider, created_at FROM geo.runs WHERE id = $1 AND site_id = $2`, [runId, siteId])
  const run = rows[0]
  if (!run) throw new GeoError("That run was not found.")
  if (run.trigger === "capture" || run.trigger === "retry") throw new GeoError("Capture sessions and retries keep their purpose.")
  let window: string | null = null
  if (purpose === "weekly" || purpose === "baseline") {
    window = String(input.window ?? run.observation_window ?? "").trim() || (await latestSchedule(siteId).then((s) => (s ? windowAt(s.spec, new Date(run.created_at)).key : null)))
    if (!window || !/^\d{4}-\d{2}-\d{2}$/.test(window)) throw new GeoError("Give the observation week (YYYY-MM-DD).")
    const seen = await existingObservation(seoDb(), siteId, run.provider, window)
    if (seen && seen.runId !== runId) throw new GeoError(`The week of ${window} already has a ${seen.purpose} observation for ${run.provider} (run ${seen.runId.slice(0, 8)}).`)
  }
  await seoDb().query(`UPDATE geo.runs SET purpose = $3, observation_window = $4 WHERE id = $1 AND site_id = $2`, [runId, siteId, purpose, window])
  await seoDb().query(`INSERT INTO geo.review_log (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, 'run', $2, 'purpose', $3, $4, $5, $6)`, [
    siteId,
    runId,
    JSON.stringify({ purpose: run.purpose, window: run.observation_window }),
    JSON.stringify({ purpose, window }),
    note,
    by,
  ])
  return { purpose, window }
}

/* ── View ──────────────────────────────────────────────────────────────────────────────────── */

export async function scheduleView(siteId: string, now = new Date()) {
  const sched = await latestSchedule(siteId)
  await syncDispatches(siteId)
  const { rows: versions } = await seoDb().query(`SELECT * FROM geo.schedules WHERE site_id = $1 ORDER BY version DESC LIMIT 10`, [siteId])
  const { rows: dispatches } = await seoDb().query(
    `SELECT d.*, u.status AS run_status, u.planned, u.cost::float AS run_cost FROM geo.schedule_dispatches d LEFT JOIN geo.runs u ON u.id = d.run_id AND u.site_id = d.site_id
      WHERE d.site_id = $1 ORDER BY d.window_start DESC, d.created_at DESC LIMIT 60`,
    [siteId]
  )
  const spec = sched?.spec ?? DEFAULT_SPEC
  const current = windowAt(spec, now)
  const next = upcomingWindows(spec, now, 1, false)[0]
  const lastRun = dispatches.find((d) => d.run_id)
  const lastSuccess = dispatches.find((d) => d.state === "completed" || d.state === "partial")
  const readiness = sched ? await Promise.all(sched.scope.engines.map((e) => preflight(siteId, sched, e, next.key))) : []
  const winOut = (w: Window) => ({ key: w.key, start: w.start.toISOString(), end: w.end.toISOString() })
  return {
    schedule: sched,
    versions: versions.map(rowOut).map((v) => ({ version: v.version, enabled: v.enabled, createdAt: v.createdAt, createdBy: v.createdBy, supersededAt: v.supersededAt, disabledReason: v.disabledReason })),
    defaults: DEFAULT_SPEC,
    currentWindow: { ...winOut(current), open: now < current.end },
    nextWindow: winOut(next),
    nextDue: sched?.enabled ? winOut(now < current.end && new Date(sched.enabledAt!) <= current.start ? current : next) : null,
    lastRun: lastRun ? { window: lastRun.window_key, provider: lastRun.provider, runId: lastRun.run_id, at: iso(lastRun.updated_at) } : null,
    lastSuccess: lastSuccess ? { window: lastSuccess.window_key, provider: lastSuccess.provider, runId: lastSuccess.run_id, at: iso(lastSuccess.updated_at) } : null,
    dispatches: dispatches.map((d) => ({
      id: d.id,
      version: d.schedule_version,
      window: d.window_key,
      windowStart: iso(d.window_start),
      provider: d.provider,
      model: d.model,
      state: d.state,
      reason: d.reason,
      runId: d.run_id,
      runStatus: d.run_status,
      runCost: d.run_cost,
      updatedAt: iso(d.updated_at),
    })),
    readiness: readiness.map(({ plan: _p, ...r }) => r),
    geminiBilled: await geminiBilled(siteId),
    projection: sched ? await projectSchedule(siteId, now, 5, sched) : null,
    engines: SCHEDULE_ENGINES,
  }
}
