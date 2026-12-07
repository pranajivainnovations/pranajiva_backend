import { isNavigation, type SourceLabel } from "./sources"

/**
 * Recommended GEO tasks, worked out by rules from what is already stored: the answers and their
 * effective verdicts, the citations, competitor mentions, reviewed claims and the site's own page
 * inventory (seo.pages, from the SEO monitor). Nothing is fetched, written to the CMS or published.
 *
 * Every task carries its evidence: the answers behind it (engine, question, excerpt) and the
 * websites cited instead. Before proposing a new page the site's pages are searched for the
 * question's words: a page that already covers it is the task's target ("improve"), a page that
 * may cover it is listed for a person to check, and only with no match is a new page proposed. If
 * the page inventory is empty the target is "unknown" — never assumed missing.
 *
 * External authority, marketplace and community tasks are hypotheses about where AI engines look,
 * not proof of cause; each says so, and none proposes paid placement, fabricated reviews or outreach
 * on PranaJiva's behalf.
 *
 * Priority (spec §7): 1 = the commercial question PJ-07, exact composition PJ-11, factual conflicts
 * and brand confusion; 2 = other product, ingredient and ritual questions, marketplaces, geography;
 * 3 = corporate, competitor-discovery and community.
 */

/**
 * opps-v2 (3 Dec 2026), from validating opps-v1 against the 50 baseline answers: pages are matched
 * by a relevance score (page type, question intent, where and how rare the matched words are) with
 * a minimum confidence, and policy / contact / utility pages never qualify; authority tasks are
 * consolidated (brand websites fold into their brand, editorial sources group unless strong,
 * marketplaces become one channel decision, map and search links are not sources); and the API
 * baseline and consumer-app captures are generated as separate cohorts.
 */
/** opps-v3 (3 Dec 2026): opps-v2 unchanged, plus indexing_gap tasks from question coverage (coverage.ts). */
export const GENERATOR_VERSION = "opps-v3"
/** Versions whose rules the current one still applies unchanged: a task of these that is not found any more was not found, not re-ruled. */
export const COMPATIBLE_VERSIONS = ["opps-v2", "opps-v3"]

export interface OppAnswer {
  /** False for a capture whose source list is incomplete: its citations cannot be counted. */
  citationsKnown?: boolean
  requestId: string
  runId: string
  provider: string
  mode: string
  promptKey: string
  promptText: string
  category: string
  branded: boolean
  /** Effective verdict: brand / other / unclear / null (absent). */
  entity: string | null
  citesOwn: boolean
  market: string | null
  excerpt: string
}

export interface OppCitation {
  requestId: string
  host: string
  url: string
  kind: "inline" | "source" | "text_link"
  title: string | null
  label: SourceLabel
  /** When the host is a brand's own website (verified domain, or by its name): that brand. */
  brand?: string | null
}

export interface OppPage {
  url: string
  status: number | null
  title: string | null
  description: string | null
  robots: string | null
  inSitemap: boolean
  words: number | null
  /** h1–h3 and main-text excerpt from the daily crawl (3C); used only when matching with { content: true }. */
  headings?: string[]
  excerpt?: string | null
}

export interface OppClaim {
  claimId: string
  requestId: string
  claimType: string
  normalized: string
  verdict: string
  severity: string
  reason: string
  quote: string
}

export interface OppMention {
  requestId: string
  name: string
  kind: string
  entityType: string
}

export interface Evidence {
  answers: Array<{ requestId: string; runId: string; provider: string; mode: string; promptKey: string; excerpt: string; verdict: string | null }>
  sources: Array<{ host: string; label: SourceLabel; answers: number; urls: string[] }>
  pages?: Array<{ url: string; title: string | null; matched: string[]; indexable: boolean; pageType?: PageType; confidence?: number }>
  /** Which measurement the evidence comes from: the API baseline or consumer-app captures. Never both. */
  cohort?: Cohort
  competitors?: Array<{ name: string; answers: number }>
  claims?: Array<{ claimId: string; requestId: string; quote: string; verdict: string; reason: string }>
  /** Provider-specific gaps: the answers from engines that DID recognise PranaJiva, and what they cited. */
  contrast?: Array<{ requestId: string; runId: string; provider: string; mode: string; promptKey: string; excerpt: string; verdict: string | null; cited: string[] }>
}

/**
 * What kind of gap a task closes (owner's classification, 2 December 2026):
 *   common_gap       every engine that answered misses PranaJiva on the question
 *   provider_gap     at least one engine recognises PranaJiva and another does not: investigate why
 *   citation_gap     PranaJiva is named but pranajiva.in is not cited
 *   recognition_gap  the name is read as something else (Putranjiva, a Sanskrit term, the Italian studio)
 *   authority_gap    competitors, or third-party websites, are consistently put forward or cited instead
 * plus commercial_availability (marketplaces), geography (answers for another country) and
 * unresolved_claim (statements conflicting with approved facts). Where the fix lands (an existing
 * page, a new page, a technical fix, outside the website) is target_kind, kept apart from the gap.
 */
export type GapType = "common_gap" | "provider_gap" | "citation_gap" | "recognition_gap" | "authority_gap" | "commercial_availability" | "geography" | "unresolved_claim" | "indexing_gap"

export interface Opportunity {
  ruleKey: string
  promptKeys: string[]
  category: string | null
  gapType: GapType
  targetKind: "existing" | "new" | "external" | "technical" | "unknown"
  targetUrl: string | null
  title: string
  action: string
  rationale: string
  humanCheck: string
  evidence: Evidence
  priority: 1 | 2 | 3
}

/* ── Matching a question to the site's pages ────────────────────────────────────────────────── */

/** Words that say nothing about the topic on this site (every page is Ayurvedic and herbal). */
const STOP = new Set(
  (
    "a an the and or of for to in on at by with from is are was be can i my me you your how what which where who why when do does it its " +
    "this that these those some any about into than there their them they we our us traditional traditionally ayurvedic ayurveda herbal brand brands " +
    "indian india products product offer offers buy use used uses using difference between home create learn arrange worth exploring emerging " +
    "complete self care companies company teams team pranajiva prana jiva routine routines"
  ).split(/\s+/)
)

const stem = (w: string) => (w.length > 4 && w.endsWith("es") && !w.endsWith("ses") ? w.slice(0, -2) : w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w)

export function keywords(question: string): string[] {
  return [
    ...new Set(
      question
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^a-z0-9\s-]/g, " ")
        .split(/[\s-]+/)
        .filter((w) => w.length > 2 && !STOP.has(w))
        .map(stem)
    ),
  ]
}

const indexable = (p: OppPage) => (p.status ?? 0) === 200 && !/noindex/i.test(p.robots ?? "")

export type Cohort = "api" | "app"

/** What a page is, from its address. Utility pages (policies, contact, cart, tools) never answer a question. */
export type PageType = "home" | "product" | "catalogue" | "ritual" | "ingredient" | "article" | "topic" | "corporate" | "brand" | "tool" | "utility" | "other"

export function pageType(url: string): { type: PageType; hub: boolean } {
  let path = "/"
  try {
    path = new URL(url).pathname.toLowerCase().replace(/\/+$/, "") || "/"
  } catch {
    return { type: "other", hub: false }
  }
  const segs = path.split("/").filter(Boolean)
  const hub = segs.length === 1
  if (path === "/") return { type: "home", hub: true }
  if (/(^|\/|-)(privacy|terms|policy|policies|shipping|returns?|refunds?|contact|cart|checkout|account|login|signup|sample|search|sitemap|editorial-policy|disclaimer|cookies?)(-|\/|$)/.test(path)) return { type: "utility", hub }
  if (/(tracker|quiz|calculator)/.test(path) || segs[0] === "knowledge" && segs[1] === "author") return { type: "tool", hub }
  if (segs[0] === "shop") return { type: hub ? "catalogue" : "product", hub }
  if (segs[0] === "collections" || segs[0] === "categories") return { type: "catalogue", hub }
  if (segs[0] === "rituals") return { type: "ritual", hub }
  if (segs[0] === "ingredients") return { type: "ingredient", hub }
  if (segs[0] === "knowledge") return { type: segs[1] === "topic" || segs[1] === "for" || hub ? "topic" : "article", hub: hub || segs[1] === "topic" || segs[1] === "for" }
  if (segs[0].startsWith("corporate")) return { type: "corporate", hub: false }
  if (segs[0] === "about" || segs[0] === "journey") return { type: "brand", hub: false }
  return { type: "other", hub }
}

/** Which page types can answer a question of each category: the best fit, then acceptable ones. */
const INTENT: Record<string, { primary: PageType[]; secondary: PageType[] }> = {
  product: { primary: ["product"], secondary: ["catalogue", "ritual", "ingredient"] },
  ingredient: { primary: ["ingredient"], secondary: ["article", "ritual", "topic", "product"] },
  ritual: { primary: ["ritual"], secondary: ["article", "topic", "ingredient", "product"] },
  corporate: { primary: ["corporate"], secondary: ["product"] },
  competitor: { primary: ["brand", "catalogue"], secondary: ["ritual", "topic"] },
  brand: { primary: ["brand"], secondary: ["catalogue"] },
}
const NEVER: PageType[] = ["utility", "tool", "home", "other"]

/** The site's own words for the same thing ("shampoo" ↔ "hair cleanse"). */
const SYNONYMS: Record<string, string[]> = {
  shampoo: ["hair-cleanse", "cleanse", "cleansing", "hair-wash"],
  wash: ["cleanse", "cleansing"],
  sesame: ["til", "tila"],
  oil: ["tila"],
  bath: ["snan", "bathe", "bathing"],
  workshop: ["wellness", "session"],
  session: ["workshop", "wellness"],
  dinacharya: ["daily-routine", "routine"],
  ritucharya: ["daily-routine", "season"],
  gifting: ["gift", "hamper"],
  powder: ["powder"],
}

/** Confidence needed to call a page the place to improve; below PARTIAL it is not shown at all. */
export const PAGE_CONFIDENCE = 0.5
export const PAGE_PARTIAL = 0.25

interface PageFields {
  slug: Set<string>
  slugJoined: string
  title: Set<string>
  desc: Set<string>
  head: Set<string>
  body: Set<string>
  type: ReturnType<typeof pageType>
}
const EMPTY = new Set<string>()
const tok = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).map(stem))

/* A page's word sets, worked out once per page object and reused by every later match against it.
   The weekly report matches several hundred phrases against the same pages; re-splitting each page's
   text (up to 3,000 characters) on every call held the event loop long enough to crash the process
   (7 Dec 2026). Page objects are loaded fresh per request and never changed after loading. */
const FIELDS = new WeakMap<OppPage, { meta?: PageFields; content?: PageFields }>()
function pageFields(p: OppPage, content: boolean): PageFields {
  let e = FIELDS.get(p)
  if (!e) FIELDS.set(p, (e = {}))
  if (!e.meta) {
    let slug = ""
    try {
      slug = new URL(p.url).pathname
    } catch {
      slug = p.url
    }
    e.meta = { slug: tok(slug), slugJoined: slug.toLowerCase(), title: tok(p.title ?? ""), desc: tok(p.description ?? ""), head: EMPTY, body: EMPTY, type: pageType(p.url) }
  }
  if (!content) return e.meta
  return (e.content ??= { ...e.meta, head: tok((p.headings ?? []).join(" ")), body: tok(p.excerpt ?? "") })
}

export interface PageMatch extends OppPage {
  matched: string[]
  pageType: PageType
  confidence: number
}

/**
 * Pages scored for a question: how much of the question's meaning (keywords weighted by how rare
 * they are on the site) the page's address and title carry — its description counts for less —
 * adjusted for whether that kind of page can answer that kind of question. Policy, contact, cart
 * and tool pages never qualify. Strong = at or above PAGE_CONFIDENCE (the page to improve); partial
 * = listed for a person to check. The more specific page wins a near tie.
 */
export function matchPages(question: string, pages: OppPage[], category = "product", opts: { content?: boolean } = {}): { strong: PageMatch[]; partial: PageMatch[] } {
  const kw = keywords(question)
  if (!kw.length) return { strong: [], partial: [] }
  const intent = INTENT[category] ?? INTENT.product
  const content = opts.content === true
  const F = pages.map((p) => ({ p, f: pageFields(p, content) }))
  /* Each keyword's spellings (itself and the site's synonyms), stemmed once per call rather than per page. */
  const forms = new Map(kw.map((k) => [k, [k, ...(SYNONYMS[k] ?? [])].map((w) => ({ joined: w.includes("-"), w, s: stem(w) }))]))
  const has = (f: PageFields, k: string, where: "slug" | "title" | "desc" | "head" | "body") =>
    forms.get(k)!.some(({ joined, w, s }) => (joined ? where === "slug" && f.slugJoined.includes(w) : f[where].has(s)))
  /* Without { content } the head and body sets are empty, so scoring is exactly the metadata-only scoring. */
  const anywhere = (f: PageFields, k: string) => has(f, k, "slug") || has(f, k, "title") || has(f, k, "desc") || has(f, k, "head") || has(f, k, "body")
  const strength = (f: PageFields, k: string) =>
    has(f, k, "slug") || has(f, k, "title") ? 1 : has(f, k, "head") ? 0.8 : has(f, k, "desc") ? 0.35 : has(f, k, "body") ? 0.25 : 0
  /* Rarity across the site: a word on every page ("ritual", "powder") says less than "beetroot". A
     word on no page at all ("alternatives", "cosmetic") cannot tell pages apart: it is left out of
     the weighing and costs every page a little confidence instead. */
  /* Rarity is judged on address, title, description and headings only: running text mentions most
     products somewhere, and counting it would make every specific word look common (measured on the
     owner-reviewed targets: 17/20 with body text in the rarity, 19/20 without). */
  const df = new Map(kw.map((k) => [k, F.filter(({ f }) => has(f, k, "slug") || has(f, k, "title") || has(f, k, "desc") || has(f, k, "head")).length]))
  const weight = new Map(kw.map((k) => [k, df.get(k) ? Math.log(1 + pages.length / df.get(k)!) : 0]))
  const total = kw.reduce((n, k) => n + (weight.get(k) ?? 0), 0) || 1
  const unknownPenalty = Math.pow(0.9, kw.filter((k) => !df.get(k)).length)
  const scored: PageMatch[] = []
  for (const { p, f } of F) {
    const { type, hub } = f.type
    if (NEVER.includes(type)) continue
    const matched = kw.filter((k) => anywhere(f, k))
    if (!matched.length) continue
    const raw = kw.reduce((n, k) => n + (weight.get(k) ?? 0) * strength(f, k), 0) / total
    const fit = intent.primary.includes(type) ? 1.15 : intent.secondary.includes(type) ? 0.85 : 0.45
    let confidence = Math.round(Math.min(1, raw * fit * (hub ? 0.85 : 1) * unknownPenalty) * 100) / 100
    /* One common word is never enough to call a page the answer ("powder" on a hair-powder page for a
       beetroot face-pack question): it needs two of the question's words, or one that is rare here. */
    const specific = matched.some((k) => (df.get(k) ?? 0) <= pages.length * 0.25)
    if (matched.length < 2 && !specific) confidence = Math.min(confidence, Math.round((PAGE_CONFIDENCE - 0.01) * 100) / 100)
    if (confidence < PAGE_PARTIAL) continue
    scored.push({ ...p, matched, pageType: type, confidence })
  }
  scored.sort((a, b) => b.confidence - a.confidence || Number(indexable(b)) - Number(indexable(a)) || b.url.length - a.url.length)
  return { strong: scored.filter((p) => p.confidence >= PAGE_CONFIDENCE).slice(0, 3), partial: scored.filter((p) => p.confidence < PAGE_CONFIDENCE).slice(0, 3) }
}

/* ── Priority ───────────────────────────────────────────────────────────────────────────────── */

/**
 * Where to start when one engine misses PranaJiva and another does not. These describe how each
 * engine is publicly understood to find web sources; they are starting points to check, not causes.
 */
export function engineHint(engine: string): string {
  const e = engine.toLowerCase()
  if (e.includes("gemini"))
    return "Gemini grounds its answers on Google Search: check in Google Search Console that the relevant PranaJiva page is indexed and eligible (URL inspection), that its structured data is valid, and that Merchant Center and Business Profile list PranaJiva for India."
  if (e.includes("openai") || e.includes("chatgpt"))
    return "ChatGPT's web search is reported to draw largely on Bing's index: check in Bing Webmaster Tools that the relevant PranaJiva page is indexed, and submit it through IndexNow."
  if (e.includes("perplexity")) return "Perplexity runs its own crawler and index: check that PerplexityBot is not blocked in robots.txt and that the relevant page loads without scripts."
  if (e.includes("claude") || e.includes("anthropic")) return "Claude's web search uses its own search provider: check that Claude's crawlers are not blocked in robots.txt and that the page states the answer plainly."
  if (e.includes("copilot")) return "Copilot answers from Bing: check Bing Webmaster Tools indexing and submit the page through IndexNow."
  return "Check that the relevant PranaJiva page is indexed and crawlable for this engine."
}

export function priorityFor(promptKey: string, category: string): 1 | 2 | 3 {
  if (promptKey === "PJ-07" || promptKey === "PJ-11") return 1
  if (category === "product" || category === "ingredient" || category === "ritual") return 2
  return 3
}

/* ── The rules ──────────────────────────────────────────────────────────────────────────────── */

const EXCERPT = 240
const short = (s: string) => (s.length > EXCERPT ? `${s.slice(0, EXCERPT - 1)}…` : s)

function answerEv(a: OppAnswer) {
  return { requestId: a.requestId, runId: a.runId, provider: a.provider, mode: a.mode, promptKey: a.promptKey, excerpt: short(a.excerpt), verdict: a.entity }
}

function sourcesFor(requestIds: Set<string>, citations: OppCitation[], exclude: SourceLabel[] = ["owned"]) {
  const by = new Map<string, { host: string; label: SourceLabel; answers: Set<string>; urls: Set<string> }>()
  for (const c of citations) {
    if (!requestIds.has(c.requestId) || c.kind === "text_link" || exclude.includes(c.label) || isNavigation(c.url)) continue
    const e = by.get(c.host) ?? { host: c.host, label: c.label, answers: new Set<string>(), urls: new Set<string>() }
    e.answers.add(c.requestId)
    if (c.kind === "inline" && !c.url.includes("vertexaisearch.cloud.google.com")) e.urls.add(c.url)
    by.set(c.host, e)
  }
  return [...by.values()]
    .map((e) => ({ host: e.host, label: e.label, answers: e.answers.size, urls: [...e.urls].slice(0, 5) }))
    .sort((a, b) => b.answers - a.answers || a.host.localeCompare(b.host))
}

export function generateOpportunities(input: {
  answers: OppAnswer[]
  citations: OppCitation[]
  mentions: OppMention[]
  claims: OppClaim[]
  pages: OppPage[]
  siteBase: string
  /** The measurement these answers belong to. Call once per cohort: API and app answers are never mixed. */
  cohort?: Cohort
}): Opportunity[] {
  const out: Opportunity[] = []
  const { answers, citations, mentions, claims, pages } = input
  const usable = answers.filter((a) => a.excerpt.trim())
  const byPrompt = new Map<string, OppAnswer[]>()
  for (const a of usable) byPrompt.set(a.promptKey, [...(byPrompt.get(a.promptKey) ?? []), a])
  const inventory = pages.length > 0

  const engineOf = (a: OppAnswer) => a.provider
  const competitorsIn = (ids: Set<string>) => {
    const comp = new Map<string, number>()
    for (const m of mentions) if (ids.has(m.requestId) && (m.entityType === "competitor" || m.entityType === "candidate") && m.kind === "recommended") comp.set(m.name, (comp.get(m.name) ?? 0) + 1)
    return [...comp.entries()].map(([name, n]) => ({ name, answers: n })).sort((a, b) => b.answers - a.answers).slice(0, 8)
  }
  /** Where the fix lands for a question: improve a page, fix indexing, a new page, or unknown without a page list. */
  const landing = (question: string, category: string): Pick<Opportunity, "targetKind" | "targetUrl" | "action" | "humanCheck"> & { pageEv: Evidence["pages"] } => {
    const { strong, partial } = inventory ? matchPages(question, pages, category) : { strong: [], partial: [] }
    const target = strong.find(indexable) ?? strong[0] ?? null
    const pageEv = [...strong, ...partial].map((p) => ({ url: p.url, title: p.title, matched: p.matched, indexable: indexable(p), pageType: p.pageType, confidence: p.confidence }))
    if (!inventory)
      return { pageEv, targetKind: "unknown", targetUrl: null, action: "Run the SEO check so OPS has the site's page list, then generate again. Until then it is not known whether a page already answers this.", humanCheck: "Search the site for a page that answers this question before writing anything new." }
    if (target && !indexable(target))
      return { pageEv, targetKind: "technical", targetUrl: target.url, action: `Make ${target.url} indexable (status ${target.status ?? "unknown"}${/noindex/i.test(target.robots ?? "") ? ", noindex" : ""}) and include it in the sitemap; then submit it through IndexNow.`, humanCheck: "Confirm the page should be public and that its wording answers the question." }
    if (target)
      return { pageEv, targetKind: "existing", targetUrl: target.url, action: `Improve the existing page rather than writing a new one: answer “${question}” plainly near the top, name the specific herbs, steps or products, add a short FAQ with the same wording, and keep facts sourced.${target.inSitemap ? "" : " Add it to the sitemap."} Then submit it through IndexNow.`, humanCheck: `Read the current wording of ${target.url}: does it already answer the question directly? Matched on its address, title and description only (${target.matched.join(", ")}; ${target.pageType} page, confidence ${Math.round(target.confidence * 100)}%), not on the page's full text.` }
    return { pageEv, targetKind: "new", targetUrl: null, action: partial.length ? `Check the possibly related pages first (${partial.map((p) => p.url).join(", ")}); if none answers it, draft a page that does — specific, sourced, with no claims beyond the approved facts.` : "Draft a page that answers the question directly — specific, sourced, with no claims beyond the approved facts. Not published automatically.", humanCheck: "Confirm the site has no page on this under another name, and that PranaJiva genuinely offers what the page would say." }
  }

  /* 1. Common gap: every engine that answered a non-branded question misses PranaJiva.
     2. Provider-specific gap: some engines recognise PranaJiva on the question and others do not. */
  for (const [key, list] of byPrompt) {
    const first = list[0]
    if (first.branded) continue
    const missing = list.filter((a) => a.entity !== "brand")
    if (!missing.length) continue
    const found = list.filter((a) => a.entity === "brand")
    const ids = new Set(missing.map((a) => a.requestId))
    const competing = sourcesFor(ids, citations)
    const competitors = competitorsIn(ids)
    const land = landing(first.promptText, first.category)
    if (!found.length) {
      const engines = [...new Set(missing.map(engineOf))].join(", ")
      out.push({
        ruleKey: `common:${key}`,
        promptKeys: [key],
        category: first.category,
        gapType: "common_gap",
        targetKind: land.targetKind,
        targetUrl: land.targetUrl,
        title:
          land.targetKind === "existing"
            ? `${key}: no engine names PranaJiva — strengthen ${land.targetUrl}`
            : land.targetKind === "new"
              ? `${key}: no engine names PranaJiva, and no page answers “${first.promptText}”`
              : `${key}: no engine names PranaJiva`,
        action: land.action,
        rationale: `All ${missing.length} answers to “${first.promptText}” (${engines}) miss PranaJiva.${competing.length ? ` They cite ${competing.slice(0, 3).map((s) => s.host).join(", ")} instead.` : ""}${competitors.length ? ` Brands put forward: ${competitors.slice(0, 4).map((c) => c.name).join(", ")}.` : ""}`,
        humanCheck: land.humanCheck,
        evidence: { answers: missing.map(answerEv), sources: competing.slice(0, 8), pages: land.pageEv, competitors },
        priority: priorityFor(key, first.category),
      })
      continue
    }
    for (const engine of [...new Set(missing.map(engineOf))]) {
      const mine = missing.filter((a) => engineOf(a) === engine)
      const mineIds = new Set(mine.map((a) => a.requestId))
      const mineSources = sourcesFor(mineIds, citations)
      const contrast = found.map((a) => ({ ...answerEv(a), cited: [...new Set(citations.filter((c) => c.requestId === a.requestId && c.kind === "inline").map((c) => c.url))].slice(0, 5) }))
      const ownCitedElsewhere = [...new Set(citations.filter((c) => found.some((f) => f.requestId === c.requestId) && c.kind === "inline" && c.label === "owned").map((c) => c.url))]
      const finders = [...new Set(found.map(engineOf))]
      out.push({
        ruleKey: `provider:${key}:${engine}`,
        promptKeys: [key],
        category: first.category,
        gapType: "provider_gap",
        targetKind: ownCitedElsewhere.length ? "existing" : land.targetKind,
        targetUrl: ownCitedElsewhere[0] ?? land.targetUrl,
        title: `${key}: ${finders.join(", ")} ${finders.length === 1 ? "names" : "name"} PranaJiva, ${engine} does not`,
        action: `${engineHint(engine)}${ownCitedElsewhere.length ? ` ${finders.join(", ")} found PranaJiva through ${ownCitedElsewhere.slice(0, 3).join(", ")} — start by checking ${ownCitedElsewhere.length === 1 ? "that page" : "those pages"} for ${engine}.` : ` ${land.action}`}`,
        rationale: `On “${first.promptText}”, ${found.length} answer(s) recognise PranaJiva but ${mine.length} from ${engine} do${mine.length === 1 ? "es" : ""} not.${mineSources.length ? ` ${engine} cites ${mineSources.slice(0, 3).map((s) => s.host).join(", ")} instead.` : ""} Why engines differ is a hypothesis to investigate, not a proven cause.`,
        humanCheck: "Compare the answers side by side (evidence below) before changing anything.",
        evidence: { answers: mine.map(answerEv), contrast, sources: mineSources.slice(0, 8), pages: land.pageEv, competitors: competitorsIn(mineIds) },
        priority: priorityFor(key, first.category),
      })
    }
  }

  /* 3. Recognition gap: the name read as something else, or left for review — per engine. */
  const confused = usable.filter((a) => a.entity === "other" || a.entity === "unclear")
  for (const engine of [...new Set(confused.map(engineOf))]) {
    const list = confused.filter((a) => engineOf(a) === engine)
    out.push({
      ruleKey: `recognition:${engine}`,
      promptKeys: [...new Set(list.map((a) => a.promptKey))].sort(),
      category: "brand",
      gapType: "recognition_gap",
      targetKind: "existing",
      targetUrl: `${input.siteBase}/about`,
      title: `${engine} confuses PranaJiva with something else`,
      action:
        "Strengthen who PranaJiva is: the same name, legal name and pranajiva.in everywhere; Organization schema with sameAs links to the official profiles; an About page that says plainly what the company sells and where it is; and, where they legitimately apply, Google Business Profile and Wikidata entries. Make clear it is not Putranjiva, a Sanskrit term or pranajiva.com.",
      rationale: `${list.length} answer(s) from ${engine} read the name as something else or could not tell.`,
      humanCheck: "Check each answer's verdict is right before acting; corrections on the answer page change these counts.",
      evidence: { answers: list.map(answerEv), sources: sourcesFor(new Set(list.map((a) => a.requestId)), citations) },
      priority: list.some((a) => a.branded) ? 1 : 2,
    })
  }

  /* 4a. Citation gap: PranaJiva named, pranajiva.in not cited — per engine. Captures whose source list is incomplete cannot count. */
  const notCited = usable.filter((a) => a.entity === "brand" && !a.citesOwn && a.citationsKnown !== false)
  for (const engine of [...new Set(notCited.map(engineOf))]) {
    const list = notCited.filter((a) => engineOf(a) === engine)
    const ids = new Set(list.map((a) => a.requestId))
    const cited = sourcesFor(ids, citations)
    out.push({
      ruleKey: `citation:${engine}`,
      promptKeys: [...new Set(list.map((a) => a.promptKey))].sort(),
      category: list.every((a) => a.branded) ? "brand" : null,
      gapType: "citation_gap",
      targetKind: "existing",
      targetUrl: input.siteBase,
      title: `${engine} names PranaJiva but cites other websites`,
      action: "Make the facts these answers state easy to cite on pranajiva.in: a clear About page, product pages with full composition, and llms.txt pointing at them. Check what the cited websites say about PranaJiva.",
      rationale: `${list.length} answer(s) from ${engine} recognise PranaJiva without citing pranajiva.in${cited.length ? `; they cite ${cited.slice(0, 3).map((s) => s.host).join(", ")}` : ""}.`,
      humanCheck: "If a cited website says something wrong about PranaJiva, that is a fact-review task too.",
      evidence: { answers: list.map(answerEv), sources: cited },
      priority: list.some((a) => !a.branded) ? 1 : 2,
    })
  }

  /* 4b. Authority gap (commercial competitors): one task per brand — its mentions where PranaJiva is
     missing and the citations of its own website together, in two or more answers. A brand's website
     is a competitor, never a "source engines trust". */
  const absent = new Set(usable.filter((a) => !a.branded && a.entity !== "brand").map((a) => a.requestId))
  const promptOfReq = new Map(usable.map((a) => [a.requestId, a]))
  const byComp = new Map<string, { name: string; reqs: Set<string>; viaSite: Set<string> }>()
  const brandKey = (n: string) => n.toLowerCase()
  for (const m of mentions)
    if (absent.has(m.requestId) && (m.entityType === "competitor" || m.entityType === "candidate") && (m.kind === "recommended" || m.kind === "cited_only")) {
      const e = byComp.get(brandKey(m.name)) ?? { name: m.name, reqs: new Set<string>(), viaSite: new Set<string>() }
      e.reqs.add(m.requestId)
      byComp.set(brandKey(m.name), e)
    }
  for (const c of citations)
    if (absent.has(c.requestId) && c.label === "competitor" && c.brand && c.kind !== "text_link" && !isNavigation(c.url)) {
      const e = byComp.get(brandKey(c.brand)) ?? { name: c.brand, reqs: new Set<string>(), viaSite: new Set<string>() }
      e.reqs.add(c.requestId)
      e.viaSite.add(c.host)
      byComp.set(brandKey(c.brand), e)
    }
  for (const { name, reqs, viaSite } of byComp.values()) {
    if (reqs.size < 2) continue
    const list = [...reqs].map((r) => promptOfReq.get(r)!).filter(Boolean)
    const keys = [...new Set(list.map((a) => a.promptKey))].sort()
    out.push({
      ruleKey: `authority:competitor:${brandKey(name)}`,
      promptKeys: keys,
      category: null,
      gapType: "authority_gap",
      targetKind: "external",
      targetUrl: null,
      title: `${name} is put forward where PranaJiva is missing`,
      action: `Study why engines choose ${name} for ${keys.join(", ")}: which of its pages and third-party mentions are cited, what it states that PranaJiva's pages do not (composition, origin, use), and where it is listed. Close the gaps with accurate PranaJiva content — never by imitating claims PranaJiva cannot evidence.`,
      rationale: `Put forward or cited in ${reqs.size} answers (${[...new Set(list.map(engineOf))].join(", ")}) where PranaJiva is not named${viaSite.size ? `, including citations of ${[...viaSite].join(", ")}` : ""}. A hypothesis about relative authority, not proof of cause.`,
      humanCheck: `Confirm it is a real, comparable brand (Competitors tab) before treating it as a benchmark${viaSite.size ? `; ${[...viaSite].join(", ")} is matched to ${name} by its name or verified domain — check in Sources` : ""}.`,
      evidence: { answers: list.map(answerEv), sources: sourcesFor(reqs, citations), competitors: [{ name, answers: reqs.size }] },
      priority: keys.some((k) => priorityFor(k, list.find((a) => a.promptKey === k)!.category) === 1) ? 1 : 2,
    })
  }

  /* 4c–e. Other websites cited where PranaJiva is missing, by kind. Brand websites are covered above. */
  const missingIds = absent
  const promptOf = promptOfReq
  /* Sprint 5: a same-name organisation (identity confusion) and a person-labelled navigation site are
     never authority targets. They stay in the evidence of recognition and citation tasks, where they matter. */
  const external = sourcesFor(missingIds, citations, ["owned", "competitor", "name_clash", "navigation"])
  const reqsOf = (host: string) => [...new Set(citations.filter((c) => c.host === host && missingIds.has(c.requestId) && c.kind !== "text_link" && !isNavigation(c.url)).map((c) => c.requestId))]
  const keysOf = (reqs: string[]) => [...new Set(reqs.map((r) => promptOf.get(r)!.promptKey))].sort()
  const enginesOf = (reqs: string[]) => [...new Set(reqs.map((r) => engineOf(promptOf.get(r)!)))]
  const prio = (reqs: string[]) => Math.min(...reqs.map((r) => priorityFor(promptOf.get(r)!.promptKey, promptOf.get(r)!.category))) as 1 | 2 | 3

  /* 4c. Marketplaces: one channel decision, every marketplace engines send buyers to, ranked. */
  const markets = external.filter((s) => s.label === "marketplace")
  if (markets.length) {
    const reqs = [...new Set(markets.flatMap((s) => reqsOf(s.host)))]
    out.push({
      ruleKey: "marketplaces",
      promptKeys: keysOf(reqs),
      category: "product",
      gapType: "commercial_availability",
      targetKind: "external",
      targetUrl: null,
      title: `AI engines send buyers to ${markets.length} marketplace${markets.length === 1 ? "" : "s"} where PranaJiva is not named`,
      action: `Decide which marketplaces fit PranaJiva's channel plan (margins, fulfilment, brand control): ${markets.map((s) => `${s.host} (${s.answers})`).join(", ")}. Where one does, list with the same names, composition and prices as pranajiva.in.`,
      rationale: `Marketplaces are cited in ${reqs.length} answer(s) where PranaJiva is missing. A hypothesis about where engines look for shopping answers — not proof that a listing would be cited.`,
      humanCheck: "Commercial decision for the owner; no listing is created from here.",
      evidence: { answers: reqs.map((r) => answerEv(promptOf.get(r)!)), sources: markets },
      priority: Math.min(prio(reqs), 2) as 1 | 2,
    })
  }

  /* 4d. Community channels with two or more answers. */
  for (const s of external.filter((x) => x.label === "community" && x.answers >= 2)) {
    const reqs = reqsOf(s.host)
    out.push({
      ruleKey: `community:${s.host}`,
      promptKeys: keysOf(reqs),
      category: null,
      gapType: "authority_gap",
      targetKind: "external",
      targetUrl: null,
      title: `${s.host} content is cited for these questions`,
      action: `Consider genuinely useful PranaJiva content on ${s.host} for these questions (how-to videos, answers in your own name). No posting on anyone else's behalf, no fake reviews.`,
      rationale: `Cited in ${s.answers} answer(s) where PranaJiva is missing. A hypothesis, not proof of cause.`,
      humanCheck: "Decide whether this channel is worth the effort.",
      evidence: { answers: reqs.map((r) => answerEv(promptOf.get(r)!)), sources: [s] },
      priority: 3,
    })
  }

  /* 4e. Publishers, institutions and unlabelled websites. A website gets its own task only when it is
     consistently cited — three or more answers, or by more than one engine — the rest are grouped by
     question category so a reviewer sees one list, not one task per website. One citation is not a pattern. */
  const others = external.filter((s) => s.label !== "marketplace" && s.label !== "community" && s.answers >= 2)
  const strong = others.filter((s) => s.answers >= 3 || enginesOf(reqsOf(s.host)).length >= 2)
  for (const s of strong) {
    const reqs = reqsOf(s.host)
    out.push({
      ruleKey: `authority:${s.host}`,
      promptKeys: keysOf(reqs),
      category: null,
      gapType: "authority_gap",
      targetKind: "external",
      targetUrl: null,
      title: `${s.host} is consistently cited where PranaJiva is missing`,
      action: `Look at what ${s.host} publishes on these topics and whether there is a legitimate route to be included: an expert contribution, a factual correction, an editorial feature or a directory listing. Nothing paid presented as editorial, no fabricated citations.`,
      rationale: `Cited in ${s.answers} answer(s) (${enginesOf(reqs).join(", ")}) where PranaJiva is missing${s.label === "unknown" ? " (the kind of website is not labelled yet — label it in Sources)" : ` (${s.label})`}. A hypothesis about authority, not proof of cause.`,
      humanCheck: "Open the cited pages and judge whether PranaJiva belongs there.",
      evidence: { answers: reqs.map((r) => answerEv(promptOf.get(r)!)), sources: [s] },
      priority: s.label === "institution" ? 3 : prio(reqs) === 1 ? 2 : 3,
    })
  }
  const grouped = others.filter((s) => !strong.includes(s))
  const byCat = new Map<string, typeof grouped>()
  for (const s of grouped) {
    const cat = promptOf.get(reqsOf(s.host)[0])!.category
    byCat.set(cat, [...(byCat.get(cat) ?? []), s])
  }
  for (const [cat, list] of byCat) {
    const reqs = [...new Set(list.flatMap((s) => reqsOf(s.host)))]
    out.push({
      ruleKey: `authority:sources:${cat}`,
      promptKeys: keysOf(reqs),
      category: cat,
      gapType: "authority_gap",
      targetKind: "external",
      targetUrl: null,
      title: `${list.length} other website${list.length === 1 ? "" : "s"} cited on ${cat} questions where PranaJiva is missing`,
      action: `Review these websites together and pick the few worth a legitimate route in (expert contribution, correction, feature, directory): ${list.map((s) => s.host).join(", ")}. Nothing paid presented as editorial.`,
      rationale: "Each is cited in two answers from one engine — not yet a consistent pattern. Grouped so the list can be scanned once.",
      humanCheck: "Label them in Sources (publisher, institution, brand) — a brand website then moves to its brand's task.",
      evidence: { answers: reqs.map((r) => answerEv(promptOf.get(r)!)), sources: list },
      priority: 3,
    })
  }

  /* 5. Answers given for another country. */
  const elsewhere = usable.filter((a) => a.market === "elsewhere")
  for (const provider of [...new Set(elsewhere.map((a) => a.provider))]) {
    const list = elsewhere.filter((a) => a.provider === provider)
    out.push({
      ruleKey: `geography:${provider}`,
      promptKeys: [...new Set(list.map((a) => a.promptKey))].sort(),
      category: null,
      gapType: "geography",
      targetKind: "technical",
      targetUrl: null,
      title: `${provider} answered for another country`,
      action: "Re-capture these questions with the app set to India (location and language), and keep these answers out of India comparisons. Check that Google Merchant Center targets India.",
      rationale: `${list.length} captured answer(s) were for another market.`,
      humanCheck: "Confirm the market recorded on each capture.",
      evidence: { answers: list.map(answerEv), sources: [] },
      priority: 2,
    })
  }

  /* 6. Statements about PranaJiva that conflict with approved facts, or need evidence (high severity). */
  const open = claims.filter((c) => c.verdict === "conflict" || (c.verdict === "needs_review" && c.severity === "high"))
  for (const type of [...new Set(open.map((c) => c.claimType))]) {
    const list = open.filter((c) => c.claimType === type)
    const conflicts = list.filter((c) => c.verdict === "conflict")
    const reqs = new Set(list.map((c) => c.requestId))
    out.push({
      ruleKey: `claim:${type}`,
      promptKeys: [...new Set(usable.filter((a) => reqs.has(a.requestId)).map((a) => a.promptKey))].sort(),
      category: "brand",
      gapType: "unresolved_claim",
      targetKind: "existing",
      targetUrl: `${input.siteBase}/about`,
      title: conflicts.length ? `AI answers state ${type} facts that conflict with approved facts` : `AI answers make ${type} claims that need evidence`,
      action: conflicts.length
        ? "Make the approved wording unmistakable where engines read it (About, Organization schema, llms.txt), and check whether a third-party page is the source of the wrong version."
        : "Either gather documentary evidence and record it in Fact review, or make sure nothing on pranajiva.in implies the claim.",
      rationale: `${conflicts.length} conflict(s) and ${list.length - conflicts.length} high-severity claim(s) needing review across ${reqs.size} answer(s).`,
      humanCheck: "Review each claim in Fact review first; a claim marked “not a claim” or “consistent” drops out.",
      evidence: {
        answers: usable.filter((a) => reqs.has(a.requestId)).map(answerEv),
        sources: sourcesFor(reqs, citations),
        claims: list.slice(0, 12).map((c) => ({ claimId: c.claimId, requestId: c.requestId, quote: short(c.quote), verdict: c.verdict, reason: c.reason })),
      },
      priority: conflicts.length ? 1 : 2,
    })
  }

  /* Consumer-app captures are their own cohort: their tasks have their own keys and say so. */
  const cohort: Cohort = input.cohort ?? "api"
  return out.map((o) =>
    cohort === "app"
      ? { ...o, ruleKey: `app:${o.ruleKey}`, title: `Consumer apps · ${o.title}`, evidence: { ...o.evidence, cohort } }
      : { ...o, evidence: { ...o.evidence, cohort } }
  )
}
