import { seoDb } from "../seo/db"
import { normalizeDomain } from "./settings"
import { GeoError } from "./types"
import { citationHistory, citationsIn, labelsFor, scopeRuns, sourcesView } from "./intel/service"
import { isNavigation, type Affiliation, type SourceLabel } from "./intel/sources"

/**
 * Sprint 5A — which cited websites deserve a person's review, from the stored answers only (no
 * paid call, no search, no fetch of any cited page).
 *
 * Eligible evidence: a native citation (not a page the search merely retrieved, not a map or search
 * link) in an answer to a non-branded question where PranaJiva is not named — the same "missing"
 * rule the opportunities use. Counted in distinct answers and distinct questions; API and app
 * answers are counted separately and shown separately.
 *
 * Ranking (shown with its parts, so a person can disagree):
 *   frequency      2 × eligible answers + distinct questions + engines beyond the first
 *   relevance      how much of that evidence is on PranaJiva's own topics (products, rituals,
 *                  ingredients, corporate wellness and gifting)
 *   business value buying-intent and corporate questions weigh most (PJ-07 and PJ-11 highest)
 *   route          whether there is a legitimate way in for this kind of website: an editor, a
 *                  directory or a partner yes; a marketplace is a channel decision; a competitor is
 *                  never a target (shown to learn what it publishes); unlabelled needs a label first
 * No third-party "domain authority" score is used. A cited website is a hint about where engines
 * look; being mentioned there would not guarantee anything.
 *
 * Kept in separate groups (never one mixed list): independent publishers and educators,
 * directories and listings, partners and events, marketplaces (commercial), social platforms,
 * websites still to label, and competitors (to learn from, not to approach).
 */

export const REVIEW_VERSION = "source-review-v1"

const CORE = new Set(["product", "ritual", "ingredient", "corporate"])

/** Business value of one question: buying intent and corporate demand first. */
export function questionValue(key: string, category: string): number {
  if (key === "PJ-07" || key === "PJ-11") return 3
  if (category === "product" || category === "corporate") return 2
  if (category === "ritual" || category === "ingredient") return 1
  return 0
}

export type ReviewGroup = "independent" | "listing" | "partner" | "marketplace" | "social" | "unlabelled" | "competitor"

export function groupOf(label: SourceLabel): ReviewGroup | null {
  switch (label) {
    case "editorial":
    case "institution":
      return "independent"
    case "directory":
      return "listing"
    case "partner":
      return "partner"
    case "marketplace":
      return "marketplace"
    case "community":
      return "social"
    case "competitor":
      return "competitor"
    case "unknown":
      return "unlabelled"
    default:
      return null /* owned, name clash, navigation: not review material */
  }
}

/** How realistic a legitimate route in is, by kind of website (0 = never a target). */
export function routeScore(group: ReviewGroup): number {
  return { independent: 3, listing: 3, partner: 3, marketplace: 2, social: 2, unlabelled: 1, competitor: 0 }[group]
}

export interface ReviewRow {
  host: string
  label: SourceLabel
  labelSet: boolean
  affiliation: Affiliation
  affiliationSet: boolean
  group: ReviewGroup
  competitor: string | null
  apiAnswers: number
  appAnswers: number
  questions: string[]
  categories: string[]
  engines: string[]
  /** Brands named in the same answers (who engines put forward instead). */
  putForward: string[]
  firstCited: string | null
  lastCited: string | null
  score: number
  parts: { frequency: number; relevance: number; value: number; route: number }
  why: string
  answers: Array<{ requestId: string; engine: string; mode: "api" | "app"; promptKey: string }>
}

export async function sourceReview(siteId: string) {
  const runs = await scopeRuns(siteId)
  const requestIds = runs.flatMap((r) => r.requestIds)
  const modeOf = new Map(runs.flatMap((r) => r.runIds.map((id) => [id, r.mode as "api" | "app"] as const)))
  const engineOf = new Map(runs.flatMap((r) => r.runIds.map((id) => [id, r.label] as const)))
  const { rows: answers } = requestIds.length
    ? await seoDb().query(
        `SELECT r.id, p.key, p.category, v.branded, (SELECT e.entity FROM geo.effective_entity e WHERE e.request_id = r.id) AS entity
           FROM geo.requests r
           JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id
           JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
          WHERE r.site_id = $1 AND r.id = ANY($2)`,
        [siteId, requestIds]
      )
    : { rows: [] as any[] }
  /* PranaJiva missing: a non-branded question whose answer does not name it (the opportunities' rule). */
  const missing = new Map<string, { key: string; category: string }>()
  for (const a of answers) if (!a.branded && a.entity !== "brand") missing.set(a.id, { key: a.key, category: a.category })

  const { rows: mentions } = missing.size
    ? await seoDb().query(
        `SELECT DISTINCT request_id::text, name FROM geo.mentions WHERE site_id = $1 AND request_id = ANY($2) AND entity_type IN ('competitor', 'candidate', 'discovered') AND kind IN ('recommended', 'mentioned')`,
        [siteId, [...missing.keys()]]
      )
    : { rows: [] as any[] }
  const namesIn = new Map<string, Set<string>>()
  for (const m of mentions) namesIn.set(m.request_id, (namesIn.get(m.request_id) ?? new Set()).add(String(m.name)))

  const { labelOf, competitorOf } = await labelsFor(siteId)
  const history = await citationHistory(siteId).catch(() => new Map())
  const cites = await citationsIn(siteId, [...missing.keys()])
  const by = new Map<string, { answers: Map<string, { requestId: string; engine: string; mode: "api" | "app"; promptKey: string }>; engines: Set<string> }>()
  for (const c of cites) {
    if (c.kind !== "inline" || isNavigation(c.url)) continue
    const g = groupOf(labelOf(c.host).label)
    if (!g) continue
    const e = by.get(c.host) ?? { answers: new Map(), engines: new Set<string>() }
    const engine = engineOf.get(c.run_id) ?? "?"
    e.answers.set(c.request_id, { requestId: c.request_id, engine, mode: modeOf.get(c.run_id) ?? "api", promptKey: c.prompt_key })
    e.engines.add(engine)
    by.set(c.host, e)
  }

  const rows: ReviewRow[] = []
  for (const [host, e] of by) {
    const l = labelOf(host)
    const group = groupOf(l.label)!
    const list = [...e.answers.values()]
    const qs = [...new Set(list.map((a) => a.promptKey))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    const cats = [...new Set(list.map((a) => missing.get(a.requestId)!.category))].sort()
    const coreShare = list.filter((a) => CORE.has(missing.get(a.requestId)!.category)).length / list.length
    const frequency = 2 * list.length + qs.length + Math.max(0, e.engines.size - 1)
    const relevance = coreShare >= 0.99 ? 2 : coreShare > 0 ? 1 : 0
    const value = Math.max(0, ...list.map((a) => questionValue(a.promptKey, missing.get(a.requestId)!.category)))
    const route = routeScore(group)
    const putForward = [...new Set(list.flatMap((a) => [...(namesIn.get(a.requestId) ?? [])]))].sort().slice(0, 8)
    const seen = history.get(host)
    rows.push({
      host,
      label: l.label,
      labelSet: l.set,
      affiliation: l.affiliation,
      affiliationSet: l.affiliationSet,
      group,
      competitor: competitorOf(host),
      apiAnswers: list.filter((a) => a.mode === "api").length,
      appAnswers: list.filter((a) => a.mode === "app").length,
      questions: qs,
      categories: cats,
      engines: [...e.engines].sort(),
      putForward,
      firstCited: seen?.first ?? null,
      lastCited: seen?.last ?? null,
      /* A competitor stays visible (to learn from) but is never ranked as a target. */
      score: route === 0 ? 0 : frequency + relevance + value + route,
      parts: { frequency, relevance, value, route },
      why: whyOf(group, list.length, qs.length, e.engines.size, relevance, value),
      answers: list.sort((a, b) => a.promptKey.localeCompare(b.promptKey, "en", { numeric: true })),
    })
  }
  rows.sort((a, b) => b.score - a.score || b.apiAnswers + b.appAnswers - (a.apiAnswers + a.appAnswers) || a.host.localeCompare(b.host))
  const groups: ReviewGroup[] = ["independent", "listing", "partner", "marketplace", "social", "unlabelled", "competitor"]
  return {
    version: REVIEW_VERSION,
    eligible: { api: [...missing.keys()].filter((id) => runs.some((r) => r.mode === "api" && r.requestIds.includes(id))).length, app: [...missing.keys()].filter((id) => runs.some((r) => r.mode === "app" && r.requestIds.includes(id))).length },
    runs: runs.map((r) => ({ label: r.label, mode: r.mode, window: r.window, answers: r.answers })),
    top: rows.filter((r) => r.score > 0).slice(0, 10),
    groups: groups.map((g) => ({ group: g, rows: rows.filter((r) => r.group === g) })),
  }
}

function whyOf(group: ReviewGroup, answers: number, questions: number, engines: number, relevance: number, value: number) {
  const parts = [`cited in ${answers} answer${answers === 1 ? "" : "s"} on ${questions} question${questions === 1 ? "" : "s"} where PranaJiva is missing`]
  if (engines > 1) parts.push(`by ${engines} engines`)
  if (relevance === 2) parts.push("all on PranaJiva's own topics")
  else if (relevance === 1) parts.push("partly on PranaJiva's own topics")
  if (value >= 3) parts.push("includes a buying question PranaJiva most wants to win")
  else if (value === 2) parts.push("includes product or corporate questions")
  const route = {
    independent: "an editor or educator could be offered something genuinely useful",
    listing: "a directory or listing may accept an accurate entry",
    partner: "a partner or event that may publish its own account",
    marketplace: "a channel decision for the owner, not an endorsement",
    social: "a platform where PranaJiva can publish its own useful content",
    unlabelled: "label it first (what kind of website, and who it belongs to)",
    competitor: "a competitor — learn from what it publishes; never an outreach target",
  }[group]
  return `${parts.join(", ")}; ${route}.`
}

/** One website in detail: its counts, history, labels over time, register entries, opportunities and improvements. */
export async function sourceDetail(siteId: string, hostRaw: unknown) {
  const host = normalizeDomain(String(hostRaw ?? ""))
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) throw new GeoError("That is not a website address.")
  const view = await sourcesView(siteId, null)
  const row = view.hosts.find((h) => h.host === host) ?? null
  const history = (await citationHistory(siteId)).get(host) ?? null
  const { rows: labels } = await seoDb().query(
    `SELECT action, before, after, note, actor, at FROM geo.review_log WHERE site_id = $1 AND object = 'source' AND object_id = $2 ORDER BY at DESC`,
    [siteId, host]
  )
  const { rows: presences } = await seoDb().query(
    `SELECT id, channel, kind, display_name, url, status, affiliation, source_type, lookalike FROM geo.presences WHERE site_id = $1 AND host = $2 ORDER BY display_name`,
    [siteId, host]
  )
  const { rows: opps } = await seoDb().query(
    `SELECT o.id, o.rule_key, o.title, o.status, o.gap_type,
            ARRAY(SELECT jsonb_build_object('id', i.id, 'number', i.number, 'status', i.status) FROM geo.intervention_opportunities l JOIN geo.interventions i ON i.id = l.intervention_id
                   WHERE l.opportunity_id = o.id AND l.unlinked_at IS NULL) AS improvements
       FROM geo.opportunities o
      WHERE o.site_id = $1 AND o.current
        AND (o.rule_key IN ($3, $4) OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(o.evidence->'sources', '[]'::jsonb)) s WHERE s->>'host' = $2))
      ORDER BY o.priority, o.rule_key`,
    [siteId, host, `authority:${host}`, `community:${host}`]
  )
  return {
    host,
    source: row,
    history,
    labelHistory: labels.map((l) => ({ action: l.action, before: l.before, after: l.after, note: l.note, by: l.actor, at: new Date(l.at).toISOString() })),
    presences: presences.map((p) => ({ id: p.id, channel: p.channel, kind: p.kind, displayName: p.display_name, url: p.url, status: p.status, affiliation: p.affiliation, sourceType: p.source_type, lookalike: p.lookalike })),
    opportunities: opps.map((o) => ({ id: o.id, ruleKey: o.rule_key, title: o.title, status: o.status, gapType: o.gap_type, improvements: o.improvements ?? [] })),
  }
}
