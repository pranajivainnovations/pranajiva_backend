import { assignQueries, classify, indexingProblem, indexingTasks, intentOf, type PageSignals, type QuestionIn } from "../intel/coverage"
import type { OppPage } from "../intel/opportunities"
import { assess } from "../../seo/freshness"

/** Suite T — Sprint 3C step 2 (query fan-out, coverage, indexing tasks) and 3E freshness. Pure functions; no database. */

const Q: QuestionIn[] = [
  { key: "PJ-07", text: "Where can I buy reetha, shikakai and amla hair wash powder?", category: "product", branded: false },
  { key: "PJ-09", text: "Where can I buy beetroot face pack powder?", category: "product", branded: false },
  { key: "PJ-10", text: "Which brands offer sesame oil for Abhyanga?", category: "product", branded: false },
  { key: "PJ-13", text: "What is the difference between reetha and shikakai?", category: "ingredient", branded: false },
  { key: "PJ-17", text: "What is an Ayurvedic Abhyanga Snan routine?", category: "ritual", branded: false },
  { key: "PJ-14", text: "How is amla traditionally used in hair care?", category: "ingredient", branded: false },
  { key: "PJ-23", text: "Which Indian brands offer Ayurvedic corporate gifting?", category: "corporate", branded: false },
]
const page = (path: string, title: string, over: Partial<OppPage> = {}): OppPage => ({ url: `https://pranajiva.in${path}`, status: 200, title, description: null, robots: null, inSitemap: true, words: 400, ...over })
const PAGES = [
  page("/shop/beetroot-face-pack", "Beetroot Face Pack Powder"),
  page("/shop/herbal-hair-cleanse-powder", "Herbal Hair Cleanse Powder — reetha, shikakai, amla"),
  page("/rituals/abhyanga-snan", "Abhyanga Snan — the oil bath ritual"),
  page("/ingredients/amla", "Amla"),
  page("/privacy-policy", "Privacy policy"),
]
const signals = (over: Record<string, Partial<PageSignals>> = {}) =>
  new Map(PAGES.map((p) => [p.url, { url: p.url, status: 200, robots: null, inSitemap: true, inspection: { verdict: "PASS", coverage: "Submitted and indexed" }, ...over[p.url] }]))

it("intent comes from the question's category; gifting is recognised by its words", () => {
  expect(Q.map((q) => intentOf(q.category, q.text))).toEqual(["product_purchase", "product_purchase", "product_purchase", "ingredient_comparison", "ritual", "ingredient_comparison", "gifting"])
  expect(intentOf("brand", "What is Pranajiva?")).toBe("brand")
  expect(intentOf("corporate", "Which companies offer corporate Ayurveda workshops?")).toBe("corporate_workshop")
})

it("a search query goes to the question it shares rare words with; one common word is not enough", () => {
  const s = (query: string) => ({ source: "google" as const, query, clicks: 0, impressions: 5 })
  const { byQuestion, unmatched } = assignQueries(Q, [s("reetha vs shikakai difference"), s("beetroot face pack"), s("abhyanga oil"), s("hair"), s("abhyanga snan vidhi"), s("7 din ho gye")])
  expect(byQuestion.get("PJ-13")?.map((x) => x.query)).toEqual(["reetha vs shikakai difference"])
  expect(byQuestion.get("PJ-09")?.map((x) => x.query)).toEqual(["beetroot face pack"])
  expect(byQuestion.get("PJ-10")?.map((x) => x.query)).toEqual(["abhyanga oil"])
  expect(byQuestion.get("PJ-17")?.map((x) => x.query)).toEqual(["abhyanga snan vidhi"])
  expect(unmatched.map((x) => x.query)).toEqual(["hair", "7 din ho gye"])
})

it("classes: covered, authority gap, indexing issue, missing information — with the same target page as the tasks", () => {
  const base = { pages: PAGES, observed: [{ provider: "openai API", status: "na" as const, queries: [] }], search: [], answered: 1 }
  const q9 = Q[1]
  expect(classify({ ...base, question: q9, signals: signals(), citedBy: ["openai API"] }).class).toBe("covered")
  const gap = classify({ ...base, question: q9, signals: signals(), citedBy: [] })
  expect(gap).toMatchObject({ class: "authority_gap", page: { url: "https://pranajiva.in/shop/beetroot-face-pack", strong: true }, indexing: null })
  const hidden = classify({ ...base, question: q9, signals: signals({ "https://pranajiva.in/shop/beetroot-face-pack": { inSitemap: false } }), citedBy: [] })
  expect(hidden).toMatchObject({ class: "indexing_issue", indexing: "not in the sitemap" })
  expect(classify({ ...base, question: Q[6], signals: signals(), citedBy: [] }).class).toBe("missing_information")
})

it("a branded question is answered by the brand page and judged on whether engines cite the site", () => {
  const pages = [...PAGES, page("/about", "About PranaJiva"), page("/journey", "Our journey")]
  const q = { key: "PJ-01", text: "What is Pranajiva?", category: "brand", branded: true }
  const base = { pages, signals: signals({ "https://pranajiva.in/about": {} }), observed: [], search: [], answered: 2 }
  expect(classify({ ...base, question: q, citedBy: ["openai API"] })).toMatchObject({ class: "covered", page: { url: "https://pranajiva.in/about" } })
  expect(classify({ ...base, question: q, citedBy: [] }).class).toBe("authority_gap")
})

it("what makes a page unfindable, in words", () => {
  const s = (over: Partial<PageSignals>) => ({ url: "u", status: 200, robots: null, inSitemap: true, inspection: null, ...over })
  expect(indexingProblem(s({}))).toBeNull()
  expect(indexingProblem(s({ status: 404 }))).toBe("answers 404")
  expect(indexingProblem(s({ robots: "noindex, follow" }))).toBe("marked noindex")
  expect(indexingProblem(s({ inspection: { verdict: "NEUTRAL", coverage: "Crawled - currently not indexed" } }))).toBe("Google: Crawled - currently not indexed")
})

it("indexing tasks: one per unfindable page, naming every question it answers; none when all is well", () => {
  expect(indexingTasks(Q, PAGES, signals())).toEqual([])
  const sig = signals({ "https://pranajiva.in/rituals/abhyanga-snan": { robots: "noindex" } })
  const tasks = indexingTasks(Q, PAGES, sig)
  expect(tasks.map((t) => [t.ruleKey, t.promptKeys, t.gapType, t.targetKind])).toEqual([["coverage:indexing:/rituals/abhyanga-snan", ["PJ-10", "PJ-17"], "indexing_gap", "technical"]])
})

describe("freshness", () => {
  const now = new Date("2026-12-10T00:00:00Z")
  const D = (s: string) => new Date(s)
  const base = { title: "T", declaredModified: null, declaredPublished: null, sitemapLastmod: null, contentSince: D("2026-12-03"), trackedSince: D("2026-12-03"), versions: 1, googleCrawl: null, aiVisit: null }
  const t = { article: 365, product: 180 }

  it("age from the latest date any source gives, with its source; stale past the page type's threshold; unknown when nothing says", () => {
    expect(assess({ ...base, url: "https://pranajiva.in/knowledge/x", declaredModified: D("2026-11-17") }, t, now)).toMatchObject({ ageDays: 23, dateSource: "declared", flags: [] })
    expect(assess({ ...base, url: "https://pranajiva.in/shop/x", sitemapLastmod: D("2026-04-27") }, t, now)).toMatchObject({ dateSource: "sitemap", flags: ["stale"] })
    expect(assess({ ...base, url: "https://pranajiva.in/shop/y" }, t, now).flags).toEqual(["unknown_date"])
    expect(assess({ ...base, url: "https://pranajiva.in/privacy-policy" }, t, now)).toMatchObject({ assessed: false, flags: [] })
  })

  it("a date moved without a text change, and a text change without a date, are both caught", () => {
    expect(assess({ ...base, url: "https://pranajiva.in/knowledge/x", declaredModified: D("2026-12-08") }, t, now).flags).toEqual(["date_without_change"])
    const changed = { ...base, url: "https://pranajiva.in/knowledge/x", versions: 2, contentSince: D("2026-12-08"), declaredModified: D("2026-11-17"), googleCrawl: D("2026-12-05"), aiVisit: D("2026-12-09") }
    expect(assess(changed, t, now).flags).toEqual(["change_without_date", "recrawl_pending"])
    expect(assess({ ...changed, declaredModified: D("2026-12-08"), googleCrawl: D("2026-12-09"), aiVisit: null }, t, now).flags).toEqual(["ai_not_since_change"])
  })
})
