import { seoDb } from "../seo/db"
import { intentOf } from "./intel/coverage"

/**
 * The concise brief every improvement carries (4B): user intent, the evidence behind it, existing
 * coverage, the proposed change, what a reader gains, editorial requirements, a validation checklist
 * and the outcome signals to watch. Made by rules from stored data (no AI), then edited by people.
 */

export type BriefActionType = "content" | "factual" | "technical" | "catalogue" | "internal_links" | "external_authority" | "marketplace" | "social" | "business_decision"

export interface Brief {
  intents: Array<{ key: string; intent: string; question: string }>
  coverage: Array<{ key: string; class: string | null; page: string | null }>
  evidence: { opportunities: number; answers: number; byCohort: Record<string, number>; engines: string[] }
  benefit: string
  editorial: string[]
  checklist: string[]
  metrics: string[]
  /** Set when the question needs an owner decision before any content work. */
  decisionNeeded: string | null
}

const BENEFIT: Record<BriefActionType, string> = {
  content: "A reader asking this question gets a direct, sourced answer on the page, without having to piece it together.",
  factual: "Readers, and engines quoting the site, see the correct fact everywhere.",
  technical: "The page can be found, crawled and indexed, so its answer can be read at all.",
  catalogue: "Product facts (size, ingredients, price, availability) are correct where people buy.",
  internal_links: "Readers can move from the question to the product, ritual or ingredient page that answers it.",
  external_authority: "Independent sources describe PranaJiva accurately (Sprint 5 — tracked only).",
  marketplace: "PranaJiva can be found where people already shop (Sprint 5 — tracked only).",
  social: "Existing reels and videos point to the page that answers the question.",
  business_decision: "A clear owner decision, so the site can state it — or deliberately not.",
}

const EDITORIAL: Record<BriefActionType, string[]> = {
  content: [
    "Written and reviewed by a person; no generated filler, hidden text or artificial endorsements.",
    "Ayurveda and health statements come from approved research; traditional use is distinguished from evidence; no unsupported clinical claims.",
    "Correct author and review information on the page.",
    "Improve the existing page before proposing a new one; a new page goes through the existing Research → CMS workflow.",
    "Move the page's modified date only for a material change, not a cosmetic one.",
  ],
  factual: ["Check the statement against the approved fact snapshot (Fact review).", "Claims about identity, certifications or formulation are signed off by the owner before they go live."],
  technical: ["Change made through the website development workflow (commit and deploy).", "No forced recrawls; IndexNow already notifies Bing of changed pages."],
  catalogue: ["Change product facts in the Catalogue only — never copied or edited here.", "Verify against the current label before any public statement."],
  internal_links: ["Links must help a reader; no link blocks added only for engines."],
  external_authority: ["Sprint 5. No outreach, paid placement or reviews in PranaJiva's name from here."],
  marketplace: ["Sprint 5. No marketplace listings are created from here."],
  social: ["Reuse existing research and published reels; no new posting automation."],
  business_decision: ["An owner decision; record it, then open a content or catalogue improvement if the site should change."],
}

const CHECKLIST: Record<BriefActionType, string[]> = {
  content: ["The page answers the question directly near the top", "Claims match approved research", "Links to the related product / ritual / ingredient page", "Status 200, canonical unchanged, still in the sitemap"],
  factual: ["The fact matches the approved snapshot", "No conflicting statement elsewhere on the site"],
  technical: ["Status 200", "Canonical points to itself", "In the sitemap", "Not marked noindex", "Google inspection after the deploy"],
  catalogue: ["Catalogue updated", "Product page shows the new fact"],
  internal_links: ["Links present on the live page", "Linked pages answer 200"],
  external_authority: ["Tracked for Sprint 5"],
  marketplace: ["Tracked for Sprint 5"],
  social: ["Published item links to the page"],
  business_decision: ["Decision recorded with its reason"],
}

const METRICS: Record<BriefActionType, string[]> = {
  content: ["Exact page cited on the linked questions, per engine (counts)", "Brand named on the linked questions", "Google and Bing impressions and clicks for the page"],
  factual: ["Conflicting or unreviewed claims in answers to the linked questions", "Brand named correctly"],
  technical: ["Google index status after the change", "Verified crawler visits to the page", "Impressions for the page"],
  catalogue: ["Product page impressions and clicks", "Answers stating the product facts correctly"],
  internal_links: ["Impressions and clicks for the linked pages", "Crawler visits"],
  external_authority: ["Mentions on other websites (Sprint 5)"],
  marketplace: ["Marketplace presence (Sprint 5)"],
  social: ["Referral traffic (Sprint 6)"],
  business_decision: ["None until the decision leads to a change"],
}

/** Questions whose honest answer depends on an owner decision, not on writing. Rules, shown as suggestions. */
export function decisionNeeded(text: string): string | null {
  if (/percent|percentage|proportion|exact (ingredient|composition)|formula/i.test(text)) return "Disclosing exact ingredient proportions is an owner decision (formulation confidentiality), not a content task."
  if (/under\s*₹|below\s*₹|₹\s*\d|price|cheap|affordable|budget/i.test(text)) return "Price-led questions depend on the Catalogue's current prices and range — check the Catalogue before proposing content."
  return null
}

export async function questionsOf(siteId: string, keys: string[]) {
  if (!keys.length) return new Map<string, { text: string; category: string }>()
  const { rows } = await seoDb().query(
    `SELECT p.key, p.category, v.text FROM geo.prompts p
       JOIN LATERAL (SELECT text FROM geo.prompt_versions x WHERE x.prompt_id = p.id AND x.site_id = p.site_id ORDER BY x.version DESC LIMIT 1) v ON TRUE
      WHERE p.site_id = $1 AND p.key = ANY($2)`,
    [siteId, keys]
  )
  return new Map<string, { text: string; category: string }>(rows.map((r) => [r.key as string, { text: r.text as string, category: r.category as string }]))
}

export function buildBrief(
  actionType: BriefActionType,
  questions: Map<string, { text: string; category: string }>,
  coverage: Array<{ key: string; class: string | null; page: string | null }>,
  opps: Array<{ evidence: any; rule_key: string }>
): Brief {
  const keys = [...questions.keys()].sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
  const answers = opps.flatMap((o) => (o.evidence?.answers ?? []) as Array<{ provider: string; mode: string }>)
  const byCohort: Record<string, number> = {}
  for (const o of opps) {
    const c = o.evidence?.cohort ?? (o.rule_key.startsWith("app:") ? "app" : "api")
    byCohort[c] = (byCohort[c] ?? 0) + 1
  }
  const decisions = keys.map((k) => decisionNeeded(questions.get(k)!.text)).filter(Boolean) as string[]
  return {
    intents: keys.map((k) => ({ key: k, intent: intentOf(questions.get(k)!.category, questions.get(k)!.text), question: questions.get(k)!.text })),
    coverage: coverage.filter((c) => keys.includes(c.key)),
    evidence: { opportunities: opps.length, answers: answers.length, byCohort, engines: [...new Set(answers.map((a) => `${a.provider} ${a.mode}`))].sort() },
    benefit: BENEFIT[actionType],
    editorial: EDITORIAL[actionType],
    checklist: CHECKLIST[actionType],
    metrics: METRICS[actionType],
    decisionNeeded: decisions[0] ?? null,
  }
}
