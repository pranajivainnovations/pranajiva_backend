import { seoDb } from "../seo/db"
import { APPS, EFFECTIVE_MARKET_SQL } from "./capture"
import { classifyBrand, ENTITY_VERSION } from "./evidence"
import { computeMetrics, type Metrics, type MetricRow } from "./metrics"
import { fakeAllowed } from "./providers/fake"
import { recordCosts, recordVerdict } from "./records"
import { unrelatedFor } from "./runner"
import { COST_ALGORITHMS, validateGeoSettings } from "./settings"
import { GeoError, type RunConfig } from "./types"

/**
 * The effective brand verdict comes from one place: the geo.effective_entity view (latest
 * correction, else the automatic verdict). Kept as a fragment for queries aliased `r`.
 */
export const EFFECTIVE_ENTITY_SQL = `(SELECT e.entity FROM geo.effective_entity e WHERE e.request_id = r.id)`

/**
 * Answers stored before the current extractor get its verdict. The answer is never touched; the
 * earlier verdict stays in geo.entity_verdicts; no provider is called.
 */
export async function backfillEntities(siteId: string, runId: string): Promise<number> {
  const { rows } = await seoDb().query(
    `SELECT r.id, r.answer, u.config FROM geo.requests r JOIN geo.runs u ON u.id = r.run_id AND u.site_id = r.site_id
      WHERE r.run_id = $1 AND r.site_id = $2 AND COALESCE(LENGTH(r.answer), 0) > 0 AND r.extractor_version IS DISTINCT FROM $3`,
    [runId, siteId, ENTITY_VERSION]
  )
  for (const r of rows) {
    const config = r.config as RunConfig
    const { rows: cites } = await seoDb().query(`SELECT kind, owned, host FROM geo.citations WHERE request_id = $1 AND site_id = $2`, [r.id, siteId])
    const v = classifyBrand(r.answer, config.brandAliases, config.brandDomains, cites, await unrelatedFor(siteId, config))
    await recordVerdict(seoDb(), r.id, siteId, v)
    await seoDb().query(`UPDATE geo.requests SET brand_entity = $2, brand_signals = $3, extractor_version = $4 WHERE id = $1 AND site_id = $5`, [
      r.id,
      v.entity,
      JSON.stringify(v.signals),
      ENTITY_VERSION,
      siteId,
    ])
  }
  return rows.length
}

/** A person's verdict on whether an answer names the brand. Kept forever; the latest one counts. */
export async function reviewBrand(siteId: string, requestId: string, value: unknown, reason: unknown, by: string): Promise<void> {
  if (value !== "brand" && value !== "other") throw new GeoError("Choose whether this is the brand or another meaning.")
  const { rows } = await seoDb().query(
    `SELECT r.id, ${EFFECTIVE_ENTITY_SQL} AS current FROM geo.requests r WHERE r.id = $1 AND r.site_id = $2 AND COALESCE(LENGTH(r.answer), 0) > 0`,
    [requestId, siteId]
  )
  if (!rows[0]) throw new GeoError("That answer was not found.")
  if (rows[0].current === value) throw new GeoError("That is already the verdict.")
  await seoDb().query(
    `INSERT INTO geo.corrections (request_id, site_id, field, from_value, to_value, reason, actor) VALUES ($1, $2, 'brand_entity', $3, $4, $5, $6)`,
    [requestId, siteId, rows[0].current, value, String(reason ?? "").trim().slice(0, 500) || null, by]
  )
}

/** Save a site's GEO settings into its existing SEO settings record (settings.geo). */
export async function saveGeoSettings(siteId: string, input: unknown): Promise<void> {
  const { rows } = await seoDb().query(`SELECT settings->'geo'->'unrelatedEntities' AS u, settings->'geo'->'aiExtraction' AS ai FROM seo.sites WHERE id = $1`, [siteId])
  if (!rows[0]) throw new GeoError("That site was not found.")
  /* The settings form edits neither the unrelated-entity list nor AI extraction; keep them unless sent. */
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  const geo = validateGeoSettings({
    ...raw,
    ...("unrelatedEntities" in raw ? {} : { unrelatedEntities: rows[0].u ?? [] }),
    ...("aiExtraction" in raw ? {} : { aiExtraction: rows[0].ai ?? undefined }),
  })
  await seoDb().query(`UPDATE seo.sites SET settings = jsonb_set(settings, '{geo}', $2::jsonb, true), updated_at = NOW() WHERE id = $1`, [
    siteId,
    JSON.stringify(geo),
  ])
}

/** One run's answers as metric rows: effective verdicts, effective market, its required-search flag. */
async function metricRows(siteId: string, runId: string): Promise<{ planned: number; rows: MetricRow[] }> {
  const { rows: run } = await seoDb().query(`SELECT planned, config FROM geo.runs WHERE id = $1 AND site_id = $2`, [runId, siteId])
  if (!run[0]) throw new GeoError("That run was not found.")
  await backfillEntities(siteId, runId)
  const required = (run[0].config as RunConfig).searchMode === "required"
  const { rows } = await seoDb().query(
    `SELECT r.state, r.provider, r.model, r.mode, v.branded, p.category, COALESCE(LENGTH(r.answer), 0) > 0 AS has_answer,
            r.brand_mentioned, r.citations_supported, r.search_observed, ${EFFECTIVE_ENTITY_SQL} AS brand_entity,
            CASE WHEN r.mode = 'app' THEN ${EFFECTIVE_MARKET_SQL} END AS market,
            EXISTS (SELECT 1 FROM geo.citations c WHERE c.request_id = r.id AND c.site_id = r.site_id AND c.kind = 'inline' AND c.owned) AS cites_own
       FROM geo.requests r
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
       JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE r.run_id = $1 AND r.site_id = $2`,
    [runId, siteId]
  )
  return {
    planned: run[0].planned,
    rows: rows.map((r) => ({
      state: r.state,
      provider: r.provider,
      model: r.model,
      mode: r.mode,
      branded: r.branded,
      category: r.category,
      hasAnswer: r.has_answer,
      brandMentioned: r.brand_mentioned,
      brandEntity: r.brand_entity,
      searchObserved: r.search_observed,
      citationsSupported: r.citations_supported,
      citesOwn: r.cites_own,
      searchRequired: required,
      market: r.market,
    })),
  }
}

/** The measurements of one run, counted from its stored answers (metrics.ts). */
export async function runMetrics(siteId: string, runId: string): Promise<Metrics> {
  const { planned, rows } = await metricRows(siteId, runId)
  return computeMetrics(rows, planned)
}

/* ── Costs ────────────────────────────────────────────────────────────────────────────────────── */

/**
 * How close OPS's calculated total must be to the provider's bill to count as a match: $0.0005 or
 * 0.1% of the bill, whichever is larger. OPS rounds each answer to whole microdollars and providers
 * bill at their own precision, so totals of many answers can differ by fractions of a cent; anything
 * wider than this is a real difference and stays provisional.
 */
export const RECON_TOLERANCE = { absUsd: 0.0005, relative: 0.001 }

export const withinTolerance = (billed: number, calculated: number) =>
  Math.abs(billed - calculated) <= Math.max(RECON_TOLERANCE.absUsd, RECON_TOLERANCE.relative * Math.abs(billed))

export interface CostReconciliation {
  /** reconciled: a provider bill for a period covering every metered answer of the run matches OPS's corrected total. */
  status: "reconciled" | "provisional"
  /** Which OPS calculation the bill matched (cost-v2 normally). */
  matched: "cost-v2" | "cost-v1" | null
  entryId: string | null
  billed: string | null
  difference: number | null
  /** Why it is still provisional, in plain words. */
  reason: string | null
}

export interface RunCosts {
  /** The most the run could have cost, reserved before anything was sent. */
  reserved: number
  /** What the budget counts now (reservations still held, else recorded cost). */
  held: number
  /** Sum of recorded cost-v1 (what OPS recorded at the time). */
  recordedV1: number | null
  /** Sum of cost-v2 (search block not added twice). */
  provisionalV2: number | null
  /** Whether a provider bill confirms the corrected cost. Worked out on read; no cost record changes. */
  reconciliation: CostReconciliation
  /** Answers with metered usage; the rest carry their reservation. */
  metered: number
  unmetered: number
  searchCalls: number
  inputTokens: number
  outputTokens: number
}

const usd = (micros: unknown) => (micros == null ? null : Number(micros) / 1e6)

/** The calendar day of a timestamp in a bill's time zone. */
const dayIn = (at: Date, tz: string) => new Date(at.getTime() + (tz === "Asia/Kolkata" ? 5.5 * 3_600_000 : 0)).toISOString().slice(0, 10)

/**
 * A run's costs, side by side. Revisions are computed from stored usage and the run's frozen price
 * on first view (idempotent, no provider call); nothing recorded is overwritten.
 */
/**
 * Every costing algorithm's figure for each metered answer — one run, or the whole site. Insert-only
 * (ON CONFLICT DO NOTHING): a recorded or earlier figure is never changed. Called before costs are
 * shown or compared with a bill, so a comparison never depends on someone having opened a run page
 * (the November runs had no cost-v2 until 2 Dec 2026 for exactly that reason).
 */
export async function ensureCostRevisions(siteId: string, runId: string | null = null): Promise<number> {
  const { rows: missing } = await seoDb().query(
    `SELECT r.id, r.usage, u.config->'price' AS price FROM geo.requests r JOIN geo.runs u ON u.id = r.run_id AND u.site_id = r.site_id
      WHERE r.site_id = $1 AND ($2::uuid IS NULL OR r.run_id = $2) AND r.mode = 'api' AND r.usage->>'basis' = 'metered' AND u.config ? 'price'
        AND NOT EXISTS (SELECT 1 FROM geo.cost_revisions c WHERE c.request_id = r.id AND c.algorithm = $3)`,
    [siteId, runId, COST_ALGORITHMS.v2]
  )
  for (const m of missing) {
    const u = m.usage
    const searches = Number(u.searchCallsCharged ?? u.searchCalls) || 0
    await recordCosts(seoDb(), m.id, siteId, { inputTokens: Number(u.inputTokens) || 0, outputTokens: Number(u.outputTokens) || 0, searchCalls: searches }, m.price)
  }
  return missing.length
}

export async function runCosts(siteId: string, runId: string): Promise<RunCosts> {
  const { rows: run } = await seoDb().query(`SELECT max_cost, config FROM geo.runs WHERE id = $1 AND site_id = $2`, [runId, siteId])
  if (!run[0]) throw new GeoError("That run was not found.")
  const config = run[0].config as RunConfig
  if (config.price) await ensureCostRevisions(siteId, runId)
  const { rows } = await seoDb().query(
    `SELECT COALESCE(SUM(CASE WHEN r.state IN ('queued','running','retry_wait','uncertain') THEN r.reserved_cost ELSE COALESCE(r.actual_cost, r.reserved_cost) END), 0)::float AS held,
            COUNT(*) FILTER (WHERE r.usage->>'basis' = 'metered')::int AS metered,
            COUNT(*) FILTER (WHERE r.mode = 'api' AND r.state NOT IN ('queued','skipped','cancelled') AND COALESCE(r.usage->>'basis', '') <> 'metered')::int AS unmetered,
            COALESCE(SUM((r.usage->>'searchCalls')::int), 0)::int AS search_calls,
            COALESCE(SUM((r.usage->>'inputTokens')::int), 0)::int AS input_tokens,
            COALESCE(SUM((r.usage->>'outputTokens')::int), 0)::int AS output_tokens,
            (SELECT SUM(c.amount_micros) FROM geo.cost_revisions c JOIN geo.requests x ON x.id = c.request_id WHERE x.run_id = $1 AND c.site_id = $2 AND c.algorithm = 'cost-v1') AS v1,
            (SELECT SUM(c.amount_micros) FROM geo.cost_revisions c JOIN geo.requests x ON x.id = c.request_id WHERE x.run_id = $1 AND c.site_id = $2 AND c.algorithm = 'cost-v2') AS v2
       FROM geo.requests r WHERE r.run_id = $1 AND r.site_id = $2`,
    [runId, siteId]
  )
  const r = rows[0]
  return {
    reserved: Number(run[0].max_cost),
    held: r.held,
    recordedV1: usd(r.v1),
    provisionalV2: usd(r.v2),
    reconciliation: r.metered ? await reconcileRun(siteId, runId, config.provider) : provisional("No metered answers to reconcile."),
    metered: r.metered,
    unmetered: r.unmetered,
    searchCalls: r.search_calls,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
  }
}

const provisional = (reason: string): CostReconciliation => ({ status: "provisional", matched: null, entryId: null, billed: null, difference: null, reason })

/** A run is reconciled when a current bill entry covers every one of its metered answers and matches. */
async function reconcileRun(siteId: string, runId: string, provider: string): Promise<CostReconciliation> {
  const { rows: answered } = await seoDb().query(
    `SELECT finished_at FROM geo.requests WHERE run_id = $1 AND site_id = $2 AND mode = 'api' AND usage->>'basis' = 'metered' AND finished_at IS NOT NULL`,
    [runId, siteId]
  )
  const entries = (await listReconciliations(siteId)).filter((e) => e.provider === provider && e.current)
  const covering = entries.filter((e) => answered.every((a) => {
    const d = dayIn(new Date(a.finished_at), e.periodTz)
    return d >= e.periodStart && d <= e.periodEnd
  }))
  if (!covering.length) return provisional("No provider bill has been entered for this run's dates.")
  const hit = covering.find((e) => e.match !== "none")
  if (!hit) {
    const e = covering[0]
    return { ...provisional(`The bill for ${e.periodStart} → ${e.periodEnd} differs from OPS by $${Math.abs(e.difference ?? 0).toFixed(4)}.`), entryId: e.id, billed: e.billed, difference: e.difference }
  }
  return { status: "reconciled", matched: hit.match === "v1" ? "cost-v1" : "cost-v2", entryId: hit.id, billed: hit.billed, difference: hit.difference, reason: null }
}

/** The provider's own figure for a period, entered by a person. Kept forever; a correction is a new entry. */
export async function addReconciliation(
  siteId: string,
  input: {
    provider?: unknown
    periodStart?: unknown
    periodEnd?: unknown
    periodTz?: unknown
    amountUsd?: unknown
    searchCalls?: unknown
    provenance?: unknown
    note?: unknown
  },
  by: string
): Promise<{ id: string }> {
  const provider = String(input.provider ?? "").trim().toLowerCase()
  if (!/^[a-z]{2,16}$/.test(provider)) throw new GeoError("Choose the provider the bill is from.")
  const start = String(input.periodStart ?? "")
  const end = String(input.periodEnd ?? "")
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || end < start) throw new GeoError("Give the period as two dates, start first.")
  const tz = input.periodTz === "Asia/Kolkata" ? "Asia/Kolkata" : input.periodTz == null || input.periodTz === "UTC" ? "UTC" : null
  if (!tz) throw new GeoError("The period's days are counted in UTC or India time.")
  /* Kept exactly as typed — a bill line such as 0.0137832 is not rounded to what OPS displays. */
  const amount = String(input.amountUsd ?? "").trim()
  if (!/^\d{1,9}(\.\d{1,12})?$/.test(amount)) throw new GeoError("The amount must be a number of US dollars (up to 12 decimal places).")
  const calls = input.searchCalls === "" || input.searchCalls == null ? null : Number(input.searchCalls)
  if (calls != null && !(Number.isInteger(calls) && calls >= 0)) throw new GeoError("Search calls must be a whole number.")
  const provenance = String(input.provenance ?? "").trim().slice(0, 500)
  if (!provenance) throw new GeoError("Say where the figure comes from (for example, the usage export of 2 December).")
  const { rows } = await seoDb().query(
    `INSERT INTO geo.reconciliations (site_id, provider, period_start, period_end, period_tz, amount, search_calls, provenance, note, entered_by)
     VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, $8, $9, $10) RETURNING id`,
    [siteId, provider, start, end, tz, amount, calls, provenance, String(input.note ?? "").trim().slice(0, 1000) || null, by]
  )
  return rows[0]
}

export interface ReconciliationView {
  id: string
  provider: string
  periodStart: string
  periodEnd: string
  periodTz: "UTC" | "Asia/Kolkata"
  /** Exactly as entered (full precision, as text). */
  billed: string
  billedSearchCalls: number | null
  provenance: string
  note: string | null
  enteredBy: string
  enteredAt: string
  /** False when a later entry covers the same provider and period: kept, but no longer the one that counts. */
  current: boolean
  /** What OPS has for the same provider and days (in the entry's time zone). */
  ops: { recordedV1: number; provisionalV2: number; searchCalls: number; requests: number }
  /** Which OPS total the bill matches within RECON_TOLERANCE (v2 checked first), or none. */
  match: "v2" | "v1" | "none"
  /** Billed minus OPS cost-v2. */
  difference: number | null
}

/** Every entry, newest first, beside what OPS recorded for the same provider and period. */
export async function listReconciliations(siteId: string): Promise<ReconciliationView[]> {
  await ensureCostRevisions(siteId)
  const inPeriod = `r.provider = g.provider AND (r.finished_at AT TIME ZONE g.period_tz)::date BETWEEN g.period_start AND g.period_end`
  const { rows } = await seoDb().query(
    `SELECT g.*, g.period_start::text AS start_day, g.period_end::text AS end_day, g.amount::text AS amount_text,
            (SELECT COALESCE(SUM(c.amount_micros) FILTER (WHERE c.algorithm = 'cost-v1'), 0) FROM geo.cost_revisions c JOIN geo.requests r ON r.id = c.request_id
              WHERE c.site_id = g.site_id AND ${inPeriod}) AS v1,
            (SELECT COALESCE(SUM(c.amount_micros) FILTER (WHERE c.algorithm = 'cost-v2'), 0) FROM geo.cost_revisions c JOIN geo.requests r ON r.id = c.request_id
              WHERE c.site_id = g.site_id AND ${inPeriod}) AS v2,
            (SELECT COALESCE(SUM((r.usage->>'searchCalls')::int), 0) FROM geo.requests r WHERE r.site_id = g.site_id AND r.mode = 'api' AND ${inPeriod}) AS calls,
            (SELECT COUNT(*) FROM geo.requests r WHERE r.site_id = g.site_id AND r.mode = 'api' AND r.usage->>'basis' = 'metered' AND ${inPeriod})::int AS n,
            NOT EXISTS (SELECT 1 FROM geo.reconciliations l WHERE l.site_id = g.site_id AND l.provider = g.provider AND l.period_start = g.period_start
                          AND l.period_end = g.period_end AND l.period_tz = g.period_tz AND (l.entered_at, l.id) > (g.entered_at, g.id)) AS current
       FROM geo.reconciliations g WHERE g.site_id = $1 ORDER BY g.entered_at DESC, g.id DESC`,
    [siteId]
  )
  return rows.map((g) => {
    const billed = Number(g.amount_text)
    const v1 = Number(g.v1) / 1e6
    const v2 = Number(g.v2) / 1e6
    const match = g.n === 0 ? "none" : withinTolerance(billed, v2) ? "v2" : withinTolerance(billed, v1) ? "v1" : "none"
    return {
      id: g.id,
      provider: g.provider,
      /* As text: a DATE parsed into a JS Date lands on local midnight and can shift a day. */
      periodStart: g.start_day,
      periodEnd: g.end_day,
      periodTz: g.period_tz,
      billed: String(g.amount_text).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""),
      billedSearchCalls: g.search_calls,
      provenance: g.provenance,
      note: g.note,
      enteredBy: g.entered_by,
      enteredAt: new Date(g.entered_at).toISOString(),
      current: g.current,
      ops: { recordedV1: v1, provisionalV2: v2, searchCalls: Number(g.calls), requests: g.n },
      match,
      difference: g.n ? Math.round((billed - v2) * 1e8) / 1e8 : null,
    }
  })
}

/* ── Compare ──────────────────────────────────────────────────────────────────────────────────── */

/** API engines GEO knows about, and why one may have no column yet. */
export const API_ENGINES: Array<{ provider: string; label: string; pending?: string }> = [
  { provider: "openai", label: "OpenAI API" },
  { provider: "gemini", label: "Gemini API", pending: "No finished run yet — needs its key, a price with an assumed search maximum, and approval." },
  { provider: "perplexity", label: "Perplexity API", pending: "Adapter not built yet (Sprint 2, stage 4)." },
  { provider: "anthropic", label: "Claude API", pending: "Adapter not built yet (Sprint 2, stage 4)." },
]

export interface CompareColumn {
  key: string
  label: string
  kind: "api" | "app"
  runId: string | null
  /** Why there is nothing to show (N/A), when runId is null or the numbers could not be counted. */
  reason: string | null
  at: string | null
  model: string | null
  searchMode: string | null
  market: string | null
  /** The question versions the run asked, so like can be matched with like. */
  promptSet: string | null
  questions: number
  metrics: Metrics | null
  costs: RunCosts | null
  limitations: string[]
}

/** The latest finished API run per engine and the latest capture session per app. Read-only. */
export async function compareData(siteId: string): Promise<{ columns: CompareColumn[] }> {
  const { rows: runs } = await seoDb().query(
    `SELECT DISTINCT ON (COALESCE(u.config->>'provider', ''), u.trigger = 'capture')
            u.id, u.trigger, u.status, u.config, u.prompts, u.created_at
       FROM geo.runs u
      WHERE u.site_id = $1 AND u.status IN ('completed', 'partial', 'running')
        AND ((u.trigger IN ('manual') AND u.status <> 'running') OR u.trigger = 'capture')
      ORDER BY COALESCE(u.config->>'provider', ''), u.trigger = 'capture', u.created_at DESC`,
    [siteId]
  )
  const promptSet = (prompts: Array<{ key: string; version: number }>) => {
    const vs = [...new Set(prompts.map((p) => p.version))]
    return `${prompts.length} question${prompts.length === 1 ? "" : "s"}, v${vs.join("/v")}`
  }
  const columnFor = async (run: any, label: string, kind: "api" | "app"): Promise<CompareColumn> => {
    const config = run.config as RunConfig & { note?: string }
    const limitations: string[] = []
    let metrics: Metrics | null = null
    let reason: string | null = null
    try {
      metrics = await runMetrics(siteId, run.id)
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e)
    }
    if (kind === "api" && config.searchNotForceable) limitations.push("This engine cannot be made to search: search was only observed, so it is not in the required-search comparison.")
    else if (kind === "api" && config.searchMode !== "required") limitations.push("Search was not required on this run.")
    if (kind === "api" && config.capabilities && !config.capabilities.searchCountReported)
      limitations.push("The engine does not report how many searches it billed; cost is charged at the assumed maximum until a bill is reconciled.")
    if (kind === "app") limitations.push("Captured by hand in the consumer app; the model and location are what the app showed.")
    if (metrics?.marketElsewhere) limitations.push(`${metrics.marketElsewhere} answer(s) not for India (e.g. US shopping results).`)
    if (metrics?.protocolMismatch) limitations.push(`${metrics.protocolMismatch} answer(s) did not search although search was required; left out of the rates.`)
    return {
      key: kind === "api" ? `api:${config.provider}` : `app:${config.provider}`,
      label,
      kind,
      runId: run.id,
      reason,
      at: new Date(run.created_at).toISOString(),
      model: kind === "api" ? config.model : null,
      searchMode: kind === "api" ? config.searchMode ?? "auto" : null,
      market: kind === "api" ? `${config.country} (requested; ${config.capabilities?.location ?? "approximate country"})` : null,
      promptSet: promptSet(run.prompts ?? []),
      questions: (run.prompts ?? []).length,
      metrics,
      costs: kind === "api" ? await runCosts(siteId, run.id) : null,
      limitations,
    }
  }
  const columns: CompareColumn[] = []
  /* The fake provider only exists in tests and local development; production never shows it. */
  const engines = fakeAllowed() ? [...API_ENGINES, { provider: "fake", label: "Fake provider (local only)" }] : API_ENGINES
  for (const e of engines) {
    const run = runs.find((r) => r.trigger !== "capture" && r.config?.provider === e.provider)
    if (run) columns.push(await columnFor(run, e.label, "api"))
    else
      columns.push({
        key: `api:${e.provider}`,
        label: e.label,
        kind: "api",
        runId: null,
        reason: e.pending ?? "No finished run yet.",
        at: null,
        model: null,
        searchMode: null,
        market: null,
        promptSet: null,
        questions: 0,
        metrics: null,
        costs: null,
        limitations: [],
      })
  }
  for (const [app, label] of Object.entries(APPS)) {
    const run = runs.find((r) => r.trigger === "capture" && r.config?.provider === app)
    if (run) columns.push(await columnFor(run, `${label} app`, "app"))
    else
      columns.push({
        key: `app:${app}`,
        label: `${label} app`,
        kind: "app",
        runId: null,
        reason: "No capture session yet.",
        at: null,
        model: null,
        searchMode: null,
        market: null,
        promptSet: null,
        questions: 0,
        metrics: null,
        costs: null,
        limitations: [],
      })
  }
  return { columns }
}
