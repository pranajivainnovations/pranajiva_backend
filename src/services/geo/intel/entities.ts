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

/**
 * rules-v2 (3 Dec 2026), from validating rules-v1 against the 50 baseline answers: markdown headings
 * are list items (Gemini writes "### 1. Khadi Natural"); a heading is read as a brand, a category
 * (its bullets name brands) or advice (its bullets do not); attribute bullets under a brand
 * ("**Overview:**", "**What they offer:**") are not names; link residue is cleaned; "A & B" is split
 * only when every part is a name; names never run across a sentence end; and each discovered name
 * carries a suggested kind (brand, marketplace, service, publisher). rules-v1 analyses are kept.
 */
export const EXTRACTOR_VERSION = "rules-v2"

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
  /** A bullet, a numbered item or a markdown heading. */
  item: boolean
  number: number | null
  heading: boolean
  indent: number
}

const ITEM = /^\s{0,6}(?:[-*•–]|(\d{1,2})[.)])\s+/
const HEADING = /^\s{0,3}#{1,6}\s+(?:(\d{1,2})[.)]\s+)?/

export function linesOf(text: string): Line[] {
  const out: Line[] = []
  let pos = 0
  for (const raw of text.split("\n")) {
    const h = raw.match(HEADING)
    const m = h ? null : raw.match(ITEM)
    const n = h?.[1] ?? m?.[1]
    out.push({ text: raw, start: pos, item: !!(m || h), number: n ? Number(n) : null, heading: !!h, indent: raw.length - raw.trimStart().length })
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
    /* Systems of medicine and practice, not businesses (rules-v2: "Siddha offers a range…"). */
    "siddha", "unani", "homeopathy", "homoeopathy", "naturopathy", "yoga", "pranayama", "panchakarma",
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
  /* rules-v2: international marketplaces the baseline answers named. */
  ["ebay", "ebay.com"],
  ["joom", "joom.com"],
  ["ubuy", "ubuy.com"],
  ["etsy", "etsy.com"],
  ["snapdeal", "snapdeal.com"],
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

/** Bullet lead: "* **Name:** …", "1. Name – …", "- [Name](url)", OpenAI's link card "– Brand](url)". */
const LEAD = /^\s{0,6}(?:[-*•–]|(\d{1,2})[.)])\s+(?:\*\*|__)?\[?(?:\*\*|__)?([^*_:\n–—|(\[\]]{2,80}?)(?:\*\*|__)?\s*(\]|[:–—|(]|\s-\s|$)/

/** Headings whose bullets are advice, formats or comparisons — never brand names. */
const ADVICE_HEADING =
  /\b(tips?|how to|choos\w*|look(?:ing)? for|consider\w*|formats?|key (?:factors|things|considerations)|buying|checklist|guide|important|notes?|precautions?|summary|conclusion|why|what to|benefits|faq|questions|bottom line|final thoughts|takeaways?|cautions?|safety|side effects|steps?)\b/i
/** Words that open an instruction ("Check the Ingredients", "Avoid …", "Look Beyond the Label"). */
const ADVICE_VERBS = new Set(
  "check look avoid understand ensure choose consider use read verify compare opt prefer buy test start keep apply try rather go prioritize prioritise seek ask watch beware skip pick search shop find make get combine store patch mix add do don't".split(" ")
)
/** Labels that describe a brand rather than name one. */
const ATTRIBUTE_FIRST = new Set("what why how where when who which overview offerings offering best key top price pricing signature focus highlights specialty speciality known products availability philosophy approach note pros cons standout ideal".split(" "))
/** Words that only ever appear in an attribute label, never in a brand's name. */
const ATTRIBUTE_WORDS = new Set("vibe focus approach philosophy highlights overview offerings specialty speciality verdict takeaway standout".split(" "))
/** The last word of a category, not of a name ("Indian Grocery Stores", "Corporate Retreats"). */
const GENERIC_HEADS = new Set(
  (
    "brands labels stores shops retailers markets marketplaces practices workshops sessions retreats programs programmes centers centres clinics hospitals " +
    "agencies platforms formats providers options alternatives products websites sites apps communities courses schools resources tips ideas benefits " +
    "ingredients steps methods types grade grades kits tie-ups lunch-and-learns services solutions chains pharmacies outlets sellers makers manufacturers " +
    "companies players guides guidelines considerations factors pages blends ranges lines categories collections packages classes events experts doctors " +
    "practitioners therapists sources directories listings " +
    /* Product types: "### 3. Eco-Friendly Herbal Shampoo Bars" is a category, its bullets are brands. */
    "shampoos bars soaps oils powders washes cleansers creams lotions packs teas scrubs masks serums balms tablets capsules supplements remedies hampers boxes"
  ).split(" ")
)
/** "BOT Cosmetic & Wellness" is one name: "&" before one of these words does not join two names. */
const JOIN_TAIL = new Set("wellness care co co. company sons beauty naturals herbals organics botanicals spa living lifestyle health herbs essentials cosmetics".split(" "))
/** Lower-case words allowed inside a name ("Bringadi by Kama", "House of Veda", "Roots & Herbs"). */
const CONNECTORS = new Set(["&", "and", "of", "by", "de", "la", "du", "n", "'n'", "+"])

/** Does this phrase read as a proper name, not a heading, instruction or category? */
export function isNameLike(raw: string): boolean {
  const name = raw.trim()
  const words = name.split(/\s+/)
  const lower = name.toLowerCase()
  if (name.length < 2 || words.length > 4) return false
  if (!/^(?:[\p{Lu}\d]|[a-z][\p{Lu}])/u.test(name)) return false
  if (/\bvs\.?(?:\s|$)|\bversus\b/i.test(name)) return false
  if (NOT_A_BRAND.has(lower) || words.every((w) => NOT_A_BRAND.has(w.toLowerCase()))) return false
  const first = words[0].toLowerCase().replace(/[^a-z']/g, "")
  if (ADVICE_VERBS.has(first) || ATTRIBUTE_FIRST.has(first)) return false
  /* "The Vibe", "The Routine Focus": Gemini's attribute labels. */
  if (words.some((w) => ATTRIBUTE_WORDS.has(w.toLowerCase()))) return false
  if (/^(step|tip|day|week|option|method)\s*\d*$/i.test(words[0])) return false
  /* A category or product-type word anywhere ("Brands Using Standardization", "Herbal Shampoo Bars"). */
  if (words.some((w) => GENERIC_HEADS.has(w.toLowerCase().replace(/[^a-z-]/g, "")))) return false
  /* Every word capitalised (or a connector); "The" only first. */
  return words.every((w, i) => /^(?:[\p{Lu}\d]|[a-z][\p{Lu}])/u.test(w) || CONNECTORS.has(w.toLowerCase()) || (i === 0 && w === "The"))
}

/** Tidy a captured lead: parentheses, quotes, possessives, link residue. */
function tidy(raw: string): string {
  let name = raw.replace(/\s+/g, " ").replace(/\s*\([^)]*\)?\s*$/, "").replace(/[\]\[*_"“”]+/g, "").trim().replace(/[.,;:]+$/, "").trim()
  /* "Forest Essentials' Bhringraj oil" → the brand; "Guleria's Ayurveda Mentorship" stays whole (a name). */
  const pos = name.match(/^(.+?)['’]s?\s+(.*)$/)
  if (pos && /(?:^|\s)[a-z]/.test(pos[2])) name = pos[1].trim()
  return name
}

/** "Amazon & eBay", "Sat Nam / Seyfried" → each name, but only when every part is one. */
function splitJoined(name: string): string[] {
  const parts = name
    .split(/\s*\/\s*/)
    .flatMap((seg) => {
      const amp = seg.split(/\s+&\s+/)
      /* "BOT Cosmetic & Wellness", "Roots & Herbs": an ampersand before a generic word joins one name. */
      return amp.length === 2 && JOIN_TAIL.has(amp[1].toLowerCase()) ? [seg] : amp
    })
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length < 2) return [name]
  return parts.every(isNameLike) ? parts : []
}

/**
 * Leading names of list items and numbered headings that read as proper names and are not known.
 * Headings set the section: a brand heading's bullets describe it; an advice heading's bullets are
 * advice; a category heading's bullets ("### Corporate Wellness Agencies" → "* **Sarveda:** …")
 * name brands. Bullets indented under an accepted name are its attributes.
 */
export function discoverNames(text: string, known: string[]): Discovered[] {
  const t = (text ?? "").normalize("NFKC")
  const knownRe = known.map((k) => nameRegex(k, "iu")).filter(Boolean) as RegExp[]
  const isKnown = (n: string) => knownRe.some((r) => r.test(n))
  const out: Discovered[] = []
  const seen = new Set<string>()
  let section: "brand" | "advice" | "category" | null = null
  let nameIndent: number | null = null
  const add = (name: string, line: Line, at: number, quote?: string) => {
    const lower = name.toLowerCase()
    if (seen.has(lower) || isKnown(name)) return false
    seen.add(lower)
    const i = line.text.indexOf(name, Math.max(0, at - line.start))
    const start = line.start + (i >= 0 ? i : 0)
    out.push({ name, rank: line.number, quote: (quote ?? line.text.trim()).slice(0, 400), start, end: start + name.length, marketplace: MARKETPLACES.has(lower), method: "list" })
    return true
  }
  const lines = linesOf(t)
  for (const [li, line] of lines.entries()) {
    if (line.heading) {
      const raw = line.text.replace(HEADING, "").replace(/[*_]/g, "").trim()
      nameIndent = null
      if (ADVICE_HEADING.test(raw)) {
        section = "advice"
        continue
      }
      const name = tidy(raw)
      const parts = isKnown(name) ? [name] : splitJoined(name)
      if (parts.length && parts.every(isNameLike)) {
        section = "brand"
        /* The heading alone says little; its first line of text is the evidence of what it is. */
        const next = lines.slice(li + 1).find((l) => l.text.trim() && !l.heading)
        const quote = `${raw}${next ? ` — ${next.text.trim().replace(/^[-*•]\s+/, "")}` : ""}`
        for (const p of parts) add(p, line, line.start, quote)
      } else section = "category"
      continue
    }
    if (!line.item) continue
    /* Nested means at least two spaces deeper (a stray leading space on a link card is not nesting). */
    if (nameIndent != null && line.indent >= nameIndent + 2) continue
    nameIndent = null
    if (section === "brand" || section === "advice") continue
    const m = line.text.match(LEAD)
    if (!m) continue
    const name = tidy(m[2])
    if (!name) continue
    if (isKnown(name)) {
      nameIndent = line.indent
      continue
    }
    const parts = splitJoined(name)
    if (!parts.length || !parts.every(isNameLike)) continue
    let accepted = false
    for (const p of parts) accepted = add(p, line, line.start + line.text.indexOf(m[2])) || accepted
    if (accepted) nameIndent = line.indent
  }
  return out
}

/* ── Discovery in ordinary sentences ───────────────────────────────────────────────────────────

   Answers also name brands in prose: "brands such as Kama Ayurveda and Just Herbs", "you could try
   Soulflower", "Kama Ayurveda offers…". Only these three shapes are read — a capitalised word on
   its own is not a brand — and every name keeps its sentence as evidence for a person to judge. */

/** A proper-name phrase: up to four capitalised words ("Kama Ayurveda", "The Body Chakra", "Tata 1mg"), optionally in bold. */
/* A word may hold an inner dot ("Dr.Rashmi", "1mg.com") but never ends on one, so a name cannot
   run across a sentence end ("…with Ayurveda. Himalaya offers…" → "Himalaya"). */
const PROPER = /^\s*(?:\*\*|__)?((?:[\p{Lu}\d][\p{L}\d'’-]*(?:\.[\p{L}\d]+)*)(?:\s+(?:&\s+)?(?:[\p{Lu}\d][\p{L}\d'’-]*(?:\.[\p{L}\d]+)*)){0,3})/u
/** "brands such as A, B and C" — the series after it is split on commas, "and", "or". */
const SERIES_CUE = /\b(?:brands?|labels?|companies|makers|names|options|players|retailers|stores|sellers)\b(?:\s+\w+){0,2}?\s+(?:such as|like|including|include|includes|are)\s*:?\s*/gi
/** "try A", "consider A": a recommendation of the one name that follows. */
const SINGLE_CUE = /\b(?:try|consider|check out|recommend(?:ed)?|explore|look at)\s+/gi
/** "A offers…", "A is a brand…": a neutral mention of the name before it. */
const AFTER_CUE = /(?:\*\*|__)?((?:[\p{Lu}\d][\p{L}\d'’-]*(?:\.[\p{L}\d]+)*)(?:\s+(?:&\s+)?(?:[\p{Lu}\d][\p{L}\d'’-]*(?:\.[\p{L}\d]+)*)){0,3})(?:\*\*|__)?\s+(?:offers|sells|makes|has a (?:range|line)|is known for|is an? (?:popular |well[- ]known |premium |small |emerging |Indian |Ayurvedic |natural |herbal )*(?:brand|company|label|maker))\b/gu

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
  /* A shorter form of a known or listed name ("WOW" beside "WOW Skin Science") is that name, not a new one. */
  const knownLower = known.map((k) => k.toLowerCase())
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
    if (!isNameLike(name)) return
    if (knownLower.some((k) => k.startsWith(`${lower} `))) return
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

/**
 * What kind of entity a discovered name most likely is, from the name and the words describing it:
 * a commercial brand ("direct"), a marketplace or retailer, a service (clinic, retreat, school,
 * workshop provider) or a publisher. A suggestion for the person deciding, never a verdict; null
 * when nothing says.
 */
export type SuggestedKind = "direct" | "marketplace" | "service" | "publisher"
const SERVICE_NAME = /\b(clinic|hospital|wellness cent(?:er|re)|cent(?:er|re)|retreat|resort|academy|school|institute|college|university|ashram|trust|foundation|mentorship|coaching|spa|vaidyasala|vaidya sala|nursing home|therapy)\b/i
const MARKET_DESC = /\b(marketplace|online retailer|retailer|e-?commerce|grocery|supermarket|pharmacy|chemist|stockists?|distributors?|stores? (?:like|such as)|online store|beauty retailer|health food store|co-?ops?)\b/i
const SERVICE_DESC = /\b(clinic|hospital|wellness cent(?:er|re)|retreat|resort|academy|school|institute|courses?|workshops?|programs?|programmes?|coaching|mentorship|sessions|speakers?|seminars|consultations?|practitioners|treatments?|therapies)\b/i
const PUBLISHER_DESC = /\b(blog|magazine|publication|articles?|newsletter|podcast|youtube channel|news|journal|publishes)\b/i
const BRAND_DESC = /\b(brand|label|maker|manufacturer|d2c|products?|range|line|oils?|powders?|shampoos?|soaps?|cleansers?|ubtan|face (?:wash|pack)|skincare|skin care|hair ?care|cosmetics?|formulations?|kits?|hampers?)\b/i

export function suggestKind(name: string, quote: string | null): SuggestedKind | null {
  const lower = name.toLowerCase()
  if (MARKETPLACES.has(lower) || MARKETPLACES.has(lower.split(" ")[0]) || /\b(stores?|mart|bazaar|grocery|chemists?)\b/i.test(name)) return "marketplace"
  if (SERVICE_NAME.test(name)) return "service"
  /* The words right after the name describe it ("**Sarveda:** Offers curated corporate wellness programs…"). */
  const q = quote ?? ""
  const at = q.toLowerCase().indexOf(lower)
  const desc = (at >= 0 ? q.slice(at + name.length) : q).slice(0, 160)
  const first = [
    ["marketplace", desc.search(MARKET_DESC)],
    ["service", desc.search(SERVICE_DESC)],
    ["publisher", desc.search(PUBLISHER_DESC)],
    ["direct", desc.search(BRAND_DESC)],
  ]
    .filter(([, i]) => (i as number) >= 0)
    .sort((a, b) => (a[1] as number) - (b[1] as number))[0]
  return first ? (first[0] as SuggestedKind) : null
}

/** A cited host whose name contains the candidate's letters — a hint to check, never a verification. */
export function domainHints(name: string, hosts: string[]): string[] {
  const compact = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "")
  if (compact.length < 5) return []
  return [...new Set(hosts.filter((h) => h.replace(/[^a-z0-9]/g, "").includes(compact)))]
}
