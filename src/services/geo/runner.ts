import type { PoolClient } from "pg"

import { seoDb } from "../seo/db"
import { buildCitations, classifyBrand, ENTITY_VERSION, findBrand } from "./evidence"
import { HELD_SQL, monthHeld } from "./plan"
import { resolveKey } from "./keys"
import { getProvider } from "./providers"
import { recordCosts, recordVerdict } from "./records"
import { chargedUsage, meteredCost, readUnrelated } from "./settings"
import { GeoError, type ProviderResult, type RunConfig } from "./types"

/**
 * Works through queued requests, one at a time (a Postgres advisory lock keeps it to one runner,
 * across restarts too). Called by the job every minute and straight after "Run now".
 *
 *   claim      a request moves queued → running in one UPDATE that only succeeds once, so two
 *              runners, a double click or a restart never send the same request twice
 *   guard      before each send: if metered costs have pushed this run or this month past its cap,
 *              everything not yet sent is skipped and the run ends "budget_blocked"
 *   transient  (429, 5xx — the provider answered, nothing billed) retried up to the run's
 *              maxAttempts, waiting 30 s × 2^n with jitter, or longer if the provider says so
 *   never      (bad key, unknown model, no credit) failed at once; when it would fail the same way
 *              for every request, the rest of the run is skipped instead of hammering the provider
 *   uncertain  (timed out after sending) kept as "uncertain" with its full reservation held; never
 *              retried automatically — a person decides, and a retry is budgeted as a new run
 *   cancel     stops everything not yet sent; what was answered stays
 */

/** Version of the search-query reading in providers/*.ts (3C). */
export const QUERIES_PARSER_VERSION = "queries-v1"

const BACKOFF_MS = 30_000

async function exclusive<T>(fn: () => Promise<T>): Promise<T | null> {
  const client: PoolClient = await seoDb().connect()
  try {
    const { rows } = await client.query(`SELECT pg_try_advisory_lock(hashtext('geo-runner')) AS ok`)
    if (!rows[0]?.ok) return null
    try {
      return await fn()
    } finally {
      await client.query(`SELECT pg_advisory_unlock(hashtext('geo-runner'))`).catch(() => undefined)
    }
  } finally {
    client.release()
  }
}

const logEntry = (attempt: number, outcome: string, code?: string, message?: string) =>
  JSON.stringify([{ at: new Date().toISOString(), attempt, outcome, ...(code ? { code } : {}), ...(message ? { message: message.slice(0, 300) } : {}) }])

async function skipRest(runId: string, code: string, message: string, provider?: string): Promise<void> {
  await seoDb().query(
    `UPDATE geo.requests SET state = 'skipped', actual_cost = 0, error_code = $2, error = $3, finished_at = NOW()
      WHERE run_id = $1 AND state IN ('queued', 'retry_wait') AND ($4::text IS NULL OR provider = $4)`,
    [runId, code, message, provider ?? null]
  )
}

/** When nothing is left to send: the run's outcome and what it holds. */
export async function finalizeRun(runId: string): Promise<void> {
  const { rows } = await seoDb().query(
    `SELECT u.status,
            COUNT(*) FILTER (WHERE r.state IN ('queued', 'running', 'retry_wait'))::int AS outstanding,
            COUNT(*) FILTER (WHERE r.state IN ('succeeded', 'partial', 'refused'))::int AS answered,
            COUNT(*) FILTER (WHERE r.state IN ('failed', 'skipped', 'cancelled', 'uncertain'))::int AS missing,
            COUNT(*) FILTER (WHERE r.error_code = 'budget')::int AS budget,
            COALESCE(SUM(${HELD_SQL}), 0)::float AS held
       FROM geo.runs u LEFT JOIN geo.requests r ON r.run_id = u.id AND r.site_id = u.site_id
      WHERE u.id = $1 GROUP BY u.status`,
    [runId]
  )
  const r = rows[0]
  if (!r || r.outstanding > 0) return
  const status =
    r.status === "cancelled" ? "cancelled" : r.budget > 0 ? "budget_blocked" : r.answered === 0 ? "failed" : r.missing > 0 ? "partial" : "completed"
  await seoDb().query(`UPDATE geo.runs SET status = $2, cost = $3, finished_at = COALESCE(finished_at, NOW()) WHERE id = $1`, [runId, status, r.held])
}

/** Frozen on the run since Sprint 2; earlier runs use the site's current list. */
export async function unrelatedFor(siteId: string, config: { unrelatedEntities?: unknown }) {
  if (Array.isArray(config.unrelatedEntities)) return readUnrelated(config.unrelatedEntities)
  const { rows } = await seoDb().query(`SELECT settings->'geo'->'unrelatedEntities' AS u FROM seo.sites WHERE id = $1`, [siteId])
  return readUnrelated(rows[0]?.u)
}

async function saveAnswer(req: { id: string; site_id: string; attempts: number; reserved_cost: string }, res: Extract<ProviderResult, { ok: true }>, config: RunConfig) {
  const charged = res.usage ? chargedUsage(res.usage, config.price) : null
  const cost = charged ? meteredCost(charged, config.price) : Number(req.reserved_cost)
  const usage = {
    ...(res.usage ?? {}),
    ...(charged && charged.searchCalls !== res.usage!.searchCalls ? { searchCallsCharged: charged.searchCalls } : {}),
    basis: res.usage ? "metered" : "reserved",
  }
  const brand = res.answer ? findBrand(res.answer, config.brandAliases) : null
  const citations = buildCitations(res.answer, res.evidence, config.brandDomains)
  const verdict = classifyBrand(res.answer, config.brandAliases, config.brandDomains, citations, await unrelatedFor(req.site_id, config))
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    await client.query(
      `UPDATE geo.requests
          SET state = $2, answer = $3, actual_model = $4, provider_request_id = $5, search_observed = $6, citations_supported = $7,
              usage = $8, actual_cost = $9, brand_mentioned = $10, brand_match = $11, error = $12, error_code = NULL, finished_at = NOW(),
              attempt_log = attempt_log || $13::jsonb, brand_entity = $14, brand_signals = $15, extractor_version = $16
        WHERE id = $1`,
      [
        req.id,
        res.status,
        res.answer,
        res.actualModel?.slice(0, 80) ?? null,
        res.requestId?.slice(0, 120) ?? null,
        res.searchObserved,
        config.citationsSupported,
        JSON.stringify(usage),
        cost,
        res.answer ? Boolean(brand) : null,
        brand ? JSON.stringify(brand) : null,
        res.note ?? null,
        logEntry(req.attempts, res.status),
        res.answer ? verdict.entity : null,
        res.answer ? JSON.stringify(verdict.signals) : null,
        ENTITY_VERSION,
      ]
    )
    for (const c of citations)
      await client.query(
        `INSERT INTO geo.citations (request_id, site_id, kind, raw_url, url, host, title, start_index, end_index, owned)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [req.id, req.site_id, c.kind, c.rawUrl, c.url, c.host.slice(0, 255), c.title, c.start, c.end, c.owned]
      )
    /* What the engine says it searched for — exactly as reported, never guessed. */
    await client.query(`UPDATE geo.requests SET queries_reported = $2 WHERE id = $1`, [req.id, res.searchQueries !== undefined])
    for (const [i, q] of (res.searchQueries ?? []).entries())
      await client.query(
        `INSERT INTO geo.search_queries (site_id, request_id, provider, model, position, query, source_field, provenance, parser_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'observed', $8) ON CONFLICT (request_id, position) DO NOTHING`,
        [req.site_id, req.id, config.provider, res.actualModel?.slice(0, 80) ?? config.model, i + 1, q.query, q.field, QUERIES_PARSER_VERSION]
      )
    if (res.answer) await recordVerdict(client, req.id, req.site_id, verdict)
    if (charged) await recordCosts(client, req.id, req.site_id, charged, config.price)
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

async function processOne(row: any): Promise<void> {
  const config = row.config as RunConfig
  if (row.run_status === "queued") await seoDb().query(`UPDATE geo.runs SET status = 'running', started_at = NOW() WHERE id = $1 AND status = 'queued'`, [row.run_id])

  /* Budget guard: reservations were checked at creation; this catches metered costs that ran over them. */
  const { held } = await monthHeld(seoDb(), row.site_id)
  const { rows: rh } = await seoDb().query(`SELECT COALESCE(SUM(${HELD_SQL}), 0)::float AS held FROM geo.requests r WHERE r.run_id = $1`, [row.run_id])
  if (held > config.monthlyCapUsd + 1e-9 || rh[0].held > config.runCapUsd + 1e-9) {
    await skipRest(row.run_id, "budget", held > config.monthlyCapUsd ? "Not sent: the monthly cap was reached." : "Not sent: the per-run cap was reached.")
    await finalizeRun(row.run_id)
    return
  }

  const { rows: claimed } = await seoDb().query(
    `UPDATE geo.requests SET state = 'running', attempts = attempts + 1, started_at = COALESCE(started_at, NOW())
      WHERE id = $1 AND state IN ('queued', 'retry_wait') RETURNING id, site_id, attempts, reserved_cost`,
    [row.id]
  )
  const req = claimed[0]
  if (!req) return

  const provider = getProvider(config.provider)
  const apiKey = provider?.needsKey ? (await resolveKey(provider.id))?.key ?? null : null
  const unavailable = provider ? provider.unavailable(apiKey) : `Unknown provider ${config.provider}.`
  if (!provider || unavailable) {
    await seoDb().query(
      `UPDATE geo.requests SET state = 'failed', actual_cost = 0, error_code = 'unavailable', error = $2, finished_at = NOW(), attempt_log = attempt_log || $3::jsonb WHERE id = $1`,
      [req.id, unavailable, logEntry(req.attempts, "failed", "unavailable", unavailable ?? "")]
    )
    await skipRest(row.run_id, "unavailable", unavailable ?? "", config.provider)
    await finalizeRun(row.run_id)
    return
  }

  let res: ProviderResult
  try {
    res = await provider.call({
      prompt: row.text,
      instructions: config.instruction.text,
      model: config.model,
      country: config.country,
      maxOutputTokens: config.maxOutputTokens,
      maxSearchCalls: config.maxSearchCalls,
      timeoutMs: config.timeoutMs,
      key: `${row.run_id}:${row.prompt_version_id}:${config.provider}:${config.mode}:${row.replicate}`,
      apiKey,
      searchMode: config.searchMode ?? "auto",
    })
  } catch (e) {
    res = { ok: false, retry: "uncertain", code: "adapter_error", message: e instanceof Error ? e.message : String(e) }
  }

  /* strictNullChecks is off in this repo, so the union does not narrow on `ok`; split it explicitly. */
  const answer = res.ok ? (res as Extract<ProviderResult, { ok: true }>) : null
  const err = res as Extract<ProviderResult, { ok: false }>
  if (answer) await saveAnswer(req, answer, config)
  else if (err.retry === "transient" && req.attempts < config.maxAttempts) {
    const wait = Math.max(err.retryAfterMs ?? 0, BACKOFF_MS * 2 ** (req.attempts - 1) * (1 + Math.random() * 0.25))
    await seoDb().query(
      `UPDATE geo.requests SET state = 'retry_wait', not_before = NOW() + ($2 || ' milliseconds')::interval, error_code = $3, error = $4,
              attempt_log = attempt_log || $5::jsonb WHERE id = $1`,
      [req.id, String(Math.round(wait)), err.code.slice(0, 40), err.message, logEntry(req.attempts, "retry_wait", err.code, err.message)]
    )
  } else if (err.retry === "uncertain") {
    await seoDb().query(
      `UPDATE geo.requests SET state = 'uncertain', actual_cost = NULL, error_code = $2, error = $3, finished_at = NOW(),
              attempt_log = attempt_log || $4::jsonb WHERE id = $1`,
      [req.id, err.code.slice(0, 40), `${err.message} It may have been billed, so its reservation stays held. Retry it by hand if needed.`, logEntry(req.attempts, "uncertain", err.code, err.message)]
    )
  } else {
    await seoDb().query(
      `UPDATE geo.requests SET state = 'failed', actual_cost = 0, error_code = $2, error = $3, finished_at = NOW(),
              attempt_log = attempt_log || $4::jsonb WHERE id = $1`,
      [req.id, err.code.slice(0, 40), err.message, logEntry(req.attempts, "failed", err.code, err.message)]
    )
    if (err.stopProvider) await skipRest(row.run_id, err.code.slice(0, 40), `Not sent: ${err.message}`, config.provider)
  }
  await finalizeRun(row.run_id)
}

/** Send what is due. Returns null when another runner holds the lock. */
export async function runGeo(opts: { maxMs?: number } = {}): Promise<{ sent: number } | null> {
  const deadline = Date.now() + (opts.maxMs ?? 50_000)
  return exclusive(async () => {
    let sent = 0
    while (Date.now() < deadline) {
      const { rows } = await seoDb().query(
        `SELECT r.id, r.run_id, r.site_id, r.prompt_version_id, r.replicate, u.status AS run_status, u.config, v.text
           FROM geo.requests r
           JOIN geo.runs u ON u.id = r.run_id AND u.site_id = r.site_id
           JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
           JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
          WHERE r.state IN ('queued', 'retry_wait') AND r.not_before <= NOW() AND u.status IN ('queued', 'running')
          ORDER BY u.created_at, r.replicate, p.key
          LIMIT 1`
      )
      if (!rows[0]) break
      await processOne(rows[0])
      sent++
    }
    return { sent }
  })
}

export async function cancelRun(siteId: string, runId: string, by: string): Promise<{ cancelled: number }> {
  const { rows } = await seoDb().query(
    `UPDATE geo.runs SET status = 'cancelled', cancelled_by = $3 WHERE id = $1 AND site_id = $2 AND status IN ('queued', 'running') RETURNING id`,
    [runId, siteId, by]
  )
  if (!rows[0]) throw new GeoError("That run has already finished, or was not found.")
  const { rowCount } = await seoDb().query(
    `UPDATE geo.requests SET state = 'cancelled', actual_cost = 0, error_code = 'cancelled', error = 'Cancelled before it was sent.', finished_at = NOW()
      WHERE run_id = $1 AND state IN ('queued', 'retry_wait')`,
    [runId]
  )
  await finalizeRun(runId)
  return { cancelled: rowCount ?? 0 }
}
