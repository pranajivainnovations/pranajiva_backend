import { createHash } from "crypto"

import { seoDb } from "../seo/db"
import { labelsFor } from "./intel/service"
import { createIntervention } from "./interventions"
import { presenceView } from "./presence"
import { groupOf } from "./source-review"
import { GeoError } from "./types"

/**
 * Sprint 5D — outside work, on the Sprint 4 improvements. Nothing here contacts anyone, posts,
 * edits a listing or creates a Board task:
 *
 *   Proposals   the two "tracked only" Sprint 5 groups (independent mentions, marketplaces) split
 *               into small, owner-confirmed proposals — by kind of website / channel and action —
 *               never one task per opportunity. Competitors are listed to learn from, never as a
 *               target. Websites nobody has labelled yet must be labelled first.
 *   Confirm     a person confirms one proposal with the channel, who it is useful to and the signal
 *               that would show it happened; it becomes an ordinary proposed improvement (the six
 *               statuses and their history stay the only workflow). Board tasks are still made from
 *               the improvement, on purpose, by a person.
 *   Steps       'external' history entries a person records: contacted, replied, agreed, declined,
 *               published, follow-up, note. Only after approval. A reply or an agreement is not a
 *               published result; "published" names the register entry, whose own check verifies it.
 *               Business organisation and role only — no personal e-mail addresses or phone numbers.
 */

export const EXTERNAL_VERSION = "external-v1"
export const STEPS = ["contacted", "replied", "agreed", "declined", "published", "follow_up", "note"] as const
export type Step = (typeof STEPS)[number]
const OUTSIDE = new Set(["external_authority", "marketplace", "social"])
const WORKING = new Set(["approved", "in_progress", "implemented", "verified"])

const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max)
const keyOf = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16)
const sortKeys = (k: string[]) => [...new Set(k)].sort((a, b) => a.localeCompare(b, "en", { numeric: true }))

interface Opp {
  id: string
  rule_key: string
  prompt_keys: string[]
  gap_type: string
  title: string
  evidence: any
}

export interface ExternalProposal {
  key: string
  kind: "official_channels" | "marketplace" | "source" | "social" | "label_first" | "learn"
  title: string
  actionType: "external_authority" | "marketplace" | "social" | null
  creatable: boolean
  channel: string
  hosts: string[]
  promptKeys: string[]
  opportunityIds: string[]
  answers: { api: number; app: number }
  why: string
  signal: string
}

/** The split of the Sprint 5 groups. Rules only; a person picks, edits and confirms. */
export async function externalProposals(siteId: string) {
  const { rows: opps } = await seoDb().query<Opp>(
    `SELECT o.id, o.rule_key, o.prompt_keys, o.gap_type, o.title, o.evidence FROM geo.opportunities o
      WHERE o.site_id = $1 AND o.current AND o.status <> 'rejected' AND o.target_kind = 'external'
        AND NOT EXISTS (SELECT 1 FROM geo.intervention_opportunities l JOIN geo.interventions i ON i.id = l.intervention_id
                         WHERE l.opportunity_id = o.id AND l.unlinked_at IS NULL AND i.status <> 'closed')
      ORDER BY o.rule_key`,
    [siteId]
  )
  const { labelOf } = await labelsFor(siteId)
  const cohort = (o: Opp) => (o.evidence?.cohort ?? (o.rule_key.startsWith("app:") ? "app" : "api")) as "api" | "app"
  const answersOf = (list: Opp[]) => ({
    api: new Set(list.filter((o) => cohort(o) === "api").flatMap((o) => (o.evidence?.answers ?? []).map((a: any) => a.requestId))).size,
    app: new Set(list.filter((o) => cohort(o) === "app").flatMap((o) => (o.evidence?.answers ?? []).map((a: any) => a.requestId))).size,
  })
  const out: ExternalProposal[] = []

  /* 1. Official channels and listings not yet verified in the register (the spec's first practical step). */
  const reg = await presenceView(siteId)
  /* The core own channels always; optional ones (founder, YouTube, LinkedIn) only once someone recorded them. */
  const CORE = new Set(["website", "instagram", "facebook", "google_business"])
  const OWN = new Set([...CORE, "founder", "youtube", "linkedin"])
  const unverified = reg.checklist.filter((c) => OWN.has(c.key) && c.verified === 0 && (CORE.has(c.key) || c.recorded > 0))
  if (unverified.length)
    out.push({
      key: keyOf("official_channels"),
      kind: "official_channels",
      title: "Confirm PranaJiva's own channels and listings",
      actionType: "social",
      creatable: true,
      channel: unverified.map((c) => c.label).join(", "),
      hosts: [],
      promptKeys: [],
      opportunityIds: [],
      answers: { api: 0, app: 0 },
      why: `Not verified in the register yet: ${unverified.map((c) => c.label).join(", ")}. Each one is checked by a person on its public page; nothing is assumed to exist.`,
      signal: "Each official channel is recorded in the register and verified from its public page, with the date.",
    })

  /* 2. Marketplaces: one proposal for the owner's channel decision and the listing checks. */
  const markets = opps.filter((o) => o.gap_type === "commercial_availability")
  if (markets.length) {
    const hosts = [...new Set(markets.flatMap((o) => (o.evidence?.sources ?? []).map((s: any) => String(s.host))))].sort()
    out.push({
      key: keyOf(`marketplace|${markets.map((o) => o.id).sort().join(",")}`),
      kind: "marketplace",
      title: "Verify marketplace listings and the core products",
      actionType: "marketplace",
      creatable: true,
      channel: hosts.join(", ") || "marketplaces",
      hosts: hosts as string[],
      promptKeys: sortKeys(markets.flatMap((o) => o.prompt_keys)),
      opportunityIds: markets.map((o) => o.id),
      answers: answersOf(markets),
      why: `Engines send buyers to ${hosts.length} marketplace${hosts.length === 1 ? "" : "s"} on these questions. Where PranaJiva sells there, check each listing against the approved facts; where it does not, it is the owner's channel decision. A listing is commercial, never an endorsement.`,
      signal: "Each listing PranaJiva actually has is in the register and verified, with differences from the approved facts reviewed.",
    })
  }

  /* 3. Authority opportunities, split by the kind of website they cite. */
  const authority = opps.filter((o) => o.gap_type === "authority_gap")
  const competitors = authority.filter((o) => /(^|:)authority:competitor:/.test(o.rule_key))
  if (competitors.length)
    out.push({
      key: keyOf(`learn|${competitors.map((o) => o.id).sort().join(",")}`),
      kind: "learn",
      title: `Learn from ${competitors.length} competitor opportunit${competitors.length === 1 ? "y" : "ies"}`,
      actionType: null,
      creatable: false,
      channel: "competitors",
      hosts: [],
      promptKeys: sortKeys(competitors.flatMap((o) => o.prompt_keys)),
      opportunityIds: competitors.map((o) => o.id),
      answers: answersOf(competitors),
      why: "What competitors publish that engines cite — useful for PranaJiva's own content, never an outreach target. Handle these as content improvements if anything.",
      signal: "",
    })
  const byHost = new Map<string, { group: string; label: string; opps: Opp[] }>()
  for (const o of authority) {
    if (competitors.includes(o)) continue
    for (const s of (o.evidence?.sources ?? []) as Array<{ host: string }>) {
      const host = String(s.host)
      const label = labelOf(host)
      const group = groupOf(label.label)
      if (!group || group === "competitor" || label.affiliation === "unrelated") continue
      const e = byHost.get(host) ?? { group, label: label.label, opps: [] }
      if (!e.opps.includes(o)) e.opps.push(o)
      byHost.set(host, e)
    }
  }
  const unlabelled = [...byHost.entries()].filter(([, e]) => e.group === "unlabelled")
  if (unlabelled.length)
    out.push({
      key: keyOf(`label|${unlabelled.map(([h]) => h).sort().join(",")}`),
      kind: "label_first",
      title: `Label ${unlabelled.length} cited website${unlabelled.length === 1 ? "" : "s"} before deciding anything`,
      actionType: null,
      creatable: false,
      channel: "Sources → Review",
      hosts: unlabelled.map(([h]) => h).sort(),
      promptKeys: sortKeys(unlabelled.flatMap(([, e]) => e.opps.flatMap((o) => o.prompt_keys))),
      opportunityIds: [...new Set(unlabelled.flatMap(([, e]) => e.opps.map((o) => o.id)))],
      answers: answersOf([...new Set(unlabelled.flatMap(([, e]) => e.opps))]),
      why: "Nobody has said what kind of website these are or who they belong to. An unknown website is never treated as independent or as a target.",
      signal: "",
    })
  for (const [host, e] of byHost) {
    if (e.group === "unlabelled") continue
    const social = e.group === "social"
    const marketplace = e.group === "marketplace"
    out.push({
      key: keyOf(`host|${host}|${e.opps.map((o) => o.id).sort().join(",")}`),
      kind: social ? "social" : "source",
      title: social ? `Map PranaJiva's own content on ${host} to these questions` : marketplace ? `Check PranaJiva's presence on ${host}` : `Review ${host} as a ${e.group === "listing" ? "listing" : e.group === "partner" ? "partner" : "source"} for these questions`,
      actionType: social ? "social" : marketplace ? "marketplace" : "external_authority",
      creatable: true,
      channel: host,
      hosts: [host],
      promptKeys: sortKeys(e.opps.flatMap((o) => o.prompt_keys)),
      opportunityIds: e.opps.map((o) => o.id),
      answers: answersOf(e.opps),
      why: social
        ? `${host} content is cited on these questions. Link PranaJiva's existing posts or videos there first (Content tab); new material only if it is genuinely useful.`
        : e.group === "listing"
          ? `A directory or listing cited on these questions. An accurate entry may be accepted; check what it requires. No paid or spam directories.`
          : e.group === "partner"
            ? `An organisation PranaJiva worked with. It may publish its own account of the work — only with its permission.`
            : `An independent website cited on these questions. Something genuinely useful to its readers may be worth offering to its editor — a decision for the owner. Being mentioned there would not guarantee visibility.`,
      signal: social ? "Existing PranaJiva content on this platform is linked to the questions." : `A genuine, dated mention on ${host}, recorded and verified in the register.`,
    })
  }
  const order = { official_channels: 0, marketplace: 1, source: 2, social: 3, label_first: 4, learn: 5 }
  out.sort((a, b) => order[a.kind] - order[b.kind] || b.answers.api + b.answers.app - (a.answers.api + a.answers.app) || a.title.localeCompare(b.title))
  return { version: EXTERNAL_VERSION, proposals: out, open: opps.length }
}

/** Confirm one proposal as a proposed improvement. Channel, audience benefit and expected signal are required. */
export async function confirmExternal(siteId: string, input: Record<string, unknown>, by: string) {
  const { proposals } = await externalProposals(siteId)
  const p = proposals.find((x) => x.key === text(input.key, 32))
  if (!p) throw new GeoError("That proposal is no longer current. Reload the list.")
  if (!p.creatable || !p.actionType) throw new GeoError("This group is for review only; it cannot become outside work.")
  const channel = text(input.channel, 120) || p.channel
  const audience = text(input.audience, 600)
  const signal = text(input.signal, 600) || p.signal
  if (!audience) throw new GeoError("Say who this is useful to, and how (the reader or customer benefit).")
  if (!signal) throw new GeoError("Set the signal that would show it happened.")
  const chosen = Array.isArray(input.opportunityIds) ? input.opportunityIds.map(String).filter((id) => p.opportunityIds.includes(id)) : p.opportunityIds
  return createIntervention(
    siteId,
    {
      title: text(input.title, 200) || p.title,
      actionType: p.actionType,
      priority: input.priority ?? 1,
      opportunityIds: chosen,
      plan: text(input.plan, 4000) || p.why,
      expectedOutcome: signal,
      ownerId: input.ownerId,
      targetDate: input.targetDate,
      brief: { external: { channel, audience, signal, hosts: p.hosts } },
    },
    by
  )
}

/* ── Steps of outside work ────────────────────────────────────────────────────────────────────── */

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/
const PHONE = /(\+?\d[\d\s().-]{8,}\d)/

/** Record one step. Only on an approved outside improvement; never in the future; no personal contact details. */
export async function addExternalStep(siteId: string, interventionId: string, input: Record<string, unknown>, by: string, now = new Date()) {
  const { rows } = await seoDb().query(`SELECT action_type, status, refs FROM geo.interventions WHERE id = $1 AND site_id = $2`, [interventionId, siteId])
  const iv = rows[0]
  if (!iv) throw new GeoError("That improvement was not found.")
  if (!OUTSIDE.has(iv.action_type)) throw new GeoError("Outside steps belong to outside work (independent sources, marketplaces, social).")
  if (!WORKING.has(iv.status)) throw new GeoError("Approve the improvement before recording outside steps.")
  const step = String(input.step ?? "") as Step
  if (!(STEPS as readonly string[]).includes(step)) throw new GeoError("Choose the step.")
  const at = input.at ? new Date(String(input.at)) : now
  if (Number.isNaN(at.getTime()) || at.getTime() > now.getTime() + 5 * 60000) throw new GeoError("A step is recorded once it has happened; the date cannot be in the future.")
  const organisation = text(input.organisation, 120)
  const note = text(input.note, 1000)
  if (!note) throw new GeoError("Say what happened.")
  for (const v of [organisation, note]) if (EMAIL.test(v) || PHONE.test(v)) throw new GeoError("Keep personal e-mail addresses and phone numbers out of OPS: name the organisation and the role only.")
  const evidenceUrl = text(input.evidenceUrl, 2000)
  if (evidenceUrl && !/^https:\/\//i.test(evidenceUrl)) throw new GeoError("An evidence link must start with https://.")
  let presence: { id: string; status: string; displayName: string } | null = null
  if (input.presenceId) {
    const { rows: p } = await seoDb().query(`SELECT id, status, display_name FROM geo.presences WHERE id = $1 AND site_id = $2`, [text(input.presenceId, 64), siteId])
    if (!p[0]) throw new GeoError("That register entry is not on this site.")
    presence = { id: p[0].id, status: p[0].status, displayName: p[0].display_name }
  }
  if (step === "published" && !presence) throw new GeoError("Record the published page in the register first, then name it here. Its own check verifies it.")
  const dueOn = step === "follow_up" ? text(input.dueOn, 10) : ""
  if (step === "follow_up" && (!/^\d{4}-\d{2}-\d{2}$/.test(dueOn) || Number.isNaN(Date.parse(dueOn)))) throw new GeoError("Give the follow-up date.")
  const after = { step, at: at.toISOString(), organisation: organisation || null, evidenceUrl: evidenceUrl || null, presenceId: presence?.id ?? null, presenceStatus: presence?.status ?? null, dueOn: dueOn || null }
  await seoDb().query(`INSERT INTO geo.intervention_events (intervention_id, site_id, kind, after, note, actor) VALUES ($1, $2, 'external', $3, $4, $5)`, [interventionId, siteId, JSON.stringify(after), note, by])
  /* A published page is linked to the improvement as a register reference, once. */
  if (presence && !((iv.refs?.presence ?? []) as Array<{ key: string }>).some((r) => r.key === presence!.id)) {
    const refs = { ...(iv.refs ?? {}), presence: [...(iv.refs?.presence ?? []), { key: presence.id, title: presence.displayName, statusAtLink: presence.status, linkedBy: by, linkedAt: now.toISOString() }] }
    await seoDb().query(`UPDATE geo.interventions SET refs = $3, updated_at = NOW() WHERE id = $1 AND site_id = $2`, [interventionId, siteId, JSON.stringify(refs)])
    await seoDb().query(`INSERT INTO geo.intervention_events (intervention_id, site_id, kind, after, note, actor) VALUES ($1, $2, 'refs', $3, $4, $5)`, [
      interventionId,
      siteId,
      JSON.stringify({ kind: "presence", key: presence.id, title: presence.displayName }),
      "Linked with an outside step",
      by,
    ])
  }
  return externalSteps(siteId, interventionId, now)
}

/** The steps, newest last, with each published page's current register status and the follow-up still due. */
export async function externalSteps(siteId: string, interventionId: string, now = new Date()) {
  const { rows } = await seoDb().query(
    `SELECT e.id, e.after, e.note, e.actor, e.at, p.status AS presence_status, p.display_name AS presence_name, p.last_verified_at
       FROM geo.intervention_events e LEFT JOIN geo.presences p ON p.id::text = e.after->>'presenceId' AND p.site_id = e.site_id
      WHERE e.intervention_id = $1 AND e.site_id = $2 AND e.kind = 'external' ORDER BY e.at, e.id`,
    [interventionId, siteId]
  )
  const steps = rows.map((r) => ({
    id: r.id as string,
    step: r.after.step as Step,
    at: r.after.at as string,
    organisation: (r.after.organisation as string) ?? null,
    evidenceUrl: (r.after.evidenceUrl as string) ?? null,
    dueOn: (r.after.dueOn as string) ?? null,
    presence: r.after.presenceId ? { id: r.after.presenceId as string, name: (r.presence_name as string) ?? null, statusAtStep: (r.after.presenceStatus as string) ?? null, status: (r.presence_status as string) ?? null, lastVerifiedAt: r.last_verified_at ? new Date(r.last_verified_at).toISOString() : null } : null,
    note: r.note as string,
    by: r.actor as string,
    recordedAt: new Date(r.at).toISOString(),
  }))
  const last = steps[steps.length - 1]
  const followUp = last && last.step === "follow_up" ? { dueOn: last.dueOn, overdue: !!last.dueOn && last.dueOn < now.toISOString().slice(0, 10) } : null
  return {
    steps,
    followUp,
    published: steps.filter((s) => s.step === "published").map((s) => ({ at: s.at, presence: s.presence, verified: s.presence?.status === "verified" })),
  }
}

/** Follow-ups due across the site's open outside work (for the weekly report). */
export async function followUpsDue(siteId: string, now = new Date(), withinDays = 7) {
  const { rows } = await seoDb().query(
    `SELECT DISTINCT ON (e.intervention_id) e.intervention_id, i.number, i.title, e.after FROM geo.intervention_events e JOIN geo.interventions i ON i.id = e.intervention_id
      WHERE e.site_id = $1 AND e.kind = 'external' AND i.status <> 'closed' ORDER BY e.intervention_id, e.at DESC, e.id DESC`,
    [siteId]
  )
  const until = new Date(now.getTime() + withinDays * 86400000).toISOString().slice(0, 10)
  return rows
    .filter((r) => r.after.step === "follow_up" && r.after.dueOn && r.after.dueOn <= until)
    .map((r) => ({ interventionId: r.intervention_id as string, number: r.number as number, title: r.title as string, dueOn: r.after.dueOn as string, overdue: r.after.dueOn < now.toISOString().slice(0, 10) }))
}
