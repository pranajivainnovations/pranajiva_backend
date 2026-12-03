import { createHash } from "crypto"

import { seoDb } from "../seo/db"
import { normalizeUrl } from "./evidence"
import { buildBrief, decisionNeeded, questionsOf, type BriefActionType, type Brief } from "./intervention-brief"
import { coverageView } from "./intel/service"

/**
 * 4A — a review queue of proposed improvements, made by rules from the current opportunities. It
 * only proposes: nothing is created, merged, approved or changed until a person confirms a group
 * (which then goes through the ordinary "create improvement" path, where they can split it, change
 * the page or the kind of change).
 *
 *   Grouped by   the page (normalised; meaningful query parameters kept) and the kind of change.
 *                Different kinds of change on the same page stay separate proposals.
 *   No page      an opportunity without a confident page is its own proposal, flagged for review of
 *                existing pages first — never one new page per question.
 *   Outside      work outside the website (authority, marketplaces) is grouped per question and
 *                marked Sprint 5; it is tracked, not worked on.
 *   Kept apart   API and consumer-app evidence are counted separately inside each proposal.
 *   Already      an opportunity linked to an open improvement is not proposed again; a group whose
 *                page and kind match an open improvement is proposed as "link to IV-n" instead.
 */

export const PROPOSALS_VERSION = "proposals-v1"

interface Opp {
  id: string
  rule_key: string
  prompt_keys: string[]
  category: string | null
  gap_type: string
  target_kind: string
  target_url: string | null
  title: string
  status: string
  priority: number
  evidence: any
  weeks: string[] | null
}

export function actionOf(o: Pick<Opp, "gap_type" | "target_kind">): BriefActionType {
  if (o.gap_type === "indexing_gap" || o.target_kind === "technical") return "technical"
  if (o.gap_type === "unresolved_claim" || o.gap_type === "recognition_gap") return "factual"
  if (o.target_kind === "external") return o.gap_type === "commercial_availability" ? "marketplace" : "external_authority"
  return "content"
}

const WEBSITE = new Set<BriefActionType>(["content", "factual", "technical", "catalogue", "internal_links"])
const RELEVANT = new Set(["product", "ritual", "ingredient", "corporate"])

export function priorityOf(action: BriefActionType, opps: Array<Pick<Opp, "category" | "gap_type">>): 0 | 1 | 2 {
  if (action === "factual" || action === "technical") return 0
  if (opps.some((o) => o.category && RELEVANT.has(o.category))) return 1
  return 2
}

const target = (o: Opp) => (o.target_url && (o.target_kind === "existing" || o.target_kind === "technical") ? (normalizeUrl(o.target_url)?.url ?? null) : null)
const cohortOf = (o: Opp) => (o.evidence?.cohort ?? (o.rule_key.startsWith("app:") ? "app" : "api")) as "api" | "app"
const sortKeys = (k: string[]) => [...new Set(k)].sort((a, b) => a.localeCompare(b, "en", { numeric: true }))

export async function interventionProposals(siteId: string) {
  const { rows: opps } = await seoDb().query<Opp>(
    `SELECT id, rule_key, prompt_keys, category, gap_type, target_kind, target_url, title, status, priority, evidence, weeks
       FROM geo.opportunities WHERE site_id = $1 AND current AND status <> 'rejected' ORDER BY rule_key`,
    [siteId]
  )
  const { rows: open } = await seoDb().query(
    `SELECT i.id, i.number, i.title, i.action_type, i.targets, ARRAY(SELECT l.opportunity_id::text FROM geo.intervention_opportunities l WHERE l.intervention_id = i.id AND l.unlinked_at IS NULL) AS linked
       FROM geo.interventions i WHERE i.site_id = $1 AND i.status <> 'closed'`,
    [siteId]
  )
  const linkedTo = new Map<string, { id: string; number: number }>()
  for (const i of open) for (const o of i.linked as string[]) linkedTo.set(o, { id: i.id, number: i.number })

  const groups = new Map<string, Opp[]>()
  const already: Array<{ opportunityId: string; promptKeys: string[]; improvement: { id: string; number: number } }> = []
  for (const o of opps) {
    const iv = linkedTo.get(o.id)
    if (iv) {
      already.push({ opportunityId: o.id, promptKeys: o.prompt_keys, improvement: iv })
      continue
    }
    const action = actionOf(o)
    const page = WEBSITE.has(action) ? target(o) : null
    /* Outside the website (Sprint 5): one backlog group per kind, tracked only — not one per question set. */
    const key = page ? `${action}|${page}` : WEBSITE.has(action) ? `${action}|nopage|${sortKeys(o.prompt_keys).join(",")}` : `${action}|sprint5`
    groups.set(key, [...(groups.get(key) ?? []), o])
  }

  const coverage = await coverageView(siteId)
    .then((c) => c.questions.map((q: any) => ({ key: q.key as string, class: (q.class as string) ?? null, page: (q.page?.url as string) ?? null })))
    .catch(() => [] as Array<{ key: string; class: string | null; page: string | null }>)
  const proposals = []
  for (const [key, list] of groups) {
    const [action, second] = key.split("|") as [BriefActionType, string]
    const page = second && second !== "nopage" && second.startsWith("http") ? second : null
    const promptKeys = sortKeys(list.flatMap((o) => o.prompt_keys))
    const questions = await questionsOf(siteId, promptKeys)
    const brief: Brief = buildBrief(action, questions, coverage, list)
    const reuse = page ? open.find((i) => i.action_type === action && (i.targets as string[]).includes(page)) : null
    /* An owner-decision flag only where every question of a website group needs one (e.g. PJ-11 alone), never on Sprint 5 backlogs. */
    const decisions = promptKeys.map((k) => (questions.get(k) ? decisionNeeded(questions.get(k)!.text) : null))
    const decision = WEBSITE.has(action) && decisions.length > 0 && decisions.every(Boolean) ? decisions[0] : null
    const finalAction: BriefActionType = !decision ? action : /proportion/i.test(decision) ? "business_decision" : /price/i.test(decision) ? "catalogue" : action
    proposals.push({
      key: createHash("sha256").update(key).digest("hex").slice(0, 16),
      actionType: finalAction,
      suggestedAction: action,
      priority: priorityOf(action, list),
      target: page,
      noConfidentPage: WEBSITE.has(action) && !page,
      sprint5: action === "external_authority" || action === "marketplace",
      promptKeys,
      title: titleFor(finalAction, page, promptKeys, list),
      reuse: reuse ? { id: reuse.id as string, number: reuse.number as number, title: reuse.title as string } : null,
      decisionNeeded: decision,
      opportunities: list.map((o) => ({
        id: o.id,
        title: o.title,
        promptKeys: o.prompt_keys,
        cohort: cohortOf(o),
        status: o.status,
        gapType: o.gap_type,
        weeks: (o.weeks ?? []).length,
        answers: (o.evidence?.answers ?? []).length,
      })),
      counts: { api: list.filter((o) => cohortOf(o) === "api").length, app: list.filter((o) => cohortOf(o) === "app").length },
      brief,
    })
  }
  proposals.sort((a, b) => a.priority - b.priority || Number(a.sprint5) - Number(b.sprint5) || Number(a.noConfidentPage) - Number(b.noConfidentPage) || b.opportunities.length - a.opportunities.length || a.title.localeCompare(b.title))
  return { version: PROPOSALS_VERSION, proposals, alreadyLinked: already, opportunities: opps.length }
}

function titleFor(action: BriefActionType, page: string | null, keys: string[], list: Opp[]) {
  const path = page ? page.replace(/^https?:\/\/[^/]+/, "") || "/" : null
  const q = keys.join(", ")
  switch (action) {
    case "technical":
      return `Make ${path ?? "the page"} findable (${q})`
    case "factual":
      return `Correct facts engines repeat (${q})`
    case "external_authority":
      return `Independent mentions — ${list.length} opportunit${list.length === 1 ? "y" : "ies"} across ${q} (Sprint 5)`
    case "marketplace":
      return `Marketplace presence — ${list.length} opportunit${list.length === 1 ? "y" : "ies"} across ${q} (Sprint 5)`
    case "business_decision":
      return `Owner decision for ${q}: ${list[0]?.title ?? ""}`.slice(0, 200)
    case "catalogue":
      return `Check the Catalogue before any content for ${q}`
    default:
      return path ? `Strengthen ${path} for ${q}` : `Find or improve a page for ${q} — ${list[0]?.title ?? ""}`.slice(0, 200)
  }
}
