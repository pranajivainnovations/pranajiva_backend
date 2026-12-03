import { createHash } from "crypto"

import { seoDb } from "../../seo/db"
import { fetchUrl } from "../../seo/fetch"
import { parseFeed } from "../../seo/parse"
import { EFFECTIVE_MARKET_SQL } from "../capture"
import { resolvedSlots } from "../observations"
import { localDateKey, weekOf } from "../schedule/window"
import { unrelatedFor } from "../runner"
import { normalizeDomain } from "../settings"
import { GeoError, type RunConfig } from "../types"
import { extractClaims, type ClaimRow, type Fact } from "./claims"
import { discoverInSentences, discoverNames, domainHints, EXTRACTOR_VERSION, findEntity, MARKETPLACES, suggestKind, type MentionRow, type RosterEntry } from "./entities"
import { assignQueries, classify, COVERAGE_VERSION, indexingTasks, loadPages as loadCoveragePages, loadSearchQueries, type QuestionIn } from "./coverage"
import { COMPATIBLE_VERSIONS, generateOpportunities, GENERATOR_VERSION, type Cohort, type OppCitation } from "./opportunities"
import { AFFILIATIONS, brandForHost, impliedAffiliation, isNavigation, safeHref, SOURCE_LABELS, suggestLabel, type Affiliation, type SourceLabel } from "./sources"

/**
 * Stage 3 — intelligence on stored answers (rule-based; no provider is called, nothing is
 * published). The answers, citations, verdicts and costs are only read. What this adds is kept:
 * an analysis is frozen with the roster and fact snapshot it used, and running the same inputs
 * again returns the existing analysis instead of a second one.
 */

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex")
const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max)

async function log(siteId: string, object: string, objectId: string, action: string, before: unknown, after: unknown, note: string | null, by: string) {
  await seoDb().query(
    `INSERT INTO geo.review_log (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [siteId, object, objectId, action, before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after), note, by]
  )
}

/* ── Which runs ──────────────────────────────────────────────────────────────────────────────── */

export interface ScopeRun {
  runId: string
  provider: string
  mode: "api" | "app"
  model: string | null
  at: string
  answers: number
  label: string
  /** The week this observation measures (runs.observation_window; a capture: its local date). */
  window: string
  /** The run and its retry runs; their analyses together hold this observation's rows. */
  runIds: string[]
  /** The answer counted for each slot (observations.ts) — the only answers any view reads. */
  requestIds: string[]
  fromRetry: number
}

type RunRow = { id: string; trigger: string; provider: string; model: string | null; created_at: Date; observation_window: string | null }

/** A run as one logical observation: its retries resolved into the slots they answer. */
async function observed(siteId: string, r: RunRow): Promise<ScopeRun> {
  const o = await resolvedSlots(siteId, r.id)
  return {
    runId: r.id,
    provider: r.provider,
    mode: r.trigger === "capture" ? "app" : "api",
    model: r.trigger === "capture" ? null : r.model,
    at: new Date(r.created_at).toISOString(),
    answers: o.answerIds.length,
    label: r.trigger === "capture" ? `${r.provider} app` : `${r.provider} API`,
    window: r.observation_window ?? localDateKey(new Date(r.created_at), "Asia/Kolkata"),
    runIds: o.runIds,
    requestIds: o.answerIds,
    fromRetry: o.fromRetry,
  }
}

/**
 * The baseline: for each engine (and each consumer app), the run with the most usable answers,
 * the latest one on a tie. A three-question smoke test never displaces a full 25-question run.
 */
export async function scopeRuns(siteId: string): Promise<ScopeRun[]> {
  /* Sprint 3: the designated observations, never "the run with the most answers": per engine the
     latest finished baseline or weekly run, and per app the latest capture session. Smoke tests,
     explorations and retries are not in scope (a run can still be analysed by its id). */
  const { rows } = await seoDb().query(
    `SELECT DISTINCT ON (u.config->>'provider', u.trigger = 'capture') u.id, u.trigger, u.config->>'provider' AS provider, u.config->>'model' AS model, u.created_at, u.observation_window
       FROM geo.runs u
      WHERE u.site_id = $1
        AND ((u.purpose IN ('baseline', 'weekly') AND u.trigger <> 'capture' AND u.status IN ('completed', 'partial'))
             OR (u.purpose = 'capture' AND u.trigger = 'capture' AND u.status IN ('completed', 'partial', 'running')))
      ORDER BY u.config->>'provider', u.trigger = 'capture', u.created_at DESC`,
    [siteId]
  )
  const out: ScopeRun[] = []
  for (const r of rows) {
    const o = await observed(siteId, r)
    if (o.answers > 0) out.push(o)
  }
  return out
}

async function runsFor(siteId: string, runId: string | null): Promise<ScopeRun[]> {
  const all = await scopeRuns(siteId)
  if (!runId) return all
  const hit = all.find((r) => r.runId === runId)
  if (hit) return [hit]
  const { rows } = await seoDb().query(
    `SELECT u.id, u.trigger, u.config->>'provider' AS provider, u.config->>'model' AS model, u.created_at, u.observation_window FROM geo.runs u WHERE u.id = $1 AND u.site_id = $2`,
    [runId, siteId]
  )
  if (!rows[0]) throw new GeoError("That run was not found.")
  return [await observed(siteId, rows[0])]
}

/* ── Roster ──────────────────────────────────────────────────────────────────────────────────── */

async function roster(siteId: string): Promise<RosterEntry[]> {
  const { rows } = await seoDb().query(
    `SELECT id, name, aliases, domains, status, category FROM geo.competitors WHERE site_id = $1 ORDER BY LOWER(name), id`,
    [siteId]
  )
  return rows.map((r) => ({ id: r.id, name: r.name, aliases: r.aliases ?? [], domains: r.domains ?? [], status: r.status, category: r.category }))
}

/** The current roster as a frozen version: reused when nothing changed, a new version when it did. */
export async function rosterVersion(siteId: string, by: string | null): Promise<{ id: string; version: number; entries: RosterEntry[] }> {
  const entries = (await roster(siteId)).filter((e) => e.status !== "rejected")
  const hash = sha(entries)
  for (let attempt = 0; attempt < 3; attempt++) {
    const { rows } = await seoDb().query(`SELECT id, version, hash FROM geo.rosters WHERE site_id = $1 ORDER BY version DESC LIMIT 1`, [siteId])
    if (rows[0]?.hash === hash) return { id: rows[0].id, version: rows[0].version, entries }
    try {
      const { rows: ins } = await seoDb().query(
        `INSERT INTO geo.rosters (site_id, version, entries, hash, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, version`,
        [siteId, (rows[0]?.version ?? 0) + 1, JSON.stringify(entries), hash, by]
      )
      return { id: ins[0].id, version: ins[0].version, entries }
    } catch (e: any) {
      if (e?.code !== "23505") throw e
    }
  }
  throw new GeoError("The competitor list changed while it was being saved. Try again.")
}

/* ── Facts and snapshots ─────────────────────────────────────────────────────────────────────── */

const FACT_TYPES = ["history", "identity", "location", "availability", "product", "shipping", "certification", "person", "corporate"]
const FACT_STATUS = ["verified", "needs_evidence", "retired"]

function factOut(r: any): Fact & { id: string; label: string; origin: string; sourceNote: string | null; updatedBy: string | null; updatedAt: string } {
  return {
    id: r.id,
    key: r.key,
    type: r.type,
    label: r.label,
    value: r.value,
    scope: r.scope,
    keywords: r.keywords ?? [],
    status: r.status,
    asOf: r.as_of_text ?? null,
    sourceUrl: r.source_url,
    sourceNote: r.source_note,
    origin: r.origin,
    updatedBy: r.updated_by,
    updatedAt: new Date(r.updated_at).toISOString(),
  }
}

async function facts(siteId: string) {
  const { rows } = await seoDb().query(`SELECT *, as_of::text AS as_of_text FROM geo.facts WHERE site_id = $1 ORDER BY type, key`, [siteId])
  return rows.map(factOut)
}

/** What a snapshot freezes: every fact that is not retired, in key order, without who-edited-when. */
const snapshotBody = (list: Awaited<ReturnType<typeof facts>>): Fact[] =>
  list
    .filter((f) => f.status !== "retired")
    .map(({ key, type, label, value, scope, keywords, status, asOf, sourceUrl }) => ({ key, type, label, value, scope, keywords, status, asOf, sourceUrl }))
    .sort((a, b) => (a.key < b.key ? -1 : 1))

export async function factsView(siteId: string) {
  const list = await facts(siteId)
  const { rows: snaps } = await seoDb().query(
    `SELECT id, version, hash, note, approved_by, approved_at, jsonb_array_length(facts) AS n FROM geo.fact_snapshots WHERE site_id = $1 ORDER BY version DESC`,
    [siteId]
  )
  return {
    facts: list,
    snapshots: snaps.map((s) => ({ id: s.id, version: s.version, note: s.note, approvedBy: s.approved_by, approvedAt: new Date(s.approved_at).toISOString(), facts: s.n })),
    /** True when the facts differ from the latest approved snapshot. */
    changedSinceSnapshot: !snaps[0] || snaps[0].hash !== sha(snapshotBody(list)),
  }
}

export async function saveFact(siteId: string, input: Record<string, unknown>, by: string) {
  const key = text(input.key, 80).toLowerCase()
  if (!/^[a-z0-9._:-]{3,80}$/.test(key)) throw new GeoError("Give the fact a key such as certification.gmp (letters, digits, dots).")
  const type = String(input.type ?? "")
  if (!FACT_TYPES.includes(type)) throw new GeoError("Choose the kind of fact.")
  const status = String(input.status ?? "needs_evidence")
  if (!FACT_STATUS.includes(status)) throw new GeoError("Choose verified, needs evidence or retired.")
  const label = text(input.label, 200)
  const value = text(input.value, 500)
  if (!label || !value) throw new GeoError("A fact needs a label and a value.")
  const sourceUrl = input.sourceUrl ? safeHref(String(input.sourceUrl)) : null
  if (input.sourceUrl && !sourceUrl) throw new GeoError("The source link must be an http(s) address.")
  const sourceNote = text(input.sourceNote, 1000) || null
  if (status === "verified" && !sourceUrl && !sourceNote) throw new GeoError("Say where a verified fact comes from (a link or a note).")
  const asOf = input.asOf ? String(input.asOf) : null
  if (asOf && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new GeoError("The as-of date must be a date.")
  const keywords = (Array.isArray(input.keywords) ? input.keywords : String(input.keywords ?? "").split(","))
    .map((k) => String(k).trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 20)
  const { rows: before } = await seoDb().query(`SELECT *, as_of::text AS as_of_text FROM geo.facts WHERE site_id = $1 AND key = $2`, [siteId, key])
  const { rows } = await seoDb().query(
    `INSERT INTO geo.facts (site_id, key, type, label, value, scope, keywords, source_url, source_note, as_of, status, origin, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'manual', $12, NOW())
     ON CONFLICT (site_id, key) DO UPDATE SET type = EXCLUDED.type, label = EXCLUDED.label, value = EXCLUDED.value, scope = EXCLUDED.scope,
       keywords = EXCLUDED.keywords, source_url = EXCLUDED.source_url, source_note = EXCLUDED.source_note, as_of = EXCLUDED.as_of,
       status = EXCLUDED.status, updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING *, as_of::text AS as_of_text`,
    [siteId, key, type, label, value, text(input.scope, 500) || null, keywords, sourceUrl, sourceNote, asOf, status, by]
  )
  await log(siteId, "fact", key, before[0] ? "fact_changed" : "fact_added", before[0] ? factOut(before[0]) : null, factOut(rows[0]), null, by)
  return factOut(rows[0])
}

/**
 * Products, prices and shipping from the site's own Merchant feed (the live catalogue). Only the
 * site's own host is fetched. Products no longer in the feed are retired, not deleted.
 */
export async function importCatalogue(siteId: string, by: string) {
  const { rows: site } = await seoDb().query(`SELECT base_url, feed_url FROM seo.sites WHERE id = $1`, [siteId])
  if (!site[0]?.feed_url) throw new GeoError("This site has no product feed configured.")
  if (new URL(site[0].feed_url).hostname !== new URL(site[0].base_url).hostname) throw new GeoError("The feed is not on the site's own address; it is not read.")
  const res = await fetchUrl(site[0].feed_url, { timeoutMs: 60_000 })
  if (res.status !== 200) throw new GeoError(`The product feed did not load (${res.status || res.error}).`)
  const items = parseFeed(res.body).filter((i) => i.id && i.title)
  if (!items.length) throw new GeoError("The product feed has no products.")
  const today = new Date().toISOString().slice(0, 10)
  const seen: string[] = []
  for (const i of items) {
    const key = `product:${i.id!.toLowerCase()}`
    seen.push(key)
    const price = (i.price ?? "").match(/[\d.]+/)?.[0] ?? "unknown"
    await seoDb().query(
      `INSERT INTO geo.facts (site_id, key, type, label, value, scope, source_url, source_note, as_of, status, origin, updated_by, updated_at)
       VALUES ($1, $2, 'product', $3, $4, NULL, $5, 'Live product feed', $6, 'verified', 'catalogue', $7, NOW())
       ON CONFLICT (site_id, key) DO UPDATE SET label = EXCLUDED.label, value = EXCLUDED.value, source_url = EXCLUDED.source_url, as_of = EXCLUDED.as_of,
         status = 'verified', updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [siteId, key, i.title!.slice(0, 200), `availability=${i.availability ?? "unknown"}; price=${price}`, safeHref(i.link), today, by]
    )
  }
  const { rowCount: retired } = await seoDb().query(
    `UPDATE geo.facts SET status = 'retired', updated_by = $3, updated_at = NOW() WHERE site_id = $1 AND origin = 'catalogue' AND type = 'product' AND status <> 'retired' AND NOT (key = ANY($2))`,
    [siteId, seen, by]
  )
  /* Shipping as the feed states it (first item; the store has one rule for India). */
  const ship = res.body.match(/<g:shipping>([\s\S]*?)<\/g:shipping>/)
  if (ship) {
    const g = (t: string) => ship[1].match(new RegExp(`<g:${t}>([^<]*)</g:${t}>`))?.[1] ?? "?"
    await seoDb().query(
      `INSERT INTO geo.facts (site_id, key, type, label, value, keywords, source_url, source_note, as_of, status, origin, updated_by, updated_at)
       VALUES ($1, 'shipping.india', 'shipping', 'Shipping within India', $2, ARRAY['shipping','delivery'], $3, 'Live product feed', $4, 'verified', 'catalogue', $5, NOW())
       ON CONFLICT (site_id, key) DO UPDATE SET value = EXCLUDED.value, as_of = EXCLUDED.as_of, status = 'verified', updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [siteId, `${g("country")}: ${g("price")}; transit ${g("min_transit_time")}–${g("max_transit_time")} days`, site[0].feed_url, today, by]
    )
  }
  await log(siteId, "fact", "catalogue", "catalogue_imported", null, { products: items.length, retired }, null, by)
  return { products: items.length, retired: retired ?? 0 }
}

/** Freeze the current facts as an approved snapshot. A person approves it; nothing changes it afterwards. */
export async function approveSnapshot(siteId: string, note: unknown, by: string) {
  const body = snapshotBody(await facts(siteId))
  if (!body.length) throw new GeoError("There are no facts to approve.")
  const hash = sha(body)
  const { rows: last } = await seoDb().query(`SELECT version, hash FROM geo.fact_snapshots WHERE site_id = $1 ORDER BY version DESC LIMIT 1`, [siteId])
  if (last[0]?.hash === hash) throw new GeoError(`Nothing has changed since snapshot v${last[0].version}.`)
  const { rows } = await seoDb().query(
    `INSERT INTO geo.fact_snapshots (site_id, version, facts, hash, note, approved_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, version`,
    [siteId, (last[0]?.version ?? 0) + 1, JSON.stringify(body), hash, text(note, 500) || null, by]
  )
  await log(siteId, "snapshot", rows[0].id, "snapshot_approved", null, { version: rows[0].version, facts: body.length }, text(note, 500) || null, by)
  return rows[0]
}

/* ── Analysis ────────────────────────────────────────────────────────────────────────────────── */

interface AnswerRow {
  id: string
  answer: string
  promptKey: string
  category: string
  branded: boolean
  entity: string | null
  finishedAt: Date | null
  hosts: string[]
}

async function answersOf(siteId: string, runId: string): Promise<AnswerRow[]> {
  const { rows } = await seoDb().query(
    `SELECT r.id, r.answer, p.key AS prompt_key, p.category, v.branded, r.finished_at, r.observed_at,
            (SELECT e.entity FROM geo.effective_entity e WHERE e.request_id = r.id) AS entity,
            ARRAY(SELECT DISTINCT c.host FROM geo.citations c WHERE c.request_id = r.id AND c.site_id = r.site_id AND c.kind <> 'text_link') AS hosts
       FROM geo.requests r
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
       JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE r.run_id = $1 AND r.site_id = $2 AND COALESCE(LENGTH(r.answer), 0) > 0 AND r.state <> 'cancelled'
      ORDER BY p.key, r.replicate`,
    [runId, siteId]
  )
  return rows.map((r) => ({ id: r.id, answer: r.answer, promptKey: r.prompt_key, category: r.category, branded: r.branded, entity: r.entity, finishedAt: r.observed_at ?? r.finished_at, hosts: r.hosts ?? [] }))
}

const DISCOVERY_CATEGORIES = new Set(["product", "corporate", "competitor"])

/** The rows one answer produces. Pure apart from its inputs; exported for tests. */
export function analyseAnswer(
  a: AnswerRow,
  ctx: { aliases: string[]; domains: string[]; unrelated: Array<{ name: string; hosts: string[] }>; entries: RosterEntry[]; rejected: RosterEntry[]; facts: Fact[] | null }
): { mentions: MentionRow[]; claims: ClaimRow[] } {
  const mentions: MentionRow[] = []
  if (a.entity === "brand") {
    const own = findEntity(a.answer, ctx.aliases, ctx.domains, a.hosts)
    if (own) mentions.push({ entityType: "own", competitorId: null, name: ctx.aliases[0] ?? "own", ...own })
  }
  for (const u of ctx.unrelated) {
    const hit = findEntity(a.answer, [u.name.replace(/\s*\(.*\)\s*$/, "")], u.hosts, a.hosts)
    if (hit) mentions.push({ entityType: "name_clash", competitorId: null, name: u.name, ...hit, kind: hit.kind === "cited_only" ? "cited_only" : "mentioned", rank: null })
  }
  for (const e of ctx.entries) {
    const hit = findEntity(a.answer, [e.name, ...e.aliases], e.domains, a.hosts)
    if (hit) mentions.push({ entityType: e.status === "active" ? "competitor" : "candidate", competitorId: e.id, name: e.name, ...hit })
  }
  if (!a.branded && DISCOVERY_CATEGORIES.has(a.category)) {
    const known = [...ctx.aliases, ...ctx.unrelated.map((u) => u.name.replace(/\s*\(.*\)\s*$/, "")), ...[...ctx.entries, ...ctx.rejected].flatMap((e) => [e.name, ...e.aliases])]
    const listed = discoverNames(a.answer, known)
    for (const d of listed)
      mentions.push({ entityType: "discovered", competitorId: null, name: d.name, kind: "recommended", rank: d.rank, quote: d.quote, start: d.start, end: d.end, hosts: domainHints(d.name, a.hosts), method: "list" })
    for (const d of discoverInSentences(a.answer, [...known, ...listed.map((l) => l.name)]))
      mentions.push({ entityType: "discovered", competitorId: null, name: d.name, kind: d.kind, rank: null, quote: d.quote, start: d.start, end: d.end, hosts: domainHints(d.name, a.hosts), method: "sentence" })
  }
  let claims: ClaimRow[] = []
  if (ctx.facts && a.entity === "brand") claims = extractClaims(a.answer, { aliases: ctx.aliases, wholeAnswer: a.branded, facts: ctx.facts })
  return { mentions, claims }
}

/**
 * Analyse one run's stored answers with the current roster and the latest approved fact snapshot.
 * Free: no provider is called. Idempotent: the same run, extractor, roster and snapshot return the
 * analysis already made.
 */
export async function analyseRun(siteId: string, runId: string, by: string): Promise<{ analysisId: string; created: boolean; counts: Record<string, number> }> {
  const { rows: run } = await seoDb().query(`SELECT config, finished_at, created_at FROM geo.runs WHERE id = $1 AND site_id = $2`, [runId, siteId])
  if (!run[0]) throw new GeoError("That run was not found.")
  const config = run[0].config as RunConfig
  const r = await rosterVersion(siteId, by)
  const { rows: snap } = await seoDb().query(`SELECT id, facts, approved_at FROM geo.fact_snapshots WHERE site_id = $1 ORDER BY version DESC LIMIT 1`, [siteId])
  const snapshot = snap[0] ?? null
  const { rows: existing } = await seoDb().query(
    `SELECT id, counts FROM geo.analyses WHERE run_id = $1 AND site_id = $2 AND extractor_version = $3 AND roster_id = $4 AND fact_snapshot_id IS NOT DISTINCT FROM $5`,
    [runId, siteId, EXTRACTOR_VERSION, r.id, snapshot?.id ?? null]
  )
  if (existing[0]) return { analysisId: existing[0].id, created: false, counts: existing[0].counts }

  const answers = await answersOf(siteId, runId)
  const unrelated = (await unrelatedFor(siteId, config)).map((u) => ({ name: u.name, hosts: u.hosts }))
  const rejected = (await roster(siteId)).filter((e) => e.status === "rejected")
  const ctx = { aliases: config.brandAliases ?? [], domains: config.brandDomains ?? [], unrelated, entries: r.entries, rejected, facts: snapshot ? (snapshot.facts as Fact[]) : null }
  const lastAnswer = answers.reduce<Date | null>((m, a) => (a.finishedAt && (!m || a.finishedAt > m) ? a.finishedAt : m), null) ?? run[0].finished_at ?? run[0].created_at
  const basis = !snapshot ? "none" : new Date(snapshot.approved_at) > new Date(lastAnswer) ? "retrospective" : "contemporaneous"

  const out = answers.map((a) => ({ a, ...analyseAnswer(a, ctx) }))
  const counts = {
    answers: answers.length,
    own: out.filter((o) => o.mentions.some((m) => m.entityType === "own")).length,
    competitorMentions: out.reduce((n, o) => n + o.mentions.filter((m) => m.entityType === "competitor").length, 0),
    candidateMentions: out.reduce((n, o) => n + o.mentions.filter((m) => m.entityType === "candidate").length, 0),
    discovered: out.reduce((n, o) => n + o.mentions.filter((m) => m.entityType === "discovered").length, 0),
    claims: out.reduce((n, o) => n + o.claims.length, 0),
    conflicts: out.reduce((n, o) => n + o.claims.filter((c) => c.verdict === "conflict").length, 0),
  }

  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    const { rows: ins } = await client.query(
      `INSERT INTO geo.analyses (site_id, run_id, extractor_version, roster_id, fact_snapshot_id, fact_basis, answers, counts, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT DO NOTHING RETURNING id`,
      [siteId, runId, EXTRACTOR_VERSION, r.id, snapshot?.id ?? null, basis, answers.length, JSON.stringify(counts), by]
    )
    if (!ins[0]) {
      await client.query("ROLLBACK")
      return analyseRun(siteId, runId, by)
    }
    const analysisId = ins[0].id
    for (const o of out) {
      for (const m of o.mentions)
        await client.query(
          `INSERT INTO geo.mentions (analysis_id, request_id, site_id, entity_type, competitor_id, name, kind, rank, quote, start_index, end_index, hosts, method)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [analysisId, o.a.id, siteId, m.entityType, m.competitorId, m.name.slice(0, 160), m.kind, m.rank, m.quote, m.start, m.end, m.hosts, m.method ?? "match"]
        )
      for (const c of o.claims)
        await client.query(
          `INSERT INTO geo.claims (analysis_id, request_id, site_id, claim_type, quote, start_index, end_index, normalized, fact_key, fact_value, verdict, reason, severity)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [analysisId, o.a.id, siteId, c.claimType, c.quote, c.start, c.end, c.normalized.slice(0, 300), c.factKey, c.factValue, c.verdict, c.reason, c.severity]
        )
    }
    /* First and last time each competitor was seen in an answer (a convenience on the competitor row). */
    await client.query(
      `UPDATE geo.competitors k SET first_seen_at = LEAST(COALESCE(k.first_seen_at, s.first), s.first), last_seen_at = GREATEST(COALESCE(k.last_seen_at, s.last), s.last)
         FROM (SELECT m.competitor_id, MIN(COALESCE(r.observed_at, r.finished_at)) AS first, MAX(COALESCE(r.observed_at, r.finished_at)) AS last
                 FROM geo.mentions m JOIN geo.requests r ON r.id = m.request_id WHERE m.analysis_id = $1 AND m.competitor_id IS NOT NULL GROUP BY m.competitor_id) s
        WHERE k.id = s.competitor_id AND k.site_id = $2`,
      [analysisId, siteId]
    )
    await client.query("COMMIT")
    return { analysisId, created: true, counts }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

/** Analyse the baseline runs (or the ones named). Returns what each produced. */
export async function analyse(siteId: string, runIds: string[] | null, by: string) {
  const runs = runIds?.length ? (await Promise.all(runIds.map((id) => runsFor(siteId, id)))).flat() : await scopeRuns(siteId)
  if (!runs.length) throw new GeoError("There are no finished runs with answers to analyse.")
  const results: Array<ScopeRun & { analysisId: string; created: boolean; counts: Record<string, number>; retriesAnalysed: number }> = []
  for (const run of runs) {
    /* The observation's retry runs are analysed too: their answers count in the slots they fill. */
    const main = await analyseRun(siteId, run.runId, by)
    let created = main.created
    for (const id of run.runIds.slice(1)) created = (await analyseRun(siteId, id, by)).created || created
    results.push({ ...run, ...main, created, retriesAnalysed: run.runIds.length - 1 })
  }
  return { results }
}

/** The stored answers counted for an observation, by request id. */
async function answersIn(siteId: string, requestIds: string[]): Promise<AnswerRow[]> {
  if (!requestIds.length) return []
  const { rows } = await seoDb().query(
    `SELECT r.id, r.answer, p.key AS prompt_key, p.category, v.branded, r.finished_at, r.observed_at,
            (SELECT e.entity FROM geo.effective_entity e WHERE e.request_id = r.id) AS entity,
            ARRAY(SELECT DISTINCT c.host FROM geo.citations c WHERE c.request_id = r.id AND c.site_id = r.site_id AND c.kind <> 'text_link') AS hosts
       FROM geo.requests r
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
       JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE r.id = ANY($1) AND r.site_id = $2
      ORDER BY p.key, r.replicate`,
    [requestIds, siteId]
  )
  return rows.map((r) => ({ id: r.id, answer: r.answer, promptKey: r.prompt_key, category: r.category, branded: r.branded, entity: r.entity, finishedAt: r.observed_at ?? r.finished_at, hosts: r.hosts ?? [] }))
}

/** The latest analysis of each run in scope. */
async function latestAnalyses(siteId: string, runId: string | null) {
  const runs = await runsFor(siteId, runId)
  const out: Array<
    ScopeRun & {
      analysisId: string | null
      aiAnalysisId: string | null
      /** The latest rule-based analysis of every run in the observation (the run and its retries). */
      analysisIds: string[]
      aiAnalysisIds: string[]
      rosterId: string | null
      rosterVersion: number | null
      factBasis: string | null
      snapshotVersion: number | null
      analysedAt: string | null
    }
  > = []
  for (const run of runs) {
    /* The measurement is the latest rule-based analysis; an AI extraction only adds labelled proposals. */
    const { rows: fam } = await seoDb().query(
      `SELECT DISTINCT ON (a.run_id) a.id, a.run_id, a.roster_id, a.fact_basis, a.created_at, ro.version AS roster_version, fs.version AS snapshot_version
         FROM geo.analyses a JOIN geo.rosters ro ON ro.id = a.roster_id LEFT JOIN geo.fact_snapshots fs ON fs.id = a.fact_snapshot_id
        WHERE a.run_id = ANY($1) AND a.site_id = $2 AND a.extractor_version = $3 ORDER BY a.run_id, a.created_at DESC, a.id DESC`,
      [run.runIds, siteId, EXTRACTOR_VERSION]
    )
    const { rows: ai } = await seoDb().query(
      `SELECT DISTINCT ON (a.run_id) a.id, a.run_id FROM geo.analyses a WHERE a.run_id = ANY($1) AND a.site_id = $2 AND a.extractor_version LIKE 'ai-%' ORDER BY a.run_id, a.created_at DESC, a.id DESC`,
      [run.runIds, siteId]
    )
    /* Analysed only when every run of the observation is: otherwise a retry's answers would be read without their rows. */
    const complete = run.runIds.every((id) => fam.some((a) => a.run_id === id))
    const rows = complete ? fam.filter((a) => a.run_id === run.runId) : []
    out.push({
      aiAnalysisId: ai.find((a) => a.run_id === run.runId)?.id ?? ai[0]?.id ?? null,
      ...run,
      analysisIds: complete ? fam.map((a) => a.id) : [],
      aiAnalysisIds: ai.map((a) => a.id),
      analysisId: rows[0]?.id ?? null,
      rosterId: rows[0]?.roster_id ?? null,
      rosterVersion: rows[0]?.roster_version ?? null,
      factBasis: rows[0]?.fact_basis ?? null,
      snapshotVersion: rows[0]?.snapshot_version ?? null,
      analysedAt: rows[0] ? new Date(rows[0].created_at).toISOString() : null,
    })
  }
  return out
}

/* ── Competitors ─────────────────────────────────────────────────────────────────────────────── */

const CATEGORIES = ["direct", "leader", "publisher", "marketplace", "service", "name_clash"]
const NOT_OWN_SITE = [...MARKETPLACES.values(), "amazon.com", "youtube.com", "instagram.com", "facebook.com", "linkedin.com", "justdial.com", "indiamart.com"]

export interface ShareRow {
  key: string
  label: string
  /** Answers counted (usable answers analysed). */
  answers: number
  own: { mentioned: number; recommended: number }
  competitors: Array<{ id: string; name: string; mentioned: number; recommended: number; ranks: number[] }>
  /** own mentioned / (own mentioned + Σ competitor answer-level mentions); null when nothing is mentioned. */
  share: number | null
  /** Candidate (not approved) mentions — shown, never in the denominator. */
  candidateMentions: number
}

export async function competitorsView(siteId: string, runId: string | null) {
  const list = await roster(siteId)
  const latest = await latestAnalyses(siteId, runId)
  const { rows: current } = await seoDb().query(`SELECT version FROM geo.rosters WHERE site_id = $1 ORDER BY version DESC LIMIT 1`, [siteId])
  const ids = latest.flatMap((l) => [...l.analysisIds, ...l.aiAnalysisIds])
  const aiIds = new Set(latest.flatMap((l) => l.aiAnalysisIds))
  const counted = new Set(latest.flatMap((l) => l.requestIds))
  const { rows: msAll } = ids.length
    ? await seoDb().query(
        `SELECT m.analysis_id, m.request_id, m.entity_type, m.competitor_id, m.name, m.kind, m.rank, m.quote, m.hosts, m.method, p.key AS prompt_key, p.category, v.branded,
                (SELECT e.entity FROM geo.effective_entity e WHERE e.request_id = m.request_id) AS entity
           FROM geo.mentions m
           JOIN geo.requests r ON r.id = m.request_id AND r.site_id = m.site_id
           JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
           JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
          WHERE m.analysis_id = ANY($1) AND m.site_id = $2`,
        [ids, siteId]
      )
    : { rows: [] as any[] }
  /* Only the answer counted for each slot: a superseded attempt's rows are not read. */
  const ms = msAll.filter((m) => counted.has(m.request_id))
  const runOf = new Map(latest.flatMap((l) => [...l.analysisIds, ...l.aiAnalysisIds].map((id) => [id, l] as const)))

  /* Per competitor: answers mentioning and recommending, across the scope. */
  const stats = new Map<string, { mentioned: Set<string>; recommended: Set<string>; cited: Set<string>; engines: Set<string>; prompts: Set<string>; quotes: Array<{ requestId: string; quote: string; engine: string; promptKey: string }> }>()
  const discovered = new Map<
    string,
    { name: string; answers: Set<string>; engines: Set<string>; prompts: Set<string>; hints: Set<string>; quotes: Array<{ requestId: string; quote: string; engine: string; promptKey: string }>; marketplace: boolean; methods: Set<string> }
  >()
  const known = new Set(list.map((c) => c.name.toLowerCase()))
  for (const m of ms) {
    const engine = runOf.get(m.analysis_id)?.label ?? "?"
    /* Measured counts come from the rule-based analysis only; AI rows only propose new names. */
    if (aiIds.has(m.analysis_id) && m.entity_type !== "discovered") continue
    if (m.competitor_id) {
      const s = stats.get(m.competitor_id) ?? { mentioned: new Set(), recommended: new Set(), cited: new Set(), engines: new Set(), prompts: new Set(), quotes: [] }
      if (m.kind === "cited_only") s.cited.add(m.request_id)
      else s.mentioned.add(m.request_id)
      if (m.kind === "recommended") s.recommended.add(m.request_id)
      s.engines.add(engine)
      s.prompts.add(m.prompt_key)
      if (m.quote && s.quotes.length < 4) s.quotes.push({ requestId: m.request_id, quote: m.quote, engine, promptKey: m.prompt_key })
      stats.set(m.competitor_id, s)
    } else if (m.entity_type === "discovered" && !known.has(String(m.name).toLowerCase())) {
      const k = String(m.name).toLowerCase()
      const d = discovered.get(k) ?? { name: m.name, answers: new Set(), engines: new Set(), prompts: new Set(), hints: new Set(), quotes: [], marketplace: MARKETPLACES.has(k), methods: new Set<string>() }
      d.methods.add(m.method ?? "match")
      d.answers.add(m.request_id)
      d.engines.add(engine)
      d.prompts.add(m.prompt_key)
      for (const h of m.hosts ?? []) d.hints.add(h)
      if (m.quote && d.quotes.length < 3) d.quotes.push({ requestId: m.request_id, quote: m.quote, engine, promptKey: m.prompt_key })
      discovered.set(k, d)
    }
  }

  /* Share of voice per run, by branded flag and category, against the roster the analysis used. */
  const shares: Array<{ run: (typeof latest)[number]; rosterChanged: boolean; rows: ShareRow[] }> = []
  for (const l of latest) {
    if (!l.analysisId) {
      shares.push({ run: l, rosterChanged: false, rows: [] })
      continue
    }
    const { rows: ro } = await seoDb().query(`SELECT entries FROM geo.rosters WHERE id = $1`, [l.rosterId])
    const active = (ro[0].entries as RosterEntry[]).filter((e) => e.status === "active")
    const answers = await answersIn(siteId, l.requestIds)
    const own = new Set(l.analysisIds)
    const mine = ms.filter((m) => own.has(m.analysis_id))
    const group = (label: string, key: string, pick: (a: AnswerRow) => boolean): ShareRow => {
      const set = answers.filter(pick)
      const ids = new Set(set.map((a) => a.id))
      /* Our mention follows the effective verdict (corrections count); our recommendation needs both. */
      const ownMentioned = set.filter((a) => a.entity === "brand").length
      const ownRecommended = set.filter((a) => a.entity === "brand" && mine.some((m) => m.request_id === a.id && m.entity_type === "own" && m.kind === "recommended")).length
      const comps = active.map((e) => {
        const rows = mine.filter((m) => m.competitor_id === e.id && ids.has(m.request_id) && m.kind !== "cited_only")
        return {
          id: e.id,
          name: e.name,
          mentioned: new Set(rows.map((m) => m.request_id)).size,
          recommended: new Set(rows.filter((m) => m.kind === "recommended").map((m) => m.request_id)).size,
          ranks: rows.map((m) => m.rank).filter((x) => x != null) as number[],
        }
      })
      const total = ownMentioned + comps.reduce((n, c) => n + c.mentioned, 0)
      return {
        key,
        label,
        answers: set.length,
        own: { mentioned: ownMentioned, recommended: ownRecommended },
        competitors: comps.filter((c) => c.mentioned > 0).sort((a, b) => b.mentioned - a.mentioned),
        share: total ? Math.round((ownMentioned / total) * 1000) / 10 : null,
        candidateMentions: new Set(mine.filter((m) => m.entity_type === "candidate" && ids.has(m.request_id) && m.kind !== "cited_only").map((m) => `${m.request_id}|${m.competitor_id}`)).size,
      }
    }
    const cats = [...new Set(answers.filter((a) => !a.branded).map((a) => a.category))].sort()
    shares.push({
      run: l,
      rosterChanged: current[0] != null && l.rosterVersion != null && current[0].version !== l.rosterVersion,
      rows: [
        group("Non-branded questions", "nonbranded", (a) => !a.branded),
        group("Branded questions", "branded", (a) => a.branded),
        ...cats.map((c) => group(`Non-branded · ${c}`, `cat:${c}`, (a) => !a.branded && a.category === c)),
      ],
    })
  }

  const s = (id: string) => stats.get(id)
  return {
    runs: latest,
    rosterVersion: current[0]?.version ?? null,
    competitors: list.map((c) => {
      const x = s(c.id)
      return {
        ...c,
        mentionedAnswers: x?.mentioned.size ?? 0,
        recommendedAnswers: x?.recommended.size ?? 0,
        citedOnlyAnswers: x ? [...x.cited].filter((r) => !x.mentioned.has(r)).length : 0,
        engines: x ? [...x.engines].sort() : [],
        prompts: x ? [...x.prompts].sort() : [],
        quotes: x?.quotes ?? [],
      }
    }),
    discovered: [...discovered.values()]
      .map((d) => ({
        name: d.name,
        answers: d.answers.size,
        engines: [...d.engines].sort(),
        prompts: [...d.prompts].sort(),
        domainHints: [...d.hints],
        quotes: d.quotes,
        marketplace: d.marketplace,
        foundBy: [...d.methods].sort(),
        /** Brand, marketplace, service or publisher — suggested from the name and how the answers describe it. */
        suggestedKind: d.marketplace ? "marketplace" : (d.quotes.map((q) => suggestKind(d.name, q.quote)).find(Boolean) ?? null),
      }))
      .sort((a, b) => b.answers - a.answers || a.name.localeCompare(b.name)),
    shares,
    meta: await competitorMeta(siteId),
  }
}

async function competitorMeta(siteId: string) {
  const { rows } = await seoDb().query(`SELECT id, approved_by, approved_at, evidence, origin, first_seen_at, last_seen_at, updated_by FROM geo.competitors WHERE site_id = $1`, [siteId])
  return Object.fromEntries(
    rows.map((r) => [
      r.id,
      {
        approvedBy: r.approved_by,
        approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : null,
        evidence: r.evidence,
        origin: r.origin,
        firstSeen: r.first_seen_at ? new Date(r.first_seen_at).toISOString() : null,
        lastSeen: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null,
        updatedBy: r.updated_by,
      },
    ])
  )
}

function cleanDomains(raw: unknown): string[] {
  const list = (Array.isArray(raw) ? raw : String(raw ?? "").split(/[,\s]+/)).map((d) => normalizeDomain(String(d))).filter(Boolean)
  for (const d of list) {
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) throw new GeoError(`“${d}” is not a website address.`)
    if (NOT_OWN_SITE.some((m) => d === m || d.endsWith(`.${m}`)))
      throw new GeoError(`${d} is a marketplace or social site — a listing there shows the brand was seen, not that it owns the domain. Put it in the evidence note instead.`)
  }
  return [...new Set(list)].slice(0, 10)
}

const cleanList = (raw: unknown) =>
  [...new Set((Array.isArray(raw) ? raw : String(raw ?? "").split(",")).map((a) => String(a).trim()).filter((a) => a.length >= 2))].slice(0, 10).map((a) => a.slice(0, 120))

/** Add a competitor or candidate, or edit one. Nothing becomes measured here — that is setCompetitorStatus. */
export async function saveCompetitor(siteId: string, input: Record<string, unknown>, by: string) {
  const name = text(input.name, 120)
  if (name.length < 2) throw new GeoError("Give the brand's name.")
  const category = input.category ? String(input.category) : null
  if (category && !CATEGORIES.includes(category)) throw new GeoError("Choose a category.")
  const domains = cleanDomains(input.domains)
  const aliases = cleanList(input.aliases)
  const evidence = text(input.evidence, 2000) || null
  const id = input.id ? String(input.id) : null
  if (id) {
    const { rows: before } = await seoDb().query(`SELECT * FROM geo.competitors WHERE id = $1 AND site_id = $2`, [id, siteId])
    if (!before[0]) throw new GeoError("That competitor was not found.")
    /* A measured competitor whose identity changes goes back to "to verify": the approval was for the old identity. */
    const identityChanged =
      before[0].status === "active" && (JSON.stringify([...(before[0].domains ?? [])].sort()) !== JSON.stringify([...domains].sort()) || before[0].name !== name)
    const { rows } = await seoDb().query(
      `UPDATE geo.competitors SET name = $3, category = $4, domains = $5, aliases = $6, evidence = $7, updated_by = $8, updated_at = NOW(),
              status = CASE WHEN $9::boolean THEN 'to_verify' ELSE status END, approved_by = CASE WHEN $9::boolean THEN NULL ELSE approved_by END,
              approved_at = CASE WHEN $9::boolean THEN NULL ELSE approved_at END
        WHERE id = $1 AND site_id = $2 RETURNING *`,
      [id, siteId, name, category, domains, aliases, evidence, by, identityChanged]
    ).catch((e) => {
      if (e?.code === "23505") throw new GeoError("Another entry already has that name.")
      throw e
    })
    await log(siteId, "competitor", id, identityChanged ? "edited_reverify" : "edited", pickC(before[0]), pickC(rows[0]), null, by)
    return { id, reverify: identityChanged }
  }
  const { rows } = await seoDb()
    .query(
      `INSERT INTO geo.competitors (site_id, name, category, domains, aliases, evidence, origin, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [siteId, name, category, domains, aliases, evidence, input.origin === "discovered" ? "discovered" : "manual", by]
    )
    .catch((e) => {
      if (e?.code === "23505") throw new GeoError("That name is already on the list.")
      throw e
    })
  await log(siteId, "competitor", rows[0].id, "added", null, pickC(rows[0]), null, by)
  return { id: rows[0].id, reverify: false }
}

const pickC = (r: any) => ({ name: r.name, status: r.status, category: r.category, domains: r.domains, aliases: r.aliases, evidence: r.evidence })

/**
 * Measured (active), not measured (inactive), back to "to verify", or rejected (not a brand / not a
 * competitor — remembered so it is not suggested again). Making one measured is a person's
 * approval and needs a note on how it was verified.
 */
export async function setCompetitorStatus(siteId: string, id: string, status: unknown, note: unknown, by: string) {
  const s = String(status ?? "")
  if (!["to_verify", "active", "inactive", "rejected"].includes(s)) throw new GeoError("Choose a status.")
  const why = text(note, 1000)
  const { rows: before } = await seoDb().query(`SELECT * FROM geo.competitors WHERE id = $1 AND site_id = $2`, [id, siteId])
  if (!before[0]) throw new GeoError("That competitor was not found.")
  if (before[0].status === s) throw new GeoError("It already has that status.")
  if (s === "active" && !why) throw new GeoError("Say how it was verified (its own website, what it sells) before it is measured.")
  if (s === "active" && before[0].category === "name_clash") throw new GeoError("A name clash is not a competitor; it cannot be measured.")
  if (s === "rejected" && !why) throw new GeoError("Say why it is rejected.")
  const { rows } = await seoDb().query(
    `UPDATE geo.competitors SET status = $3::text, updated_by = $4::text, updated_at = NOW(),
            approved_by = CASE WHEN $3::text = 'active' THEN $4::text ELSE approved_by END, approved_at = CASE WHEN $3::text = 'active' THEN NOW() ELSE approved_at END,
            evidence = CASE WHEN $5::text <> '' THEN CONCAT_WS(E'\\n', evidence, $5::text) ELSE evidence END
      WHERE id = $1 AND site_id = $2 RETURNING *`,
    [id, siteId, s, by, why ? `${new Date().toISOString().slice(0, 10)} ${s}: ${why}` : ""]
  )
  await log(siteId, "competitor", id, `status_${s}`, pickC(before[0]), pickC(rows[0]), why || null, by)
}

/** A discovered name: add it as a candidate to verify, or reject it so it is not suggested again. */
export async function decideDiscovered(siteId: string, input: Record<string, unknown>, by: string) {
  const name = text(input.name, 120)
  if (name.length < 2) throw new GeoError("Which name?")
  const decision = String(input.decision ?? "")
  if (decision === "candidate") {
    const marketplace = MARKETPLACES.has(name.toLowerCase())
    const category = marketplace ? "marketplace" : CATEGORIES.includes(String(input.category)) ? input.category : null
    return saveCompetitor(siteId, { name, category, evidence: text(input.note, 1000) || "Discovered in stored AI answers; not verified.", origin: "discovered" }, by)
  }
  if (decision === "reject") {
    const why = text(input.note, 500) || "Not a brand"
    const { rows } = await seoDb()
      .query(
        `INSERT INTO geo.competitors (site_id, name, status, origin, evidence, updated_by) VALUES ($1, $2, 'rejected', 'discovered', $3, $4) RETURNING *`,
        [siteId, name, `Rejected from discovery: ${why}`, by]
      )
      .catch((e) => {
        if (e?.code === "23505") throw new GeoError("That name is already on the list.")
        throw e
      })
    await log(siteId, "competitor", rows[0].id, "status_rejected", null, pickC(rows[0]), why, by)
    return { id: rows[0].id, reverify: false }
  }
  throw new GeoError("Add it as a candidate or reject it.")
}

/* ── Sources ─────────────────────────────────────────────────────────────────────────────────── */

interface CitationJoin {
  request_id: string
  run_id: string
  kind: "inline" | "source" | "text_link"
  url: string
  raw_url: string
  host: string
  title: string | null
  owned: boolean
  prompt_key: string
  category: string
  branded: boolean
}

/** Citations of the counted answers only (ScopeRun.requestIds). */
export async function citationsIn(siteId: string, requestIds: string[]): Promise<CitationJoin[]> {
  if (!requestIds.length) return []
  const { rows } = await seoDb().query(
    `SELECT c.request_id, r.run_id, c.kind, c.url, c.raw_url, c.host, c.title, c.owned, p.key AS prompt_key, p.category, v.branded
       FROM geo.citations c
       JOIN geo.requests r ON r.id = c.request_id AND r.site_id = c.site_id
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
       JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE c.site_id = $1 AND r.id = ANY($2)`,
    [siteId, requestIds]
  )
  return rows
}

export interface LabelInfo {
  label: SourceLabel
  set: boolean
  note: string | null
  /** Who the website belongs to; implied by its kind until a person sets it. Never "independent" unless a person said so. */
  affiliation: Affiliation
  affiliationSet: boolean
}

export async function labelsFor(siteId: string) {
  const { rows } = await seoDb().query(`SELECT host, label, affiliation, note, set_by, set_at FROM geo.source_labels WHERE site_id = $1`, [siteId])
  const { rows: site } = await seoDb().query(
    `SELECT settings->'geo'->'brandDomains' AS d, settings->'geo'->'brandAliases' AS a, settings->'geo'->'unrelatedEntities' AS u FROM seo.sites WHERE id = $1`,
    [siteId]
  )
  const list = await roster(siteId)
  const own = (site[0]?.d ?? []) as string[]
  const unrelated = (Array.isArray(site[0]?.u) ? site[0].u : []) as Array<{ name?: string; hosts?: string[] }>
  const unrelatedHosts = unrelated.flatMap((u) => (Array.isArray(u.hosts) ? u.hosts.map(String) : []))
  const brandStems = [...((site[0]?.a ?? []) as string[]), ...own.map((d) => normalizeDomain(d).split(".")[0])]
  const compDomains = list.filter((c) => c.status === "active" || c.status === "to_verify").flatMap((c) => c.domains)
  const manual = new Map<string, { label: SourceLabel; affiliation: Affiliation | null; note: string | null }>(rows.map((r) => [r.host, r]))
  /* Brand names a website may belong to: the competitor list (not rejected) and names discovered by the current rules. */
  const rejected = new Set(list.filter((c) => c.status === "rejected").map((c) => c.name.toLowerCase()))
  const { rows: disc } = await seoDb().query(
    `SELECT DISTINCT m.name FROM geo.mentions m JOIN geo.analyses a ON a.id = m.analysis_id AND a.site_id = m.site_id
      WHERE m.site_id = $1 AND m.entity_type = 'discovered' AND a.extractor_version = $2`,
    [siteId, EXTRACTOR_VERSION]
  )
  const brandNames = [...list.filter((c) => c.status !== "rejected").map((c) => c.name), ...disc.map((d) => String(d.name)).filter((n) => !rejected.has(n.toLowerCase()) && !MARKETPLACES.has(n.toLowerCase()))]
  const competitorOf = (host: string) => list.find((c) => c.status !== "rejected" && c.domains.map(normalizeDomain).includes(normalizeDomain(host)))?.name ?? null
  const unrelatedOf = (host: string) => unrelated.find((u) => (u.hosts ?? []).map((d) => normalizeDomain(String(d))).some((d) => normalizeDomain(host) === d || normalizeDomain(host).endsWith(`.${d}`)))?.name ?? null
  return {
    labelOf: (host: string): LabelInfo => {
      const m = manual.get(host)
      const label = m ? m.label : suggestLabel(host, own, compDomains, brandNames, { unrelatedHosts, brandStems })
      return { label, set: !!m, note: m?.note ?? null, affiliation: m?.affiliation ?? impliedAffiliation(label), affiliationSet: !!m?.affiliation }
    },
    competitorOf,
    /** The other organisation sharing the name, from the approved list in GEO settings (e.g. Pranajiva Studio, Italy). */
    unrelatedOf,
    /** The brand a website belongs to: a verified domain first, else a match on the brand's name (a hint). */
    brandOf: (host: string) => competitorOf(host) ?? brandForHost(host, brandNames),
    ownDomains: own,
    brandStems,
  }
}

/** A Gemini grounding link is a per-answer redirect: pages are told apart by domain and title instead. */
const isRedirect = (raw: string) => raw.includes("vertexaisearch.cloud.google.com")
const pageKey = (c: { url: string; host: string; title: string | null; raw_url: string }) => (isRedirect(c.raw_url) ? `${c.host} · ${c.title ?? "(untitled)"}` : c.url)

type CohortKey = "api" | "app"
interface Tally {
  cited: Set<string>
  occurrences: number
  retrieved: Set<string>
  textLinks: Set<string>
}
const tally = (): Tally => ({ cited: new Set(), occurrences: 0, retrieved: new Set(), textLinks: new Set() })
const add = (t: Tally, kind: string, requestId: string) => {
  if (kind === "inline") {
    t.cited.add(requestId)
    t.occurrences++
  } else if (kind === "source") t.retrieved.add(requestId)
  else t.textLinks.add(requestId)
}
const out = (t: Tally) => ({
  citedAnswers: t.cited.size,
  citationOccurrences: t.occurrences,
  /* Retrieved but never cited in that answer: a set difference, so nothing is counted twice. */
  retrievedOnlyAnswers: [...t.retrieved].filter((r) => !t.cited.has(r)).length,
  textLinkAnswers: [...t.textLinks].filter((r) => !t.cited.has(r)).length,
})

/**
 * When each website was first and last cited (natively) across every designated observation —
 * baselines, weekly runs and app capture sessions — not only the latest run per engine. Map and
 * search links are left out. Dates are the observation's week window (India time).
 */
export async function citationHistory(siteId: string): Promise<Map<string, { first: string; last: string; windows: string[] }>> {
  const { rows } = await seoDb().query(
    `SELECT DISTINCT c.host, c.url, COALESCE(u.observation_window, to_char(u.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')) AS w
       FROM geo.citations c
       JOIN geo.requests r ON r.id = c.request_id AND r.site_id = c.site_id
       JOIN geo.runs u ON u.id = r.run_id AND u.site_id = r.site_id
      WHERE c.site_id = $1 AND c.kind = 'inline' AND u.status IN ('completed', 'partial', 'running')
        AND (u.purpose IN ('baseline', 'weekly', 'capture') OR (u.trigger = 'retry' AND u.purpose IS NULL))`,
    [siteId]
  )
  const by = new Map<string, Set<string>>()
  for (const r of rows) if (!isNavigation(r.url)) by.set(r.host, (by.get(r.host) ?? new Set()).add(String(r.w)))
  return new Map([...by].map(([h, s]) => {
    const w = [...s].sort()
    return [h, { first: w[0], last: w[w.length - 1], windows: w }]
  }))
}

/**
 * Sources (Sprint 5A). Counted in distinct answers, never repeated links:
 *   - API answers and consumer-app answers are separate cohorts with their own denominators (the
 *     headline numbers are the API benchmark; the app is shown beside it, never added to it);
 *   - map, search and directions links are navigation, not sources: kept apart and left out of
 *     every count of citations;
 *   - a Gemini redirect is a domain-only observation (the page is told apart by title, never guessed);
 *   - another organisation with the same name (identity confusion) is shown on its own, not as a competitor.
 */
export async function sourcesView(siteId: string, runId: string | null) {
  const runs = await runsFor(siteId, runId)
  const cites = await citationsIn(siteId, runs.flatMap((r) => r.requestIds))
  const engineOf = new Map(runs.flatMap((r) => r.runIds.map((id) => [id, r.label] as const)))
  const modeOf = new Map(runs.flatMap((r) => r.runIds.map((id) => [id, r.mode as CohortKey] as const)))
  const { labelOf, competitorOf, unrelatedOf } = await labelsFor(siteId)
  const history = await citationHistory(siteId).catch(() => new Map())

  interface HostAcc {
    host: string
    t: Record<CohortKey, Tally>
    nav: Set<string>
    engines: Map<string, { mode: CohortKey; t: Tally }>
    prompts: Set<string>
    categories: Set<string>
    pages: Map<string, { key: string; href: string | null; title: string | null; domainOnly: boolean; t: Record<CohortKey, Tally> }>
    answers: Map<string, { requestId: string; engine: string; mode: CohortKey; promptKey: string; cited: boolean; navigation: boolean }>
  }
  const hosts = new Map<string, HostAcc>()
  for (const c of cites) {
    const h: HostAcc = hosts.get(c.host) ?? { host: c.host, t: { api: tally(), app: tally() }, nav: new Set(), engines: new Map(), prompts: new Set(), categories: new Set(), pages: new Map(), answers: new Map() }
    const engine = engineOf.get(c.run_id) ?? "?"
    const mode = modeOf.get(c.run_id) ?? "api"
    const nav = isNavigation(c.url) || labelOf(c.host).label === "navigation"
    h.prompts.add(c.prompt_key)
    h.categories.add(c.category)
    const a = h.answers.get(c.request_id) ?? { requestId: c.request_id, engine, mode, promptKey: c.prompt_key, cited: false, navigation: nav }
    if (nav) {
      h.nav.add(c.request_id)
    } else {
      a.navigation = false
      add(h.t[mode], c.kind, c.request_id)
      const e = h.engines.get(engine) ?? { mode, t: tally() }
      add(e.t, c.kind, c.request_id)
      h.engines.set(engine, e)
      const k = pageKey(c)
      const p = h.pages.get(k) ?? { key: k, href: isRedirect(c.raw_url) ? null : safeHref(c.url), title: c.title, domainOnly: isRedirect(c.raw_url), t: { api: tally(), app: tally() } }
      add(p.t[mode], c.kind, c.request_id)
      h.pages.set(k, p)
      if (c.kind === "inline") a.cited = true
    }
    h.answers.set(c.request_id, a)
    hosts.set(c.host, h)
  }
  const list = [...hosts.values()].map((h) => {
    const l = labelOf(h.host)
    const seen = history.get(h.host)
    const api = out(h.t.api)
    return {
      host: h.host,
      label: l.label,
      labelSet: l.set,
      labelNote: l.note,
      affiliation: l.affiliation,
      affiliationSet: l.affiliationSet,
      competitor: competitorOf(h.host),
      sameNameAs: l.label === "name_clash" ? unrelatedOf(h.host) : null,
      /* API benchmark (the headline). */
      ...api,
      /* Consumer apps — their own cohort, never added to the API numbers. */
      app: out(h.t.app),
      /* Answers where the only link to this website was a map, search or directions link. */
      navigationAnswers: [...h.nav].filter((r) => !h.t.api.cited.has(r) && !h.t.app.cited.has(r) && !h.t.api.retrieved.has(r) && !h.t.app.retrieved.has(r)).length,
      byEngine: [...h.engines].map(([engine, e]) => ({ engine, mode: e.mode, ...out(e.t) })).sort((a, b) => a.engine.localeCompare(b.engine)),
      engines: [...h.engines.keys()].sort(),
      prompts: [...h.prompts].sort(),
      categories: [...h.categories].sort(),
      firstCited: seen?.first ?? null,
      lastCited: seen?.last ?? null,
      pages: [...h.pages.values()]
        .map((p) => {
          const pa = out(p.t.api)
          const pp = out(p.t.app)
          return { key: p.key, href: p.href, title: p.title, domainOnly: p.domainOnly, citedAnswers: pa.citedAnswers, occurrences: pa.citationOccurrences, retrievedOnlyAnswers: pa.retrievedOnlyAnswers, appCitedAnswers: pp.citedAnswers }
        })
        .sort((a, b) => b.citedAnswers - a.citedAnswers || b.appCitedAnswers - a.appCitedAnswers || b.retrievedOnlyAnswers - a.retrievedOnlyAnswers)
        .slice(0, 25),
      answers: [...h.answers.values()].sort((a, b) => a.promptKey.localeCompare(b.promptKey) || a.engine.localeCompare(b.engine)),
    }
  })
  list.sort((a, b) => b.citedAnswers - a.citedAnswers || b.app.citedAnswers - a.app.citedAnswers || b.retrievedOnlyAnswers - a.retrievedOnlyAnswers || a.host.localeCompare(b.host))

  /* How the citations split by kind of website, per cohort, counted in answers (one answer citing two marketplaces counts once for "marketplace"). */
  const cohort = (mode: CohortKey) => {
    const scoped = runs.filter((r) => r.mode === mode)
    const ids = new Set(scoped.flatMap((r) => r.requestIds))
    const real = cites.filter((c) => ids.has(c.request_id) && c.kind === "inline" && !isNavigation(c.url) && labelOf(c.host).label !== "navigation")
    const byLabel = new Map<string, Set<string>>()
    const byAff = new Map<string, Set<string>>()
    for (const c of real) {
      const l = labelOf(c.host)
      byLabel.set(l.label, (byLabel.get(l.label) ?? new Set()).add(c.request_id))
      byAff.set(l.affiliation, (byAff.get(l.affiliation) ?? new Set()).add(c.request_id))
    }
    return {
      runs: scoped.map((r) => r.label),
      answers: ids.size,
      citingAnswers: new Set(real.map((c) => c.request_id)).size,
      labels: [...byLabel.entries()].map(([label, s]) => ({ label, answers: s.size })).sort((a, b) => b.answers - a.answers),
      affiliations: [...byAff.entries()].map(([affiliation, s]) => ({ affiliation, answers: s.size })).sort((a, b) => b.answers - a.answers),
    }
  }
  const api = cohort("api")
  const app = cohort("app")
  const navAnswers = new Set(cites.filter((c) => isNavigation(c.url) || labelOf(c.host).label === "navigation").map((c) => c.request_id))

  /* Identity confusion: websites of other organisations with the same name, and answers that name one of them. */
  const clashHosts = list.filter((h) => h.label === "name_clash")
  const ids = runs.flatMap((r) => r.requestIds)
  const { rows: clashMentions } = ids.length
    ? await seoDb().query(
        `SELECT m.name, COUNT(DISTINCT m.request_id)::int AS answers, ARRAY_AGG(DISTINCT m.request_id::text) AS request_ids
           FROM geo.mentions m WHERE m.site_id = $1 AND m.entity_type = 'name_clash' AND m.request_id = ANY($2) GROUP BY m.name ORDER BY 2 DESC`,
        [siteId, ids]
      )
    : { rows: [] as Array<{ name: string; answers: number; request_ids: string[] }> }

  return {
    runs,
    /* Headline = the API benchmark. */
    answers: api.answers,
    citingAnswers: api.citingAnswers,
    labels: api.labels,
    cohorts: { api, app },
    navigation: { answers: navAnswers.size, hosts: list.filter((h) => h.navigationAnswers > 0).map((h) => ({ host: h.host, answers: h.navigationAnswers })) },
    identity: {
      hosts: clashHosts.map((h) => ({ host: h.host, sameNameAs: h.sameNameAs, citedAnswers: h.citedAnswers, appCitedAnswers: h.app.citedAnswers, retrievedOnlyAnswers: h.retrievedOnlyAnswers, prompts: h.prompts, firstCited: h.firstCited, lastCited: h.lastCited })),
      mentions: clashMentions.map((m) => {
        const req = new Set(m.request_ids)
        return {
          name: String(m.name),
          answers: m.answers,
          api: runs.filter((r) => r.mode === "api").flatMap((r) => r.requestIds).filter((x) => req.has(x)).length,
          app: runs.filter((r) => r.mode === "app").flatMap((r) => r.requestIds).filter((x) => req.has(x)).length,
        }
      }),
    },
    hosts: list,
  }
}

export async function setSourceLabel(siteId: string, hostRaw: unknown, label: unknown, note: unknown, by: string, affiliation?: unknown) {
  const host = normalizeDomain(String(hostRaw ?? ""))
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) throw new GeoError("That is not a website address.")
  const l = String(label ?? "") as SourceLabel
  if (!SOURCE_LABELS.includes(l)) throw new GeoError("Choose a label.")
  const aff = affiliation === undefined || affiliation === null || affiliation === "" ? null : (String(affiliation) as Affiliation)
  if (aff && !AFFILIATIONS.includes(aff)) throw new GeoError("Choose who the website belongs to.")
  const { rows: site } = await seoDb().query(`SELECT settings->'geo'->'brandDomains' AS d FROM seo.sites WHERE id = $1`, [siteId])
  const own = ((site[0]?.d ?? []) as string[]).map(normalizeDomain)
  if (l === "owned" && !own.includes(host)) throw new GeoError("Only the site's own approved domains (GEO settings) can be labelled owned.")
  if (aff === "owned" && !own.includes(host)) throw new GeoError("Only the site's own approved domains belong to it.")
  if (aff === "independent" && ["owned", "marketplace", "competitor", "name_clash", "navigation"].includes(l))
    throw new GeoError("An owned website, marketplace, competitor, navigation link or same-name organisation is never an independent source.")
  const { rows: before } = await seoDb().query(`SELECT label, affiliation, note FROM geo.source_labels WHERE site_id = $1 AND host = $2`, [siteId, host])
  const why = text(note, 500) || null
  /* A first label is a decision; changing one a person already set needs a reason (kept in the history). */
  if (before[0] && (before[0].label !== l || (aff ?? before[0].affiliation) !== before[0].affiliation) && !why) throw new GeoError("Say why the label changes.")
  const finalAff = aff ?? before[0]?.affiliation ?? null
  await seoDb().query(
    `INSERT INTO geo.source_labels (site_id, host, label, affiliation, note, set_by, set_at) VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (site_id, host) DO UPDATE SET label = EXCLUDED.label, affiliation = EXCLUDED.affiliation, note = COALESCE(EXCLUDED.note, geo.source_labels.note), set_by = EXCLUDED.set_by, set_at = NOW()`,
    [siteId, host, l, finalAff, why, by]
  )
  await log(siteId, "source", host, "labelled", before[0] ?? null, { label: l, affiliation: finalAff, note: why }, why, by)
}

/* ── Claims ──────────────────────────────────────────────────────────────────────────────────── */

export async function claimsView(siteId: string, runId: string | null) {
  const latest = await latestAnalyses(siteId, runId)
  const ids = latest.flatMap((l) => [...l.analysisIds, ...l.aiAnalysisIds])
  const aiIds = new Set(latest.flatMap((l) => l.aiAnalysisIds))
  const counted = new Set(latest.flatMap((l) => l.requestIds))
  if (!ids.length) return { runs: latest, claims: [] }
  const { rows: all } = await seoDb().query(
    `SELECT c.*, p.key AS prompt_key, r.run_id, r.provider, r.mode,
            rv.verdict AS review_verdict, rv.rationale AS review_rationale, rv.evidence_url AS review_url, rv.actor AS reviewed_by, rv.at AS reviewed_at
       FROM geo.claims c
       JOIN geo.requests r ON r.id = c.request_id AND r.site_id = c.site_id
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
       JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
       LEFT JOIN LATERAL (SELECT * FROM geo.claim_reviews x WHERE x.claim_id = c.id AND x.site_id = c.site_id ORDER BY x.at DESC, x.id DESC LIMIT 1) rv ON TRUE
      WHERE c.analysis_id = ANY($1) AND c.site_id = $2`,
    [ids, siteId]
  )
  const sev = { high: 0, medium: 1, low: 2 } as Record<string, number>
  const ver = { conflict: 0, needs_review: 1, consistent: 2, not_a_claim: 3 } as Record<string, number>
  const rows = all.filter((c) => counted.has(c.request_id))
  const runOf = new Map(latest.flatMap((l) => [...l.analysisIds, ...l.aiAnalysisIds].map((id) => [id, l] as const)))
  /* An AI-proposed claim whose exact quote the rules already hold adds nothing; only new ones are shown. */
  const ruleQuotes = new Set(rows.filter((c) => !aiIds.has(c.analysis_id)).map((c) => `${c.request_id}|${c.quote}`))
  const rowsShown = rows.filter((c) => !aiIds.has(c.analysis_id) || !ruleQuotes.has(`${c.request_id}|${c.quote}`))
  return {
    runs: latest,
    claims: rowsShown
      .map((c) => ({
        id: c.id,
        foundBy: aiIds.has(c.analysis_id) ? "ai" : "rules",
        requestId: c.request_id,
        runId: c.run_id,
        engine: c.mode === "app" ? `${c.provider} app` : `${c.provider} API`,
        promptKey: c.prompt_key,
        claimType: c.claim_type,
        quote: c.quote,
        normalized: c.normalized,
        factKey: c.fact_key,
        factValue: c.fact_value,
        autoVerdict: c.verdict,
        verdict: (c.review_verdict ?? c.verdict) as string,
        reason: c.reason,
        severity: c.severity,
        factBasis: runOf.get(c.analysis_id)?.factBasis ?? null,
        snapshotVersion: runOf.get(c.analysis_id)?.snapshotVersion ?? null,
        review: c.review_verdict ? { verdict: c.review_verdict, rationale: c.review_rationale, evidenceUrl: c.review_url, by: c.reviewed_by, at: new Date(c.reviewed_at).toISOString() } : null,
      }))
      .sort((a, b) => Number(!!a.review) - Number(!!b.review) || ver[a.verdict] - ver[b.verdict] || sev[a.severity] - sev[b.severity] || a.promptKey.localeCompare(b.promptKey)),
  }
}

/** A person's verdict on a claim, with the reason (and evidence link if any). Kept; the latest counts. */
export async function reviewClaim(siteId: string, claimId: string, input: Record<string, unknown>, by: string) {
  const verdict = String(input.verdict ?? "")
  if (!["consistent", "conflict", "not_a_claim"].includes(verdict)) throw new GeoError("Choose consistent, conflict or not a claim.")
  const rationale = text(input.rationale, 1000)
  if (!rationale) throw new GeoError("Say why — the next reviewer will read it.")
  const url = input.evidenceUrl ? safeHref(String(input.evidenceUrl)) : null
  if (input.evidenceUrl && !url) throw new GeoError("The evidence link must be an http(s) address.")
  const { rows } = await seoDb().query(`SELECT verdict FROM geo.claims WHERE id = $1 AND site_id = $2`, [claimId, siteId])
  if (!rows[0]) throw new GeoError("That claim was not found.")
  await seoDb().query(`INSERT INTO geo.claim_reviews (claim_id, site_id, verdict, rationale, evidence_url, actor) VALUES ($1, $2, $3, $4, $5, $6)`, [
    claimId,
    siteId,
    verdict,
    rationale,
    url,
    by,
  ])
  await log(siteId, "claim", claimId, "reviewed", { verdict: rows[0].verdict }, { verdict, evidenceUrl: url }, rationale, by)
}

/* ── Coverage (3C step 2) ────────────────────────────────────────────────────────────────────── */

/**
 * Per benchmark question: intent, what each engine searched for, matching Google/Bing queries, the
 * best existing page and a coverage class. Reads the current API observations only (the same
 * retry-resolved answers as every other view); consumer-app captures are not mixed in.
 */
export async function coverageView(siteId: string) {
  const scope = (await scopeRuns(siteId)).filter((r) => r.mode === "api")
  const requestIds = scope.flatMap((r) => r.requestIds)
  const labelOf = new Map(scope.flatMap((r) => r.runIds.map((id) => [id, r.label] as const)))
  const { rows: qs } = await seoDb().query(
    `SELECT p.key, v.text, p.category, v.branded FROM geo.prompts p
       JOIN LATERAL (SELECT * FROM geo.prompt_versions x WHERE x.prompt_id = p.id AND x.site_id = p.site_id ORDER BY x.version DESC LIMIT 1) v ON TRUE
      WHERE p.site_id = $1 AND p.active ORDER BY p.key`,
    [siteId]
  )
  const questions: QuestionIn[] = qs.map((q) => ({ key: q.key, text: q.text, category: q.category, branded: q.branded }))
  const { rows: answers } = requestIds.length
    ? await seoDb().query(
        `SELECT r.id, r.run_id, r.queries_reported, p.key,
                EXISTS (SELECT 1 FROM geo.citations c WHERE c.request_id = r.id AND c.site_id = r.site_id AND c.kind = 'inline' AND c.owned) AS cites_own,
                ARRAY(SELECT s.query FROM geo.search_queries s WHERE s.request_id = r.id AND s.site_id = r.site_id ORDER BY s.position) AS queries
           FROM geo.requests r
           JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
           JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
          WHERE r.site_id = $1 AND r.id = ANY($2)`,
        [siteId, requestIds]
      )
    : { rows: [] as any[] }
  const { pages, signals } = await loadCoveragePages(siteId)
  const search = await loadSearchQueries(siteId)
  const { byQuestion, unmatched } = assignQueries(questions, search)
  const coverage = questions.map((q) => {
    const mine = answers.filter((a) => a.key === q.key)
    const observed = scope.map((s) => {
      const forEngine = mine.filter((a) => s.runIds.includes(a.run_id))
      const reported = forEngine.filter((a) => a.queries_reported === true)
      const status: "reported" | "not_reported" | "na" = reported.length ? "reported" : forEngine.some((a) => a.queries_reported === false) ? "not_reported" : "na"
      return { provider: s.label, status, queries: [...new Set<string>(reported.flatMap((a) => a.queries as string[]))] }
    })
    return classify({
      question: q,
      pages,
      signals,
      observed,
      search: byQuestion.get(q.key) ?? [],
      citedBy: [...new Set<string>(mine.filter((a) => a.cites_own).map((a) => labelOf.get(a.run_id) ?? "?"))].sort(),
      answered: mine.length,
    })
  })
  return {
    version: COVERAGE_VERSION,
    observations: scope.map((s) => ({ runId: s.runId, label: s.label, window: s.window })),
    pagesWithContent: pages.filter((p) => (p.headings?.length ?? 0) > 0 || p.excerpt).length,
    pages: pages.length,
    questions: coverage,
    unmatchedSearch: unmatched.slice(0, 25),
  }
}

/* ── Opportunities ───────────────────────────────────────────────────────────────────────────── */

/** Work out recommended tasks from the latest analyses of the baseline runs. Decided tasks keep what they were decided on. */
export async function generate(siteId: string, by: string) {
  const latest = await latestAnalyses(siteId, null)
  if (!latest.length) throw new GeoError("There are no runs with answers yet.")
  if (latest.some((l) => !l.analysisId)) throw new GeoError("Analyse the stored answers first (Competitors → Analyse stored answers).")
  const requestIds = latest.flatMap((l) => l.requestIds)
  /* Every run of an observation (its retries too) maps to that observation: engine, cohort and week. */
  const engineOf = new Map(latest.flatMap((l) => l.runIds.map((id) => [id, l] as const)))
  const cohortOf = (runId: string): Cohort => (engineOf.get(runId)?.mode === "app" ? "app" : "api")
  const { rows: ans } = await seoDb().query(
    `SELECT r.id, r.run_id, r.provider, r.mode, r.answer, r.sources_status, p.key AS prompt_key, v.text AS prompt_text, p.category, v.branded,
            (SELECT e.entity FROM geo.effective_entity e WHERE e.request_id = r.id) AS entity,
            CASE WHEN r.mode = 'app' THEN ${EFFECTIVE_MARKET_SQL} END AS market,
            EXISTS (SELECT 1 FROM geo.citations c WHERE c.request_id = r.id AND c.site_id = r.site_id AND c.kind = 'inline' AND c.owned) AS cites_own
       FROM geo.requests r
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
       JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE r.site_id = $1 AND r.id = ANY($2)`,
    [siteId, requestIds]
  )
  const { labelOf, brandOf } = await labelsFor(siteId)
  const cites: OppCitation[] = (await citationsIn(siteId, requestIds)).map((c) => {
    const label = labelOf(c.host).label
    return { requestId: c.request_id, host: c.host, url: c.url, kind: c.kind, title: c.title, label, brand: label === "competitor" ? brandOf(c.host) : null }
  })
  const { rows: mentions } = await seoDb().query(
    `SELECT request_id, name, kind, entity_type FROM geo.mentions WHERE site_id = $1 AND analysis_id = ANY($2) AND request_id = ANY($3)`,
    [siteId, latest.flatMap((l) => l.analysisIds), requestIds]
  )
  const claims = (await claimsView(siteId, null)).claims.filter((c) => c.verdict !== "consistent" && c.verdict !== "not_a_claim")
  const { rows: pages } = await seoDb().query(`SELECT url, status, title, description, robots, in_sitemap, words FROM seo.pages WHERE site_id = $1`, [siteId])
  const { rows: site } = await seoDb().query(`SELECT base_url FROM seo.sites WHERE id = $1`, [siteId])
  /* The API baseline and consumer-app captures are separate measurements: each cohort's tasks are
     worked out from its own answers, citations, mentions and claims only, and never combined. */
  const cohortReqs = (c: Cohort) => new Set(ans.filter((a) => cohortOf(a.run_id) === c).map((a) => a.id as string))
  const opps = (["api", "app"] as Cohort[]).flatMap((cohort) => {
    const reqs = cohortReqs(cohort)
    if (!reqs.size) return []
    return generateOpportunities({
    cohort,
    answers: ans.filter((a) => reqs.has(a.id)).map((a) => ({
      requestId: a.id,
      runId: a.run_id,
      provider: engineOf.get(a.run_id)?.label ?? a.provider,
      mode: a.mode,
      promptKey: a.prompt_key,
      promptText: a.prompt_text,
      category: a.category,
      branded: a.branded,
      entity: a.entity,
      citesOwn: a.cites_own,
      citationsKnown: !(a.mode === "app" && a.sources_status === "incomplete"),
      market: a.market,
      excerpt: String(a.answer).replace(/\s+/g, " ").trim(),
    })),
    citations: cites.filter((c) => reqs.has(c.requestId)),
    mentions: mentions.filter((m) => reqs.has(m.request_id)).map((m) => ({ requestId: m.request_id, name: m.name, kind: m.kind, entityType: m.entity_type })),
    claims: claims.filter((c) => reqs.has(c.requestId)).map((c) => ({ claimId: c.id, requestId: c.requestId, claimType: c.claimType, normalized: c.normalized, verdict: c.verdict, severity: c.severity, reason: c.reason, quote: c.quote })),
    pages: pages.map((p) => ({ url: p.url, status: p.status, title: p.title, description: p.description, robots: p.robots, inSitemap: p.in_sitemap, words: p.words })),
    siteBase: String(site[0]?.base_url ?? "").replace(/\/$/, ""),
    })
  })
  /* opps-v3: pages that answer a benchmark question but cannot be found (API cohort only). */
  if (ans.some((a) => cohortOf(a.run_id) === "api")) {
    const questions: QuestionIn[] = [
      ...new Map<string, QuestionIn>(ans.filter((a) => cohortOf(a.run_id) === "api").map((a) => [a.prompt_key, { key: a.prompt_key, text: a.prompt_text, category: a.category, branded: a.branded }])).values(),
    ]
    const { pages: withSignals, signals } = await loadCoveragePages(siteId)
    for (const t of indexingTasks(questions, withSignals, signals)) opps.push({ ...t, evidence: { ...t.evidence, cohort: "api" } })
  }
  /* A proposed task about to be rewritten keeps what it said: its previous version goes to the review log first. */
  const { rows: before } = await seoDb().query(
    `SELECT id, rule_key, generator_version, status, gap_type, target_kind, target_url, title, action, rationale, human_check, evidence, priority, prompt_keys, generated_at
       FROM geo.opportunities WHERE site_id = $1 AND rule_key = ANY($2)`,
    [siteId, opps.map((o) => o.ruleKey)]
  )
  const prior = new Map<string, any>(before.map((r) => [r.rule_key, r]))
  let superseded = 0
  for (const o of opps) {
    const p = prior.get(o.ruleKey)
    if (!p || p.status !== "proposed") continue
    /* Only a change of what the task says is logged; a new generator version alone is not a change. */
    const changed = p.title !== o.title || p.action !== o.action || sha(p.evidence) !== sha(o.evidence)
    if (!changed) continue
    await log(siteId, "opportunity", p.id, "superseded", p, { generatorVersion: GENERATOR_VERSION }, null, by)
    superseded++
  }
  /* Which week each task was seen in: the newest observation its evidence answers come from (a
     task resting only on an older engine's answers is not counted as seen again this week). */
  const scopeWindow = latest.map((l) => l.window).sort().pop()!
  const windowOf = (o: (typeof opps)[number]) =>
    o.evidence.answers.map((a) => engineOf.get(a.runId)?.window).filter((w): w is string => Boolean(w)).sort().pop() ?? scopeWindow
  let added = 0
  let refreshed = 0
  let history = 0
  for (const o of opps) {
    const win = windowOf(o)
    const { rows } = await seoDb().query(
      `INSERT INTO geo.opportunities (site_id, rule_key, generator_version, prompt_keys, category, gap_type, target_kind, target_url, title, action, rationale, human_check, evidence, priority,
                                      first_window, last_window, weeks)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15, ARRAY[$16]::text[])
       ON CONFLICT (site_id, rule_key) DO UPDATE SET current = TRUE, generated_at = NOW(),
         first_window = LEAST(COALESCE(geo.opportunities.first_window, EXCLUDED.first_window), EXCLUDED.first_window),
         last_window = GREATEST(COALESCE(geo.opportunities.last_window, EXCLUDED.last_window), EXCLUDED.last_window),
         weeks = ARRAY(SELECT DISTINCT w FROM unnest(geo.opportunities.weeks || EXCLUDED.weeks) AS w ORDER BY w),
         cleared_window = NULL, cleared_reason = NULL,
         generator_version = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.generator_version ELSE geo.opportunities.generator_version END,
         prompt_keys = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.prompt_keys ELSE geo.opportunities.prompt_keys END,
         gap_type = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.gap_type ELSE geo.opportunities.gap_type END,
         target_kind = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.target_kind ELSE geo.opportunities.target_kind END,
         target_url = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.target_url ELSE geo.opportunities.target_url END,
         title = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.title ELSE geo.opportunities.title END,
         action = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.action ELSE geo.opportunities.action END,
         rationale = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.rationale ELSE geo.opportunities.rationale END,
         human_check = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.human_check ELSE geo.opportunities.human_check END,
         evidence = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.evidence ELSE geo.opportunities.evidence END,
         priority = CASE WHEN geo.opportunities.status = 'proposed' THEN EXCLUDED.priority ELSE geo.opportunities.priority END
       RETURNING id, (xmax = 0) AS inserted`,
      [siteId, o.ruleKey, GENERATOR_VERSION, o.promptKeys, o.category, o.gapType, o.targetKind, o.targetUrl, o.title, o.action, o.rationale, o.humanCheck, JSON.stringify(o.evidence), o.priority, win, weekOf(win)]
    )
    if (rows[0].inserted) added++
    else refreshed++
    /* The week's evidence is kept whatever the task's status: a decided task's own evidence stays as
       decided, and what later weeks found is appended here (the same evidence in the same week once). */
    const { rowCount } = await seoDb().query(
      `INSERT INTO geo.opportunity_evidence (site_id, opportunity_id, window_key, week, generator_version, evidence, sha256)
       SELECT $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, $6::jsonb, $7::char(64)
        WHERE NOT EXISTS (SELECT 1 FROM geo.opportunity_evidence e WHERE e.opportunity_id = $2::uuid AND e.window_key = $3::varchar AND e.evidence = $6::jsonb)
       ON CONFLICT (opportunity_id, window_key, sha256) DO NOTHING`,
      [siteId, rows[0].id, win, weekOf(win), GENERATOR_VERSION, JSON.stringify(o.evidence), sha(o.evidence)]
    )
    history += rowCount ?? 0
  }
  /* Not found any more: in this week's answers, or because the rules that found it changed — said apart. */
  const { rowCount: stale } = await seoDb().query(
    `UPDATE geo.opportunities SET current = FALSE, cleared_window = $3,
            cleared_reason = CASE WHEN generator_version = ANY($4) THEN 'not_found' ELSE 'rules_changed' END
      WHERE site_id = $1 AND current AND NOT (rule_key = ANY($2))`,
    [siteId, opps.map((o) => o.ruleKey), scopeWindow, COMPATIBLE_VERSIONS]
  )
  const count = (c: Cohort) => opps.filter((o) => (o.evidence.cohort ?? "api") === c).length
  return { added, refreshed, superseded, noLongerFound: stale ?? 0, evidenceRecorded: history, window: scopeWindow, pagesChecked: pages.length, baseline: count("api"), consumerApps: count("app") }
}

export async function opportunitiesView(siteId: string) {
  const { rows } = await seoDb().query(
    `SELECT o.*, (SELECT COUNT(*) FROM geo.opportunity_evidence e WHERE e.opportunity_id = o.id)::int AS evidence_weeks
       FROM geo.opportunities o WHERE o.site_id = $1
      ORDER BY CASE status WHEN 'proposed' THEN 0 WHEN 'approved' THEN 1 WHEN 'deferred' THEN 2 ELSE 3 END, current DESC, priority, rule_key`,
    [siteId]
  )
  return {
    opportunities: rows.map((o) => ({
      id: o.id,
      ruleKey: o.rule_key,
      promptKeys: o.prompt_keys,
      category: o.category,
      gapType: o.gap_type,
      targetKind: o.target_kind,
      targetUrl: o.target_url,
      title: o.title,
      action: o.action,
      rationale: o.rationale,
      humanCheck: o.human_check,
      evidence: o.evidence,
      priority: o.priority,
      status: o.status,
      current: o.current,
      generatedAt: new Date(o.generated_at).toISOString(),
      decidedBy: o.decided_by,
      decidedAt: o.decided_at ? new Date(o.decided_at).toISOString() : null,
      decisionNote: o.decision_note,
      /** Week-by-week tracking: when it was first and last found, in how many weeks, and since when not. */
      tracking: {
        firstWindow: o.first_window,
        lastWindow: o.last_window,
        weeks: (o.weeks ?? []).length,
        weekList: o.weeks ?? [],
        clearedWindow: o.cleared_window,
        clearedReason: o.cleared_reason as "not_found" | "rules_changed" | null,
        evidenceRecords: o.evidence_weeks,
      },
    })),
  }
}

/** Every week's evidence for one task, newest first (append-only). */
export async function opportunityHistory(siteId: string, id: string) {
  const { rows } = await seoDb().query(
    `SELECT window_key, week, generator_version, evidence, created_at FROM geo.opportunity_evidence WHERE opportunity_id = $1 AND site_id = $2 ORDER BY window_key DESC, created_at DESC`,
    [id, siteId]
  )
  return rows.map((r) => ({ window: r.window_key, week: r.week, generatorVersion: r.generator_version, evidence: r.evidence, recordedAt: new Date(r.created_at).toISOString() }))
}

export async function decideOpportunity(siteId: string, id: string, status: unknown, note: unknown, by: string) {
  const s = String(status ?? "")
  if (!["approved", "rejected", "deferred", "proposed"].includes(s)) throw new GeoError("Choose approve, reject, defer or reopen.")
  const why = text(note, 1000)
  if ((s === "rejected" || s === "deferred") && !why) throw new GeoError("Say why, so it is not proposed again for the same reason.")
  const { rows: before } = await seoDb().query(`SELECT status, decision_note FROM geo.opportunities WHERE id = $1 AND site_id = $2`, [id, siteId])
  if (!before[0]) throw new GeoError("That task was not found.")
  if (before[0].status === s) throw new GeoError("It already has that status.")
  await seoDb().query(
    `UPDATE geo.opportunities SET status = $3, decided_by = $4, decided_at = NOW(), decision_note = $5 WHERE id = $1 AND site_id = $2`,
    [id, siteId, s, by, why || null]
  )
  await log(siteId, "opportunity", id, `status_${s}`, before[0], { status: s, note: why || null }, why || null, by)
}
