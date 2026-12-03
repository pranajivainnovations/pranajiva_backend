import { randomUUID } from "crypto"

import { assignQueries, loadPages, type QuestionIn } from "../geo/intel/coverage"
import { matchPages, pageType } from "../geo/intel/opportunities"
import { createIntervention } from "../geo/interventions"
import { GeoError } from "../geo/types"
import { seoDb, SeoError } from "./db"
import { CALENDAR, seasonalPhrases, seasonOf, upcomingMonths } from "./seasonal-calendar"

/**
 * Sprint 6F — Keyword & Content Intelligence. Decision support from data OPS already holds:
 *
 *   Source of truth   seo.search_metrics (Google / Bing daily query, page and page-query rows), seo.pages
 *                     (crawl: titles, headings, excerpts), seo.page_links (the same crawl's internal links),
 *                     GEO questions (geo.prompts), provider-reported AI search queries (geo.search_queries),
 *                     competitor citations, Opportunities / Improvements. Nothing is copied or re-crawled.
 *   Engines apart     Google and Bing are never combined: no shared position, no universal rank.
 *   Aggregation       CTR = sum clicks / sum impressions; position = impression-weighted average of the
 *                     daily averages (where reported). Site totals come from the 'total' rows, never from
 *                     query rows (privacy suppression and row limits make query rows incomplete).
 *   Windows           equal complete final-day windows; a window with no data is "no data", never zero.
 *   Not invented      no search volume, difficulty, rank or "trending" claim. Impressions measure OUR
 *                     visibility, not the market. Owner-supplied research rows stay labelled with their source.
 *   Suggestions       on demand, deterministic rules (versioned thresholds), review-only: nothing is
 *                     published, edited, tasked or deployed. A person watches, rejects, defers or proposes
 *                     an improvement through the existing Improvements flow.
 */

export const KEYWORDS_VERSION = "kw-v1"
export const THRESHOLDS = {
  version: "kw-v1",
  minImpressions: 20 /* rising / falling / page-two candidates need at least this many impressions */,
  changeRatio: 0.5 /* ±50% between equal windows */,
  lowCtrMinImpressions: 50,
  lowCtrBandMinQueries: 3 /* a position band needs this many queries before its CTR is a comparison */,
  decayMinImpressions: 50,
  decayRatio: 0.3,
  decayAbs: 20,
  overlapMinImpressions: 10,
  overlapShare: 0.2,
  maxRows: 500,
}

export type Engine = "google" | "bing"
export type Language = "en" | "hi" | "hinglish" | "mixed" | "unknown"
export type Intent = "informational" | "commercial" | "transactional" | "navigational" | "b2b" | "unknown"

/* ── normalisation, language, intent, brand ───────────────────────────────────────────────────── */

/** Unicode NFC, zero-width characters removed, whitespace collapsed, Latin lower-cased. Devanagari is kept as written. */
export function normalizeQuery(q: string): string {
  return String(q ?? "")
    .normalize("NFC")
    .replace(/[​-‍﻿]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
}

const DEVANAGARI = /[ऀ-ॿ]/
const LATIN = /[a-z]/i
/* Hindi words written in Latin script. Function words alone mark Hinglish; content words need two. */
const HINGLISH_FUNCTION = new Set(["ka", "ke", "ki", "ko", "kaise", "kya", "kyu", "kyun", "kyon", "hai", "hain", "se", "mein", "liye", "wala", "wali", "wale", "kare", "karen", "karein", "kaha", "kahan", "aur", "bhi", "sabse"])
const HINGLISH_CONTENT = new Set(["tel", "baal", "balon", "nuskhe", "nuskha", "gharelu", "fayde", "faayde", "fayda", "nuksan", "kharide", "khareedein", "kimat", "keemat", "upay", "ilaj", "ilaaj", "jadi", "buti", "booti", "twacha", "chehre", "chehra", "lagaye", "lagane", "banaye", "banane", "vidhi", "sharir", "maalish", "malish", "roj", "raat", "pet", "dard", "achha", "accha", "sasta"])

export function languageOf(q: string): Language {
  const n = normalizeQuery(q)
  const deva = DEVANAGARI.test(n)
  const latin = LATIN.test(n)
  if (deva && latin) return "mixed"
  if (deva) return "hi"
  if (!latin) return "unknown"
  const words = n.split(/[^a-z]+/).filter(Boolean)
  const fn = words.filter((w) => HINGLISH_FUNCTION.has(w)).length
  const ct = words.filter((w) => HINGLISH_CONTENT.has(w)).length
  if (fn > 0 || ct >= 2) return "hinglish"
  if (ct === 1) return "unknown" /* one Hindi-looking word is not enough to call it either way */
  return "en"
}

const INTENT_RULES: Array<[Exclude<Intent, "navigational" | "unknown">, RegExp]> = [
  ["b2b", /\b(corporate|bulk|wholesale|b2b|employees?|office|workshops?|gifting|hampers?|distributors?|resellers?|private label)\b/],
  ["transactional", /\b(buy|order|price|prices|cost|shop|online|discount|coupon|offers?|deals?|cod|delivery|kharide\w*|kimat|keemat)\b|खरीद|कीमत|दाम/],
  ["commercial", /\b(best|top|reviews?|vs|versus|compare|comparison|alternatives?|recommended|which)\b|सबसे अच्छा/],
  ["informational", /\b(how|what|why|when|benefits?|uses?|side effects?|meaning|recipe|guide|tips|ways|method|kaise|kya|kyu|kyon|fayde|faayde|nuksan|vidhi|upay|ilaj|ilaaj)\b|कैसे|क्या|फायदे|लाभ|उपयोग|विधि/],
]

export function brandMatcher(aliases: string[]) {
  const list = [...new Set(aliases.map(normalizeQuery).filter(Boolean))]
  return (q: string) => {
    const n = ` ${normalizeQuery(q).replace(/[^\p{L}\p{N}]+/gu, " ")} `
    return list.some((a) => n.includes(` ${a.replace(/[^\p{L}\p{N}]+/gu, " ")} `))
  }
}

/** Suggested intent (deterministic). Several different intents and no B2B word → unknown/mixed, never forced. */
export function intentOf(q: string, branded: boolean): { intent: Intent; matched: Intent[] } {
  const n = normalizeQuery(q)
  const matched = INTENT_RULES.filter(([, re]) => re.test(n)).map(([k]) => k as Intent)
  if (matched.includes("b2b")) return { intent: "b2b", matched }
  if (matched.length === 1) return { intent: matched[0], matched }
  if (matched.length > 1) return { intent: "unknown", matched }
  if (branded) return { intent: "navigational", matched: ["navigational"] }
  return { intent: "unknown", matched: [] }
}

/* ── shared reads ─────────────────────────────────────────────────────────────────────────────── */

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10)
const round = (v: number, p = 2) => Math.round(v * 10 ** p) / 10 ** p

async function siteRow(siteId: string) {
  const { rows } = await seoDb().query(`SELECT slug, base_url, settings->'geo'->'brandAliases' AS aliases FROM seo.sites WHERE id = $1`, [siteId])
  if (!rows[0]) throw new SeoError("That site was not found.")
  const host = new URL(rows[0].base_url).hostname.replace(/^www\./, "")
  const aliases: string[] = Array.isArray(rows[0].aliases) && rows[0].aliases.length ? rows[0].aliases : [rows[0].slug]
  return { slug: rows[0].slug as string, host, base: rows[0].base_url as string, aliases }
}

async function lastFinal(siteId: string, engine: Engine): Promise<string | null> {
  const { rows } = await seoDb().query(`SELECT MAX(data_date)::text AS d FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'total' AND data_state = 'final'`, [siteId, engine])
  return rows[0]?.d ?? null
}

async function daysWithData(siteId: string, engine: Engine, from: string, to: string, state: "final" | "fresh" = "final") {
  const { rows } = await seoDb().query(
    `SELECT COUNT(DISTINCT data_date)::int AS n FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'total' AND data_state = $5 AND data_date BETWEEN $3 AND $4`,
    [siteId, engine, from, to, state]
  )
  return rows[0].n as number
}

interface Agg {
  clicks: number
  impressions: number
  ctr: number | null
  position: number | null
  days: number
  last: string | null
}

/** Query (or page) rows in a window, aggregated with the right weights. Keyed by the exact reported text. */
async function aggregate(siteId: string, engine: Engine, dimension: "query" | "page", from: string, to: string, state: "final" | "fresh" = "final") {
  const col = dimension === "query" ? "query" : "page"
  const { rows } = await seoDb().query(
    `SELECT ${col} AS k, SUM(clicks)::int AS clicks, SUM(impressions)::int AS impressions,
            SUM(position * impressions) FILTER (WHERE position IS NOT NULL) / NULLIF(SUM(impressions) FILTER (WHERE position IS NOT NULL), 0) AS position,
            COUNT(DISTINCT data_date)::int AS days, MAX(data_date)::text AS last
       FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = $3 AND data_state = $6 AND data_date BETWEEN $4 AND $5
      GROUP BY ${col}`,
    [siteId, engine, dimension, from, to, state]
  )
  const out = new Map<string, Agg>()
  for (const r of rows)
    out.set(r.k, {
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: r.impressions > 0 ? round(r.clicks / r.impressions, 4) : null,
      position: r.position == null ? null : round(Number(r.position)),
      days: r.days,
      last: r.last,
    })
  return out
}

/** Sum of normalised variants (two spellings that normalise the same are one identity; their exact texts are kept). */
function byIdentity(rows: Map<string, Agg>) {
  const m = new Map<string, { texts: string[]; clicks: number; impressions: number; posW: number; posImp: number; days: number; last: string | null }>()
  for (const [text, a] of rows) {
    const k = normalizeQuery(text)
    const cur = m.get(k) ?? { texts: [], clicks: 0, impressions: 0, posW: 0, posImp: 0, days: 0, last: null }
    cur.texts.push(text)
    cur.clicks += a.clicks
    cur.impressions += a.impressions
    if (a.position != null) {
      cur.posW += a.position * a.impressions
      cur.posImp += a.impressions
    }
    cur.days = Math.max(cur.days, a.days)
    cur.last = !cur.last || (a.last && a.last > cur.last) ? a.last : cur.last
    m.set(k, cur)
  }
  return new Map(
    [...m.entries()].map(([k, v]) => [
      k,
      { texts: v.texts.sort(), clicks: v.clicks, impressions: v.impressions, ctr: v.impressions ? round(v.clicks / v.impressions, 4) : null, position: v.posImp ? round(v.posW / v.posImp) : null, days: v.days, last: v.last },
    ])
  )
}

async function questions(siteId: string): Promise<QuestionIn[]> {
  const { rows } = await seoDb()
    .query(
      `SELECT p.key, v.text, p.category, v.branded FROM geo.prompts p
         JOIN LATERAL (SELECT * FROM geo.prompt_versions x WHERE x.prompt_id = p.id AND x.site_id = p.site_id ORDER BY x.version DESC LIMIT 1) v ON TRUE
        WHERE p.site_id = $1 AND p.active ORDER BY p.key`,
      [siteId]
    )
    .catch(() => ({ rows: [] as any[] }))
  return rows.map((q) => ({ key: q.key, text: q.text, category: q.category, branded: q.branded }))
}

async function watchIndex(siteId: string) {
  const { rows: w } = await seoDb().query(`SELECT id, phrase, normalized, language, intent, preferred_url, status FROM geo.keyword_watch WHERE site_id = $1`, [siteId])
  const { rows: a } = await seoDb().query(`SELECT watch_id, normalized FROM geo.keyword_aliases WHERE site_id = $1 AND removed_at IS NULL`, [siteId])
  const byNorm = new Map<string, any>()
  for (const r of w) if (r.status === "active") byNorm.set(r.normalized, r)
  for (const r of a) {
    const parent = w.find((x) => x.id === r.watch_id && x.status === "active")
    if (parent) byNorm.set(r.normalized, parent)
  }
  return { watches: w, aliases: a, byNorm }
}

function classify(q: string, isBrand: (q: string) => boolean, watch?: { language: Language; intent: Intent } | null) {
  const branded = isBrand(q)
  const suggested = intentOf(q, branded)
  const language = languageOf(q)
  return {
    branded,
    language: watch?.language ?? language,
    languageSuggested: language,
    intent: watch?.intent ?? suggested.intent,
    intentSuggested: suggested.intent,
    intentsMatched: suggested.matched,
    corrected: Boolean(watch && (watch.language !== language || watch.intent !== suggested.intent)),
  }
}

/* ── 6F core: performance ─────────────────────────────────────────────────────────────────────── */

export interface PerformanceOptions {
  engine?: Engine
  days?: number
  state?: "final" | "fresh"
  intent?: Intent | ""
  language?: Language | ""
  branded?: "yes" | "no" | ""
  topic?: string
  watchlistOnly?: boolean
}

export async function performanceView(siteId: string, opts: PerformanceOptions = {}) {
  const engine: Engine = opts.engine === "bing" ? "bing" : "google"
  const days = [7, 28, 90].includes(Number(opts.days)) ? Number(opts.days) : 28
  const state = opts.state === "fresh" ? "fresh" : "final"
  const site = await siteRow(siteId)
  const isBrand = brandMatcher(site.aliases)
  const last = await lastFinal(siteId, engine)
  if (!last) return { version: KEYWORDS_VERSION, engine, days, state, window: null, note: `No final ${engine === "google" ? "Google" : "Bing"} search data is imported yet.`, rows: [] }
  let from = addDays(last, -(days - 1))
  let to = last
  if (state === "fresh") {
    const { rows } = await seoDb().query(`SELECT MIN(data_date)::text AS a, MAX(data_date)::text AS b FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND data_state = 'fresh'`, [siteId, engine])
    if (!rows[0]?.a) return { version: KEYWORDS_VERSION, engine, days, state, window: null, note: "No provisional (fresh) days are stored.", rows: [] }
    from = rows[0].a
    to = rows[0].b
  }
  const prevFrom = addDays(from, -days)
  const prevTo = addDays(from, -1)
  const [cur, prev] = [byIdentity(await aggregate(siteId, engine, "query", from, to, state)), byIdentity(await aggregate(siteId, engine, "query", prevFrom, prevTo))]
  const curDays = await daysWithData(siteId, engine, from, to, state)
  const prevDays = state === "final" ? await daysWithData(siteId, engine, prevFrom, prevTo) : 0
  const { rows: tot } = await seoDb().query(
    `SELECT COALESCE(SUM(clicks), 0)::int AS clicks, COALESCE(SUM(impressions), 0)::int AS impressions FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'total' AND data_state = $5 AND data_date BETWEEN $3 AND $4`,
    [siteId, engine, from, to, state]
  )
  /* Landing pages for each query (page-query rows; pages overlap, never summed into totals). */
  const { rows: pq } = await seoDb().query(
    `SELECT query, page, SUM(impressions)::int AS impressions, SUM(clicks)::int AS clicks FROM seo.search_metrics
      WHERE site_id = $1 AND source = $2 AND dimension = 'page_query' AND data_state = $5 AND data_date BETWEEN $3 AND $4 GROUP BY query, page`,
    [siteId, engine, from, to, state]
  )
  const pagesOf = new Map<string, Array<{ url: string; impressions: number; clicks: number }>>()
  for (const r of pq) {
    const k = normalizeQuery(r.query)
    pagesOf.set(k, [...(pagesOf.get(k) ?? []), { url: r.page, impressions: r.impressions, clicks: r.clicks }])
  }
  const { rows: seen } = await seoDb().query(
    `SELECT query, MIN(data_date)::text AS first, MAX(data_date)::text AS last FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'query' AND data_date > CURRENT_DATE - 480 GROUP BY query`,
    [siteId, engine]
  )
  const seenBy = new Map<string, { first: string; last: string }>()
  for (const r of seen) {
    const k = normalizeQuery(r.query)
    const c = seenBy.get(k)
    seenBy.set(k, { first: !c || r.first < c.first ? r.first : c.first, last: !c || r.last > c.last ? r.last : c.last })
  }
  const qs = await questions(siteId)
  const { byQuestion } = assignQueries(
    qs,
    [...cur.keys()].map((k) => ({ source: engine, query: k, clicks: 0, impressions: 0 }))
  )
  const topicOf = new Map<string, { key: string; text: string }>()
  for (const [key, list] of byQuestion) for (const s of list) topicOf.set(s.query, { key, text: qs.find((q) => q.key === key)?.text ?? key })
  const w = await watchIndex(siteId)

  let rows = [...cur.entries()].map(([k, c]) => {
    const p = prevDays ? prev.get(k) ?? null : null
    const watch = w.byNorm.get(k) ?? null
    const cls = classify(c.texts[0], isBrand, watch)
    const pages = (pagesOf.get(k) ?? []).sort((a, b) => b.impressions - a.impressions).slice(0, 3)
    const status =
      !prevDays ? "no comparison" : !p ? "new" : c.impressions + p.impressions < THRESHOLDS.minImpressions ? "low data" : p.impressions && (c.impressions - p.impressions) / p.impressions >= THRESHOLDS.changeRatio ? "rising" : p.impressions && (p.impressions - c.impressions) / p.impressions >= THRESHOLDS.changeRatio ? "falling" : "steady"
    return {
      normalized: k,
      queries: c.texts,
      ...cls,
      topic: topicOf.get(k) ?? null,
      clicks: c.clicks,
      impressions: c.impressions,
      ctr: c.ctr,
      position: c.position,
      previous: prevDays ? (p ? { clicks: p.clicks, impressions: p.impressions, ctr: p.ctr, position: p.position } : { clicks: 0, impressions: 0, ctr: null, position: null }) : null,
      pages,
      firstObserved: seenBy.get(k)?.first ?? null,
      lastObserved: seenBy.get(k)?.last ?? null,
      status,
      watch: watch ? { id: watch.id, phrase: watch.phrase } : null,
    }
  })
  if (opts.intent) rows = rows.filter((r) => (opts.intent === "unknown" ? r.intent === "unknown" : r.intent === opts.intent))
  if (opts.language) rows = rows.filter((r) => r.language === opts.language)
  if (opts.branded === "yes") rows = rows.filter((r) => r.branded)
  if (opts.branded === "no") rows = rows.filter((r) => !r.branded)
  if (opts.topic) {
    const t = normalizeQuery(opts.topic)
    rows = rows.filter((r) => r.topic?.key.toLowerCase() === t || normalizeQuery(r.topic?.text ?? "").includes(t) || r.normalized.includes(t))
  }
  if (opts.watchlistOnly) rows = rows.filter((r) => r.watch)
  rows.sort((a, b) => b.impressions - a.impressions || a.normalized.localeCompare(b.normalized))
  return {
    version: KEYWORDS_VERSION,
    thresholds: THRESHOLDS,
    engine,
    days,
    state,
    window: { from, to, prevFrom: state === "final" ? prevFrom : null, prevTo: state === "final" ? prevTo : null },
    coverage: { daysWithData: curDays, daysExpected: state === "final" ? days : null, previousDaysWithData: state === "final" ? prevDays : null },
    totals: { clicks: tot[0].clicks, impressions: tot[0].impressions, ctr: tot[0].impressions ? round(tot[0].clicks / tot[0].impressions, 4) : null, note: "Site totals from the engine's own total rows. Query rows do not add up to them (privacy suppression and row limits)." },
    queryCount: rows.length,
    rows: rows.slice(0, THRESHOLDS.maxRows),
    notes: [
      engine === "google" ? "Google Search Console: average position is the impression-weighted average over the period, not a live rank." : "Bing Webmaster: positions and CTR as Bing reports them; not comparable with Google.",
      "Impressions measure how often PranaJiva appeared, not how many people searched (no search volume).",
      ...(prevDays === 0 && state === "final" ? ["No search data in the previous period, so nothing is compared."] : []),
      ...(state === "fresh" ? ["Provisional days: the engine may still revise them; not compared."] : []),
    ],
  }
}

/* ── 6F core: watchlist ───────────────────────────────────────────────────────────────────────── */

const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max)
const LANGS: Language[] = ["en", "hi", "hinglish", "mixed", "unknown"]
const INTENTS: Intent[] = ["informational", "commercial", "transactional", "navigational", "b2b", "unknown"]

async function event(siteId: string, object: string, objectId: string | null, action: string, before: unknown, after: unknown, note: string | null, actor: string) {
  await seoDb().query(`INSERT INTO geo.keyword_events (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
    siteId,
    object,
    objectId,
    action,
    before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after),
    note,
    actor,
  ])
}

function watchFields(input: Record<string, unknown>, phrase: string) {
  const language = (LANGS.includes(input.language as Language) ? input.language : languageOf(phrase)) as Language
  const intent = (INTENTS.includes(input.intent as Intent) ? input.intent : intentOf(phrase, false).intent) as Intent
  const priority = Number(input.priority ?? 1)
  if (![0, 1, 2].includes(priority)) throw new SeoError("Priority is P0, P1 or P2.")
  let preferred: string | null = text(input.preferredUrl, 500) || null
  if (preferred && !/^https?:\/\//.test(preferred)) throw new SeoError("The preferred page must be a full address (https://…).")
  return { language, intent, priority, preferred_url: preferred, topic: text(input.topic, 200) || null, product: text(input.product, 200) || null, goal: text(input.goal, 300) || null, notes: text(input.notes, 2000) || null, owner_id: text(input.ownerId, 64) || null }
}

export async function addWatch(siteId: string, input: Record<string, unknown>, by: string) {
  const phrase = text(input.phrase, 200)
  if (!phrase) throw new SeoError("Type the phrase to watch.")
  const normalized = normalizeQuery(phrase)
  const { rows: alias } = await seoDb().query(`SELECT w.phrase FROM geo.keyword_aliases a JOIN geo.keyword_watch w ON w.id = a.watch_id WHERE a.site_id = $1 AND a.normalized = $2 AND a.removed_at IS NULL`, [siteId, normalized])
  if (alias[0]) throw new SeoError(`That phrase is already followed as a variant of “${alias[0].phrase}”.`)
  const f = watchFields(input, phrase)
  const origin = ["observed", "discovery"].includes(String(input.origin)) ? String(input.origin) : "manual"
  const { rows: existing } = await seoDb().query(`SELECT id, status FROM geo.keyword_watch WHERE site_id = $1 AND normalized = $2`, [siteId, normalized])
  if (existing[0]?.status === "active") return { id: existing[0].id as string, existed: true }
  if (existing[0]) {
    await seoDb().query(`UPDATE geo.keyword_watch SET status = 'active', updated_at = NOW() WHERE id = $1`, [existing[0].id])
    await event(siteId, "watch", existing[0].id, "restored", { status: "archived" }, { status: "active" }, null, by)
    return { id: existing[0].id as string, existed: true }
  }
  const { rows } = await seoDb().query(
    `INSERT INTO geo.keyword_watch (site_id, phrase, normalized, language, intent, priority, preferred_url, topic, product, goal, notes, owner_id, origin, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [siteId, phrase, normalized, f.language, f.intent, f.priority, f.preferred_url, f.topic, f.product, f.goal, f.notes, f.owner_id, origin, by]
  )
  await event(siteId, "watch", rows[0].id, "added", null, { phrase, ...f, origin }, null, by)
  return { id: rows[0].id as string, existed: false }
}

export async function updateWatch(siteId: string, id: string, input: Record<string, unknown>, by: string) {
  const { rows } = await seoDb().query(`SELECT * FROM geo.keyword_watch WHERE id = $1 AND site_id = $2`, [id, siteId])
  const cur = rows[0]
  if (!cur) throw new SeoError("That watched phrase was not found.")
  const f = watchFields({ ...cur, preferredUrl: cur.preferred_url, ownerId: cur.owner_id, ...input }, cur.phrase)
  const before = { language: cur.language, intent: cur.intent, priority: cur.priority, preferred_url: cur.preferred_url, topic: cur.topic, product: cur.product, goal: cur.goal, notes: cur.notes, owner_id: cur.owner_id }
  await seoDb().query(
    `UPDATE geo.keyword_watch SET language = $3, intent = $4, priority = $5, preferred_url = $6, topic = $7, product = $8, goal = $9, notes = $10, owner_id = $11, updated_at = NOW() WHERE id = $1 AND site_id = $2`,
    [id, siteId, f.language, f.intent, f.priority, f.preferred_url, f.topic, f.product, f.goal, f.notes, f.owner_id]
  )
  await event(siteId, "watch", id, "edited", before, f, text(input.note, 500) || null, by)
  return { id }
}

/** Archive (never delete): its history and the original query evidence stay. */
export async function archiveWatch(siteId: string, id: string, note: unknown, by: string) {
  const why = text(note, 500)
  if (!why) throw new SeoError("Say why it is no longer followed.")
  const { rowCount } = await seoDb().query(`UPDATE geo.keyword_watch SET status = 'archived', updated_at = NOW() WHERE id = $1 AND site_id = $2 AND status = 'active'`, [id, siteId])
  if (!rowCount) throw new SeoError("That phrase is not being followed.")
  await event(siteId, "watch", id, "archived", { status: "active" }, { status: "archived" }, why, by)
  return { id }
}

/** A person says another wording means the same thing. The reported query texts are not changed. */
export async function addAlias(siteId: string, watchId: string, phrase: unknown, by: string) {
  const p = text(phrase, 200)
  if (!p) throw new SeoError("Type the variant.")
  const normalized = normalizeQuery(p)
  const { rows } = await seoDb().query(`SELECT id, normalized FROM geo.keyword_watch WHERE id = $1 AND site_id = $2 AND status = 'active'`, [watchId, siteId])
  if (!rows[0]) throw new SeoError("That watched phrase was not found.")
  if (rows[0].normalized === normalized) throw new SeoError("That is the phrase itself.")
  const { rows: other } = await seoDb().query(`SELECT 1 FROM geo.keyword_watch WHERE site_id = $1 AND normalized = $2 AND status = 'active'`, [siteId, normalized])
  if (other[0]) throw new SeoError("That variant is followed on its own; archive it first.")
  const { rows: ins } = await seoDb()
    .query(`INSERT INTO geo.keyword_aliases (site_id, watch_id, phrase, normalized, reviewed_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [siteId, watchId, p, normalized, by])
    .catch((e) => {
      if (e?.code === "23505") throw new SeoError("That variant is already linked.")
      throw e
    })
  await event(siteId, "alias", ins[0].id, "linked", null, { watchId, phrase: p }, null, by)
  return { id: ins[0].id as string }
}

export async function removeAlias(siteId: string, aliasId: string, by: string) {
  const { rows } = await seoDb().query(`UPDATE geo.keyword_aliases SET removed_at = NOW(), removed_by = $3 WHERE id = $1 AND site_id = $2 AND removed_at IS NULL RETURNING phrase, watch_id`, [aliasId, siteId, by])
  if (!rows[0]) throw new SeoError("That variant is not linked.")
  await event(siteId, "alias", aliasId, "unlinked", { watchId: rows[0].watch_id, phrase: rows[0].phrase }, null, null, by)
  return { id: aliasId }
}

export async function watchlistView(siteId: string, includeArchived = false) {
  const site = await siteRow(siteId)
  const w = await watchIndex(siteId)
  const engines: Engine[] = ["google", "bing"]
  const windows: Record<Engine, Record<number, { from: string; to: string; cur: Map<string, any>; prev: Map<string, any>; prevDays: number } | null>> = { google: {}, bing: {} }
  for (const e of engines) {
    const last = await lastFinal(siteId, e)
    for (const d of [7, 28, 90]) {
      if (!last) {
        windows[e][d] = null
        continue
      }
      const from = addDays(last, -(d - 1))
      const prevFrom = addDays(from, -d)
      windows[e][d] = {
        from,
        to: last,
        cur: byIdentity(await aggregate(siteId, e, "query", from, last)),
        prev: byIdentity(await aggregate(siteId, e, "query", prevFrom, addDays(from, -1))),
        prevDays: await daysWithData(siteId, e, prevFrom, addDays(from, -1)),
      }
    }
  }
  const { rows: seen } = await seoDb().query(
    `SELECT source, query, MIN(data_date)::text AS first, MAX(data_date)::text AS last FROM seo.search_metrics WHERE site_id = $1 AND dimension = 'query' AND data_date > CURRENT_DATE - 480 GROUP BY source, query`,
    [siteId]
  )
  const items = w.watches
    .filter((x) => includeArchived || x.status === "active")
    .map((x) => {
      const ids = [x.normalized, ...w.aliases.filter((a) => a.watch_id === x.id).map((a) => a.normalized)]
      const sum = (m: Map<string, any>) => {
        const hits = ids.map((k) => m.get(k)).filter(Boolean)
        if (!hits.length) return null
        const clicks = hits.reduce((n, h) => n + h.clicks, 0)
        const impressions = hits.reduce((n, h) => n + h.impressions, 0)
        const posImp = hits.filter((h) => h.position != null).reduce((n, h) => n + h.impressions, 0)
        const posW = hits.filter((h) => h.position != null).reduce((n, h) => n + h.position * h.impressions, 0)
        return { clicks, impressions, ctr: impressions ? round(clicks / impressions, 4) : null, position: posImp ? round(posW / posImp) : null }
      }
      const perf = Object.fromEntries(
        engines.map((e) => [
          e,
          Object.fromEntries(
            [7, 28, 90].map((d) => {
              const win = windows[e][d]
              if (!win) return [d, { state: "no data" }]
              const c = sum(win.cur)
              const p = win.prevDays ? sum(win.prev) : null
              return [d, { from: win.from, to: win.to, current: c, previous: win.prevDays ? p ?? { clicks: 0, impressions: 0, ctr: null, position: null } : null, state: c ? "observed" : "not observed in this period" }]
            })
          ),
        ])
      )
      const obs = seen.filter((r) => ids.includes(normalizeQuery(r.query)))
      const first = obs.reduce<string | null>((m, r) => (!m || r.first < m ? r.first : m), null)
      const lastSeen = obs.reduce<string | null>((m, r) => (!m || r.last > m ? r.last : m), null)
      return {
        id: x.id,
        phrase: x.phrase,
        normalized: x.normalized,
        status: x.status,
        language: x.language,
        intent: x.intent,
        branded: brandMatcher(site.aliases)(x.phrase),
        preferredUrl: x.preferred_url,
        aliases: w.aliases.filter((a) => a.watch_id === x.id),
        firstObserved: first,
        lastObserved: lastSeen,
        availability: first ? "observed" : "unobserved — not seen in Google or Bing reports yet (not zero volume)",
        performance: perf,
      }
    })
  const { rows: full } = await seoDb().query(
    `SELECT id, phrase, priority, topic, product, goal, notes, owner_id, origin, created_by, created_at, updated_at FROM geo.keyword_watch WHERE site_id = $1`,
    [siteId]
  )
  const { rows: aliasRows } = await seoDb().query(`SELECT id, watch_id, phrase FROM geo.keyword_aliases WHERE site_id = $1 AND removed_at IS NULL`, [siteId])
  return {
    version: KEYWORDS_VERSION,
    items: items.map((i) => ({ ...i, ...(full.find((f) => f.id === i.id) ?? {}), aliases: aliasRows.filter((a) => a.watch_id === i.id).map((a) => ({ id: a.id, phrase: a.phrase })) })),
  }
}

export async function keywordHistory(siteId: string, object: string, id: string) {
  const { rows } = await seoDb().query(`SELECT action, before, after, note, actor, at FROM geo.keyword_events WHERE site_id = $1 AND object = $2 AND object_id = $3 ORDER BY at`, [siteId, object, id])
  return rows
}

/* ── 6F core: discovery (on demand, free, review-only) ───────────────────────────────────────── */

export type SourceCategory = "observed_search" | "observed_ai" | "internal_suggested" | "owner_supplied"

export interface Candidate {
  key: string
  phrase: string
  normalized: string
  source: SourceCategory
  engine?: Engine | null
  kind: string
  provenance: string
  date: string | null
  observed: { clicks: number; impressions: number; ctr: number | null; position: number | null; previousImpressions?: number | null } | null
  why: string
  language: Language
  intent: Intent
  branded: boolean
  targetPage: { url: string; confidence: "high" | "low"; matched: string[] } | null
  confidence: "high" | "medium" | "low"
  review: { decision: string; note: string | null; at: string; interventionId: string | null } | null
}

const MODIFIERS: Record<"en" | "hinglish", string[]> = {
  en: ["benefits", "how to use", "uses", "for hair", "for skin", "price", "buy online"],
  hinglish: ["ke fayde", "kaise use kare", "ka tel"],
}
const QUESTION = /^(how|what|why|when|which|can|does|is|are|should|kaise|kya|kyu|kyon)\b|\?$/

export interface DiscoverOptions {
  seed?: string
  topic?: string
  language?: Language | ""
  intent?: Intent | ""
  days?: number
  /** Shown per source category, so planned and suggested ideas are never crowded out by observed queries. */
  max?: number
  /** Internal (weekly report): return every candidate, untrimmed. Not reachable from the route. */
  all?: boolean
  now?: Date
}

export async function discover(siteId: string, opts: DiscoverOptions = {}) {
  const site = await siteRow(siteId)
  const isBrand = brandMatcher(site.aliases)
  const days = [7, 28, 90].includes(Number(opts.days)) ? Number(opts.days) : 28
  const max = Math.min(Math.max(Number(opts.max) || 60, 5), 200)
  const { pages } = await loadPages(siteId)
  const eligible = pages.filter((p) => !["utility", "tool"].includes(pageType(p.url).type) && (p.status ?? 0) === 200)
  const target = (phrase: string, intent: Intent) => {
    const cat = intent === "b2b" ? "corporate" : intent === "transactional" || intent === "commercial" ? "product" : "ingredient"
    const m = matchPages(phrase, eligible, cat, { content: true })
    const best = m.strong[0] ?? m.partial[0]
    return best ? { url: best.url, confidence: (m.strong[0] ? "high" : "low") as "high" | "low", matched: best.matched } : null
  }
  const out: Candidate[] = []
  const push = (c: Omit<Candidate, "normalized" | "language" | "intent" | "branded" | "targetPage" | "review"> & { intent?: Intent }) => {
    const normalized = normalizeQuery(c.phrase)
    if (!normalized) return
    if (out.some((x) => x.key === c.key)) return
    const branded = isBrand(c.phrase)
    const intent = c.intent ?? intentOf(c.phrase, branded).intent
    out.push({ ...c, normalized, language: languageOf(c.phrase), intent, branded, targetPage: target(c.phrase, intent), review: null })
  }
  const notes: string[] = []

  /* Observed search-engine queries — each engine on its own. */
  for (const engine of ["google", "bing"] as Engine[]) {
    const last = await lastFinal(siteId, engine)
    if (!last) {
      notes.push(`${engine === "google" ? "Google" : "Bing"}: no final data imported, so nothing observed.`)
      continue
    }
    const from = addDays(last, -(days - 1))
    const prevFrom = addDays(from, -days)
    const cur = byIdentity(await aggregate(siteId, engine, "query", from, last))
    const prevDays = await daysWithData(siteId, engine, prevFrom, addDays(from, -1))
    const prev = byIdentity(await aggregate(siteId, engine, "query", prevFrom, addDays(from, -1)))
    const label = engine === "google" ? "Google Search Console" : "Bing Webmaster"
    const prov = `${label}, final days ${from} to ${last}`
    const obs = (c: any, p: any) => ({ clicks: c.clicks, impressions: c.impressions, ctr: c.ctr, position: c.position, previousImpressions: prevDays ? p?.impressions ?? 0 : null })
    if (!prevDays) notes.push(`${label}: no data in the previous ${days} days, so "new", "rising" and "falling" are not worked out.`)
    /* CTR by position band, only where a band has enough queries to be a comparison. */
    const band = (p: number | null) => (p == null ? null : p <= 3 ? "1-3" : p <= 10 ? "4-10" : p <= 20 ? "11-20" : "21+")
    const bandCtr = new Map<string, { clicks: number; impressions: number; n: number }>()
    for (const c of cur.values()) {
      const b = band(c.position)
      if (!b) continue
      const t = bandCtr.get(b) ?? { clicks: 0, impressions: 0, n: 0 }
      t.clicks += c.clicks
      t.impressions += c.impressions
      t.n += 1
      bandCtr.set(b, t)
    }
    for (const [k, c] of cur) {
      const p = prev.get(k)
      const phrase = c.texts[0]
      if (prevDays && !p) push({ key: `observed_search:${engine}:new:${k}`, phrase, source: "observed_search", engine, kind: "new", provenance: prov, date: c.last, observed: obs(c, p), why: `Appeared in ${label} this period; not in the previous ${days} days.`, confidence: c.impressions >= THRESHOLDS.minImpressions ? "high" : "low" })
      if (prevDays && p && c.impressions + p.impressions >= THRESHOLDS.minImpressions) {
        const ch = p.impressions ? (c.impressions - p.impressions) / p.impressions : null
        if (ch != null && ch >= THRESHOLDS.changeRatio) push({ key: `observed_search:${engine}:rising:${k}`, phrase, source: "observed_search", engine, kind: "rising", provenance: prov, date: c.last, observed: obs(c, p), why: `Impressions ${p.impressions} → ${c.impressions} between equal ${days}-day windows.`, confidence: "medium" })
        if (ch != null && ch <= -THRESHOLDS.changeRatio) push({ key: `observed_search:${engine}:falling:${k}`, phrase, source: "observed_search", engine, kind: "falling", provenance: prov, date: c.last, observed: obs(c, p), why: `Impressions ${p.impressions} → ${c.impressions} between equal ${days}-day windows.`, confidence: "medium" })
      }
      const b = band(c.position)
      const bc = b ? bandCtr.get(b) : null
      if (b && bc && bc.n >= THRESHOLDS.lowCtrBandMinQueries && c.impressions >= THRESHOLDS.lowCtrMinImpressions && c.ctr != null && bc.impressions && c.ctr < bc.clicks / bc.impressions / 2)
        push({ key: `observed_search:${engine}:low_ctr:${k}`, phrase, source: "observed_search", engine, kind: "low CTR", provenance: prov, date: c.last, observed: obs(c, p), why: `CTR ${(c.ctr * 100).toFixed(1)}% vs ${((bc.clicks / bc.impressions) * 100).toFixed(1)}% for other queries at position ${b} (${bc.n} queries).`, confidence: "medium" })
      if (c.position != null && c.position > 10 && c.position <= 20 && c.impressions >= THRESHOLDS.minImpressions)
        push({ key: `observed_search:${engine}:page_two:${k}`, phrase, source: "observed_search", engine, kind: "position 11–20", provenance: prov, date: c.last, observed: obs(c, p), why: `Average position ${c.position}: on page two on average. Not a guaranteed first-page opportunity.`, confidence: "medium" })
      if (phrase.split(/\s+/).length >= 4 || QUESTION.test(normalizeQuery(phrase)))
        push({ key: `observed_search:${engine}:long_tail:${k}`, phrase, source: "observed_search", engine, kind: QUESTION.test(normalizeQuery(phrase)) ? "question" : "long-tail", provenance: prov, date: c.last, observed: obs(c, p), why: "A specific phrase people used when PranaJiva appeared.", confidence: "low" })
    }
  }

  /* Provider-reported AI search queries — what the AI tool searched while answering a benchmark question; not user demand. */
  const { rows: ai } = await seoDb()
    .query(
      `SELECT s.query, s.provider, s.model, MAX(s.observed_at) AS at, p.key, v.version, COUNT(*)::int AS n
         FROM geo.search_queries s JOIN geo.requests r ON r.id = s.request_id AND r.site_id = s.site_id
         JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
        WHERE s.site_id = $1 AND s.provenance = 'observed' GROUP BY s.query, s.provider, s.model, p.key, v.version ORDER BY MAX(s.observed_at) DESC LIMIT 300`,
      [siteId]
    )
    .catch(() => ({ rows: [] as any[] }))
  if (!ai.length) notes.push("No provider-reported AI search queries are stored (some runs did not capture them).")
  for (const r of ai)
    push({
      key: `observed_ai:${r.provider}:${r.key}:${normalizeQuery(r.query)}`,
      phrase: r.query,
      source: "observed_ai",
      engine: null,
      kind: `AI search (${r.provider})`,
      provenance: `${r.provider}${r.model ? ` ${r.model}` : ""} searched this while answering ${r.key} (version ${r.version}), seen ${r.n}×`,
      date: new Date(r.at).toISOString().slice(0, 10),
      observed: null,
      why: "Reported by the AI tool itself during the weekly benchmark. It is not a measure of what people search.",
      confidence: "medium",
    })

  /* Internal suggestions: GEO questions, product and article titles, and explicit variants of a seed. */
  for (const q of await questions(siteId)) push({ key: `internal_suggested:question:${q.key}`, phrase: q.text, source: "internal_suggested", engine: null, kind: "GEO question", provenance: `GEO question ${q.key}`, date: null, observed: null, why: "A question the brand already tracks in GEO.", confidence: "low" })
  for (const p of eligible.filter((x) => ["product", "ritual", "ingredient"].includes(pageType(x.url).type) && x.title)) {
    const t = String(p.title).split(/[|–—]/)[0].trim()
    push({ key: `internal_suggested:title:${normalizeQuery(t)}`, phrase: t, source: "internal_suggested", engine: null, kind: `${pageType(p.url).type} title`, provenance: `Crawled page ${p.url}`, date: null, observed: null, why: "The site's own name for something it offers or explains.", confidence: "low" })
  }
  const seed = text(opts.seed, 120)
  if (seed) {
    push({ key: `owner_supplied:seed:${normalizeQuery(seed)}`, phrase: seed, source: "owner_supplied", engine: null, kind: "seed", provenance: "Typed in Discover", date: null, observed: null, why: "Supplied by a person.", confidence: "low" })
    for (const m of MODIFIERS.en) push({ key: `internal_suggested:variant:${normalizeQuery(`${seed} ${m}`)}`, phrase: `${seed} ${m}`, source: "internal_suggested", engine: null, kind: "suggested variant (English)", provenance: `Rule: seed + “${m}”`, date: null, observed: null, why: "A suggested wording — not observed in any report.", confidence: "low" })
    for (const m of MODIFIERS.hinglish) push({ key: `internal_suggested:variant:${normalizeQuery(`${seed} ${m}`)}`, phrase: `${seed} ${m}`, source: "internal_suggested", engine: null, kind: "suggested variant (Hinglish)", provenance: `Rule: seed + “${m}”`, date: null, observed: null, why: "A suggested wording — not observed in any report.", confidence: "low" })
  }

  /* Owner-supplied research rows (Trends / Keyword Planner) — their own units, period and region. */
  const { rows: demand } = await seoDb().query(`SELECT *, period_from::text AS pf, period_to::text AS pt FROM geo.keyword_demand WHERE site_id = $1 ORDER BY period_to DESC LIMIT 300`, [siteId])
  for (const d of demand)
    push({
      key: `owner_supplied:${d.source}:${d.batch_id}:${d.normalized}`,
      phrase: d.phrase,
      source: "owner_supplied",
      engine: null,
      kind: d.metric === "trends_index" ? "Trends index (relative, 0–100)" : "volume range",
      provenance: `${d.source.replace("_", " ")} — ${d.source_note}; ${d.pf} to ${d.pt}, ${d.region}`,
      date: d.pt,
      observed: null,
      why: d.metric === "trends_index" ? `Relative interest ${Number(d.value_low)}–${Number(d.value_high)} for that comparison, period and region (not monthly volume).` : `Reported range ${Number(d.value_low)}–${Number(d.value_high)} (${d.source}).`,
      confidence: "medium",
    })
  /* Planned seasonality from PranaJiva's own calendar — content planning, never a measured trend. */
  const upcoming = upcomingMonths(opts.now ?? new Date())
  if (upcoming.note) notes.push(upcoming.note)
  for (const m of upcoming.months)
    for (const sp of seasonalPhrases(m))
      push({
        key: `owner_supplied:calendar:${normalizeQuery(sp.phrase)}`,
        phrase: sp.phrase,
        source: "owner_supplied",
        engine: null,
        kind: `seasonal plan (${m.from.slice(0, 7)})`,
        provenance: `${CALENDAR.title}, ${m.from} to ${m.to} (${m.hinduMonths.map((h) => h.hi).join(" / ")}; ${m.rituLabel}) — ${sp.basis}`,
        date: m.from,
        observed: null,
        why: "Planned seasonality from PranaJiva's own calendar, to prepare content before the month. Not a measured rising trend; monthly avoidances are traditional beliefs, not universal rules.",
        confidence: "medium",
      })
  notes.push(`Seasonal ideas come from ${CALENDAR.url} (planned, not measured) and any dated research rows imported above.`)

  /* Filters, existing decisions, order. */
  let list = out
  if (seed) {
    const s = normalizeQuery(seed)
    list = list.filter((c) => c.normalized.includes(s) || s.split(" ").every((w) => c.normalized.includes(w)))
  }
  if (opts.topic) {
    const t = normalizeQuery(opts.topic)
    list = list.filter((c) => c.normalized.includes(t) || normalizeQuery(c.provenance).includes(t))
  }
  if (opts.language) list = list.filter((c) => c.language === opts.language)
  if (opts.intent) list = list.filter((c) => c.intent === opts.intent)
  const { rows: reviews } = await seoDb().query(`SELECT candidate_key, decision, note, decided_at, intervention_id FROM geo.keyword_reviews WHERE site_id = $1`, [siteId])
  const rev = new Map<string, any>(reviews.map((r) => [r.candidate_key, r]))
  const watched = (await watchIndex(siteId)).byNorm
  const order: Record<SourceCategory, number> = { observed_search: 0, observed_ai: 1, owner_supplied: 2, internal_suggested: 3 }
  list = list
    .map((c) => {
      const r = rev.get(c.key)
      return { ...c, review: r ? { decision: r.decision, note: r.note, at: new Date(r.decided_at).toISOString(), interventionId: r.intervention_id } : watched.has(c.normalized) ? { decision: "watched", note: null, at: "", interventionId: null } : null }
    })
    .sort((a, b) => order[a.source] - order[b.source] || (b.observed?.impressions ?? 0) - (a.observed?.impressions ?? 0) || a.normalized.localeCompare(b.normalized))
  return {
    version: KEYWORDS_VERSION,
    thresholds: THRESHOLDS,
    days,
    total: list.length,
    candidates: opts.all ? list : list.filter((c, i, l) => l.slice(0, i).filter((x) => x.source === c.source).length < max),
    notes: [
      ...notes,
      "Proposed only: nothing is published, edited, tasked or changed on the site.",
      "No search volume, difficulty or ranking is estimated. Impressions are PranaJiva's own visibility.",
    ],
  }
}

/** A person's decision on a candidate. Watch adds it to the watchlist; propose opens (or links) an improvement. Idempotent. */
export async function reviewCandidate(siteId: string, input: Record<string, unknown>, by: string) {
  const key = text(input.key, 400)
  const phrase = text(input.phrase, 200)
  const source = text(input.source, 16)
  const decision = String(input.decision ?? "")
  if (!key || !phrase) throw new SeoError("Choose a candidate.")
  if (!["watched", "rejected", "deferred", "proposed"].includes(decision)) throw new SeoError("Choose watch, reject, defer or propose.")
  const note = text(input.note, 1000) || null
  if ((decision === "rejected" || decision === "deferred") && !note) throw new SeoError("Say why, so the decision can be read later.")
  const { rows: cur } = await seoDb().query(`SELECT * FROM geo.keyword_reviews WHERE site_id = $1 AND candidate_key = $2`, [siteId, key])
  if (cur[0]?.decision === decision && decision !== "proposed") return { id: cur[0].id, unchanged: true }
  let watchId: string | null = null
  let interventionId: string | null = null
  if (decision === "watched") watchId = (await addWatch(siteId, { phrase, origin: source.startsWith("observed") ? "observed" : "discovery", ...(input.watch as object) }, by)).id
  if (decision === "proposed") {
    const url = text(input.targetUrl, 500)
    if (!/^https?:\/\//.test(url)) throw new SeoError("Choose the page the improvement is for.")
    const actionType = input.actionType === "internal_links" ? "internal_links" : "content"
    if (cur[0]?.decision === "proposed" && cur[0].intervention_id) return { id: cur[0].id, unchanged: true, interventionId: cur[0].intervention_id }
    try {
      interventionId = (await createIntervention(siteId, { title: text(input.title, 200) || `Search: ${phrase}`, actionType, targets: [url], expectedOutcome: `More useful search visibility for “${phrase}” (observed in search reports; not guaranteed)`, plan: note }, by)).id
    } catch (e) {
      /* An equivalent improvement is already open for this page and kind of change: link it instead of duplicating. */
      const n = /^IV-(\d+) /.exec(String((e as Error)?.message ?? ""))
      if (!n) throw e instanceof GeoError ? new SeoError(e.message) : e
      const { rows } = await seoDb().query(`SELECT id FROM geo.interventions WHERE site_id = $1 AND number = $2 AND status <> 'closed'`, [siteId, Number(n[1])])
      if (!rows[0]) throw new SeoError((e as Error).message)
      interventionId = rows[0].id
    }
  }
  const after = { decision, note, watchId, interventionId }
  const { rows } = await seoDb().query(
    `INSERT INTO geo.keyword_reviews (site_id, candidate_key, phrase, source, decision, watch_id, intervention_id, note, decided_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (site_id, candidate_key) DO UPDATE SET decision = EXCLUDED.decision, watch_id = COALESCE(EXCLUDED.watch_id, geo.keyword_reviews.watch_id),
       intervention_id = COALESCE(EXCLUDED.intervention_id, geo.keyword_reviews.intervention_id), note = EXCLUDED.note, decided_by = EXCLUDED.decided_by, decided_at = NOW()
     RETURNING id`,
    [siteId, key, phrase, source || "unknown", decision, watchId, interventionId, note, by]
  )
  await event(siteId, "review", rows[0].id, "decided", cur[0] ? { decision: cur[0].decision, note: cur[0].note } : null, after, null, by)
  return { id: rows[0].id as string, unchanged: false, watchId, interventionId }
}

/** Owner-supplied research export (bounded). Columns: phrase, value_low, value_high (value_high may repeat value_low). */
export async function importDemand(siteId: string, input: Record<string, unknown>, by: string) {
  const source = String(input.source ?? "")
  if (!["google_trends", "keyword_planner", "other"].includes(source)) throw new SeoError("Choose where the file comes from.")
  const metric = source === "google_trends" ? "trends_index" : "volume_range"
  const note = text(input.note, 300)
  if (!note) throw new SeoError("Describe the export (tool, comparison terms, settings).")
  const from = text(input.periodFrom, 10)
  const to = text(input.periodTo, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) throw new SeoError("Give the period the export covers (from and to dates).")
  const region = text(input.region, 40)
  if (!region) throw new SeoError("Give the region (for example India).")
  const lines = String(input.csv ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (!lines.length) throw new SeoError("The file is empty.")
  if (/^phrase\s*,/i.test(lines[0])) lines.shift()
  if (lines.length > 500) throw new SeoError("At most 500 rows per file.")
  const batch = randomUUID()
  const rows = lines.map((l, i) => {
    const m = l.match(/^"?(.*?)"?\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+))?\s*$/)
    if (!m) throw new SeoError(`Row ${i + 1} is not “phrase,value_low[,value_high]”.`)
    const lo = Number(m[2])
    const hi = m[3] ? Number(m[3]) : lo
    if (metric === "trends_index" && (lo > 100 || hi > 100)) throw new SeoError(`Row ${i + 1}: a Trends index is 0–100 (relative interest), not a volume.`)
    if (hi < lo) throw new SeoError(`Row ${i + 1}: the high value is below the low value.`)
    return { phrase: m[1].slice(0, 200), lo, hi }
  })
  for (const r of rows)
    await seoDb().query(
      `INSERT INTO geo.keyword_demand (site_id, batch_id, source, source_note, period_from, period_to, region, language, phrase, normalized, metric, value_low, value_high, imported_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [siteId, batch, source, note, from, to, region, languageOf(r.phrase), r.phrase, normalizeQuery(r.phrase), metric, r.lo, r.hi, by]
    )
  await event(siteId, "demand", batch, "imported", null, { source, metric, rows: rows.length, from, to, region, note }, null, by)
  return { batch, rows: rows.length, metric }
}

/* ── 6F enhancements: content map, clusters, linking, decay, overlap, competitor gaps ─────────── */

/** Observed queries (last 28 final days, each engine) and watched phrases, each with suggested and actual pages. */
export async function contentMap(siteId: string) {
  const site = await siteRow(siteId)
  const isBrand = brandMatcher(site.aliases)
  const { pages } = await loadPages(siteId)
  const eligible = pages.filter((p) => !["utility", "tool"].includes(pageType(p.url).type) && (p.status ?? 0) === 200 && !/noindex/i.test(p.robots ?? ""))
  const qs = await questions(siteId)
  const w = await watchIndex(siteId)
  const items = new Map<string, { phrase: string; engines: Record<string, { impressions: number; clicks: number }>; landing: Map<string, number> }>()
  for (const engine of ["google", "bing"] as Engine[]) {
    const last = await lastFinal(siteId, engine)
    if (!last) continue
    const from = addDays(last, -27)
    for (const [k, c] of byIdentity(await aggregate(siteId, engine, "query", from, last))) {
      const it = items.get(k) ?? { phrase: c.texts[0], engines: {}, landing: new Map() }
      it.engines[engine] = { impressions: c.impressions, clicks: c.clicks }
      items.set(k, it)
    }
    const { rows } = await seoDb().query(
      `SELECT query, page, SUM(impressions)::int AS n FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'page_query' AND data_state = 'final' AND data_date BETWEEN $3 AND $4 GROUP BY query, page`,
      [siteId, engine, from, last]
    )
    for (const r of rows) {
      const it = items.get(normalizeQuery(r.query))
      if (it) it.landing.set(r.page, (it.landing.get(r.page) ?? 0) + r.n)
    }
  }
  for (const x of w.watches.filter((x) => x.status === "active")) if (!items.has(x.normalized)) items.set(x.normalized, { phrase: x.phrase, engines: {}, landing: new Map() })
  const { byQuestion } = assignQueries(qs, [...items.keys()].map((k) => ({ source: "google", query: k, clicks: 0, impressions: 0 })))
  const qOf = new Map<string, string>()
  for (const [key, list] of byQuestion) for (const s of list) qOf.set(s.query, key)
  const rows = [...items.entries()]
    .map(([k, it]) => {
      const watch = w.byNorm.get(k) ?? null
      const branded = isBrand(it.phrase)
      const intent = (watch?.intent as Intent) ?? intentOf(it.phrase, branded).intent
      const cat = intent === "b2b" ? "corporate" : intent === "transactional" || intent === "commercial" ? "product" : "ingredient"
      const m = matchPages(it.phrase, eligible, cat, { content: true })
      const suggested = [...m.strong.map((p) => ({ url: p.url, confidence: "high" as const, matched: p.matched, type: p.pageType })), ...m.partial.slice(0, 2).map((p) => ({ url: p.url, confidence: "low" as const, matched: p.matched, type: p.pageType }))].slice(0, 3)
      const landing = [...it.landing.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([url, impressions]) => ({ url, impressions }))
      const preferred = watch?.preferred_url ?? null
      return {
        normalized: k,
        phrase: it.phrase,
        branded,
        intent,
        language: (watch?.language as Language) ?? languageOf(it.phrase),
        engines: it.engines,
        watched: Boolean(watch),
        preferredUrl: preferred,
        suggested,
        landing,
        question: qOf.get(k) ? { key: qOf.get(k)!, text: qs.find((q) => q.key === qOf.get(k))?.text ?? "" } : null,
        status: preferred ? "preferred page set" : m.strong.length ? "matched" : m.partial.length ? "possible match — review" : "no confident match — review (not a mandatory new page)",
        mismatch: Boolean(preferred && landing.length && !landing.some((l) => l.url.replace(/\/+$/, "") === preferred.replace(/\/+$/, ""))),
      }
    })
    .filter((r) => !r.branded || r.watched)
    .sort((a, b) => (b.engines.google?.impressions ?? 0) + (b.engines.bing?.impressions ?? 0) - ((a.engines.google?.impressions ?? 0) + (a.engines.bing?.impressions ?? 0)))
    .slice(0, 300)
  return { version: KEYWORDS_VERSION, rows, notes: ["Suggested pages come from the page's address, title, headings and text; landing pages are where the engine actually sent people. A query with no confident match is a review item, not a page to create.", "Branded queries are left out unless watched."] }
}

/** Suggested groups (on demand) beside confirmed ones. Suggestions: the GEO question a query matches, else a shared rare word. */
export async function clustersView(siteId: string) {
  const qs = await questions(siteId)
  const terms = new Map<string, { phrase: string; impressions: Record<string, number> }>()
  for (const engine of ["google", "bing"] as Engine[]) {
    const last = await lastFinal(siteId, engine)
    if (!last) continue
    for (const [k, c] of byIdentity(await aggregate(siteId, engine, "query", addDays(last, -89), last))) {
      const t = terms.get(k) ?? { phrase: c.texts[0], impressions: {} }
      t.impressions[engine] = c.impressions
      terms.set(k, t)
    }
  }
  const { byQuestion, unmatched } = assignQueries(qs, [...terms.keys()].map((k) => ({ source: "google", query: k, clicks: 0, impressions: 0 })))
  const suggestions: Array<{ name: string; basis: string; topicKey: string | null; members: string[] }> = []
  for (const [key, list] of byQuestion) if (list.length >= 2) suggestions.push({ name: qs.find((q) => q.key === key)?.text ?? key, basis: `GEO question ${key}`, topicKey: key, members: list.map((s) => s.query) })
  const words = new Map<string, string[]>()
  for (const s of unmatched)
    for (const wd of new Set(normalizeQuery(s.query).split(/[^\p{L}\p{N}]+/u).filter((x) => x.length > 3))) words.set(wd, [...(words.get(wd) ?? []), s.query])
  for (const [wd, members] of [...words.entries()].filter(([, m]) => m.length >= 2 && m.length <= 25).sort((a, b) => b[1].length - a[1].length).slice(0, 15))
    suggestions.push({ name: wd, basis: `queries sharing “${wd}”`, topicKey: null, members })
  const { rows: confirmed } = await seoDb().query(`SELECT id, name, topic_key, hub_url, members, status, created_by, created_at, updated_at FROM geo.keyword_clusters WHERE site_id = $1 ORDER BY name`, [siteId])
  const withSums = (members: string[]) => ({
    impressions: Object.fromEntries((["google", "bing"] as Engine[]).map((e) => [e, members.reduce((n, m) => n + (terms.get(normalizeQuery(m))?.impressions[e] ?? 0), 0)])),
  })
  return {
    version: KEYWORDS_VERSION,
    confirmed: confirmed.map((c) => ({ id: c.id, name: c.name, topicKey: c.topic_key, hubUrl: c.hub_url, members: c.members, status: c.status, ...withSums(c.members) })),
    suggestions: suggestions.filter((s) => !confirmed.some((c) => c.status === "confirmed" && c.name === s.name)).map((s) => ({ ...s, ...withSums(s.members) })),
    notes: ["Groups are for a person to confirm. No topical-authority score is calculated, and more articles do not guarantee better ranking. Impressions are last 90 final days, per engine, never combined."],
  }
}

export async function saveCluster(siteId: string, input: Record<string, unknown>, by: string) {
  const name = text(input.name, 120)
  if (!name) throw new SeoError("Name the group.")
  const members = [...new Set((Array.isArray(input.members) ? input.members : []).map((m) => normalizeQuery(String(m))).filter(Boolean))].slice(0, 200)
  if (!members.length) throw new SeoError("A group needs at least one query.")
  const hub = text(input.hubUrl, 500) || null
  const { rows: cur } = await seoDb().query(`SELECT * FROM geo.keyword_clusters WHERE site_id = $1 AND name = $2`, [siteId, name])
  if (cur[0]) {
    await seoDb().query(`UPDATE geo.keyword_clusters SET members = $3, hub_url = $4, topic_key = $5, status = 'confirmed', updated_at = NOW() WHERE id = $1 AND site_id = $2`, [cur[0].id, siteId, members, hub, text(input.topicKey, 40) || null])
    await event(siteId, "cluster", cur[0].id, "edited", { members: cur[0].members, hubUrl: cur[0].hub_url, status: cur[0].status }, { members, hubUrl: hub }, null, by)
    return { id: cur[0].id as string }
  }
  const { rows } = await seoDb().query(`INSERT INTO geo.keyword_clusters (site_id, name, topic_key, hub_url, members, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [siteId, name, text(input.topicKey, 40) || null, hub, members, by])
  await event(siteId, "cluster", rows[0].id, "confirmed", null, { name, members, hubUrl: hub }, null, by)
  return { id: rows[0].id as string }
}

export async function retireCluster(siteId: string, id: string, note: unknown, by: string) {
  const why = text(note, 500)
  if (!why) throw new SeoError("Say why the group is retired.")
  const { rowCount } = await seoDb().query(`UPDATE geo.keyword_clusters SET status = 'retired', updated_at = NOW() WHERE id = $1 AND site_id = $2 AND status = 'confirmed'`, [id, siteId])
  if (!rowCount) throw new SeoError("That group is not active.")
  await event(siteId, "cluster", id, "retired", { status: "confirmed" }, { status: "retired" }, why, by)
  return { id }
}

const pathKey = (u: string) => {
  try {
    const x = new URL(u)
    return `${x.host.replace(/^www\./, "")}${x.pathname.replace(/\/+$/, "") || "/"}`
  } catch {
    return u
  }
}

/** Pages with search visibility that related pages do not link to, from the stored crawl links. Suggestions only. */
export async function internalLinks(siteId: string) {
  const { rows: meta } = await seoDb().query(`SELECT COUNT(*)::int AS n, MAX(seen_at) AS at FROM seo.page_links WHERE site_id = $1`, [siteId])
  if (!meta[0].n) return { available: false, note: "No link evidence yet: the next daily SEO crawl stores each page's internal links. Broken, orphan and weakly linked pages stay in SEO Problems.", suggestions: [] }
  const { pages } = await loadPages(siteId)
  const eligible = pages.filter((p) => !["utility", "tool", "home"].includes(pageType(p.url).type) && (p.status ?? 0) === 200 && !/noindex/i.test(p.robots ?? ""))
  const { rows: links } = await seoDb().query(`SELECT from_url, to_url, anchor FROM seo.page_links WHERE site_id = $1`, [siteId])
  const inbound = new Map<string, Set<string>>()
  for (const l of links) {
    const t = pathKey(l.to_url)
    if (!inbound.has(t)) inbound.set(t, new Set())
    inbound.get(t)!.add(pathKey(l.from_url))
  }
  const last = await lastFinal(siteId, "google")
  const topQuery = new Map<string, { query: string; impressions: number }>()
  const pageImpr = new Map<string, number>()
  if (last) {
    const { rows } = await seoDb().query(
      `SELECT page, query, SUM(impressions)::int AS n FROM seo.search_metrics WHERE site_id = $1 AND source = 'google' AND dimension = 'page_query' AND data_state = 'final' AND data_date BETWEEN $2 AND $3 GROUP BY page, query`,
      [siteId, addDays(last, -27), last]
    )
    for (const r of rows) {
      const k = pathKey(r.page)
      pageImpr.set(k, (pageImpr.get(k) ?? 0) + r.n)
      if (!topQuery.has(k) || topQuery.get(k)!.impressions < r.n) topQuery.set(k, { query: r.query, impressions: r.n })
    }
  }
  const suggestions = []
  for (const target of eligible) {
    const tk = pathKey(target.url)
    const from = inbound.get(tk) ?? new Set()
    const q = topQuery.get(tk)
    const subject = q?.query ?? target.title ?? ""
    if (!subject) continue
    const m = matchPages(subject, eligible.filter((p) => pathKey(p.url) !== tk), "ingredient", { content: true })
    const related = [...m.strong, ...m.partial].filter((p) => !from.has(pathKey(p.url))).slice(0, 3)
    if (!related.length || from.size >= 5) continue
    suggestions.push({
      target: target.url,
      targetTitle: target.title,
      inboundLinks: from.size,
      searchImpressions28d: pageImpr.get(tk) ?? 0,
      anchor: q ? q.query : String(target.title ?? "").split(/[|–—]/)[0].trim(),
      anchorBasis: q ? `top Google query for the page (${q.impressions} impressions, 28 final days)` : "page title",
      from: related.map((r) => ({ url: r.url, title: r.title, shared: r.matched })),
    })
  }
  suggestions.sort((a, b) => b.searchImpressions28d - a.searchImpressions28d || a.inboundLinks - b.inboundLinks)
  return {
    available: true,
    crawledAt: meta[0].at ? new Date(meta[0].at).toISOString() : null,
    links: meta[0].n,
    suggestions: suggestions.slice(0, 40),
    notes: ["Related pages that do not yet link to the target, with a descriptive anchor. Nothing is inserted automatically. Broken, orphan and weakly linked pages are listed in SEO Problems (not repeated here)."],
  }
}

/** Equal complete 28-day windows per page (Google), with context. "Possible decay", never a diagnosis. */
export async function decayView(siteId: string, engine: Engine = "google") {
  const last = await lastFinal(siteId, engine)
  if (!last) return { available: false, note: "No final search data imported yet.", pages: [] }
  const from = addDays(last, -27)
  const prevFrom = addDays(from, -28)
  const prevTo = addDays(from, -1)
  const [curDays, prevDays] = [await daysWithData(siteId, engine, from, last), await daysWithData(siteId, engine, prevFrom, prevTo)]
  if (curDays < 28 || prevDays < 28)
    return { available: false, note: `Needs two complete 28-day windows of ${engine === "google" ? "Google" : "Bing"} data; there are ${prevDays} and ${curDays} days. Decay is not worked out on partial history.`, pages: [] }
  const cur = await aggregate(siteId, engine, "page", from, last)
  const prev = await aggregate(siteId, engine, "page", prevFrom, prevTo)
  const site = async (a: string, b: string) => (await seoDb().query(`SELECT COALESCE(SUM(impressions), 0)::int AS n FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'total' AND data_state = 'final' AND data_date BETWEEN $3 AND $4`, [siteId, engine, a, b])).rows[0].n as number
  const [sc, sp] = [await site(from, last), await site(prevFrom, prevTo)]
  const siteChange = sp ? round((sc - sp) / sp, 3) : null
  const out = []
  for (const [url, p] of prev) {
    if (pageType(url).type === "utility") continue
    const c = cur.get(url) ?? { clicks: 0, impressions: 0, ctr: null, position: null, days: 0, last: null }
    if (p.impressions < THRESHOLDS.decayMinImpressions) continue
    const drop = p.impressions - c.impressions
    if (drop < THRESHOLDS.decayAbs || drop / p.impressions < THRESHOLDS.decayRatio) continue
    const { rows: changed } = await seoDb().query(`SELECT MIN(first_seen_at) AS at FROM seo.page_versions WHERE site_id = $1 AND RTRIM(url, '/') = RTRIM($2, '/') AND first_seen_at > $3::date - 56`, [siteId, url, last]).catch(() => ({ rows: [] as any[] }))
    const { rows: ins } = await seoDb().query(`SELECT verdict, coverage_state FROM seo.index_inspections WHERE site_id = $1 AND RTRIM(url, '/') = RTRIM($2, '/') ORDER BY inspected_at DESC LIMIT 1`, [siteId, url]).catch(() => ({ rows: [] as any[] }))
    out.push({
      url,
      before: p,
      after: c,
      change: round(-drop / p.impressions, 3),
      label: "possible decay — review",
      context: {
        siteChange,
        season: { before: seasonOf(prevFrom).label, after: seasonOf(from).label, note: seasonOf(prevFrom).label !== seasonOf(from).label ? "The season changed between the two windows (PranaJiva calendar, approximate); some drop can be seasonal." : null },
        contentChanged: changed[0]?.at ? new Date(changed[0].at).toISOString().slice(0, 10) : null,
        index: ins[0] ? { verdict: ins[0].verdict, coverage: ins[0].coverage_state } : null,
        note: siteChange != null && siteChange <= -THRESHOLDS.decayRatio ? "The whole site fell too; probably not this page alone." : null,
      },
    })
  }
  return {
    available: true,
    engine,
    window: { from, to: last, prevFrom, prevTo },
    thresholds: { minImpressions: THRESHOLDS.decayMinImpressions, ratio: THRESHOLDS.decayRatio, abs: THRESHOLDS.decayAbs },
    pages: out.sort((a, b) => a.change - b.change),
    notes: ["Possible decay, not a proven cause: check reporting lag, seasonality, a changed query mix, indexing and site-wide shifts. Freshness dates are on the Freshness view."],
  }
}

/** A query with meaningful impressions on several eligible pages. "Review overlapping search intent" — never an automatic fix. */
export async function overlapView(siteId: string, engine: Engine = "google") {
  const last = await lastFinal(siteId, engine)
  if (!last) return { available: false, note: "No final search data imported yet.", queries: [] }
  const from = addDays(last, -27)
  const { rows } = await seoDb().query(
    `SELECT query, page, SUM(impressions)::int AS impressions, SUM(clicks)::int AS clicks,
            SUM(position * impressions) FILTER (WHERE position IS NOT NULL) / NULLIF(SUM(impressions) FILTER (WHERE position IS NOT NULL), 0) AS position
       FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'page_query' AND data_state = 'final' AND data_date BETWEEN $3 AND $4 GROUP BY query, page`,
    [siteId, engine, from, last]
  )
  const { rows: canon } = await seoDb().query(`SELECT url, canonical FROM seo.pages WHERE site_id = $1`, [siteId])
  const canonicalOf = new Map(canon.map((c) => [pathKey(c.url), c.canonical ? pathKey(c.canonical) : pathKey(c.url)]))
  const w = await watchIndex(siteId)
  const byQ = new Map<string, Array<{ url: string; impressions: number; clicks: number; position: number | null }>>()
  for (const r of rows) byQ.set(normalizeQuery(r.query), [...(byQ.get(normalizeQuery(r.query)) ?? []), { url: r.page, impressions: r.impressions, clicks: r.clicks, position: r.position == null ? null : round(Number(r.position)) }])
  const variant = (a: string, b: string) => {
    const strip = (u: string) => pathKey(u).replace(/\/(hi|en)(\/|$)/, "/").replace(/-(hindi|hi)$/, "")
    return strip(a) === strip(b)
  }
  const queries = []
  for (const [q, list] of byQ) {
    const total = list.reduce((n, x) => n + x.impressions, 0)
    const eligible = list.filter((x) => x.impressions >= THRESHOLDS.overlapMinImpressions && x.impressions / total >= THRESHOLDS.overlapShare && pageType(x.url).type !== "utility" && canonicalOf.get(pathKey(x.url)) === pathKey(x.url))
    if (eligible.length < 2) continue
    if (eligible.every((x) => variant(x.url, eligible[0].url))) continue
    queries.push({
      query: q,
      pages: eligible.sort((a, b) => b.impressions - a.impressions),
      intended: w.byNorm.get(q)?.preferred_url ?? null,
      intent: intentOf(q, false).intent,
      label: "review overlapping search intent",
    })
  }
  return {
    available: true,
    engine,
    window: { from, to: last },
    queries: queries.sort((a, b) => b.pages[0].impressions - a.pages[0].impressions).slice(0, 50),
    notes: ["Several pages showing for one query does not prove harmful competition. Translations and language versions are not flagged. No redirect or canonical change is made."],
  }
}

/** Questions where an approved competitor was cited and how our own page covers the topic. Existing benchmark evidence only. */
export async function competitorGaps(siteId: string) {
  const { rows: comps } = await seoDb().query(`SELECT name, domains FROM geo.competitors WHERE site_id = $1 AND status = 'active'`, [siteId])
  const domains = new Map<string, string>()
  for (const c of comps) for (const d of c.domains ?? []) domains.set(String(d).replace(/^www\./, "").toLowerCase(), c.name)
  if (!domains.size) return { available: false, note: "No approved competitor has a verified website, so there is nothing to compare.", gaps: [] }
  const { rows } = await seoDb().query(
    `SELECT p.key, v.text, c.host, c.url, c.start_index, c.end_index, r.answer, r.id AS request_id
       FROM geo.citations c JOIN geo.requests r ON r.id = c.request_id AND r.site_id = c.site_id
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE c.site_id = $1 AND regexp_replace(lower(c.host), '^www\\.', '') = ANY($2::text[])`,
    [siteId, [...domains.keys()]]
  )
  const { rows: own } = await seoDb().query(
    `SELECT DISTINCT p.key FROM geo.citations c JOIN geo.requests r ON r.id = c.request_id AND r.site_id = c.site_id
       JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE c.site_id = $1 AND c.owned`,
    [siteId]
  )
  const ownCited = new Set(own.map((r) => r.key))
  const { pages } = await loadPages(siteId)
  const eligible = pages.filter((p) => !["utility", "tool"].includes(pageType(p.url).type) && (p.status ?? 0) === 200)
  const byKey = new Map<string, { text: string; competitors: Map<string, Set<string>>; quotes: string[]; urls: Set<string> }>()
  for (const r of rows) {
    const g = byKey.get(r.key) ?? { text: r.text, competitors: new Map(), quotes: [], urls: new Set() }
    const name = domains.get(String(r.host).replace(/^www\./, "").toLowerCase())!
    if (!g.competitors.has(name)) g.competitors.set(name, new Set())
    g.competitors.get(name)!.add(r.request_id)
    g.urls.add(r.url)
    if (r.answer && r.start_index != null && r.end_index != null && g.quotes.length < 2) {
      const s = Math.max(0, Number(r.start_index) - 160)
      g.quotes.push(String(r.answer).slice(s, Number(r.end_index)).replace(/\s+/g, " ").trim())
    }
    byKey.set(r.key, g)
  }
  const gaps = [...byKey.entries()].map(([key, g]) => {
    const m = matchPages(g.text, eligible, "ingredient", { content: true })
    return {
      question: { key, text: g.text },
      competitors: [...g.competitors.entries()].map(([name, ids]) => ({ name, answers: ids.size })),
      citedUrls: [...g.urls].slice(0, 5),
      quotes: g.quotes,
      ourPage: m.strong[0] ? { url: m.strong[0].url, confidence: "high" } : m.partial[0] ? { url: m.partial[0].url, confidence: "low" } : null,
      ownSiteCited: ownCited.has(key),
      status: ownCited.has(key) ? "we are cited too" : m.strong[0] ? "we have a page — not cited" : "no confident page — review",
    }
  })
  return {
    available: true,
    gaps: gaps.sort((a, b) => b.competitors.reduce((n, c) => n + c.answers, 0) - a.competitors.reduce((n, c) => n + c.answers, 0)),
    notes: ["From AI answers already collected by the weekly benchmark, approved competitors only. No competitor site is crawled; no competitor volume or ranking is estimated. Unknown sites stay unverified (Sources)."],
  }
}

/* ── weekly report and readiness ──────────────────────────────────────────────────────────────── */

export async function keywordWeek(siteId: string, now: Date = new Date()) {
  const engines = []
  for (const engine of ["google", "bing"] as Engine[]) {
    const p = await performanceView(siteId, { engine, days: 7 })
    if (!p.window) {
      engines.push({ engine, state: "no data", note: p.note })
      continue
    }
    const rows = p.rows
    engines.push({
      engine,
      state: "observed",
      window: p.window,
      coverage: p.coverage,
      totals: p.totals,
      newQueries: rows.filter((r) => r.status === "new").slice(0, 5).map((r) => ({ query: r.queries[0], impressions: r.impressions })),
      watchMoves: rows.filter((r) => r.watch && (r.status === "rising" || r.status === "falling")).map((r) => ({ query: r.queries[0], status: r.status, impressions: r.impressions, previous: r.previous?.impressions ?? null })),
    })
  }
  const d = await discover(siteId, { days: 28, all: true, now })
  const open = d.candidates.filter((c) => !c.review && c.source.startsWith("observed"))
  const seasonal = d.candidates.filter((c) => c.key.startsWith("owner_supplied:calendar:"))
  const map = await contentMap(siteId)
  const links = await internalLinks(siteId)
  const { rows: proposed } = await seoDb().query(
    `SELECT r.phrase, i.number, i.status FROM geo.keyword_reviews r JOIN geo.interventions i ON i.id = r.intervention_id WHERE r.site_id = $1 AND r.decision = 'proposed' ORDER BY i.number`,
    [siteId]
  )
  const { rows: wl } = await seoDb().query(`SELECT COUNT(*)::int AS n FROM geo.keyword_watch WHERE site_id = $1 AND status = 'active'`, [siteId])
  return {
    version: KEYWORDS_VERSION,
    engines,
    watchlist: wl[0].n,
    reviewCandidates: open.slice(0, 5).map((c) => ({ phrase: c.phrase, kind: c.kind, engine: c.engine ?? null, why: c.why })),
    openCandidates: open.length,
    seasonalAhead: upcomingMonths(now).months.map((m) => ({
      from: m.from,
      to: m.to,
      hinduMonths: m.hinduMonths.map((h) => h.hi),
      ritu: m.rituLabel,
      ideas: seasonal.filter((c) => c.date === m.from).length,
      undecided: seasonal.filter((c) => c.date === m.from && !c.review).length,
    })),
    contentGaps: map.rows.filter((r) => r.status.startsWith("no confident")).length,
    linkSuggestions: links.available ? links.suggestions.length : null,
    improvements: proposed.map((p) => ({ phrase: p.phrase, number: p.number, status: p.status })),
    caveats: [...d.notes.filter((n) => /no data|No provider|not worked out/.test(n))],
  }
}

/** For Readiness: whether keyword data and link evidence exist. */
export async function keywordReadiness(siteId: string) {
  const { rows } = await seoDb()
    .query(
      `SELECT source, MIN(data_date)::text AS first, MAX(data_date)::text AS last FROM seo.search_metrics WHERE site_id = $1 AND dimension = 'query' AND data_state = 'final' GROUP BY source`,
      [siteId]
    )
    .catch(() => ({ rows: [] as any[] }))
  const { rows: links } = await seoDb().query(`SELECT COUNT(*)::int AS n, MAX(seen_at) AS at FROM seo.page_links WHERE site_id = $1`, [siteId]).catch(() => ({ rows: [{ n: 0, at: null }] }))
  return { queries: rows, links: links[0] }
}

