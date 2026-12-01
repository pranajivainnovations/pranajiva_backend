import { normalizeDomain } from "./settings"
import type { Evidence, EvidenceKind, UnrelatedEntity } from "./types"

/**
 * Turning an answer into evidence, without guessing:
 *
 *   - URLs are compared after tidying (lower-case host, no "www.", no tracking parameters, no
 *     fragment); the URL exactly as received is kept too. Meaningful parameters (?variant=) stay.
 *   - A URL is the site's own only when its host IS one of the approved domains. Not "contains",
 *     not "ends with": pranajiva.in.example.com and pranajiva-in.com are someone else.
 *   - Only an inline citation is a citation. What the search retrieved but the answer does not
 *     cite is kept as a "source"; a bare link typed into the text is a "text_link".
 *   - The brand is found as a whole word (PranaJivan is not PranaJiva), once per answer.
 *
 * Nothing here fetches a URL from an answer — they are data, never instructions.
 */

/* Tracking and referral parameters only. Anything else (?variant=, ?sku=, ?id=) can change the page, so it stays. */
const TRACKING = /^(utm_[a-z_]+|gclid|gbraid|wbraid|dclid|yclid|fbclid|msclkid|srsltid|igshid|mc_cid|mc_eid|mkt_tok|_ga|_gl|_hsenc|_hsmi|ref|ref_src|ref_url|referrer|referer)$/i

export function normalizeUrl(raw: string): { url: string; host: string } | null {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null
  const host = normalizeDomain(u.hostname)
  if (!host) return null
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k))
  params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : ""
  const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : ""
  return { url: `https://${host}${path}${query}`, host }
}

/** Gemini's grounding links point here and redirect to the source; OPS never follows them. */
export const GROUNDING_REDIRECT_HOST = "vertexaisearch.cloud.google.com"

export function isOwnedHost(host: string, domains: string[]): boolean {
  const h = normalizeDomain(host)
  return domains.some((d) => normalizeDomain(d) === h)
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** First whole-word occurrence of any alias (case-insensitive; spaces in an alias match any spacing). */
export function findBrand(text: string, aliases: string[]): { alias: string; start: number; end: number } | null {
  if (!text || !aliases.length) return null
  const t = text.normalize("NFKC")
  let best: { alias: string; start: number; end: number } | null = null
  for (const alias of aliases) {
    const a = alias.normalize("NFKC").trim()
    if (!a) continue
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${a.split(/\s+/).map(escape).join("\\s*")}(?![\\p{L}\\p{N}])`, "iu")
    const m = re.exec(t)
    if (m && (!best || m.index < best.start)) best = { alias, start: m.index, end: m.index + m[0].length }
  }
  return best
}

const LINK = /https?:\/\/[^\s<>"'()[\]{}]+/g

export function textLinks(text: string): string[] {
  return (text.match(LINK) ?? []).map((l) => l.replace(/[.,;:!?*_]+$/, ""))
}

export interface CitationRow {
  kind: EvidenceKind
  rawUrl: string
  url: string
  host: string
  title: string | null
  start: number | null
  end: number | null
  owned: boolean
}

/** Every URL of an answer, classified. Unparseable URLs are dropped (they cannot be compared). */
export function buildCitations(answer: string, evidence: Evidence[], domains: string[]): CitationRow[] {
  const out: CitationRow[] = []
  const seen = new Set<string>()
  const add = (kind: EvidenceKind, raw: string, title: string | null, start: number | null, end: number | null, dedupe: boolean, sourceDomain?: string | null) => {
    const n = normalizeUrl(raw)
    if (!n) return
    /* A redirect link (Gemini) is identified by the domain the engine names; the redirect is kept as raw. */
    const host = n.host === GROUNDING_REDIRECT_HOST ? (sourceDomain ? normalizeDomain(sourceDomain) : n.host) : n.host
    const k = `${kind}|${n.url}`
    if (dedupe && seen.has(k)) return
    seen.add(k)
    out.push({ kind, rawUrl: raw, url: n.url, host, title, start, end, owned: host !== GROUNDING_REDIRECT_HOST && isOwnedHost(host, domains) })
  }
  for (const e of evidence) if (e.kind === "inline") add("inline", e.url, e.title ?? null, e.start ?? null, e.end ?? null, false, e.sourceDomain)
  for (const e of evidence) if (e.kind === "source") add("source", e.url, e.title ?? null, null, null, true, e.sourceDomain)
  const cited = new Set(out.filter((c) => c.kind === "inline").map((c) => c.url))
  for (const link of textLinks(answer)) {
    const n = normalizeUrl(link)
    if (n && !cited.has(n.url)) add("text_link", link, null, null, null, true)
  }
  return out
}

/** The one thing the citation rate counts: an inline citation to one of the site's own domains. */
export const citesOwn = (rows: Array<Pick<CitationRow, "kind" | "owned">>) => rows.some((c) => c.kind === "inline" && c.owned)

/** One answer's URLs as the screens and counts need them. Sets are by tidied URL. */
export interface CitationSummary {
  /** Distinct URLs the answer cites inline. */
  citedUrls: string[]
  /** Every inline citation, counting repeats of the same URL. */
  citationOccurrences: number
  /** Distinct URLs the search retrieved. */
  retrievedUrls: string[]
  /** Retrieved but never cited — a URL that is cited never appears here. */
  retrievedOnly: string[]
  /** Bare links in the text that are not also cited. */
  textLinks: string[]
}

export function summarizeCitations(rows: Array<Pick<CitationRow, "kind" | "url">>): CitationSummary {
  const uniq = (kind: string) => [...new Set(rows.filter((r) => r.kind === kind).map((r) => r.url))]
  const cited = uniq("inline")
  const citedSet = new Set(cited)
  const retrieved = uniq("source")
  return {
    citedUrls: cited,
    citationOccurrences: rows.filter((r) => r.kind === "inline").length,
    retrievedUrls: retrieved,
    retrievedOnly: retrieved.filter((u) => !citedSet.has(u)),
    textLinks: uniq("text_link").filter((u) => !citedSet.has(u)),
  }
}

/* ── Is it the brand, or just the word? ─────────────────────────────────────────────────────────

   A keyword hit only says the letters appear. "Pranajiva" is also a Sanskrit/Buddhist term,
   ChatGPT has read it as the plant Putranjiva, and pranajiva.com is an unrelated Italian studio.
   So each answer gets an entity verdict from evidence in the answer itself:

     brand    an own domain (exact host) is cited inline or written in the text, or at least one
              sentence naming it states something about a company — brand, products, shop, ₹… —
              plainly: not as a question, not hedged ("if it is a brand", "did you mean"), with no
              concept words, and not about a known unrelated entity
     other    every sentence naming it is about a concept or a known unrelated entity, and there is
              no own domain anywhere
     unclear  anything else — "needs review", never a mention
     (none)   the name does not appear: absent, which is neither a mention nor a failure

   A person can overrule any verdict (geo.corrections, read through geo.effective_entity).
   entity-v1 (29 Nov 2026) did not know questions, hedges or unrelated entities; its verdicts are
   kept in geo.entity_verdicts. */

export const ENTITY_VERSION = "entity-v2"
export type BrandEntity = "brand" | "other" | "unclear"

export type { UnrelatedEntity }

const BRAND_WORDS =
  /\b(brand|brands|company|business|start-?up|products?|shop|store|stockists?|buy|purchase|sells?|selling|sold|online|website|founded|founder|d2c|label|offers?|offering|range|prices?|priced|packag\w*|customers?|orders?|e-?commerce|deliver\w*|available (?:on|at|from)|formulations?)\b|₹|\brs\.?\s?\d/gi
const CONCEPT_WORDS =
  /\b(buddhis\w*|hindu\w*|jain\w*|sanskrit|pali|philosoph\w*|spiritual\w*|concept|doctrine|term|terminology|notion|soul|life[- ]force|vital (?:force|energy|principle)|refers? to|meaning|literally|etymolog\w*|scriptures?|metaphysic\w*|deity|cosmolog\w*)\b/gi
/** Not a statement: a question back, a guess, or a "could not find". */
const HEDGE =
  /\b(did you mean|do you mean|you may mean|you might mean|you(?:'| a)re (?:probably |likely )?(?:thinking|referring|asking)|are you (?:referring|asking|thinking)|could you (?:clarify|confirm|share)|can you (?:clarify|confirm|share)|if you (?:mean|meant|are referring|were referring)|if (?:\S+\s){0,4}(?:is|was|refers to) (?:a|an|the)\b|(?:may|might|could) be (?:a|an)\b|possibly (?:a|an)\b|not (?:sure|certain)|unclear|no (?:reliable |verified |specific |widely known )?information|(?:couldn'?t|could not|can'?t|cannot|did not|didn'?t) find|not aware of|not (?:a )?(?:well|widely)[- ]known|unable to (?:find|verify|confirm))\b/i

export interface BrandSignals {
  occurrences: number
  ownCited: boolean
  ownInText: boolean
  brandWords: string[]
  conceptWords: string[]
  /** Sentences naming it that were questions or hedges. */
  hedged: number
  /** Unrelated entities the answer points at (by host or cue). */
  unrelated: string[]
  /** The first sentence that decided a "brand" verdict, for review. */
  span?: string
}

/** Every whole-word occurrence of any alias, on the NFKC-normalised text. */
export function findAllBrand(text: string, aliases: string[]): Array<{ start: number; end: number }> {
  const t = text.normalize("NFKC")
  const out: Array<{ start: number; end: number }> = []
  for (const alias of aliases) {
    const a = alias.normalize("NFKC").trim()
    if (!a) continue
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${a.split(/\s+/).map(escape).join("\\s*")}(?![\\p{L}\\p{N}])`, "giu")
    for (const m of t.matchAll(re)) out.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length })
  }
  return out.sort((x, y) => x.start - y.start).filter((o, i, all) => i === 0 || o.start >= all[i - 1].end)
}

function sentenceAround(t: string, start: number, end: number): string {
  let a = start
  while (a > 0 && !/[.!?\n]/.test(t[a - 1])) a--
  let b = end
  while (b < t.length && !/[.!?\n]/.test(t[b])) b++
  return t.slice(a, b + 1)
}

const words = (s: string, re: RegExp) => [...new Set([...s.matchAll(re)].map((m) => m[0].toLowerCase()))]

/** A host written in the text as a whole domain: pranajiva.in, not pranajiva.in.example.com or my-pranajiva.in. */
const hostInText = (t: string, host: string) =>
  new RegExp(`(?<![\\w.-])(?:www\\.)?${escape(normalizeDomain(host))}(?![\\w-]|\\.[\\w-])`, "i").test(t)

export function classifyBrand(
  text: string,
  aliases: string[],
  domains: string[],
  citations: Array<Pick<CitationRow, "kind" | "owned"> & { host?: string }>,
  unrelated: UnrelatedEntity[] = []
): { entity: BrandEntity | null; signals: BrandSignals } {
  const t = (text ?? "").normalize("NFKC")
  const occ = findAllBrand(t, aliases)
  const ownCited = citesOwn(citations)
  const ownInText = domains.some((d) => hostInText(t, d))
  const citedHosts = new Set(citations.map((c) => (c.host ? normalizeDomain(c.host) : "")).filter(Boolean))
  const pointsAt = (u: UnrelatedEntity, s: string) =>
    u.hosts.some((h) => hostInText(s, h)) || u.cues.some((c) => new RegExp(`\\b${escape(c)}\\b`, "i").test(s))
  const unrelatedHit = unrelated.filter((u) => u.hosts.some((h) => citedHosts.has(normalizeDomain(h))) || pointsAt(u, t))

  const brandWords = new Set<string>()
  const conceptWords = new Set<string>()
  let hedged = 0
  let span: string | undefined
  let allElsewhere = occ.length > 0
  for (const o of occ) {
    const s = sentenceAround(t, o.start, o.end)
    const b = words(s, BRAND_WORDS)
    const c = words(s, CONCEPT_WORDS)
    b.forEach((w) => brandWords.add(w))
    c.forEach((w) => conceptWords.add(w))
    const isHedge = s.trim().endsWith("?") || HEDGE.test(s)
    if (isHedge) hedged++
    const aboutUnrelated = unrelated.some((u) => pointsAt(u, s))
    if (b.length && !c.length && !isHedge && !aboutUnrelated && !span) span = s.trim().slice(0, 300)
    const elsewhere = (c.length && !b.length) || aboutUnrelated
    if (!elsewhere) allElsewhere = false
  }
  const signals: BrandSignals = {
    occurrences: occ.length,
    ownCited,
    ownInText,
    brandWords: [...brandWords],
    conceptWords: [...conceptWords],
    hedged,
    unrelated: unrelatedHit.map((u) => u.name),
    ...(span ? { span } : {}),
  }
  /* Not named at all: absent. A citation without the name is counted as a citation, not a mention. */
  if (!occ.length) return { entity: null, signals }
  const entity: BrandEntity = ownCited || ownInText || span ? "brand" : allElsewhere ? "other" : "unclear"
  return { entity, signals }
}
