import { seoDb } from "../../seo/db"
import { keywords, matchPages, pageType, priorityFor, type OppPage, type Opportunity, type PageMatch } from "./opportunities"

/**
 * Sprint 3C step 2 — query fan-out and topic coverage, rule-based (no provider is called).
 *
 * For each benchmark question:
 *   intent      one of six topic intents (from its category; PJ-23 is gifting)
 *   observed    the search queries each engine itself reported for its answer in the current
 *               observation — never inferred. N/A when the answer predates capture; "not reported"
 *               when the engine did not say.
 *   search      Google / Bing queries (28 final days, kept apart) whose words point to this question
 *   page        the best existing page, matched on address, title, description and — from the daily
 *               crawl — headings and main text; with confidence and the words that matched
 *   class       covered            a good, indexed page, and engines cite pranajiva.in for it
 *               authority_gap      a good, indexed page, yet no engine cites the site for it
 *               indexing_issue     the matched page is not 200, noindex, outside the sitemap, or Google
 *                                  does not report it indexed
 *               unverified_match   only a weak match: a person decides whether it answers the question
 *               missing_information no existing page answers it
 * A missing citation is not proof of missing content; the classes say what was observed, not why.
 */

export const COVERAGE_VERSION = "coverage-v1"

export type Intent = "brand" | "product_purchase" | "ingredient_comparison" | "ritual" | "corporate_workshop" | "gifting"
export type CoverageClass = "covered" | "authority_gap" | "indexing_issue" | "unverified_match" | "missing_information"

const INTENT_OF_CATEGORY: Record<string, Intent> = {
  brand: "brand",
  product: "product_purchase",
  competitor: "product_purchase",
  ingredient: "ingredient_comparison",
  ritual: "ritual",
  corporate: "corporate_workshop",
}
const GIFTING = /\bgift(ing|s)?\b|\bhamper/i

export function intentOf(category: string, text: string): Intent {
  if (GIFTING.test(text)) return "gifting"
  return INTENT_OF_CATEGORY[category] ?? "product_purchase"
}

export interface QuestionIn {
  key: string
  text: string
  category: string
  branded: boolean
}

export interface SearchQueryIn {
  source: "google" | "bing"
  query: string
  clicks: number
  impressions: number
}

/** Which question a search-engine query belongs to: shared words, weighted by how few questions use them. */
export function assignQueries(questions: QuestionIn[], queries: SearchQueryIn[]) {
  const kw = new Map(questions.map((q) => [q.key, new Set(keywords(q.text))]))
  const df = new Map<string, number>()
  for (const set of kw.values()) for (const k of set) df.set(k, (df.get(k) ?? 0) + 1)
  const byQuestion = new Map<string, SearchQueryIn[]>()
  const unmatched: SearchQueryIn[] = []
  for (const s of queries) {
    const words = new Set(keywords(s.query))
    let best: { key: string; score: number } | null = null
    for (const q of questions) {
      const shared = [...words].filter((w) => kw.get(q.key)!.has(w))
      if (!shared.length) continue
      /* One shared word counts only when no other question uses it ("beetroot"); a word two questions
         share ("hair", "reetha") cannot tell them apart, so the query stays unassigned rather than guessed. */
      const rare = shared.some((w) => (df.get(w) ?? 0) <= 1)
      if (shared.length < 2 && !rare) continue
      /* Rarer shared words count more, and so does covering more of the question: "reetha vs shikakai"
         is the reetha-or-shikakai question (2 of its 2 words), not the hair-wash one (2 of 6). */
      const score = shared.reduce((n, w) => n + Math.log(1 + questions.length / (df.get(w) ?? 1)), 0) * Math.sqrt(shared.length / kw.get(q.key)!.size)
      if (!best || score > best.score) best = { key: q.key, score }
    }
    if (best) byQuestion.set(best.key, [...(byQuestion.get(best.key) ?? []), s])
    else unmatched.push(s)
  }
  return { byQuestion, unmatched }
}

export interface PageSignals {
  url: string
  status: number | null
  robots: string | null
  inSitemap: boolean
  /** Latest Google URL Inspection: verdict and coverage state; null when never inspected. */
  inspection: { verdict: string | null; coverage: string | null } | null
}

/** Is the matched page in a state to be found at all? Null when nothing is wrong. */
export function indexingProblem(p: PageSignals): string | null {
  if ((p.status ?? 0) !== 200) return `answers ${p.status ?? "no response"}`
  if (/noindex/i.test(p.robots ?? "")) return "marked noindex"
  if (!p.inSitemap) return "not in the sitemap"
  if (p.inspection && p.inspection.verdict && p.inspection.verdict !== "PASS") return `Google: ${p.inspection.coverage ?? p.inspection.verdict}`
  return null
}

export interface QuestionCoverage {
  key: string
  text: string
  category: string
  branded: boolean
  intent: Intent
  observed: Array<{ provider: string; status: "reported" | "not_reported" | "na"; queries: string[] }>
  search: SearchQueryIn[]
  page: (Pick<PageMatch, "url" | "title" | "confidence" | "matched" | "pageType"> & { strong: boolean }) | null
  alternatives: Array<Pick<PageMatch, "url" | "confidence">>
  /** Each search query (engine-reported or Google/Bing) with the page that best answers it, from headings and text too. */
  queryPages: Array<{ query: string; url: string | null; confidence: number | null }>
  indexing: string | null
  citedBy: string[]
  answered: number
  class: CoverageClass
}

export function classify(input: {
  question: QuestionIn
  pages: OppPage[]
  signals: Map<string, PageSignals>
  observed: QuestionCoverage["observed"]
  search: SearchQueryIn[]
  citedBy: string[]
  answered: number
}): QuestionCoverage {
  const q = input.question
  /* The question is matched exactly as the opportunity tasks match it (same target page). Headings and
     text are used for the search queries below: on the owner-reviewed targets they did not make
     question matching more accurate (19/20 either way), but queries are often phrased like body text. */
  const m = matchPages(q.text, input.pages, q.category)
  const queryPages = [...new Set([...input.observed.flatMap((o) => o.queries), ...input.search.map((s) => s.query)])]
    .slice(0, 30)
    .map((query) => {
      const hit = matchPages(query, input.pages, q.category, { content: true }).strong[0]
      return { query, url: hit?.url ?? null, confidence: hit?.confidence ?? null }
    })
  /* A branded question ("What is PranaJiva?") has no topic words left once the brand name is set
     aside: the site's own brand page answers it, and it is judged on whether engines cite the site. */
  if (q.branded && !m.strong.length && !m.partial.length) {
    const brand = input.pages.filter((p) => pageType(p.url).type === "brand" && p.status === 200).sort((a, b) => a.url.length - b.url.length || a.url.localeCompare(b.url))[0]
    if (brand) m.strong.push({ ...brand, matched: ["(brand question)"], pageType: "brand", confidence: 1 })
  }
  const top = m.strong[0] ?? m.partial[0] ?? null
  const indexing = top ? indexingProblem(input.signals.get(top.url) ?? { url: top.url, status: top.status, robots: top.robots, inSitemap: top.inSitemap, inspection: null }) : null
  const cls: CoverageClass = !top
    ? "missing_information"
    : !m.strong[0]
      ? "unverified_match"
      : indexing
        ? "indexing_issue"
        : input.citedBy.length
          ? "covered"
          : "authority_gap"
  return {
    key: q.key,
    text: q.text,
    category: q.category,
    branded: q.branded,
    intent: intentOf(q.category, q.text),
    observed: input.observed,
    search: input.search,
    page: top ? { url: top.url, title: top.title, confidence: top.confidence, matched: top.matched, pageType: top.pageType ?? pageType(top.url).type, strong: Boolean(m.strong[0]) } : null,
    alternatives: [...m.strong.slice(1), ...m.partial].filter((p) => p.url !== top?.url).slice(0, 3).map((p) => ({ url: p.url, confidence: p.confidence })),
    queryPages,
    indexing,
    citedBy: input.citedBy,
    answered: input.answered,
    class: cls,
  }
}

/* ── Loading ─────────────────────────────────────────────────────────────────────────────────── */

export async function loadPages(siteId: string): Promise<{ pages: OppPage[]; signals: Map<string, PageSignals> }> {
  const { rows } = await seoDb().query(
    `SELECT p.url, p.status, p.title, p.description, p.robots, p.in_sitemap, p.words, p.headings, p.text_excerpt,
            i.verdict, i.coverage_state
       FROM seo.pages p
       LEFT JOIN LATERAL (SELECT verdict, coverage_state FROM seo.index_inspections x WHERE x.site_id = p.site_id AND RTRIM(x.url, '/') = RTRIM(p.url, '/') ORDER BY inspected_at DESC LIMIT 1) i ON TRUE
      WHERE p.site_id = $1`,
    [siteId]
  )
  const pages: OppPage[] = rows.map((r) => ({ url: r.url, status: r.status, title: r.title, description: r.description, robots: r.robots, inSitemap: r.in_sitemap, words: r.words, headings: r.headings ?? [], excerpt: r.text_excerpt }))
  const signals = new Map<string, PageSignals>(
    rows.map((r) => [r.url, { url: r.url, status: r.status, robots: r.robots, inSitemap: r.in_sitemap, inspection: r.verdict || r.coverage_state ? { verdict: r.verdict, coverage: r.coverage_state } : null }])
  )
  return { pages, signals }
}

/** Search-engine queries over each source's latest 28 final days (each source's own definitions; never summed). */
export async function loadSearchQueries(siteId: string): Promise<SearchQueryIn[]> {
  const { rows } = await seoDb()
    .query(
      `WITH ends AS (SELECT source, MAX(data_date) AS d FROM seo.search_metrics WHERE site_id = $1 AND dimension = 'total' AND data_state = 'final' GROUP BY source)
       SELECT m.source, m.query, SUM(m.clicks)::int AS clicks, SUM(m.impressions)::int AS impressions
         FROM seo.search_metrics m JOIN ends e ON e.source = m.source
        WHERE m.site_id = $1 AND m.dimension = 'query' AND m.data_date BETWEEN e.d - 27 AND e.d
        GROUP BY m.source, m.query ORDER BY SUM(m.impressions) DESC`,
      [siteId]
    )
    .catch((e) => {
      if (e?.code === "42P01") return { rows: [] as any[] }
      throw e
    })
  return rows.map((r) => ({ source: r.source, query: r.query, clicks: r.clicks, impressions: r.impressions }))
}

/**
 * opps-v3 — a page that best answers a question but cannot be found (see indexingProblem): one
 * technical task per page, naming the questions it answers. Matching is the same as the question
 * tasks', so the page named here is the page those tasks target.
 */
export function indexingTasks(questions: QuestionIn[], pages: OppPage[], signals: Map<string, PageSignals>): Opportunity[] {
  const byPage = new Map<string, { page: PageMatch; problem: string; keys: string[] }>()
  for (const q of questions) {
    if (q.branded) continue
    const top = matchPages(q.text, pages, q.category).strong[0]
    if (!top) continue
    const problem = indexingProblem(signals.get(top.url) ?? { url: top.url, status: top.status, robots: top.robots, inSitemap: top.inSitemap, inspection: null })
    if (!problem) continue
    const cur = byPage.get(top.url) ?? { page: top, problem, keys: [] }
    cur.keys.push(q.key)
    byPage.set(top.url, cur)
  }
  return [...byPage.values()].map(({ page, problem, keys }) => {
    let path = page.url
    try {
      path = new URL(page.url).pathname || "/"
    } catch {
      /* keep the URL */
    }
    const prio = Math.min(...keys.map((k) => priorityFor(k, questions.find((q) => q.key === k)!.category))) as 1 | 2 | 3
    return {
      ruleKey: `coverage:indexing:${path}`.slice(0, 160),
      promptKeys: keys,
      category: null,
      gapType: "indexing_gap",
      targetKind: "technical",
      targetUrl: page.url,
      title: `${path} answers ${keys.join(", ")} but ${problem}`,
      action: `Make ${path} findable: ${problem}. Check it in SEO Health (Problems, Pages, Search performance → index checks) and fix the cause there; search engines and AI answers cannot cite a page they cannot index.`,
      rationale: `It is the best existing page for ${keys.join(", ")} (matched on ${page.matched.join(", ")}; confidence ${page.confidence}).`,
      humanCheck: "Confirm the page is meant to be public and is the right answer to these questions before changing anything.",
      evidence: {
        answers: [],
        sources: [],
        pages: [{ url: page.url, title: page.title, matched: page.matched, indexable: false, pageType: page.pageType, confidence: page.confidence }],
      },
      priority: prio,
    } satisfies Opportunity
  })
}
