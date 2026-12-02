import { normalizeDomain } from "../settings"

/**
 * Who an answer names, by rule — no model, no fetch. Answer text is data: nothing in it is
 * followed, run or trusted beyond the patterns below.
 *
 *   recommended  the name is an item of a list in the answer (bullet or numbered) — the answer is
 *                putting it forward — or sits in a sentence that plainly recommends it ("try",
 *                "consider", "worth exploring"…), and nothing near it warns against it
 *   mentioned    named anywhere else, including neutral statements ("X also sells ubtan")
 *   cited_only   not named, but one of its verified domains is cited. A citation alone is never
 *                read as a recommendation.
 *   rank         only when the item is in a numbered list ("1.", "2)") — the number written there.
 *                Bullets and prose have no rank.
 *
 * Discovery: in answers to non-branded questions, the leading name of each list item ("**Name** –",
 * "1. Name:") that is not already known becomes a "discovered" name for a person to look at. A
 * name rejected once is never suggested again. Nothing discovered is ever approved automatically.
 */

export const EXTRACTOR_VERSION = "rules-v1"

export interface RosterEntry {
  id: string
  name: string
  aliases: string[]
  domains: string[]
  status: "to_verify" | "active" | "inactive" | "rejected"
  category: string | null
}

export interface MentionRow {
  entityType: "own" | "competitor" | "candidate" | "name_clash" | "discovered"
  competitorId: string | null
  name: string
  kind: "recommended" | "mentioned" | "cited_only"
  rank: number | null
  quote: string | null
  start: number | null
  end: number | null
  hosts: string[]
  /** match = a known name or alias; list / sentence = discovered by rule; ai = proposed by the optional AI extractor. */
  method?: "match" | "list" | "sentence" | "ai"
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Whole-word, case-insensitive, any spacing inside a multi-word name; "&" and "and" match each other. */
export function nameRegex(name: string, flags = "giu"): RegExp | null {
  const n = name.normalize("NFKC").trim()
  if (n.length < 2) return null
  const body = n
    .split(/\s+/)
    .map((w) => (w === "&" || /^and$/i.test(w) ? "(?:&|and)" : escape(w)))
    .join("[\\s\\-]*")
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, flags)
}

/** A line of the answer, with where it starts and whether it is a list item. */
interface Line {
  text: string
  start: number
  item: boolean
  number: number | null
}

const ITEM = /^\s{0,6}(?:[-*•–]|(\d{1,2})[.)])\s+/

export function linesOf(text: string): Line[] {
  const out: Line[] = []
  let pos = 0
  for (const raw of text.split("\n")) {
    const m = raw.match(ITEM)
    out.push({ text: raw, start: pos, item: !!m, number: m?.[1] ? Number(m[1]) : null })
    pos += raw.length + 1
  }
  return out
}

/** The sentence around [start, end) within one line. */
function sentenceIn(line: Line, start: number, end: number): { text: string; start: number } {
  const t = line.text
  let a = start - line.start
  while (a > 0 && !/[.!?]\s/.test(t.slice(a - 2, a))) a--
  let b = end - line.start
  while (b < t.length && !/^[.!?](\s|$)/.test(t.slice(b, b + 2))) b++
  return { text: t.slice(a, Math.min(t.length, b + 1)).trim(), start: line.start + a }
}

const RECOMMEND =
  /\b(recommend\w*|try|consider|worth (?:exploring|trying|a look|checking)|check out|look (?:at|for|into)|go[- ]to|popular (?:choice|option|brand)|well[- ]known for|known for|good (?:option|choice)|great (?:option|choice)|top (?:pick|choice|brand)s?|best (?:option|choice|bet)|you (?:can|could|may) (?:try|shop with|buy from))\b/i
const WARN = /\b(avoid|not recommend\w*|don'?t recommend|cannot recommend|can'?t recommend|beware|be cautious|scam|fake|counterfeit|complaints?)\b/i

/** Where in the answer each name appears, and how. One row per name and answer (its strongest form). */
export function findEntity(
  text: string,
  names: string[],
  domains: string[],
  citedHosts: string[]
): Omit<MentionRow, "entityType" | "competitorId" | "name"> | null {
  const t = (text ?? "").normalize("NFKC")
  const lines = linesOf(t)
  let best: Omit<MentionRow, "entityType" | "competitorId" | "name"> | null = null
  const hosts = [...new Set(citedHosts.map(normalizeDomain).filter((h) => domains.map(normalizeDomain).includes(h)))]
  for (const n of names) {
    const re = nameRegex(n)
    if (!re) continue
    for (const m of t.matchAll(re)) {
      const start = m.index ?? 0
      const end = start + m[0].length
      const line = lines.find((l) => start >= l.start && start <= l.start + l.text.length) ?? lines[0]
      const s = sentenceIn(line, start, end)
      const listed = line.item && !WARN.test(s.text)
      const recommended = listed || (RECOMMEND.test(s.text) && !WARN.test(s.text))
      const row = {
        kind: (recommended ? "recommended" : "mentioned") as MentionRow["kind"],
        rank: listed && line.number != null ? line.number : null,
        quote: s.text.slice(0, 400),
        start,
        end,
        hosts,
      }
      if (!best || (best.kind === "mentioned" && row.kind === "recommended")) best = row
      if (best.kind === "recommended") break
    }
    if (best?.kind === "recommended") break
  }
  if (best) return best
  if (hosts.length) return { kind: "cited_only", rank: null, quote: null, start: null, end: null, hosts }
  return null
}

/* ── Discovery ──────────────────────────────────────────────────────────────────────────────── */

/** Words that lead list items but are not brands: headings, herbs, places, generic shopping words. */
const NOT_A_BRAND = new Set(
  [
    "benefits", "ingredients", "how to use", "how to", "uses", "usage", "tips", "note", "notes", "why", "what", "where", "when", "summary", "conclusion",
    "online", "offline", "online stores", "local stores", "local shops", "ayurvedic stores", "pharmacies", "supermarkets", "grocery stores", "health stores",
    "price", "pricing", "budget", "quality", "availability", "options", "features", "pros", "cons", "key features", "key ingredients", "highlights",
    "reetha", "shikakai", "amla", "neem", "tulsi", "multani mitti", "ubtan", "sesame oil", "turmeric", "sandalwood", "brahmi", "bhringraj", "hibiscus",
    "abhyanga", "snan", "dinacharya", "ritucharya", "ayurveda", "herbal", "organic", "natural", "dosha", "vata", "pitta", "kapha",
    "step", "steps", "method", "preparation", "application", "routine", "morning", "evening", "daily", "weekly",
    "india", "delhi", "mumbai", "bangalore", "bengaluru", "kerala", "pune", "chennai", "hyderabad", "kolkata",
    "brands", "brand", "products", "product", "stores", "store", "websites", "website", "marketplaces", "e-commerce", "workshops", "sessions",
    "corporate", "hr", "team", "teams", "companies", "company", "gifting", "gifts", "hampers",
  ].map((w) => w.toLowerCase())
)

/** Marketplaces are places to buy, not competitors; discovery labels them so. */
export const MARKETPLACES = new Map<string, string>([
  ["amazon", "amazon.in"],
  ["flipkart", "flipkart.com"],
  ["nykaa", "nykaa.com"],
  ["tira", "tirabeauty.com"],
  ["bigbasket", "bigbasket.com"],
  ["jiomart", "jiomart.com"],
  ["meesho", "meesho.com"],
  ["myntra", "myntra.com"],
  ["indiamart", "indiamart.com"],
  ["1mg", "1mg.com"],
  ["tata 1mg", "1mg.com"],
  ["purplle", "purplle.com"],
  ["netmeds", "netmeds.com"],
  ["blinkit", "blinkit.com"],
  ["zepto", "zeptonow.com"],
])

export interface Discovered {
  name: string
  rank: number | null
  quote: string
  start: number
  end: number
  marketplace: boolean
  /** How it was found: a list item, or one of the sentence shapes. */
  method: "list" | "sentence"
}

const LEAD = /^\s{0,6}(?:[-*•–]|(\d{1,2})[.)])\s+(?:\*\*|__)?([^*_:\n–—|(]{2,60}?)(?:\*\*|__)?\s*(?:[:–—|(]|\s-\s|$)/

/** Leading names of list items that look like proper names and are not already known. */
export function discoverNames(text: string, known: string[]): Discovered[] {
  const t = (text ?? "").normalize("NFKC")
  const knownRe = known.map((k) => nameRegex(k, "iu")).filter(Boolean) as RegExp[]
  const out: Discovered[] = []
  const seen = new Set<string>()
  for (const line of linesOf(t)) {
    if (!line.item) continue
    const m = line.text.match(LEAD)
    if (!m) continue
    let name = m[2].replace(/\s+/g, " ").trim().replace(/[.,;]+$/, "")
    /* "Forest Essentials' Bhringraj oil" → the brand before the possessive. */
    name = name.replace(/['’]s?\s.*$/, "").trim()
    const lower = name.toLowerCase()
    const words = name.split(" ")
    if (name.length < 3 || words.length > 5) continue
    if (!/^[\p{Lu}\d]/u.test(name)) continue
    if (NOT_A_BRAND.has(lower) || words.every((w) => NOT_A_BRAND.has(w.toLowerCase()))) continue
    if (/^(step|tip|day|week|option|method)\s*\d*/i.test(name)) continue
    if (knownRe.some((r) => r.test(name))) continue
    if (seen.has(lower)) continue
    seen.add(lower)
    const start = line.start + line.text.indexOf(m[2])
    out.push({
      name,
      rank: line.number,
      quote: line.text.trim().slice(0, 400),
      start,
      end: start + m[2].trim().length,
      marketplace: MARKETPLACES.has(lower),
      method: "list",
    })
  }
  return out
}

/* ── Discovery in ordinary sentences ───────────────────────────────────────────────────────────

   Answers also name brands in prose: "brands such as Kama Ayurveda and Just Herbs", "you could try
   Soulflower", "Kama Ayurveda offers…". Only these three shapes are read — a capitalised word on
   its own is not a brand — and every name keeps its sentence as evidence for a person to judge. */

/** A proper-name phrase: up to four capitalised words ("Kama Ayurveda", "The Body Chakra", "Tata 1mg"), optionally in bold. */
const PROPER = /^\s*(?:\*\*|__)?((?:[\p{Lu}\d][\p{L}\d'’.-]*)(?:\s+(?:&\s+)?(?:[\p{Lu}\d][\p{L}\d'’.-]*)){0,3})/u
/** "brands such as A, B and C" — the series after it is split on commas, "and", "or". */
const SERIES_CUE = /\b(?:brands?|labels?|companies|makers|names|options|players|retailers|stores|sellers)\b(?:\s+\w+){0,2}?\s+(?:such as|like|including|include|includes|are)\s*:?\s*/gi
/** "try A", "consider A": a recommendation of the one name that follows. */
const SINGLE_CUE = /\b(?:try|consider|check out|recommend(?:ed)?|explore|look at)\s+/gi
/** "A offers…", "A is a brand…": a neutral mention of the name before it. */
const AFTER_CUE = /(?:\*\*|__)?((?:[\p{Lu}\d][\p{L}\d'’.-]*)(?:\s+(?:&\s+)?(?:[\p{Lu}\d][\p{L}\d'’.-]*)){0,3})(?:\*\*|__)?\s+(?:offers|sells|makes|has a (?:range|line)|is known for|is an? (?:popular |well[- ]known |premium |small |emerging |Indian |Ayurvedic |natural |herbal )*(?:brand|company|label|maker))\b/gu

/** Words that open a sentence or describe a category, never a brand on their own. */
const OPENERS = new Set(["the", "a", "an", "you", "some", "many", "most", "these", "those", "this", "that", "it", "they", "both", "each", "other", "several", "popular", "indian", "ayurvedic", "local", "online", "if", "for", "in", "at", "on", "also", "however", "additionally"])

function cleanName(raw: string): string {
  let words = raw.replace(/\s+/g, " ").trim().replace(/[.,;:]+$/, "").replace(/['’]s$/, "").split(" ")
  /* "The" is kept only as part of a longer name ("The Body Chakra"), never alone. */
  while (words.length > 1 && OPENERS.has(words[0].toLowerCase()) && words[0].toLowerCase() !== "the") words = words.slice(1)
  return words.join(" ")
}

export function discoverInSentences(text: string, known: string[]): Array<Discovered & { kind: "recommended" | "mentioned" }> {
  const t = (text ?? "").normalize("NFKC")
  const knownRe = known.map((k) => nameRegex(k, "iu")).filter(Boolean) as RegExp[]
  const out: Array<Discovered & { kind: "recommended" | "mentioned" }> = []
  const seen = new Set<string>()
  const accept = (raw: string, at: number, line: Line, kind: "recommended" | "mentioned") => {
    const name = cleanName(raw)
    const lower = name.toLowerCase()
    const words = name.split(" ")
    if (name.length < 3 || words.length > 4) return
    if (!/^[\p{Lu}\d]/u.test(name)) return
    if (words.length === 1 && OPENERS.has(lower)) return
    if (NOT_A_BRAND.has(lower) || words.every((w) => NOT_A_BRAND.has(w.toLowerCase()) || OPENERS.has(w.toLowerCase()))) return
    if (knownRe.some((r) => r.test(name)) || seen.has(lower)) return
    const s = sentenceIn(line, at, at + raw.length)
    if (kind === "recommended" && WARN.test(s.text)) kind = "mentioned"
    seen.add(lower)
    const start = t.indexOf(name, at)
    out.push({ name, rank: null, quote: s.text.slice(0, 400), start, end: start + name.length, marketplace: MARKETPLACES.has(lower), method: "sentence", kind })
  }
  for (const line of linesOf(t)) {
    const body = line.text
    for (const m of body.matchAll(SERIES_CUE)) {
      const from = (m.index ?? 0) + m[0].length
      const stop = body.slice(from).search(/[.!?;:](\s|$)/)
      const series = body.slice(from, stop < 0 ? undefined : from + stop)
      const sentence = sentenceIn(line, line.start + from, line.start + from + 1).text
      const kind = RECOMMEND.test(sentence) ? "recommended" : "mentioned"
      for (const piece of series.split(/,|\s+(?:and|or)\s+/)) {
        const p = piece.match(PROPER)
        if (p) accept(p[1], line.start + from + series.indexOf(piece) + (piece.indexOf(p[1]) >= 0 ? piece.indexOf(p[1]) : 0), line, kind)
      }
    }
    for (const m of body.matchAll(SINGLE_CUE)) {
      const after = body.slice((m.index ?? 0) + m[0].length)
      const p = after.match(PROPER)
      if (p) accept(p[1], line.start + (m.index ?? 0) + m[0].length + after.indexOf(p[1]), line, "recommended")
    }
    for (const m of body.matchAll(AFTER_CUE)) accept(m[1], line.start + (m.index ?? 0) + m[0].indexOf(m[1]), line, "mentioned")
  }
  return out
}

/** A cited host whose name contains the candidate's letters — a hint to check, never a verification. */
export function domainHints(name: string, hosts: string[]): string[] {
  const compact = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "")
  if (compact.length < 5) return []
  return [...new Set(hosts.filter((h) => h.replace(/[^a-z0-9]/g, "").includes(compact)))]
}
