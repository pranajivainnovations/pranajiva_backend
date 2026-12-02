import { createHash } from "crypto"

import { seoDb } from "../seo/db"
import { buildCitations, classifyBrand, ENTITY_VERSION, findBrand } from "./evidence"
import { recordVerdict } from "./records"
import { unrelatedFor } from "./runner"
import { readGeoSettings } from "./settings"
import { GeoError, type Evidence, type PromptSnapshot, type UnrelatedEntity } from "./types"

/**
 * Answers captured by hand from the consumer apps — what a customer actually sees, which can differ
 * from the API. Nothing is sent and nothing is spent; a person asks the question in a fresh session
 * and pastes what the app showed.
 *
 *   capture session  a run with trigger "capture" for one app, covering chosen questions (their
 *                    exact versions frozen on the run). Reported apart from API runs, always.
 *   captured answer  a request with mode "app": the full original text and its SHA-256, the app,
 *                    the model label if the app shows one, when it was seen and by whom, whether the
 *                    app searched, the sources it listed. It goes through the same analysis as an
 *                    API answer (evidence.ts: citations, keyword, brand verdict). Once stored it
 *                    cannot change; a mistake is voided (recorded) and the question captured again.
 *   sources          complete (every source the app listed was copied), none (the app showed no
 *                    sources: a real zero), or incomplete (not all could be copied: the answer is
 *                    left out of the citation rate rather than counted as a zero)
 *   market           whether the app answered for India. A Gemini shopping answer defaulted to US
 *                    stores; such answers are shown, never treated as India-matched
 *   no usable answer the app gave nothing that can be measured (an error, a sign-in wall, a blank):
 *                    recorded as a coverage gap, never as zero visibility
 *   screenshot       a private S3 object uploaded by OPS, recorded here with its SHA-256 — OPS
 *                    refuses to show one whose bytes no longer match.
 */

export const APPS = {
  chatgpt: "ChatGPT",
  gemini: "Gemini",
  perplexity: "Perplexity",
  claude: "Claude",
  copilot: "Microsoft Copilot",
} as const
export type App = keyof typeof APPS
const isApp = (a: string): a is App => Object.prototype.hasOwnProperty.call(APPS, a)

export const MAX_ANSWER_CHARS = 40_000
const MAX_SOURCES = 50
const MAX_SCREENSHOTS = 5
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"]

export interface CaptureConfig {
  provider: App
  mode: "app"
  brandDomains: string[]
  brandAliases: string[]
  country: string
  language: string
  citationsSupported: true
  note: string | null
  /** Since Sprint 2. */
  unrelatedEntities?: UnrelatedEntity[]
}

const SOURCES = ["complete", "none", "incomplete"] as const
const MARKETS = ["in", "elsewhere", "unknown"] as const
type Market = (typeof MARKETS)[number]

export async function startCapture(siteId: string, input: { app?: unknown; keys?: unknown; note?: unknown }, by: string): Promise<{ runId: string; questions: number }> {
  const app = String(input.app ?? "")
  if (!isApp(app)) throw new GeoError("Choose the app the answers come from.")
  const { rows: site } = await seoDb().query(`SELECT settings FROM seo.sites WHERE id = $1`, [siteId])
  if (!site[0]) throw new GeoError("That site was not found.")
  const s = readGeoSettings(site[0].settings?.geo)
  if (!s.brandDomains.length || !s.brandAliases.length) throw new GeoError("Set the site's own domains and brand names in GEO → Settings first.")
  const keys = Array.isArray(input.keys) && input.keys.length ? input.keys.map((k) => String(k).trim().toUpperCase()).filter(Boolean) : null
  const { rows } = await seoDb().query(
    `SELECT DISTINCT ON (p.id) p.id AS prompt_id, p.key, p.category, v.id AS version_id, v.version, v.text, v.branded
       FROM geo.prompts p JOIN geo.prompt_versions v ON v.prompt_id = p.id AND v.site_id = p.site_id
      WHERE p.site_id = $1 AND p.active AND ($2::text[] IS NULL OR p.key = ANY($2::text[]))
      ORDER BY p.id, v.version DESC`,
    [siteId, keys]
  )
  const missing = keys ? keys.filter((k) => !rows.some((r) => r.key === k)) : []
  if (missing.length) throw new GeoError(`Not found or switched off: ${missing.join(", ")}.`)
  if (!rows.length) throw new GeoError("No questions to capture.")
  const prompts: PromptSnapshot[] = rows
    .map((r) => ({ versionId: r.version_id, promptId: r.prompt_id, key: r.key, version: r.version, category: r.category, branded: r.branded, text: r.text, repeats: 1 }))
    .sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }))
  const config: CaptureConfig = {
    provider: app,
    mode: "app",
    brandDomains: s.brandDomains,
    brandAliases: s.brandAliases,
    country: s.country,
    language: s.language,
    citationsSupported: true,
    note: String(input.note ?? "").trim().slice(0, 500) || null,
    unrelatedEntities: s.unrelatedEntities,
  }
  const { rows: run } = await seoDb().query(
    `INSERT INTO geo.runs (site_id, trigger, status, config, prompts, planned, max_cost, cost, budget_month, created_by, started_at, purpose)
     VALUES ($1, 'capture', 'running', $2, $3, $4, 0, 0, (date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata'))::date, $5, NOW(), 'capture') RETURNING id`,
    [siteId, JSON.stringify(config), JSON.stringify(prompts), prompts.length, by]
  )
  return { runId: run[0].id, questions: prompts.length }
}

/** Lines of sources as the app listed them: a URL per line, anything else on the line is its title. */
export function parseSources(raw: unknown): Evidence[] {
  const out: Evidence[] = []
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const m = line.match(/https?:\/\/[^\s<>"']+/)
    if (!m) continue
    const title = line.replace(m[0], "").replace(/^[\s\-–—:|•*\d.)]+|[\s\-–—:|]+$/g, "").trim()
    out.push({ kind: "inline", url: m[0].replace(/[.,;)]+$/, ""), title: title || null })
  }
  if (out.length > MAX_SOURCES) throw new GeoError(`At most ${MAX_SOURCES} sources per answer.`)
  return out
}

async function captureRun(siteId: string, runId: string) {
  const { rows } = await seoDb().query(`SELECT id, status, config, prompts FROM geo.runs WHERE id = $1 AND site_id = $2 AND trigger = 'capture'`, [runId, siteId])
  if (!rows[0]) throw new GeoError("That capture session was not found.")
  return rows[0] as { id: string; status: string; config: CaptureConfig; prompts: PromptSnapshot[] }
}

export async function captureAnswer(
  siteId: string,
  runId: string,
  input: {
    key?: unknown
    answer?: unknown
    model?: unknown
    observedAt?: unknown
    searched?: unknown
    /** Before Sprint 2: false meant "the app showed no sources". */
    sourcesShown?: unknown
    sourcesStatus?: unknown
    market?: unknown
    sources?: unknown
    note?: unknown
  },
  by: string
): Promise<{ requestId: string; brandEntity: string | null; citations: number }> {
  const run = await captureRun(siteId, runId)
  if (run.status !== "running") throw new GeoError("This capture session is closed. Start a new one.")
  const prompt = run.prompts.find((p) => p.key === String(input.key ?? "").toUpperCase())
  if (!prompt) throw new GeoError("That question is not part of this capture session.")

  const answer = String(input.answer ?? "").replace(/\r\n/g, "\n")
  if (!answer.trim()) throw new GeoError("Paste the complete answer.")
  if (answer.length > MAX_ANSWER_CHARS) throw new GeoError(`The answer is longer than ${MAX_ANSWER_CHARS.toLocaleString("en-IN")} characters.`)
  const model = String(input.model ?? "").trim().slice(0, 64) || "not shown"
  const observedAt = seenAt(input.observedAt)
  const searched = input.searched === true ? true : input.searched === false ? false : null
  const sourcesStatus = (SOURCES as readonly string[]).includes(String(input.sourcesStatus))
    ? (String(input.sourcesStatus) as (typeof SOURCES)[number])
    : input.sourcesShown === false
      ? "none"
      : "complete"
  const market = marketOf(input.market)
  if (sourcesStatus === "none" && String(input.sources ?? "").trim()) throw new GeoError("You said the app showed no sources, but sources were pasted.")
  const evidence = sourcesStatus === "none" ? [] : parseSources(input.sources)
  /* A complete list or a real "none" can be counted; an incomplete list cannot (it would be a false zero). */
  const citationsSupported = sourcesStatus === "incomplete" ? null : true
  const note = String(input.note ?? "").trim().slice(0, 1000) || null

  /* The same analysis as an API answer. */
  const citations = buildCitations(answer, evidence, run.config.brandDomains)
  const keyword = findBrand(answer, run.config.brandAliases)
  const verdict = classifyBrand(answer, run.config.brandAliases, run.config.brandDomains, citations, await unrelatedFor(siteId, run.config))
  const sha = createHash("sha256").update(answer, "utf8").digest("hex")

  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    /* One live capture per question per session; a voided one makes room for the next replicate. */
    const { rows: existing } = await client.query(
      `SELECT r.replicate, r.state FROM geo.requests r WHERE r.run_id = $1 AND r.site_id = $2 AND r.prompt_version_id = $3 ORDER BY r.replicate DESC FOR UPDATE`,
      [runId, siteId, prompt.versionId]
    )
    if (existing.some((e) => e.state !== "cancelled")) throw new GeoError(`${prompt.key} is already captured in this session. Void it first to capture it again.`)
    const replicate = (existing[0]?.replicate ?? 0) + 1
    const { rows } = await client.query(
      `INSERT INTO geo.requests (run_id, site_id, prompt_version_id, provider, mode, model, replicate, state, attempts, reserved_cost, actual_cost,
                                 answer, answer_sha256, observed_at, observer, capture_note, search_observed, citations_supported,
                                 brand_mentioned, brand_match, brand_entity, brand_signals, extractor_version, sources_status, market, started_at, finished_at)
       VALUES ($1, $2, $3, $4, 'app', $5, $6, 'succeeded', 1, 0, 0, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, NOW(), NOW())
       RETURNING id`,
      [
        runId,
        siteId,
        prompt.versionId,
        run.config.provider,
        model,
        replicate,
        answer,
        sha,
        observedAt.toISOString(),
        by,
        note,
        searched,
        citationsSupported,
        Boolean(keyword),
        keyword ? JSON.stringify(keyword) : null,
        verdict.entity,
        JSON.stringify(verdict.signals),
        ENTITY_VERSION,
        sourcesStatus,
        market,
      ]
    )
    const requestId = rows[0].id as string
    await recordVerdict(client, requestId, siteId, verdict)
    for (const c of citations)
      await client.query(
        `INSERT INTO geo.citations (request_id, site_id, kind, raw_url, url, host, title, start_index, end_index, owned) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [requestId, siteId, c.kind, c.rawUrl, c.url, c.host.slice(0, 255), c.title, c.start, c.end, c.owned]
      )
    await client.query("COMMIT")
    return { requestId, brandEntity: verdict.entity, citations: citations.length }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

function seenAt(raw: unknown): Date {
  const observedAt = raw ? new Date(String(raw)) : new Date()
  if (Number.isNaN(observedAt.getTime())) throw new GeoError("When was it seen? The date is not valid.")
  if (observedAt.getTime() > Date.now() + 5 * 60_000) throw new GeoError("The time it was seen is in the future.")
  if (observedAt.getTime() < Date.now() - 60 * 86_400_000) throw new GeoError("Captures must be from the last 60 days.")
  return observedAt
}

const marketOf = (raw: unknown): Market => ((MARKETS as readonly string[]).includes(String(raw)) ? (String(raw) as Market) : "unknown")

/**
 * The app gave nothing measurable for this question (an error, a sign-in wall, a blank). Recorded
 * with why, by whom and when, as a coverage gap, never as "not mentioned". Void it like any capture.
 */
export async function captureNoAnswer(
  siteId: string,
  runId: string,
  input: { key?: unknown; reason?: unknown; observedAt?: unknown; model?: unknown },
  by: string
): Promise<{ requestId: string }> {
  const run = await captureRun(siteId, runId)
  if (run.status !== "running") throw new GeoError("This capture session is closed. Start a new one.")
  const prompt = run.prompts.find((p) => p.key === String(input.key ?? "").toUpperCase())
  if (!prompt) throw new GeoError("That question is not part of this capture session.")
  const reason = String(input.reason ?? "").trim().slice(0, 500)
  if (!reason) throw new GeoError("Say what the app did instead of answering.")
  const observedAt = seenAt(input.observedAt)
  const model = String(input.model ?? "").trim().slice(0, 64) || "not shown"
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    const { rows: existing } = await client.query(
      `SELECT r.replicate, r.state FROM geo.requests r WHERE r.run_id = $1 AND r.site_id = $2 AND r.prompt_version_id = $3 ORDER BY r.replicate DESC FOR UPDATE`,
      [runId, siteId, prompt.versionId]
    )
    if (existing.some((e) => e.state !== "cancelled")) throw new GeoError(`${prompt.key} is already recorded in this session. Void it first.`)
    const replicate = (existing[0]?.replicate ?? 0) + 1
    const { rows } = await client.query(
      `INSERT INTO geo.requests (run_id, site_id, prompt_version_id, provider, mode, model, replicate, state, attempts, reserved_cost, actual_cost,
                                 observed_at, observer, error_code, error, started_at, finished_at)
       VALUES ($1, $2, $3, $4, 'app', $5, $6, 'skipped', 1, 0, 0, $7, $8, 'no_answer', $9, NOW(), NOW()) RETURNING id`,
      [runId, siteId, prompt.versionId, run.config.provider, model, replicate, observedAt.toISOString(), by, `No usable answer: ${reason}`]
    )
    await client.query("COMMIT")
    return { requestId: rows[0].id }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

/** Whether a captured answer was for India. The stored value never changes; a person's correction is added. */
export async function correctMarket(siteId: string, requestId: string, value: unknown, reason: unknown, by: string): Promise<void> {
  const v = String(value ?? "")
  if (!(MARKETS as readonly string[]).includes(v)) throw new GeoError("Choose India, another market, or unknown.")
  const why = String(reason ?? "").trim().slice(0, 500)
  if (!why) throw new GeoError("Say what shows the market (for example, prices in US dollars).")
  const { rows } = await seoDb().query(
    `SELECT ${EFFECTIVE_MARKET_SQL} AS current FROM geo.requests r WHERE r.id = $1 AND r.site_id = $2 AND r.mode = 'app'`,
    [requestId, siteId]
  )
  if (!rows[0]) throw new GeoError("That captured answer was not found.")
  if (rows[0].current === v) throw new GeoError("That is already the market.")
  await seoDb().query(
    `INSERT INTO geo.corrections (request_id, site_id, field, from_value, to_value, reason, actor) VALUES ($1, $2, 'market', $3, $4, $5, $6)`,
    [requestId, siteId, rows[0].current, v, why, by]
  )
}

/** A captured answer's market: the latest correction, else as recorded, else unknown. API answers: the run's country. */
export const EFFECTIVE_MARKET_SQL = `COALESCE((SELECT c.to_value FROM geo.corrections c WHERE c.request_id = r.id AND c.site_id = r.site_id AND c.field = 'market'
  ORDER BY c.at DESC, c.id DESC LIMIT 1), r.market, 'unknown')`

/** A mistaken capture is never edited: it is voided (kept, recorded with who and why) and the question can be captured again. */
export async function voidCapture(siteId: string, requestId: string, reason: unknown, by: string): Promise<void> {
  const why = String(reason ?? "").trim().slice(0, 500)
  if (!why) throw new GeoError("Say why this capture is being voided.")
  const { rows } = await seoDb().query(
    `SELECT r.id, r.state, u.status FROM geo.requests r JOIN geo.runs u ON u.id = r.run_id AND u.site_id = r.site_id
      WHERE r.id = $1 AND r.site_id = $2 AND r.mode = 'app'`,
    [requestId, siteId]
  )
  if (!rows[0]) throw new GeoError("That captured answer was not found.")
  if (rows[0].state === "cancelled") throw new GeoError("It is already voided.")
  if (rows[0].status !== "running") throw new GeoError("This capture session is closed.")
  await seoDb().query(`UPDATE geo.requests SET state = 'cancelled', error = $2, error_code = 'voided' WHERE id = $1`, [requestId, `Voided: ${why}`])
  await seoDb().query(
    `INSERT INTO geo.corrections (request_id, site_id, field, from_value, to_value, reason, actor) VALUES ($1, $2, 'capture', 'captured', 'void', $3, $4)`,
    [requestId, siteId, why, by]
  )
}

/** Record a screenshot OPS has stored privately at geo/evidence/<site>/<request>/… */
export async function attachScreenshot(
  siteId: string,
  requestId: string,
  input: { key?: unknown; contentType?: unknown; bytes?: unknown; sha256?: unknown },
  by: string
): Promise<{ id: string }> {
  const key = String(input.key ?? "")
  const contentType = String(input.contentType ?? "")
  const bytes = Number(input.bytes)
  const sha256 = String(input.sha256 ?? "").toLowerCase()
  const { rows } = await seoDb().query(
    `SELECT r.id, (SELECT COUNT(*)::int FROM geo.attachments a WHERE a.request_id = r.id) AS n
       FROM geo.requests r WHERE r.id = $1 AND r.site_id = $2 AND r.mode = 'app'`,
    [requestId, siteId]
  )
  if (!rows[0]) throw new GeoError("That captured answer was not found.")
  if (rows[0].n >= MAX_SCREENSHOTS) throw new GeoError(`At most ${MAX_SCREENSHOTS} screenshots per answer.`)
  if (!new RegExp(`^geo/evidence/${siteId}/${requestId}/[0-9a-f-]{36}\\.(png|jpg|webp)$`).test(key)) throw new GeoError("The screenshot was not stored where evidence belongs.")
  if (!IMAGE_TYPES.includes(contentType)) throw new GeoError("Screenshots must be PNG, JPEG or WebP.")
  if (!(Number.isInteger(bytes) && bytes > 0 && bytes <= MAX_SCREENSHOT_BYTES)) throw new GeoError("Screenshots must be under 8 MB.")
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new GeoError("The screenshot's fingerprint is missing.")
  const { rows: ins } = await seoDb().query(
    `INSERT INTO geo.attachments (request_id, site_id, storage_key, content_type, bytes, sha256, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [requestId, siteId, key, contentType, bytes, sha256, by]
  )
  return ins[0]
}

/** Finish a session: completed when every question has a live capture, partial otherwise. */
export async function closeCapture(siteId: string, runId: string): Promise<{ status: string; captured: number; planned: number }> {
  const run = await captureRun(siteId, runId)
  if (run.status !== "running") throw new GeoError("This capture session is already closed.")
  const { rows } = await seoDb().query(
    `SELECT COUNT(DISTINCT prompt_version_id)::int AS n FROM geo.requests WHERE run_id = $1 AND site_id = $2 AND state <> 'cancelled'`,
    [runId, siteId]
  )
  const captured = rows[0].n
  const status = captured === 0 ? "failed" : captured < run.prompts.length ? "partial" : "completed"
  await seoDb().query(`UPDATE geo.runs SET status = $2, finished_at = NOW() WHERE id = $1`, [runId, status])
  return { status, captured, planned: run.prompts.length }
}
