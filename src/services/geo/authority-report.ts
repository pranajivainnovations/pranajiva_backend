import { seoDb } from "../seo/db"
import { normalizeUrl } from "./evidence"
import { followUpsDue } from "./external-work"
import { sourcesView } from "./intel/service"
import { presenceView } from "./presence"

/**
 * Sprint 5E — the External Authority section of the weekly report. It assembles what the register,
 * Sources, content links, the Instagram import and the improvements already hold; it adds no data and
 * no score. Rules (spec §8):
 *   - owned, commercial, partner, independent, paid, same-name and undecided entries are counted
 *     apart and never added together; an undecided affiliation is never counted as independent;
 *   - AI visibility is distinct answers, with the cohort's denominator; an exact page and a
 *     domain-only (Gemini redirect) observation are told apart;
 *   - consistency counts only fields someone checked — there is no success rate over unchecked ones;
 *   - channel numbers stay per platform with their date; reach is never summed into unique people;
 *   - nothing here says a mention, a link or a post caused a citation.
 */

export const AUTHORITY_REPORT_VERSION = "authority-v1"
const DAY = 86400000

function freshness(lastVerifiedAt: string | null, now: Date): "under_30_days" | "30_to_90_days" | "over_90_days" | "never" {
  if (!lastVerifiedAt) return "never"
  const age = (now.getTime() - new Date(lastVerifiedAt).getTime()) / DAY
  return age <= 30 ? "under_30_days" : age <= 90 ? "30_to_90_days" : "over_90_days"
}

export async function externalAuthority(siteId: string, now = new Date()) {
  const reg = await presenceView(siteId)
  const entries = reg.entries
  /* 1. Presence: per bucket, by status and freshness of verification. */
  const presence: Record<string, { total: number; byStatus: Record<string, number>; verifiedFreshness: Record<string, number> }> = {}
  for (const e of entries) {
    const b = (presence[e.bucket] ??= { total: 0, byStatus: {}, verifiedFreshness: {} })
    b.total++
    b.byStatus[e.status] = (b.byStatus[e.status] ?? 0) + 1
    if (e.status === "verified") {
      const f = freshness(e.lastVerifiedAt, now)
      b.verifiedFreshness[f] = (b.verifiedFreshness[f] ?? 0) + 1
    }
  }
  /* 2. Independent mentions: verified only; linked / unlinked / not checked apart; paid and undecided shown, never added in. */
  const independent = entries.filter((e) => e.bucket === "independent" && e.status === "verified")
  const independentMentions = {
    verified: independent.length,
    sources: new Set(independent.map((e) => e.host ?? e.identityKey)).size,
    linking: { yes: independent.filter((e) => e.linksToSite === "yes").length, no: independent.filter((e) => e.linksToSite === "no").length, unknown: independent.filter((e) => e.linksToSite === "unknown").length },
    paidVerified: entries.filter((e) => e.bucket === "paid" && e.status === "verified").length,
    undecidedExcluded: entries.filter((e) => e.bucket === "unknown").length,
    recent: independent
      .filter((e) => e.lastVerifiedAt && now.getTime() - new Date(e.lastVerifiedAt).getTime() <= 28 * DAY)
      .map((e) => ({ id: e.id, name: e.displayName, url: e.url, firstObservedAt: e.firstObservedAt, publishedOn: e.publishedOn, linksToSite: e.linksToSite })),
  }

  /* 3. AI visibility of the register's websites: the Sources view's own counts, per cohort, with denominators. */
  const sv = await sourcesView(siteId, null)
  const hostRow = new Map(sv.hosts.map((h) => [h.host, h]))
  const visibility = entries
    .filter((e) => e.host && e.status !== "retired")
    .map((e) => {
      const h = hostRow.get(e.host!)
      if (!h) return null
      const own = e.url ? normalizeUrl(e.url)?.url ?? null : null
      const exact = own ? h.pages.find((p) => p.key === own && !p.domainOnly) : undefined
      return {
        id: e.id,
        name: e.displayName,
        bucket: e.bucket,
        host: e.host!,
        apiCitedAnswers: h.citedAnswers,
        appCitedAnswers: h.app.citedAnswers,
        exactPageCitedAnswers: exact?.citedAnswers ?? 0,
        domainOnlyPages: h.pages.filter((p) => p.domainOnly).length,
      }
    })
    .filter(Boolean)
  const sourceVisibility = {
    denominators: { api: { answers: sv.cohorts.api.answers, citing: sv.cohorts.api.citingAnswers }, app: { answers: sv.cohorts.app.answers, citing: sv.cohorts.app.citingAnswers } },
    runs: sv.runs.map((r: any) => ({ label: r.label, window: r.window ?? null, mode: r.mode })),
    entries: visibility,
    note: "Hosts are the register's own websites (social platforms are shared hosts, so a platform citation is not a citation of PranaJiva's account).",
  }

  /* 4. Topic coverage: non-branded questions with linked content or verified mentions. */
  const { rows: qs } = await seoDb().query(
    `SELECT p.key, v.branded,
            (SELECT COUNT(*)::int FROM geo.asset_links l WHERE l.site_id = p.site_id AND l.unlinked_at IS NULL AND l.target_kind = 'question' AND l.target_key = p.key AND l.asset_kind IN ('cms', 'meta_media')) AS owned,
            (SELECT COUNT(*)::int FROM geo.asset_links l JOIN geo.presences x ON x.id::text = l.asset_key AND x.site_id = l.site_id
              WHERE l.site_id = p.site_id AND l.unlinked_at IS NULL AND l.target_kind = 'question' AND l.target_key = p.key AND l.asset_kind = 'presence') AS registered,
            (SELECT COUNT(*)::int FROM geo.asset_links l JOIN geo.presences x ON x.id::text = l.asset_key AND x.site_id = l.site_id
              WHERE l.site_id = p.site_id AND l.unlinked_at IS NULL AND l.target_kind = 'question' AND l.target_key = p.key AND l.asset_kind = 'presence' AND x.affiliation = 'independent' AND x.status = 'verified' AND x.disclosure NOT IN ('sponsored','affiliate','gifted')) AS independent
       FROM geo.prompts p JOIN LATERAL (SELECT branded FROM geo.prompt_versions x WHERE x.prompt_id = p.id AND x.site_id = p.site_id ORDER BY x.version DESC LIMIT 1) v ON TRUE
      WHERE p.site_id = $1 AND p.active ORDER BY p.key`,
    [siteId]
  )
  const nb = qs.filter((q) => !q.branded)
  const topics = {
    questions: nb.length,
    withOwnContent: nb.filter((q) => q.owned + q.registered > 0).length,
    withVerifiedIndependentMention: nb.filter((q) => q.independent > 0).length,
    nothingLinked: nb.filter((q) => q.owned + q.registered === 0).map((q) => q.key as string),
    note: "Linked by a person in the Content tab. Nothing linked means nobody has mapped it yet, not that nothing exists.",
  }

  /* 5. Entity consistency: latest check per entry, checked fields only. */
  const { rows: checks } = await seoDb().query(
    `SELECT DISTINCT ON (o.presence_id) o.presence_id, o.comparison, o.fact_snapshot_version, o.checked_at FROM geo.presence_observations o JOIN geo.presences p ON p.id = o.presence_id
      WHERE o.site_id = $1 AND o.kind = 'check' AND p.status <> 'retired' ORDER BY o.presence_id, o.at DESC`,
    [siteId]
  )
  const { rows: corrections } = await seoDb().query(
    `SELECT presence_id, comparison, at FROM geo.presence_observations WHERE site_id = $1 AND kind = 'correction' ORDER BY at`,
    [siteId]
  )
  const fields: Record<string, number> = { aligned: 0, conflict: 0, unknown: 0, channel_variation: 0, review: 0 }
  for (const c of checks) {
    const result = new Map<string, string>(((c.comparison ?? []) as Array<{ field: string; result: string }>).map((x) => [x.field, x.result]))
    for (const k of corrections.filter((k) => k.presence_id === c.presence_id && new Date(k.at) >= new Date(c.checked_at)))
      for (const x of (k.comparison ?? []) as Array<{ field: string; result: string }>) result.set(x.field, x.result)
    for (const r of result.values()) fields[r] = (fields[r] ?? 0) + 1
  }
  const consistency = { entriesChecked: checks.length, entriesNeverChecked: entries.filter((e) => e.status !== "retired" && !checks.some((c) => c.presence_id === e.id)).length, fields, factSnapshot: reg.snapshot?.version ?? null }

  /* 6. Channel performance: per platform, posts published in the last 7 and 28 days, Instagram stats as imported. */
  const { rows: ch } = await seoDb()
    .query(
      `SELECT a.platform,
              COUNT(*) FILTER (WHERE m.posted_at >= $2::timestamptz - interval '7 days')::int AS posts7,
              COUNT(*) FILTER (WHERE m.posted_at >= $2::timestamptz - interval '28 days')::int AS posts28,
              SUM(COALESCE((i.metrics->>'views')::numeric, (i.metrics->>'plays')::numeric)) FILTER (WHERE m.posted_at >= $2::timestamptz - interval '28 days') AS views28,
              SUM(COALESCE(i.like_count, 0) + COALESCE(i.comments_count, 0) + COALESCE((i.metrics->>'saved')::numeric, 0) + COALESCE((i.metrics->>'shares')::numeric, 0)) FILTER (WHERE m.posted_at >= $2::timestamptz - interval '28 days') AS interactions28,
              MAX(i.fetched_at) AS stats_at, MAX(m.fetched_at) AS posts_at
         FROM meta.accounts a JOIN seo.sites s ON s.slug = a.workspace_id AND s.id = $1
         LEFT JOIN meta.media m ON m.account_id = a.id
         LEFT JOIN meta.media_insights i ON i.account_id = m.account_id AND i.media_id = m.external_id
        WHERE a.status = 'active' GROUP BY a.platform`,
      [siteId, now.toISOString()]
    )
    .catch(() => ({ rows: [] as any[] }))
  const channels = ch.map((r) => ({
    platform: r.platform as string,
    postsLast7Days: r.posts7 as number,
    postsLast28Days: r.posts28 as number,
    viewsOfPostsLast28Days: r.platform === "instagram" && r.views28 != null ? Number(r.views28) : null,
    interactionsOfPostsLast28Days: r.platform === "instagram" && r.interactions28 != null ? Number(r.interactions28) : null,
    statsAsOf: r.platform === "instagram" && r.stats_at ? new Date(r.stats_at).toISOString() : null,
    postsAsOf: r.posts_at ? new Date(r.posts_at).toISOString() : null,
    note: r.platform === "instagram" ? "Views and interactions of posts published in the last 28 days, as last imported. Per platform only; reach is not summed." : "Posts only; post stats are not imported for this platform.",
  }))
  for (const p of ["youtube", "linkedin"]) {
    const n = entries.filter((e) => e.channel === p && e.status !== "retired").length
    channels.push({ platform: p, postsLast7Days: null as any, postsLast28Days: null as any, viewsOfPostsLast28Days: null, interactionsOfPostsLast28Days: null, statsAsOf: null, postsAsOf: null, note: `No connection: ${n} register entr${n === 1 ? "y" : "ies"}; stats not available.` })
  }

  /* 7. Outside work on the improvements: statuses, published steps (verified in the register or not), follow-ups due. */
  const { rows: ivs } = await seoDb().query(
    `SELECT i.id, i.number, i.title, i.action_type, i.status,
            (SELECT COUNT(*)::int FROM geo.intervention_snapshots s WHERE s.intervention_id = i.id) AS snapshots
       FROM geo.interventions i WHERE i.site_id = $1 AND i.action_type IN ('external_authority', 'marketplace', 'social') ORDER BY i.number`,
    [siteId]
  )
  const { rows: pub } = await seoDb().query(
    `SELECT e.intervention_id, e.after->>'presenceId' AS presence_id, p.status FROM geo.intervention_events e LEFT JOIN geo.presences p ON p.id::text = e.after->>'presenceId' AND p.site_id = e.site_id
      WHERE e.site_id = $1 AND e.kind = 'external' AND e.after->>'step' = 'published'`,
    [siteId]
  )
  const byStatus: Record<string, number> = {}
  for (const i of ivs) byStatus[i.status] = (byStatus[i.status] ?? 0) + 1
  const interventions = {
    byStatus,
    items: ivs.map((i) => ({ id: i.id as string, number: i.number as number, title: i.title as string, actionType: i.action_type as string, status: i.status as string, snapshots: i.snapshots as number })),
    published: { verified: pub.filter((p) => p.status === "verified").length, awaitingVerification: pub.filter((p) => p.status !== "verified").length },
    followUpsDue: await followUpsDue(siteId, now),
  }

  return {
    version: AUTHORITY_REPORT_VERSION,
    presence,
    independentMentions,
    sourceVisibility,
    topics,
    consistency,
    channels,
    interventions,
    notes: [
      "New or lost sources are observations in comparable runs, not proof that a page was published or removed.",
      "First observed by our system is not the publication date; both are shown where known.",
      "Nothing here shows that a mention, link, crawler visit or post caused an AI citation. Website visits and sales are Sprint 6.",
    ],
  }
}

