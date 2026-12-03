import { createHash } from "crypto"

import { seoDb } from "../seo/db"
import { GROUNDING_REDIRECT_HOST, normalizeUrl } from "./evidence"
import { coverageView } from "./intel/service"
import { buildBrief, questionsOf, type Brief } from "./intervention-brief"
import { verificationChecks } from "./intervention-verify"
import { isMismatch, isUsable } from "./metrics"
import { resolvedSlots } from "./observations"
import { normalizeDomain } from "./settings"
import { GeoError, type RunConfig } from "./types"

/**
 * Sprint 4 — improvements (interventions). An opportunity is evidence of a weakness; an improvement is
 * the change PranaJiva decides to make about one or more of them. This module keeps the register
 * (4D) and the basic approval/execution tracking (4C part 1):
 *
 *   status      proposed → approved → in_progress → implemented → verified → closed
 *               (closing needs a note; reopening and rolling back are recorded events)
 *   baseline    frozen when the improvement is approved, before anything changes: the latest
 *               comparable AI answers to its questions, 28/14/7 final days of Google and Bing data for
 *               its pages, index, crawler and content state. Append-only; a later capture is a new
 *               revision with a reason, and one taken after the change happened is labelled
 *               retrospective — never silently backdated.
 *
 * Nothing here edits the website, the CMS or the catalogue, publishes, or calls a paid service. The
 * opportunity decisions it links to are never changed by it.
 */

export const INTERVENTIONS_VERSION = "interventions-v1"
/** v2: fact claims per observation; specific runs for evaluations. */
export const SNAPSHOT_VERSION = "ivsnap-v2"

export const ACTION_TYPES = ["content", "factual", "technical", "catalogue", "internal_links", "external_authority", "marketplace", "social", "business_decision"] as const
export type ActionType = (typeof ACTION_TYPES)[number]
/** Outside the website: no page target needed; tracked here, worked on in Sprint 5 or as an owner decision. */
const OFF_SITE: ReadonlySet<string> = new Set(["external_authority", "marketplace", "social", "business_decision"])

export const STATUSES = ["proposed", "approved", "in_progress", "implemented", "verified", "closed"] as const
export type Status = (typeof STATUSES)[number]

/** Allowed moves (closing is allowed from anywhere open, with a note). */
const MOVES: Record<Status, Status[]> = {
  proposed: ["approved", "closed"],
  approved: ["in_progress", "implemented", "proposed", "closed"],
  in_progress: ["implemented", "approved", "closed"],
  implemented: ["verified", "in_progress", "closed"],
  verified: ["closed"],
  closed: [],
}

const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max)
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}` : JSON.stringify(v ?? null)
const sha = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex")
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)
const day = (d: Date) => d.toISOString().slice(0, 10)
const addDays = (d: string, n: number) => day(new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000))
/** The same page whatever its scheme, www or trailing slash (meaningful query parameters kept). */
const KEY = (col: string) => `regexp_replace(regexp_replace(${col}, '^https?://(www\\.)?', 'https://'), '/+$', '')`

async function siteHost(siteId: string) {
  const { rows } = await seoDb().query(`SELECT base_url FROM seo.sites WHERE id = $1`, [siteId])
  if (!rows[0]) throw new GeoError("That site was not found.")
  return normalizeDomain(rows[0].base_url)
}

/** Page targets, normalised; only this site's own pages. */
async function cleanTargets(siteId: string, raw: unknown): Promise<string[]> {
  const list = (Array.isArray(raw) ? raw : String(raw ?? "").split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean)
  const host = await siteHost(siteId)
  const out = new Set<string>()
  for (const r of list.slice(0, 20)) {
    const n = normalizeUrl(/^https?:\/\//i.test(r) ? r : `https://${host}${r.startsWith("/") ? "" : "/"}${r}`)
    if (!n) throw new GeoError(`"${r.slice(0, 80)}" is not a web address.`)
    if (n.host !== host) throw new GeoError(`${n.url} is not a page of ${host}. Work outside the website has no page target.`)
    out.add(n.url)
  }
  return [...out].sort()
}

async function checkOwner(ownerId: unknown): Promise<string | null> {
  const id = text(ownerId, 64)
  if (!id) return null
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new GeoError("Choose the owner from the OPS team list.")
  const { rows } = await seoDb().query(`SELECT 1 FROM baker_network.ops_users WHERE id = $1 AND is_active`, [id]).catch(() => ({ rows: [] as any[] }))
  if (!rows[0]) throw new GeoError("That owner is not an active OPS user.")
  return id
}

function checkDate(v: unknown): string | null {
  const s = text(v, 10)
  if (!s) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new GeoError("Give the target date as a date.")
  return s
}

async function event(
  q: { query: (sql: string, p: unknown[]) => Promise<unknown> },
  siteId: string,
  id: string,
  kind: string,
  e: { from?: string | null; to?: string | null; before?: unknown; after?: unknown; note?: string | null },
  by: string
) {
  await q.query(
    `INSERT INTO geo.intervention_events (intervention_id, site_id, kind, from_status, to_status, before, after, note, actor) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, siteId, kind, e.from ?? null, e.to ?? null, e.before == null ? null : JSON.stringify(e.before), e.after == null ? null : JSON.stringify(e.after), e.note ?? null, by]
  )
}

/** Opportunities of this site, with the prompts they concern. */
async function siteOpportunities(siteId: string, ids: string[]) {
  if (!ids.length) return []
  const { rows } = await seoDb().query(`SELECT id, prompt_keys, rule_key, target_url FROM geo.opportunities WHERE site_id = $1 AND id = ANY($2::uuid[])`, [siteId, ids])
  if (rows.length !== new Set(ids).size) throw new GeoError("One of those opportunities is not on this site.")
  return rows as Array<{ id: string; prompt_keys: string[]; rule_key: string; target_url: string | null }>
}

/** A brief edited by a person: known fields only, plain strings, bounded. */
function cleanBrief(v: unknown, fallback: Brief | Record<string, unknown>): Record<string, unknown> {
  if (!v || typeof v !== "object") return { ...fallback }
  const b = v as Record<string, unknown>
  const strs = (x: unknown, n: number) => (Array.isArray(x) ? x.map((y) => text(y, 300)).filter(Boolean).slice(0, n) : undefined)
  return {
    ...fallback,
    ...(b.benefit !== undefined ? { benefit: text(b.benefit, 1000) } : {}),
    ...(strs(b.editorial, 12) ? { editorial: strs(b.editorial, 12) } : {}),
    ...(strs(b.checklist, 20) ? { checklist: strs(b.checklist, 20) } : {}),
    ...(strs(b.metrics, 12) ? { metrics: strs(b.metrics, 12) } : {}),
    ...(b.coverageNote !== undefined ? { coverageNote: text(b.coverageNote, 1000) } : {}),
    ...(b.external && typeof b.external === "object" ? { external: cleanExternal(b.external as Record<string, unknown>) } : {}),
  }
}

/** 5D — outside work: which channel, who it is useful to, and the signal that would show it happened. Plain text only. */
function cleanExternal(e: Record<string, unknown>) {
  return { channel: text(e.channel, 120), audience: text(e.audience, 600), signal: text(e.signal, 600), hosts: Array.isArray(e.hosts) ? e.hosts.map((h) => text(h, 120)).filter(Boolean).slice(0, 20) : [] }
}

async function defaultBrief(siteId: string, actionType: ActionType, promptKeys: string[], oppIds: string[]) {
  const questions = await questionsOf(siteId, promptKeys)
  const coverage = await coverageView(siteId)
    .then((c) => c.questions.map((q: any) => ({ key: q.key as string, class: (q.class as string) ?? null, page: (q.page?.url as string) ?? null })))
    .catch(() => [])
  const { rows: opps } = oppIds.length ? await seoDb().query(`SELECT evidence, rule_key FROM geo.opportunities WHERE site_id = $1 AND id = ANY($2::uuid[])`, [siteId, oppIds]) : { rows: [] }
  return buildBrief(actionType, questions, coverage, opps)
}

const uuids = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x)).filter((x) => /^[0-9a-f-]{36}$/i.test(x))

/* ── Register ────────────────────────────────────────────────────────────────────────────────── */

export async function createIntervention(siteId: string, input: Record<string, unknown>, by: string) {
  const title = text(input.title, 200)
  if (!title) throw new GeoError("Give the improvement a short title.")
  const actionType = String(input.actionType ?? "")
  if (!(ACTION_TYPES as readonly string[]).includes(actionType)) throw new GeoError("Choose what kind of change this is.")
  const priority = Number(input.priority ?? 1)
  if (![0, 1, 2].includes(priority)) throw new GeoError("Priority is P0, P1 or P2.")
  const targets = OFF_SITE.has(actionType) ? [] : await cleanTargets(siteId, input.targets)
  const oppIds = [...new Set(uuids(input.opportunityIds))]
  const opps = await siteOpportunities(siteId, oppIds)
  const promptKeys = [...new Set([...opps.flatMap((o) => o.prompt_keys ?? []), ...(Array.isArray(input.promptKeys) ? input.promptKeys.map(String) : [])])].sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true })
  )
  const ownerId = await checkOwner(input.ownerId)
  const targetDate = checkDate(input.targetDate)
  const brief = cleanBrief(input.brief, await defaultBrief(siteId, actionType as ActionType, promptKeys, oppIds))

  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('geo-interventions:' || $1::text))`, [siteId])
    /* The same change on the same pages is one improvement: reuse it rather than open a duplicate. */
    const { rows: dup } = await client.query(
      `SELECT number, title FROM geo.interventions WHERE site_id = $1 AND status <> 'closed' AND action_type = $2 AND targets = $3::text[] ${targets.length ? "" : "AND lower(title) = lower($4)"} LIMIT 1`,
      targets.length ? [siteId, actionType, targets] : [siteId, actionType, targets, title]
    )
    if (dup[0]) throw new GeoError(`IV-${dup[0].number} (“${dup[0].title}”) is already open for this kind of change on the same page(s). Link the opportunity to it instead.`)
    const { rows: n } = await client.query(`SELECT COALESCE(MAX(number), 0) + 1 AS n FROM geo.interventions WHERE site_id = $1`, [siteId])
    const { rows } = await client.query(
      `INSERT INTO geo.interventions (site_id, number, title, action_type, priority, targets, prompt_keys, plan, expected_outcome, owner_id, target_date, created_by, brief)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id, number`,
      [siteId, n[0].n, title, actionType, priority, targets, promptKeys, text(input.plan, 4000) || null, text(input.expectedOutcome, 1000) || null, ownerId, targetDate, by, JSON.stringify(brief)]
    )
    const id = rows[0].id as string
    for (const o of opps) await client.query(`INSERT INTO geo.intervention_opportunities (intervention_id, opportunity_id, site_id, linked_by) VALUES ($1, $2, $3, $4)`, [id, o.id, siteId, by])
    await event(client, siteId, id, "created", { to: "proposed", after: { title, actionType, priority, targets, promptKeys, opportunities: oppIds, ownerId, targetDate } }, by)
    await client.query("COMMIT")
    return { id, number: rows[0].number as number }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

/** Title, plan, expected outcome, owner, date, priority: editable until closed. Scope (pages, type, links) is separate. */
export async function updateDetails(siteId: string, id: string, input: Record<string, unknown>, by: string) {
  const cur = await row(siteId, id)
  if (cur.status === "closed") throw new GeoError("Reopen it first; a closed improvement is kept as it was.")
  const next = {
    title: input.title !== undefined ? text(input.title, 200) : cur.title,
    plan: input.plan !== undefined ? text(input.plan, 4000) || null : cur.plan,
    expected_outcome: input.expectedOutcome !== undefined ? text(input.expectedOutcome, 1000) || null : cur.expected_outcome,
    owner_id: input.ownerId !== undefined ? await checkOwner(input.ownerId) : cur.owner_id,
    target_date: input.targetDate !== undefined ? checkDate(input.targetDate) : cur.target_date ? day(new Date(cur.target_date)) : null,
    priority: input.priority !== undefined ? Number(input.priority) : cur.priority,
  }
  if (!next.title) throw new GeoError("Give the improvement a short title.")
  if (![0, 1, 2].includes(next.priority)) throw new GeoError("Priority is P0, P1 or P2.")
  if (cur.expected_outcome && !next.expected_outcome && cur.status !== "proposed") throw new GeoError("An approved improvement keeps its success signal; change it rather than clear it.")
  if (input.brief !== undefined) {
    const brief = cleanBrief(input.brief, cur.brief ?? {})
    if (JSON.stringify(brief) !== JSON.stringify(cur.brief ?? {})) {
      await seoDb().query(`UPDATE geo.interventions SET brief = $3, updated_at = NOW() WHERE id = $1 AND site_id = $2`, [id, siteId, JSON.stringify(brief)])
      await event(seoDb(), siteId, id, "details", { before: { brief: cur.brief }, after: { brief } }, by)
    }
  }
  const changed = Object.fromEntries(Object.entries(next).filter(([k, v]) => String(v ?? "") !== String(k === "target_date" ? (cur.target_date ? day(new Date(cur.target_date)) : "") : (cur[k] ?? ""))))
  if (!Object.keys(changed).length) return { changed: [] as string[] }
  const before = Object.fromEntries(Object.keys(changed).map((k) => [k, cur[k] ?? null]))
  /* A success signal changed after approval is a scope change: it is recorded with a reason. */
  const note = text(input.note, 1000) || null
  if ("expected_outcome" in changed && cur.status !== "proposed" && !note) throw new GeoError("Say why the success signal changed after approval.")
  await seoDb().query(
    `UPDATE geo.interventions SET title = $3, plan = $4, expected_outcome = $5, owner_id = $6, target_date = $7, priority = $8, updated_at = NOW() WHERE id = $1 AND site_id = $2`,
    [id, siteId, next.title, next.plan, next.expected_outcome, next.owner_id, next.target_date, next.priority]
  )
  await event(seoDb(), siteId, id, "details", { before, after: changed, note }, by)
  return { changed: Object.keys(changed) }
}

/** Pages, kind of change and linked opportunities. Needs a reason once approved; locked once implemented. */
export async function updateScope(siteId: string, id: string, input: Record<string, unknown>, by: string) {
  const cur = await row(siteId, id)
  if (["implemented", "verified", "closed"].includes(cur.status)) throw new GeoError("The change has been made; its scope is kept as implemented. Open a new improvement for further work.")
  const note = text(input.note, 1000)
  if (cur.status !== "proposed" && !note) throw new GeoError("Say why the scope changed after approval.")
  const actionType = input.actionType !== undefined ? String(input.actionType) : cur.action_type
  if (!(ACTION_TYPES as readonly string[]).includes(actionType)) throw new GeoError("Choose what kind of change this is.")
  const targets = OFF_SITE.has(actionType) ? [] : input.targets !== undefined ? await cleanTargets(siteId, input.targets) : cur.targets
  const add = [...new Set(uuids(input.link))]
  const drop = [...new Set(uuids(input.unlink))]
  const opps = await siteOpportunities(siteId, add)
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    for (const o of opps)
      await client.query(
        `INSERT INTO geo.intervention_opportunities (intervention_id, opportunity_id, site_id, linked_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (intervention_id, opportunity_id) DO UPDATE SET unlinked_at = NULL, unlinked_by = NULL, linked_by = EXCLUDED.linked_by, linked_at = NOW()`,
        [id, o.id, siteId, by]
      )
    for (const o of drop)
      await client.query(`UPDATE geo.intervention_opportunities SET unlinked_at = NOW(), unlinked_by = $3 WHERE intervention_id = $1 AND opportunity_id = $2 AND unlinked_at IS NULL`, [id, o, by])
    const { rows: linked } = await client.query(
      `SELECT o.prompt_keys FROM geo.intervention_opportunities l JOIN geo.opportunities o ON o.id = l.opportunity_id WHERE l.intervention_id = $1 AND l.unlinked_at IS NULL`,
      [id]
    )
    const promptKeys = [...new Set([...linked.flatMap((r) => r.prompt_keys ?? []), ...(Array.isArray(input.promptKeys) ? input.promptKeys.map(String) : cur.prompt_keys)])].sort((a, b) =>
      a.localeCompare(b, "en", { numeric: true })
    )
    await client.query(`UPDATE geo.interventions SET action_type = $3, targets = $4, prompt_keys = $5, updated_at = NOW() WHERE id = $1 AND site_id = $2`, [id, siteId, actionType, targets, promptKeys])
    await event(
      client,
      siteId,
      id,
      "scope",
      { before: { actionType: cur.action_type, targets: cur.targets, promptKeys: cur.prompt_keys }, after: { actionType, targets, promptKeys, linked: add, unlinked: drop }, note: note || null },
      by
    )
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
  const baseline = await latestSnapshot(id, "baseline")
  return { baselineOutOfDate: Boolean(baseline && cur.status !== "proposed") }
}

async function row(siteId: string, id: string) {
  const { rows } = await seoDb().query(`SELECT * FROM geo.interventions WHERE id = $1 AND site_id = $2`, [id, siteId])
  if (!rows[0]) throw new GeoError("That improvement was not found.")
  return rows[0]
}

async function latestSnapshot(id: string, milestone: string) {
  const { rows } = await seoDb().query(
    `SELECT id, revision, retrospective, as_of, created_at, sha256 FROM geo.intervention_snapshots WHERE intervention_id = $1 AND milestone = $2 ORDER BY revision DESC LIMIT 1`,
    [id, milestone]
  )
  return rows[0] ?? null
}

/* ── Status ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * Move an improvement on. Approval freezes the baseline (when there is none yet). Marking it
 * implemented records what changed, where and when; if the only baseline was captured after that
 * moment, a baseline from the data dated before the change is frozen and labelled retrospective.
 * A changed AI answer never marks anything implemented: only a person does, with the details.
 */
export async function setStatus(siteId: string, id: string, input: Record<string, unknown>, by: string, now = new Date()) {
  const cur = await row(siteId, id)
  const from = cur.status as Status
  const to = String(input.status ?? "") as Status
  const note = text(input.note, 2000)
  if (input.rollback === true) return rollback(siteId, cur, input, by, now)
  if (input.reopen === true) {
    if (from !== "closed") throw new GeoError("Only a closed improvement can be reopened.")
    if (!note) throw new GeoError("Say why it is reopened.")
    await seoDb().query(`UPDATE geo.interventions SET status = 'proposed', close_decision = NULL, updated_at = NOW() WHERE id = $1`, [id])
    await event(seoDb(), siteId, id, "reopened", { from, to: "proposed", note }, by)
    return { status: "proposed" as Status }
  }
  if (!(STATUSES as readonly string[]).includes(to)) throw new GeoError("Choose a status.")
  if (!MOVES[from].includes(to)) throw new GeoError(`An improvement that is ${from.replace("_", " ")} cannot be moved to ${to.replace("_", " ")}.`)
  const needsNote = to === "approved" || to === "closed" || to === "verified" || to === "proposed"
  if (needsNote && !note) throw new GeoError(to === "verified" ? "Describe how it was checked (what you looked at, and what you saw)." : "Add a short note for the record.")

  const patch: Record<string, unknown> = {}
  let after: Record<string, unknown> = {}
  if (to === "approved" && from === "proposed") {
    if (!cur.expected_outcome) throw new GeoError("Set the success signal first: what should be observable if this works.")
    if (!OFF_SITE.has(cur.action_type) && !cur.targets.length) throw new GeoError("Name the page(s) this change is for.")
  }
  if (to === "implemented") {
    const when = input.implementedAt ? new Date(String(input.implementedAt)) : null
    if (!when || Number.isNaN(when.getTime())) throw new GeoError("Give the date and time the change went live.")
    if (when.getTime() > now.getTime() + 5 * 60000) throw new GeoError("The change cannot go live in the future; record it once it has.")
    const summary = text(input.changeSummary, 2000)
    if (!summary) throw new GeoError("Summarise what actually changed.")
    const affected = OFF_SITE.has(cur.action_type) ? [] : input.affectedUrls !== undefined ? await cleanTargets(siteId, input.affectedUrls) : cur.targets
    const outside = affected.filter((u: string) => !cur.targets.includes(u))
    if (outside.length) throw new GeoError(`${outside[0]} is outside the approved scope. Change the scope first (with a reason), then record it.`)
    Object.assign(patch, { implemented_at: when, change_summary: summary, revision: text(input.revision, 300) || null, affected_urls: affected, verified_at: null })
    after = { implementedAt: when.toISOString(), changeSummary: summary, revision: patch.revision, affectedUrls: affected }
  }
  let checks: Awaited<ReturnType<typeof verificationChecks>> | null = null
  if (to === "closed") {
    const decision = String(input.closeDecision ?? "")
    if (!["kept", "extended", "revisit", "rolled_back", "withdrawn"].includes(decision)) throw new GeoError("Choose the decision: keep, extend, revisit, rolled back or withdrawn.")
    Object.assign(patch, { close_decision: decision })
    after = { closeDecision: decision }
  }
  if (to === "verified" && (cur.action_type === "external_authority" || cur.action_type === "marketplace")) {
    /* 5D — outside work is verified only by genuine public evidence: a linked register entry that a person verified. */
    const ids = ((cur.refs?.presence ?? []) as Array<{ key: string }>).map((r) => r.key)
    const { rows: ok } = ids.length ? await seoDb().query(`SELECT 1 FROM geo.presences WHERE site_id = $1 AND id = ANY($2::uuid[]) AND status = 'verified' LIMIT 1`, [siteId, ids]) : { rows: [] as any[] }
    if (!ok[0]) throw new GeoError("Link the published listing, profile or mention from the register, and verify it there, before marking this verified. An invitation or a reply is not a published result.")
  }
  if (to === "verified") {
    /* The automatic checks run first; a failing check needs the person to confirm, with a reason, that it is wrong. */
    checks = await verificationChecks(siteId, id)
    if (checks.live && checks.summary === "fail" && input.override !== true)
      throw new GeoError(
        `The automatic checks found a problem: ${checks.pages
          .flatMap((p) => [...(Object.values(p.checks) as Array<{ state: string; detail: string }>), ...p.cms].filter((c) => c.state === "fail").map((c) => `${p.url.replace(/^https?:\/\/[^/]+/, "") || "/"} — ${c.detail}`))
          .join("; ")}. Fix it, or confirm it as verified anyway with a reason.`
      )
    Object.assign(patch, { verified_at: now })
    after = { verifiedAt: now.toISOString() }
  }

  const sets = ["status = $3", "updated_at = NOW()", ...Object.keys(patch).map((k, i) => `${k} = $${i + 4}`)]
  await seoDb().query(`UPDATE geo.interventions SET ${sets.join(", ")} WHERE id = $1 AND site_id = $2`, [id, siteId, to, ...Object.values(patch)])
  await event(seoDb(), siteId, id, "status", { from, to, after, note: note || null }, by)

  let baseline: { revision: number; retrospective: boolean } | null = null
  if (to === "approved" && !(await latestSnapshot(id, "baseline"))) baseline = await captureSnapshot(siteId, id, "baseline", "Frozen on approval", by, now)
  if (to === "implemented") {
    const b = await latestSnapshot(id, "baseline")
    const when = patch.implemented_at as Date
    /* Minute precision: the time is entered to the minute, so a baseline frozen in that same minute was before the change. */
    if (!b || Math.floor(new Date(b.as_of).getTime() / 60000) > Math.floor(when.getTime() / 60000))
      baseline = await captureSnapshot(siteId, id, "baseline", b ? "The earlier baseline was captured after the change went live" : "No baseline had been captured before the change", by, now, when)
  }
  if (to === "verified") await captureSnapshot(siteId, id, "verification", note, by, now, undefined, { checks })
  return { status: to, baseline }
}

async function rollback(siteId: string, cur: any, input: Record<string, unknown>, by: string, now: Date) {
  if (!["implemented", "verified"].includes(cur.status)) throw new GeoError("Only a change that went live can be rolled back.")
  const note = text(input.note, 2000)
  if (!note) throw new GeoError("Say why it was rolled back, and what was restored.")
  const when = input.implementedAt ? new Date(String(input.implementedAt)) : null
  if (!when || Number.isNaN(when.getTime()) || when.getTime() > now.getTime() + 5 * 60000) throw new GeoError("Give the date and time the rollback went live.")
  const revision = text(input.revision, 300) || null
  /* The rollback is itself a change: it needs its own verification. The original change stays in the history. */
  await seoDb().query(`UPDATE geo.interventions SET status = 'implemented', rolled_back_at = $3, verified_at = NULL, updated_at = NOW() WHERE id = $1 AND site_id = $2`, [cur.id, siteId, when])
  await event(
    seoDb(),
    siteId,
    cur.id,
    "rollback",
    { from: cur.status, to: "implemented", before: { revision: cur.revision, implementedAt: iso(cur.implemented_at) }, after: { rolledBackAt: when.toISOString(), revision }, note },
    by
  )
  return { status: "implemented" as Status, rolledBack: true }
}

/** A deliberate fresh baseline before the change (e.g. after a scope change). Kept beside the earlier ones. */
export async function refreshBaseline(siteId: string, id: string, reason: unknown, by: string, now = new Date()) {
  const cur = await row(siteId, id)
  if (["implemented", "verified", "closed"].includes(cur.status)) throw new GeoError("The change has been made; the baseline before it is kept as it was.")
  const why = text(reason, 500)
  if ((await latestSnapshot(id, "baseline")) && !why) throw new GeoError("Say why the baseline is captured again; the earlier one is kept.")
  return captureSnapshot(siteId, id, "baseline", why || "Captured by hand", by, now)
}

async function captureSnapshot(siteId: string, id: string, milestone: string, reason: string | null, by: string, now: Date, cutoff?: Date, extra?: Record<string, unknown>) {
  const cur = await row(siteId, id)
  const asOf = cutoff ?? now
  const body = { ...(await buildEvidence(siteId, { targets: cur.affected_urls?.length && milestone !== "baseline" ? cur.affected_urls : cur.targets, promptKeys: cur.prompt_keys }, asOf, now)), ...(extra ?? {}) }
  const retrospective = Boolean(cutoff)
  const versions = { snapshot: SNAPSHOT_VERSION, interventions: INTERVENTIONS_VERSION }
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('geo-ivsnap:' || $1::text))`, [id])
    const { rows: last } = await client.query(`SELECT COALESCE(MAX(revision), 0) AS r FROM geo.intervention_snapshots WHERE intervention_id = $1 AND milestone = $2`, [id, milestone])
    const revision = Number(last[0].r) + 1
    await client.query(
      `INSERT INTO geo.intervention_snapshots (intervention_id, site_id, milestone, revision, retrospective, as_of, versions, body, sha256, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [id, siteId, milestone, revision, retrospective, asOf, JSON.stringify(versions), JSON.stringify(body), sha(body), reason, by]
    )
    await event(client, siteId, id, milestone === "baseline" ? "baseline" : "snapshot", { after: { milestone, revision, retrospective, asOf: asOf.toISOString() }, note: reason }, by)
    await client.query("COMMIT")
    return { revision, retrospective }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

/* ── Evidence frozen in a snapshot ───────────────────────────────────────────────────────────── */

/**
 * What was known about these pages and questions as of `asOf` (everything dated before it), read when
 * captured (`capturedAt`). Nothing is fetched; it all comes from what OPS already stores. Fields that
 * only exist as current state (page check, IndexNow) say so, so a retrospective baseline is honest.
 */
export async function buildEvidence(siteId: string, scope: { targets: string[]; promptKeys: string[]; runIds?: string[] }, asOf: Date, capturedAt = new Date()) {
  const host = await siteHost(siteId)
  const keys = scope.targets.map((t) => normalizeUrl(t)?.url ?? t)
  return {
    asOf: asOf.toISOString(),
    capturedAt: capturedAt.toISOString(),
    targets: keys,
    promptKeys: scope.promptKeys,
    pages: await pagesEvidence(siteId, keys, asOf),
    search: await searchEvidence(siteId, keys, asOf),
    geo: await geoEvidence(siteId, scope.promptKeys, keys, host, asOf, scope.runIds),
  }
}

async function pagesEvidence(siteId: string, keys: string[], asOf: Date) {
  const out = []
  for (const k of keys) {
    const { rows: p } = await seoDb().query(
      `SELECT url, status, in_sitemap, title, canonical, robots, words, content_sha256, declared_modified, declared_published, checked_at FROM seo.pages WHERE site_id = $1 AND ${KEY("url")} = $2 ORDER BY checked_at DESC NULLS LAST LIMIT 1`,
      [siteId, k]
    )
    const { rows: v } = await seoDb().query(
      `SELECT content_sha256, title, words, first_seen_at, (SELECT MIN(first_seen_at) FROM seo.page_versions x WHERE x.site_id = $1 AND ${KEY("x.url")} = $2) AS tracked_since
         FROM seo.page_versions WHERE site_id = $1 AND ${KEY("url")} = $2 AND first_seen_at <= $3 ORDER BY first_seen_at DESC LIMIT 1`,
      [siteId, k, asOf]
    )
    const { rows: ins } = await seoDb().query(
      `SELECT inspected_at, verdict, coverage_state, indexing_state, last_crawl_at, google_canonical, error FROM seo.index_inspections WHERE site_id = $1 AND ${KEY("url")} = $2 AND inspected_at <= $3 ORDER BY inspected_at DESC LIMIT 1`,
      [siteId, k, asOf]
    )
    const { rows: inx } = await seoDb().query(`SELECT in_sitemap, lastmod, state, last_sent_at FROM seo.indexnow_urls WHERE site_id = $1 AND ${KEY("url")} = $2 LIMIT 1`, [siteId, k]).catch(() => ({ rows: [] as any[] }))
    const path = new URL(k).pathname.replace(/\/+$/, "") || "/"
    const from = addDays(day(asOf), -28)
    const { rows: cr } = await seoDb().query(
      `SELECT family, SUM(visits)::int AS visits, MAX(day)::text AS last_day FROM seo.crawler_daily
        WHERE site_id = $1 AND verification = 'verified' AND (CASE WHEN path = '/' THEN '/' ELSE regexp_replace(path, '/+$', '') END) = $2 AND day >= $3 AND day < $4::date
        GROUP BY family ORDER BY family`,
      [siteId, path, from, day(asOf)]
    )
    out.push({
      url: k,
      /** The latest SEO check as captured — current state, not history. */
      check: p[0]
        ? {
            status: p[0].status,
            inSitemap: p[0].in_sitemap,
            title: p[0].title,
            canonical: p[0].canonical,
            robots: p[0].robots,
            words: p[0].words,
            contentSha256: p[0].content_sha256,
            declaredModified: iso(p[0].declared_modified),
            declaredPublished: iso(p[0].declared_published),
            checkedAt: iso(p[0].checked_at),
          }
        : null,
      /** The text version in effect at asOf (fingerprints are kept from 3 Dec 2026). */
      contentVersion: v[0] ? { sha256: v[0].content_sha256, title: v[0].title, words: v[0].words, since: iso(v[0].first_seen_at), trackedSince: iso(v[0].tracked_since) } : null,
      googleIndex: ins[0]
        ? { inspectedAt: iso(ins[0].inspected_at), verdict: ins[0].verdict, coverage: ins[0].coverage_state, indexing: ins[0].indexing_state, lastCrawl: iso(ins[0].last_crawl_at), googleCanonical: ins[0].google_canonical, error: ins[0].error }
        : null,
      /** IndexNow keeps current state only. A submission is not indexing. */
      indexNow: inx[0] ? { inSitemap: inx[0].in_sitemap, lastmod: iso(inx[0].lastmod), state: inx[0].state, lastSent: iso(inx[0].last_sent_at) } : null,
      crawlers: { window: { from, to: addDays(day(asOf), -1) }, verifiedVisits: cr.map((r) => ({ family: r.family, visits: r.visits, lastDay: r.last_day })) },
    })
  }
  return out
}

async function searchEvidence(siteId: string, keys: string[], asOf: Date) {
  const out: Record<string, unknown> = {}
  for (const source of ["google", "bing"] as const) {
    /* One end date for the whole site, so every page's windows cover the same final days. */
    const { rows: e } = await seoDb().query(
      `SELECT MAX(data_date)::text AS d FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'total' AND data_state = 'final' AND data_date < $3::date`,
      [siteId, source, day(asOf)]
    )
    const end = e[0]?.d as string | null
    if (!end) {
      out[source] = { available: false, reason: "No final days imported before this date." }
      continue
    }
    const pages = []
    for (const k of keys) {
      const windows: Record<string, unknown> = {}
      for (const n of [28, 14, 7]) {
        const { rows } = await seoDb().query(
          `SELECT COUNT(DISTINCT data_date)::int AS days, COALESCE(SUM(clicks), 0)::int AS clicks, COALESCE(SUM(impressions), 0)::int AS impressions,
                  SUM(position * impressions) FILTER (WHERE position IS NOT NULL) / NULLIF(SUM(impressions) FILTER (WHERE position IS NOT NULL), 0) AS position
             FROM seo.search_metrics WHERE site_id = $1 AND source = $2 AND dimension = 'page' AND data_state = 'final' AND ${KEY("page")} = $3 AND data_date BETWEEN $4::date AND $5::date`,
          [siteId, source, k, addDays(end, -(n - 1)), end]
        )
        const r = rows[0]
        windows[`d${n}`] = {
          from: addDays(end, -(n - 1)),
          to: end,
          daysWithData: r.days,
          clicks: r.clicks,
          impressions: r.impressions,
          ctr: r.impressions > 0 ? Math.round((r.clicks / r.impressions) * 10000) / 10000 : null,
          position: r.position == null ? null : Math.round(Number(r.position) * 100) / 100,
        }
      }
      const { rows: qs } =
        source === "google"
          ? await seoDb().query(
              `SELECT query, SUM(clicks)::int AS clicks, SUM(impressions)::int AS impressions FROM seo.search_metrics
                WHERE site_id = $1 AND source = 'google' AND dimension = 'page_query' AND data_state = 'final' AND ${KEY("page")} = $2 AND data_date BETWEEN $3::date AND $4::date
                GROUP BY query ORDER BY SUM(impressions) DESC, query LIMIT 10`,
              [siteId, k, addDays(end, -27), end]
            )
          : { rows: [] as any[] }
      pages.push({ url: k, windows, topQueries: source === "google" ? qs : null })
    }
    out[source] = { available: true, finalThrough: end, note: "Final days only; provisional days are left out. Page rows only — never summed into site totals.", pages }
  }
  return out
}

async function geoEvidence(siteId: string, promptKeys: string[], targets: string[], host: string, asOf: Date, onlyRuns?: string[]) {
  if (!promptKeys.length) return { observations: [], note: "No questions are linked to this improvement." }
  const { rows: runs } = onlyRuns
    ? await seoDb().query(
        `SELECT id, purpose, trigger, observation_window, config, created_at, CASE WHEN trigger = 'capture' THEN 'app' ELSE 'api' END AS cohort FROM geo.runs WHERE site_id = $1 AND id = ANY($2)`,
        [siteId, onlyRuns]
      )
    : await seoDb().query(
    `SELECT DISTINCT ON (config->>'provider', CASE WHEN trigger = 'capture' THEN 'app' ELSE 'api' END)
            id, purpose, trigger, observation_window, config, created_at, CASE WHEN trigger = 'capture' THEN 'app' ELSE 'api' END AS cohort
       FROM geo.runs
      WHERE site_id = $1 AND retry_of IS NULL AND created_at < $2
        AND ((purpose IN ('baseline', 'weekly') AND trigger <> 'capture' AND status IN ('completed', 'partial')) OR trigger = 'capture')
      ORDER BY config->>'provider', CASE WHEN trigger = 'capture' THEN 'app' ELSE 'api' END, created_at DESC`,
    [siteId, asOf]
  )
  const target = new Set(targets)
  const observations = []
  for (const run of runs) {
    const { rows: slots, runIds, fromRetry } = await resolvedSlots(siteId, run.id)
    const ids = slots.map((s) => s.id)
    const { rows: meta } = await seoDb().query(
      `SELECT r.id, p.key, v.version, r.created_at FROM geo.requests r JOIN geo.prompt_versions v ON v.id = r.prompt_version_id JOIN geo.prompts p ON p.id = v.prompt_id
        WHERE r.site_id = $1 AND r.id = ANY($2) AND p.key = ANY($3) AND r.created_at < $4`,
      [siteId, ids, promptKeys, asOf]
    )
    const byId = new Map<string, any>(meta.map((m) => [m.id, m]))
    const inScope = slots.filter((s) => byId.has(s.id))
    if (!inScope.length) continue
    const { rows: cites } = await seoDb().query(`SELECT request_id, url, host, owned FROM geo.citations WHERE site_id = $1 AND request_id = ANY($2) AND kind = 'inline'`, [
      siteId,
      inScope.map((s) => s.id),
    ])
    const required = (run.config as RunConfig).searchMode === "required"
    const answers = inScope
      .map((s) => {
        const own = cites.filter((c) => c.request_id === s.id && (c.owned || normalizeDomain(c.host) === host))
        const exact = own.filter((c) => {
          const n = normalizeUrl(c.url)
          return n && n.host === host && target.has(n.url)
        })
        const domainOnly = own.filter((c) => {
          try {
            return new URL(c.url).hostname === GROUNDING_REDIRECT_HOST
          } catch {
            return false
          }
        })
        const usable = isUsable(s) && !isMismatch({ ...s, searchRequired: run.cohort === "api" && required })
        return {
          requestId: s.id,
          promptKey: byId.get(s.id).key,
          promptVersion: byId.get(s.id).version,
          branded: s.branded,
          state: s.state,
          usable,
          brandNamed: usable ? s.brandEntity === "brand" : null,
          citesOwnSite: usable ? s.citesOwn || own.length > 0 : null,
          /** The exact approved page was cited. */
          citesTarget: usable ? exact.length > 0 : null,
          /** Gemini names only the domain behind a redirect link: the page is unknown, never counted as a target hit. */
          ownDomainOnly: usable ? domainOnly.length > 0 && exact.length === 0 : null,
          fromRetry: s.retryOf != null || s.runId !== run.id,
        }
      })
      .sort((a, b) => a.promptKey.localeCompare(b.promptKey, "en", { numeric: true }))
    const counted = answers.filter((a) => a.usable)
    /* Fact claims in these answers, from the latest rule-based analysis of the run (and its retries). */
    const { rows: an } = await seoDb()
      .query(`SELECT DISTINCT ON (run_id) id FROM geo.analyses WHERE site_id = $1 AND run_id = ANY($2) AND extractor_version LIKE 'rules-%' ORDER BY run_id, created_at DESC, id DESC`, [siteId, runIds])
      .catch(() => ({ rows: [] as any[] }))
    const { rows: cl } = an.length
      ? await seoDb().query(
          `SELECT verdict, COUNT(*)::int AS n FROM geo.claims WHERE site_id = $1 AND analysis_id = ANY($2) AND request_id = ANY($3) AND verdict IN ('conflict', 'needs_review') GROUP BY verdict`,
          [siteId, an.map((a) => a.id), counted.map((a) => a.requestId)]
        )
      : { rows: [] as any[] }
    const claims = an.length ? { conflict: cl.find((x) => x.verdict === "conflict")?.n ?? 0, needsReview: cl.find((x) => x.verdict === "needs_review")?.n ?? 0 } : null
    const c = run.config as RunConfig
    observations.push({
      cohort: run.cohort as "api" | "app",
      provider: c.provider,
      model: c.model,
      searchPolicy: c.searchMode ?? null,
      runId: run.id,
      runIds,
      purpose: run.purpose,
      window: run.observation_window,
      at: iso(run.created_at),
      fromRetry,
      claims,
      counts: {
        answers: counted.length,
        planned: answers.length,
        brandNamed: counted.filter((a) => a.brandNamed).length,
        citesOwnSite: counted.filter((a) => a.citesOwnSite).length,
        citesTarget: counted.filter((a) => a.citesTarget).length,
        ownDomainOnly: counted.filter((a) => a.ownDomainOnly).length,
      },
      answers,
    })
  }
  return {
    observations,
    note: observations.length ? "The latest comparable observation per engine before this date; API runs and consumer-app captures are kept apart." : "No AI answers to these questions were observed before this date.",
  }
}

/* ── Reading ─────────────────────────────────────────────────────────────────────────────────── */

export async function interventionsView(siteId: string) {
  const { rows } = await seoDb().query(
    `SELECT i.*, (SELECT COUNT(*) FROM geo.intervention_opportunities l WHERE l.intervention_id = i.id AND l.unlinked_at IS NULL)::int AS opportunities,
            (SELECT json_build_object('revision', s.revision, 'retrospective', s.retrospective, 'asOf', s.as_of) FROM geo.intervention_snapshots s
              WHERE s.intervention_id = i.id AND s.milestone = 'baseline' ORDER BY s.revision DESC LIMIT 1) AS baseline
       FROM geo.interventions i WHERE i.site_id = $1
      ORDER BY CASE i.status WHEN 'closed' THEN 1 ELSE 0 END, i.priority, i.number`,
    [siteId]
  )
  const { rows: links } = await seoDb().query(
    `SELECT l.opportunity_id, i.id, i.number, i.status FROM geo.intervention_opportunities l JOIN geo.interventions i ON i.id = l.intervention_id WHERE l.site_id = $1 AND l.unlinked_at IS NULL`,
    [siteId]
  )
  /* Interventions open on the same page at the same time: their effects cannot be told apart. */
  const overlaps = (r: any) =>
    rows.filter((o) => o.id !== r.id && o.status !== "closed" && r.status !== "closed" && o.targets.some((t: string) => r.targets.includes(t))).map((o) => o.number as number)
  return {
    interventions: rows.map((r) => ({ ...shape(r), opportunities: r.opportunities, baseline: r.baseline, overlapsWith: overlaps(r) })),
    /** opportunity id → the improvements that address it. */
    byOpportunity: links.reduce<Record<string, Array<{ id: string; number: number; status: string }>>>((m, l) => {
      ;(m[l.opportunity_id] ??= []).push({ id: l.id, number: l.number, status: l.status })
      return m
    }, {}),
  }
}

function shape(r: any) {
  return {
    id: r.id as string,
    number: r.number as number,
    title: r.title as string,
    actionType: r.action_type as ActionType,
    priority: r.priority as number,
    status: r.status as Status,
    targets: r.targets as string[],
    promptKeys: r.prompt_keys as string[],
    plan: r.plan as string | null,
    expectedOutcome: r.expected_outcome as string | null,
    ownerId: r.owner_id as string | null,
    targetDate: r.target_date ? day(new Date(r.target_date)) : null,
    refs: r.refs ?? {},
    implementedAt: iso(r.implemented_at),
    changeSummary: r.change_summary as string | null,
    revision: r.revision as string | null,
    affectedUrls: r.affected_urls as string[],
    verifiedAt: iso(r.verified_at),
    rolledBackAt: iso(r.rolled_back_at),
    brief: (r.brief ?? {}) as Record<string, unknown>,
    closeDecision: (r.close_decision as string | null) ?? null,
    createdBy: r.created_by as string,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  }
}

export async function interventionDetail(siteId: string, id: string) {
  const r = await row(siteId, id)
  const { rows: opps } = await seoDb().query(
    `SELECT o.id, o.rule_key, o.title, o.status, o.current, o.priority, o.gap_type, o.target_url, o.prompt_keys, o.evidence->>'cohort' AS cohort, l.linked_at, l.unlinked_at
       FROM geo.intervention_opportunities l JOIN geo.opportunities o ON o.id = l.opportunity_id WHERE l.intervention_id = $1 ORDER BY l.unlinked_at NULLS FIRST, o.priority, o.rule_key`,
    [id]
  )
  const { rows: events } = await seoDb().query(`SELECT kind, from_status, to_status, before, after, note, actor, at FROM geo.intervention_events WHERE intervention_id = $1 ORDER BY at, id`, [id])
  const { rows: snaps } = await seoDb().query(
    `SELECT id, milestone, revision, retrospective, as_of, versions, body, sha256, reason, created_by, created_at FROM geo.intervention_snapshots WHERE intervention_id = $1 ORDER BY milestone, revision`,
    [id]
  )
  const all = await interventionsView(siteId)
  return {
    intervention: { ...shape(r), overlapsWith: all.interventions.find((x) => x.id === id)?.overlapsWith ?? [] },
    opportunities: opps.map((o) => ({
      id: o.id,
      ruleKey: o.rule_key,
      title: o.title,
      status: o.status,
      current: o.current,
      priority: o.priority,
      gapType: o.gap_type,
      targetUrl: o.target_url,
      promptKeys: o.prompt_keys,
      cohort: (o.cohort ?? (String(o.rule_key).startsWith("app:") ? "app" : "api")) as "api" | "app",
      linkedAt: iso(o.linked_at),
      unlinkedAt: iso(o.unlinked_at),
    })),
    events: events.map((e) => ({ kind: e.kind, from: e.from_status, to: e.to_status, before: e.before, after: e.after, note: e.note, actor: e.actor, at: iso(e.at) })),
    snapshots: snaps.map((s) => ({
      id: s.id,
      milestone: s.milestone,
      revision: s.revision,
      retrospective: s.retrospective,
      asOf: iso(s.as_of),
      versions: s.versions,
      body: s.body,
      sha256: s.sha256,
      reason: s.reason,
      createdBy: s.created_by,
      createdAt: iso(s.created_at),
    })),
  }
}
