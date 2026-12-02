import { seoDb } from "../seo/db"
import { resolveKey } from "./keys"
import { getProvider } from "./providers"
import { fakeAllowed } from "./providers/fake"
import { INSTRUCTION, MAX_ATTEMPTS, maxCostPerRequest, PRICE_MAX_AGE_DAYS, priceFor, priceKey, priceStale, readGeoSettings, type GeoSettings } from "./settings"
import { windowAt } from "./schedule/window"
import { GeoError, HELD_STATES, type PromptSnapshot, type ProviderId, type RunConfig } from "./types"

/**
 * Planning and starting a run, with the money rules:
 *
 *   - Before anything is sent, every request reserves the most it can cost under the run's limits
 *     (tokens, searches, at the prices recorded with their checked-on date).
 *   - A run may not reserve more than the per-run cap, and this month's held spend plus the run's
 *     reservation may not pass the monthly cap. Held spend = metered cost of finished requests +
 *     the full reservation of anything queued, in flight, or "uncertain" (sent, outcome unknown —
 *     it stays held until someone confirms the bill).
 *   - The check and the reservation happen in one transaction under a per-site lock, so two runs
 *     started at the same moment cannot both squeeze under the cap.
 *   - The operator confirms the maximum shown in the preview; if it has changed, nothing starts.
 *   - The preview's token makes a double click return the same run instead of a second one.
 *   - A retry is a new run of its own (trigger "retry"), planned and reserved like any other; the
 *     requests it retries keep whatever they hold.
 *   - The run stores its exact configuration and question wording; triggers stop either changing.
 */

type Q = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> }

export const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('geo-budget:' || $1::text))`
export const MONTH_SQL = `(date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata'))::date`
export const HELD_SQL = `CASE WHEN r.state IN (${HELD_STATES.map((s) => `'${s}'`).join(", ")}) THEN r.reserved_cost ELSE COALESCE(r.actual_cost, r.reserved_cost) END`

export interface PlanInput {
  siteId: string
  /** Question IDs (PJ-01…); empty or missing = every active question. */
  keys?: string[] | null
  /** Overrides every question's repeat count for this run. */
  repeats?: number | null
  /** Retry: the run whose failed / uncertain / skipped / cancelled requests are asked again… */
  retryOf?: string | null
  /** …all of them, or only these. */
  requestIds?: string[] | null
  /** Ask a different engine than the site's default (fresh runs only); its own price applies. */
  provider?: string | null
  model?: string | null
  /** What the run is for (Sprint 3). Manual runs default to "exploration"; only weekly/baseline runs are measurements. */
  purpose?: RunPurpose | null
  /** The observation week (window key) a weekly run belongs to. */
  observationWindow?: string | null
  /** The person saw the duplicate-observation warning and still wants this run. */
  allowDuplicate?: boolean
  /** Internal: a dispatch of the weekly schedule (never set from the API). */
  scheduled?: boolean
}

export type RunPurpose = "baseline" | "weekly" | "smoke" | "exploration" | "retry" | "capture"
/** Purposes a person can choose when starting a run by hand. Baseline is only ever designated. */
export const MANUAL_PURPOSES: RunPurpose[] = ["exploration", "smoke", "weekly"]

/**
 * An existing measurement for this engine in the given week: a baseline or weekly run that was not
 * cancelled, blocked or failed outright, or a scheduled dispatch already sent. Used to stop a second,
 * accidental full observation of the same week.
 */
export async function existingObservation(db: Q, siteId: string, provider: string, windowKey: string): Promise<{ runId: string; purpose: string } | null> {
  const { rows } = await db.query(
    `SELECT u.id, u.purpose FROM geo.runs u
      WHERE u.site_id = $1 AND u.config->>'provider' = $2 AND u.observation_window = $3 AND u.purpose IN ('baseline', 'weekly')
        AND u.status NOT IN ('cancelled', 'budget_blocked', 'failed')
      ORDER BY u.created_at DESC LIMIT 1`,
    [siteId, provider, windowKey]
  )
  return rows[0] ? { runId: rows[0].id, purpose: rows[0].purpose } : null
}

/** The window key of the current week under the site's latest schedule version, if it has one. */
async function currentWindowKey(db: Q, siteId: string, now = new Date()): Promise<string | null> {
  try {
    const { rows } = await db.query(`SELECT weekday, local_time, timezone, window_hours FROM geo.schedules WHERE site_id = $1 ORDER BY version DESC LIMIT 1`, [siteId])
    if (!rows[0]) return null
    return windowAt({ weekday: rows[0].weekday, localTime: rows[0].local_time, timezone: rows[0].timezone, windowHours: rows[0].window_hours }, now).key
  } catch (e: any) {
    if (e?.code === "42P01") return null
    throw e
  }
}

export interface Plan {
  ok: boolean
  blockers: string[]
  /** Not blocking, but the operator must see them before confirming (e.g. a cost ceiling the engine cannot enforce). */
  warnings: string[]
  trigger: "manual" | "retry" | "schedule"
  purpose: RunPurpose
  observationWindow: string | null
  provider: string
  model: string
  prompts: PromptSnapshot[]
  requests: number
  perRequestMax: number
  maxCost: number
  month: string
  monthHeld: number
  monthlyCap: number
  runCap: number
  priceCheckedOn: string | null
  config: RunConfig | null
}

const money = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`
const round6 = (n: number) => Math.round(n * 1e6) / 1e6

async function siteSettings(db: Q, siteId: string): Promise<GeoSettings> {
  const { rows } = await db.query(`SELECT settings FROM seo.sites WHERE id = $1`, [siteId])
  if (!rows[0]) throw new GeoError("That site was not found.")
  return readGeoSettings(rows[0].settings?.geo)
}

/** What the AI extractor holds this month: reservations still open, else what each answer cost. */
export const EXTRACTION_HELD_SQL = `COALESCE((SELECT SUM(CASE WHEN i.state IN ('queued', 'running', 'uncertain') THEN i.reserved_cost ELSE COALESCE(i.actual_cost, 0) END)
   FROM geo.extraction_items i JOIN geo.extractions x ON x.id = i.extraction_id AND x.site_id = i.site_id
  WHERE i.site_id = $1 AND x.budget_month = ${MONTH_SQL}), 0)`

/**
 * Everything GEO holds this month for a site: benchmark requests and AI extraction together, so the
 * monthly cap covers both. `extraction` is the extractor's part (its own cap is checked against it).
 */
export async function monthHeld(db: Q, siteId: string): Promise<{ month: string; held: number; extraction: number }> {
  let extraction = 0
  try {
    const { rows } = await db.query(`SELECT ${EXTRACTION_HELD_SQL}::float AS x`, [siteId])
    extraction = round6(rows[0].x)
  } catch (e: any) {
    /* Before the stage 3 migration the table does not exist; nothing can be held there. */
    if (e?.code !== "42P01") throw e
  }
  const { rows } = await db.query(
    `SELECT ${MONTH_SQL}::text AS month,
            COALESCE((SELECT SUM(${HELD_SQL}) FROM geo.requests r JOIN geo.runs u ON u.id = r.run_id AND u.site_id = r.site_id
                       WHERE r.site_id = $1 AND u.budget_month = ${MONTH_SQL}), 0)::float AS held`,
    [siteId]
  )
  return { month: rows[0].month, held: round6(rows[0].held + extraction), extraction }
}

async function freshPrompts(db: Q, siteId: string, keys: string[] | null, repeats: number | null, siteRepeats: number) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (p.id) p.id AS prompt_id, p.key, p.category, v.id AS version_id, v.version, v.text, v.branded, v.repeats
       FROM geo.prompts p JOIN geo.prompt_versions v ON v.prompt_id = p.id AND v.site_id = p.site_id
      WHERE p.site_id = $1 AND p.active AND ($2::text[] IS NULL OR p.key = ANY($2::text[]))
      ORDER BY p.id, v.version DESC`,
    [siteId, keys]
  )
  const prompts: PromptSnapshot[] = rows
    .map((r) => ({
      versionId: r.version_id,
      promptId: r.prompt_id,
      key: r.key,
      version: r.version,
      category: r.category,
      branded: r.branded,
      text: r.text,
      repeats: repeats ?? r.repeats ?? siteRepeats,
    }))
    .sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }))
  const missing = keys ? keys.filter((k) => !prompts.some((p) => p.key === k)) : []
  return { prompts, missing }
}

async function retryPrompts(db: Q, siteId: string, runId: string, requestIds: string[] | null) {
  const { rows: run } = await db.query(`SELECT config, trigger FROM geo.runs WHERE id = $1 AND site_id = $2`, [runId, siteId])
  if (!run[0]) throw new GeoError("That run was not found.")
  if (run[0].trigger === "capture") throw new GeoError("Captured answers are not retried through the API; capture the question again instead.")
  const { rows } = await db.query(
    `SELECT r.id, r.replicate, p.id AS prompt_id, p.key, p.category, v.id AS version_id, v.version, v.text, v.branded
       FROM geo.requests r
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
       JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE r.run_id = $1 AND r.site_id = $2 AND r.state IN ('failed', 'uncertain', 'skipped', 'cancelled')
        AND ($3::uuid[] IS NULL OR r.id = ANY($3::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM geo.requests x WHERE x.retry_of = r.id AND x.state NOT IN ('failed', 'skipped', 'cancelled', 'uncertain'))
      ORDER BY p.key, r.replicate`,
    [runId, siteId, requestIds]
  )
  const prompts: PromptSnapshot[] = rows.map((r) => ({
    versionId: r.version_id,
    promptId: r.prompt_id,
    key: r.key,
    version: r.version,
    category: r.category,
    branded: r.branded,
    text: r.text,
    repeats: 1,
    retryOf: r.id,
    replicate: r.replicate,
  }))
  return { prompts, original: run[0].config as RunConfig }
}

export async function planRun(input: PlanInput, db: Q = seoDb()): Promise<Plan> {
  const s = await siteSettings(db, input.siteId)
  const blockers: string[] = []
  const retry = Boolean(input.retryOf)
  if (input.repeats != null && !(Number.isInteger(input.repeats) && input.repeats >= 1 && input.repeats <= 5)) throw new GeoError("Repeats must be 1–5.")

  let prompts: PromptSnapshot[]
  let retryMode: "required" | "auto" | null = null
  let base: Pick<GeoSettings, "provider" | "model" | "maxOutputTokens" | "maxSearchCalls" | "maxInputTokens" | "timeoutMs" | "country" | "language"> = s
  if (retry) {
    const r = await retryPrompts(db, input.siteId, input.retryOf!, input.requestIds?.length ? input.requestIds : null)
    prompts = r.prompts
    /* Ask again exactly as the original run asked: same provider, model and limits; today's price and caps. */
    base = { ...s, ...r.original, provider: r.original.provider, model: r.original.model }
    retryMode = r.original.searchMode ?? "auto"
    if (!prompts.length) blockers.push("Nothing in that run needs retrying.")
  } else {
    if (input.provider) {
      const p = String(input.provider)
      const m = String(input.model ?? "").trim()
      if (!getProvider(p as ProviderId)) throw new GeoError(`Unknown engine “${p}”.`)
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/.test(m)) throw new GeoError("Give the exact model name for that engine.")
      base = { ...s, provider: p as ProviderId, model: m }
    }
    const keys = input.keys?.length ? input.keys.map((k) => String(k).trim().toUpperCase()) : null
    const r = await freshPrompts(db, input.siteId, keys, input.repeats ?? null, s.repeats)
    prompts = r.prompts
    if (r.missing.length) blockers.push(`Not found or switched off: ${r.missing.join(", ")}.`)
    if (!prompts.length) blockers.push("No questions to ask.")
  }

  const settingsForRun = { ...s, provider: base.provider, model: base.model }
  const price = priceFor(settingsForRun)
  const provider = getProvider(base.provider)
  const warnings: string[] = []
  if (!s.enabled) blockers.push("GEO is switched off for this site (GEO → Settings).")
  if (!provider) blockers.push(`Unknown provider “${base.provider}”.`)
  else if (!(s.approvedProviders.includes(provider.id) || (provider.id === "fake" && fakeAllowed())))
    blockers.push(`${provider.id} is not approved for runs on this site yet (GEO → Settings → Engines approved for runs).`)
  else {
    const key = provider.needsKey ? await resolveKey(provider.id) : null
    const why = provider.unavailable(key?.key ?? null)
    if (why) blockers.push(why)
  }
  if (!price) blockers.push(`No price is recorded for ${priceKey(settingsForRun)}. Add it in GEO → Settings, with the date you checked it.`)
  else if (priceStale(price)) blockers.push(`The price for ${priceKey(settingsForRun)} was checked on ${price.checkedOn}, more than ${PRICE_MAX_AGE_DAYS} days ago. Check the provider's price page and update it first.`)
  if (!(s.monthlyCapUsd > 0) || !(s.runCapUsd > 0)) blockers.push("Set a monthly cap and a per-run cap first.")
  const caps = provider?.capabilities
  if (caps && price && !caps.searchCeilingEnforced) {
    if (!price.assumedMaxSearchQueries)
      blockers.push(
        `${provider!.id} does not let OPS cap searches per answer or report how many it billed. Set an assumed maximum searches per answer on the ${priceKey(settingsForRun)} price first.`
      )
    else
      warnings.push(
        `${provider!.id} cannot be capped: each answer is reserved and charged at ${price.assumedMaxSearchQueries} searches. If it runs more, the bill can be higher than the reservation — reconcile it afterwards.`
      )
  }
  const searchNotForceable = Boolean(caps && !caps.searchForcing && (retryMode ?? s.searchMode) === "required")
  if (searchNotForceable) warnings.push(`${provider!.id} cannot be made to search. Search will only be observed, and this run will not be compared with required-search runs.`)

  /* What the run is for, and whether it would be a second observation of the same engine and week. */
  const scheduled = Boolean(input.scheduled)
  const purpose: RunPurpose = retry ? "retry" : scheduled ? "weekly" : (input.purpose ?? "exploration")
  if (!retry && !scheduled && !MANUAL_PURPOSES.includes(purpose)) throw new GeoError("A run started by hand is exploration, smoke or weekly; a baseline is only ever designated.")
  let observationWindow: string | null = null
  if (!retry) {
    const week = input.observationWindow ?? (await currentWindowKey(db, input.siteId))
    if (purpose === "weekly") {
      if (!week || !/^\d{4}-\d{2}-\d{2}$/.test(week)) blockers.push("A weekly run belongs to an observation week: set up the weekly schedule first.")
      else {
        observationWindow = week
        const seen = await existingObservation(db, input.siteId, base.provider, week)
        if (seen) blockers.push(`The week of ${week} already has a ${seen.purpose} observation for ${base.provider} (run ${seen.runId.slice(0, 8)}). A second one is not taken.`)
      }
    } else if (week && prompts.length) {
      const seen = await existingObservation(db, input.siteId, base.provider, week)
      const { rows: active } = await db.query(`SELECT COUNT(*)::int AS n FROM geo.prompts WHERE site_id = $1 AND active`, [input.siteId])
      if (seen && prompts.length >= active[0].n) {
        const msg = `${base.provider} already has an observation for the week of ${week} (run ${seen.runId.slice(0, 8)}). This would ask every question again at full cost, and it is not counted as a measurement.`
        if (input.allowDuplicate) warnings.push(`${msg} Running anyway, as exploration.`)
        else blockers.push(`${msg} Confirm “run anyway” to proceed.`)
      }
    }
  }

  const requests = prompts.reduce((n, p) => n + p.repeats, 0)
  if (requests > 500) blockers.push("More than 500 requests in one run — split it.")
  const perRequestMax = price ? maxCostPerRequest(base, price) : 0
  const maxCost = round6(perRequestMax * requests)
  const { month, held } = await monthHeld(db, input.siteId)
  if (price && s.runCapUsd > 0 && maxCost > s.runCapUsd + 1e-9) blockers.push(`This run could cost up to ${money(maxCost)}, above the per-run cap of ${money(s.runCapUsd)}.`)
  if (price && s.monthlyCapUsd > 0 && held + maxCost > s.monthlyCapUsd + 1e-9)
    blockers.push(`This month already holds ${money(held)}; this run could take it to ${money(held + maxCost)}, above the monthly cap of ${money(s.monthlyCapUsd)}.`)

  const config: RunConfig | null =
    price && provider
      ? {
          provider: base.provider,
          mode: provider.mode,
          model: base.model,
          price: { ...price, key: priceKey(settingsForRun) },
          perRequestMax,
          repeats: retry ? 1 : input.repeats ?? null,
          country: base.country,
          language: base.language,
          maxOutputTokens: base.maxOutputTokens,
          maxSearchCalls: base.maxSearchCalls,
          maxInputTokens: base.maxInputTokens,
          timeoutMs: base.timeoutMs,
          maxAttempts: MAX_ATTEMPTS,
          monthlyCapUsd: s.monthlyCapUsd,
          runCapUsd: s.runCapUsd,
          brandDomains: s.brandDomains,
          brandAliases: s.brandAliases,
          unrelatedEntities: s.unrelatedEntities,
          instruction: INSTRUCTION,
          citationsSupported: provider.citations,
          searchMode: searchNotForceable ? "auto" : retryMode ?? s.searchMode,
          capabilities: provider.capabilities,
          ...(searchNotForceable ? { searchNotForceable: true } : {}),
        }
      : null

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    trigger: retry ? "retry" : scheduled ? "schedule" : "manual",
    purpose,
    observationWindow,
    provider: base.provider,
    model: base.model,
    prompts,
    requests,
    perRequestMax,
    maxCost,
    month,
    monthHeld: held,
    monthlyCap: s.monthlyCapUsd,
    runCap: s.runCapUsd,
    priceCheckedOn: price?.checkedOn ?? null,
    config,
  }
}

const UUID = /^[0-9a-f-]{36}$/i

/** Plan again under the site's budget lock, check the operator saw this maximum, then reserve and queue. */
export async function createRun(
  input: PlanInput & { clientToken: string; confirmedMaxCost: number; by: string }
): Promise<{ runId: string; requests: number; maxCost: number; existing: boolean }> {
  if (!UUID.test(input.clientToken)) throw new GeoError("Open the preview again before starting.")
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    await client.query(LOCK_SQL, [input.siteId])
    const { rows: dup } = await client.query(`SELECT id, planned, max_cost FROM geo.runs WHERE site_id = $1 AND client_token = $2`, [
      input.siteId,
      input.clientToken,
    ])
    if (dup[0]) {
      await client.query("ROLLBACK")
      return { runId: dup[0].id, requests: dup[0].planned, maxCost: Number(dup[0].max_cost), existing: true }
    }
    const plan = await planRun(input, client)
    if (!plan.ok || !plan.config) throw new GeoError(plan.blockers.join(" "))
    if (!(Number(input.confirmedMaxCost) + 1e-9 >= plan.maxCost)) throw new GeoError(`The maximum cost is now ${money(plan.maxCost)}. Check the preview again.`)
    const { rows } = await client.query(
      `INSERT INTO geo.runs (site_id, trigger, retry_of, client_token, config, prompts, planned, max_cost, budget_month, created_by, purpose, observation_window)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${MONTH_SQL}, $9, $10, $11) RETURNING id`,
      [
        input.siteId,
        plan.trigger,
        input.retryOf ?? null,
        input.clientToken,
        JSON.stringify(plan.config),
        JSON.stringify(plan.prompts),
        plan.requests,
        plan.maxCost,
        input.by,
        plan.purpose,
        plan.observationWindow,
      ]
    )
    const runId = rows[0].id as string
    for (const p of plan.prompts) {
      const replicates = p.replicate ? [p.replicate] : Array.from({ length: p.repeats }, (_, i) => i + 1)
      for (const replicate of replicates)
        await client.query(
          `INSERT INTO geo.requests (run_id, site_id, prompt_version_id, provider, mode, model, replicate, retry_of, reserved_cost)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [runId, input.siteId, p.versionId, plan.config.provider, plan.config.mode, plan.config.model, replicate, p.retryOf ?? null, plan.perRequestMax]
        )
    }
    await client.query("COMMIT")
    return { runId, requests: plan.requests, maxCost: plan.maxCost, existing: false }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}
