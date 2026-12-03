import { seoDb } from "../seo/db"
import { normalizeUrl } from "./evidence"
import { cmsLookup } from "./intervention-links"
import { GeoError } from "./types"

/**
 * 4C part 2 — is the recorded change actually on the live site? Worked out from what OPS already
 * collects, never by a new crawl or a forced recrawl:
 *
 *   crawl        the daily SEO check of the page after the go-live time: status, canonical,
 *                sitemap, noindex
 *   content      a new text fingerprint first seen after go-live, different from the baseline's
 *   sitemap      the sitemap's lastmod for the page moved on or after the go-live day
 *   cms          for Knowledge pages: the published document's revision changed after linking and
 *                was updated after go-live
 *   deploy       the revision (commit / CMS revision / product edit) the person recorded
 *   indexnow     submissions that included the page after go-live (a submission is not indexing)
 *
 * And the four stages kept apart: implemented (a person recorded it), verified (a person confirmed
 * it, with these checks frozen beside the note), indexed (a Google inspection after the change says
 * indexed and crawled after it), cited (an AI answer after the change cites the exact page).
 */

export type CheckState = "pass" | "fail" | "awaiting" | "na"

const KEY = (col: string) => `regexp_replace(regexp_replace(${col}, '^https?://(www\\.)?', 'https://'), '/+$', '')`
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)
const CONTENT_CHANGES = new Set(["content", "factual", "internal_links", "catalogue"])

export async function verificationChecks(siteId: string, interventionId: string, fetcher?: typeof fetch) {
  const { rows } = await seoDb().query(`SELECT * FROM geo.interventions WHERE id = $1 AND site_id = $2`, [interventionId, siteId])
  const iv = rows[0]
  if (!iv) throw new GeoError("That improvement was not found.")
  if (!iv.implemented_at) return { live: false as const, note: "Not recorded as live yet." }
  const changeAt = new Date(Math.max(new Date(iv.implemented_at).getTime(), iv.rolled_back_at ? new Date(iv.rolled_back_at).getTime() : 0))
  const changeDay = changeAt.toISOString().slice(0, 10)
  const urls: string[] = (iv.affected_urls?.length ? iv.affected_urls : iv.targets) ?? []
  const { rows: base } = await seoDb().query(
    `SELECT body FROM geo.intervention_snapshots WHERE intervention_id = $1 AND milestone = 'baseline' ORDER BY revision DESC LIMIT 1`,
    [interventionId]
  )
  const basePages = new Map(((base[0]?.body?.pages ?? []) as any[]).map((p) => [p.url, p]))
  const refs = iv.refs ?? {}
  const pages = []
  for (const url of urls) {
    const { rows: p } = await seoDb().query(
      `SELECT status, canonical, in_sitemap, robots, title, content_sha256, checked_at FROM seo.pages WHERE site_id = $1 AND ${KEY("url")} = $2 ORDER BY checked_at DESC NULLS LAST LIMIT 1`,
      [siteId, url]
    )
    const check = p[0]
    const checkedAfter = Boolean(check?.checked_at && new Date(check.checked_at) > changeAt)
    const canonical = check?.canonical ? normalizeUrl(new URL(check.canonical, url).toString())?.url : null
    const crawl: Record<string, { state: CheckState; detail: string }> = !checkedAfter
      ? { crawl: { state: "awaiting", detail: check?.checked_at ? `Last checked ${iso(check.checked_at)}, before the change — the next daily SEO check will look.` : "Not in the page inventory yet." } }
      : {
          status: { state: check.status === 200 ? "pass" : "fail", detail: `Answers ${check.status}` },
          canonical: { state: !canonical || canonical === url ? "pass" : "fail", detail: canonical && canonical !== url ? `Canonical points to ${canonical}` : "Canonical is the page itself" },
          sitemap: { state: check.in_sitemap ? "pass" : "fail", detail: check.in_sitemap ? "In the sitemap" : "Not in the sitemap" },
          indexable: { state: /noindex/i.test(check.robots ?? "") ? "fail" : "pass", detail: /noindex/i.test(check.robots ?? "") ? "Marked noindex" : "Indexable" },
        }
    const baseSha: string | null = basePages.get(url)?.contentVersion?.sha256 ?? basePages.get(url)?.check?.contentSha256 ?? null
    const { rows: v } = await seoDb().query(
      `SELECT content_sha256, first_seen_at FROM seo.page_versions WHERE site_id = $1 AND ${KEY("url")} = $2 AND first_seen_at >= $3 ORDER BY first_seen_at LIMIT 1`,
      [siteId, url, new Date(changeAt.getTime() - 15 * 60000)]
    )
    const newVersion = v[0] && v[0].content_sha256 !== baseSha ? v[0] : null
    const content: { state: CheckState; detail: string } = newVersion
      ? { state: "pass", detail: `New text version ${String(newVersion.content_sha256).slice(0, 10)} first seen ${iso(newVersion.first_seen_at)}` }
      : checkedAfter
        ? CONTENT_CHANGES.has(iv.action_type)
          ? { state: "fail", detail: "Checked after the change, but the text is the same as before — the change may not be live, or not on this page." }
          : { state: "na", detail: "Text unchanged (not expected to change for this kind of work)." }
        : { state: "awaiting", detail: "The next daily SEO check will fingerprint the text." }
    const { rows: inx } = await seoDb().query(`SELECT lastmod FROM seo.indexnow_urls WHERE site_id = $1 AND ${KEY("url")} = $2 LIMIT 1`, [siteId, url]).catch(() => ({ rows: [] as any[] }))
    const lastmod = inx[0]?.lastmod ? new Date(inx[0].lastmod).toISOString().slice(0, 10) : null
    const sitemapDate: { state: CheckState; detail: string } = !lastmod
      ? { state: "na", detail: "The sitemap gives no date for this page." }
      : lastmod >= changeDay
        ? { state: "pass", detail: `Sitemap date ${lastmod}` }
        : { state: "awaiting", detail: `Sitemap date still ${lastmod} (the sitemap is read every 30 minutes)` }
    const { rows: subs } = await seoDb()
      .query(`SELECT created_at, ok FROM seo.indexnow_submissions WHERE site_id = $1 AND created_at >= $2 AND ($3 = ANY(urls) OR $4 = ANY(urls)) ORDER BY created_at LIMIT 1`, [
        siteId,
        changeAt,
        url,
        `${url}/`,
      ])
      .catch(() => ({ rows: [] as any[] }))
    const cmsRefs = ((refs.cms ?? []) as any[]).filter((r) => r.url && normalizeUrl(r.url)?.url === url)
    const cms = []
    for (const r of cmsRefs) {
      const live = await cmsLookup(siteId, { id: r.key }, fetcher)
        .then((d) => d[0] ?? null)
        .catch(() => undefined)
      cms.push(
        live === undefined
          ? { id: r.key, state: "na" as CheckState, detail: "The CMS did not answer." }
          : !live
            ? { id: r.key, state: "fail" as CheckState, detail: "No longer published." }
            : new Date(live.updatedAt) >= new Date(changeAt.getTime() - 60 * 60000)
              ? { id: r.key, state: "pass" as CheckState, detail: `Published revision ${live.rev.slice(0, 8)} updated ${live.updatedAt}` }
              : { id: r.key, state: "fail" as CheckState, detail: `Last published ${live.updatedAt}, before the recorded go-live` }
      )
    }
    pages.push({
      url,
      checks: { ...crawl, content, sitemapDate },
      cms,
      indexNow: subs[0] ? { at: iso(subs[0].created_at), ok: Boolean(subs[0].ok) } : null,
      checkedAt: iso(check?.checked_at),
    })
  }
  const states: CheckState[] = pages.flatMap((p) => [...(Object.values(p.checks) as Array<{ state: CheckState }>).map((c) => c.state), ...p.cms.map((c) => c.state)])
  return {
    live: true as const,
    changeAt: changeAt.toISOString(),
    rolledBack: Boolean(iv.rolled_back_at),
    revision: iv.revision as string | null,
    deploys: ((refs.website ?? []) as any[]).map((w) => ({ kind: w.refKind, value: w.value, url: w.url })),
    pages,
    summary: (states.includes("fail") ? "fail" : states.includes("awaiting") ? "awaiting" : pages.length ? "pass" : "na") as CheckState,
    stages: await stages(siteId, iv, urls, changeAt),
  }
}

/** Implemented → verified → indexed → cited, each with its own evidence and date. */
async function stages(siteId: string, iv: any, urls: string[], changeAt: Date) {
  const indexed = []
  for (const url of urls) {
    const { rows } = await seoDb().query(
      `SELECT inspected_at, verdict, coverage_state, last_crawl_at FROM seo.index_inspections WHERE site_id = $1 AND ${KEY("url")} = $2 AND inspected_at > $3 ORDER BY inspected_at DESC LIMIT 1`,
      [siteId, url, changeAt]
    )
    const r = rows[0]
    indexed.push({
      url,
      state: !r ? "not_seen" : r.verdict === "PASS" && r.last_crawl_at && new Date(r.last_crawl_at) >= changeAt ? "indexed_after_change" : r.verdict === "PASS" ? "indexed_before_change" : "not_indexed",
      inspectedAt: iso(r?.inspected_at),
      lastCrawl: iso(r?.last_crawl_at),
      coverage: r?.coverage_state ?? null,
    })
  }
  const { rows: post } = await seoDb().query(
    `SELECT COUNT(*)::int AS n FROM geo.runs WHERE site_id = $1 AND retry_of IS NULL AND purpose IN ('baseline', 'weekly') AND trigger <> 'capture' AND status IN ('completed', 'partial') AND created_at > $2`,
    [siteId, changeAt]
  )
  const { rows: cited } = urls.length
    ? await seoDb().query(
        `SELECT r.created_at, r.provider FROM geo.citations c JOIN geo.requests r ON r.id = c.request_id AND r.site_id = c.site_id
           JOIN geo.prompt_versions v ON v.id = r.prompt_version_id JOIN geo.prompts p ON p.id = v.prompt_id
          WHERE c.site_id = $1 AND c.kind = 'inline' AND r.created_at > $2 AND p.key = ANY($3) AND ${KEY("c.url")} = ANY($4)
          ORDER BY r.created_at LIMIT 1`,
        [siteId, changeAt, iv.prompt_keys, urls]
      )
    : { rows: [] as any[] }
  return {
    implemented: { at: iso(iv.implemented_at), by: "person" },
    verified: { at: iso(iv.verified_at) },
    indexed,
    cited: cited[0]
      ? { at: iso(cited[0].created_at), provider: cited[0].provider }
      : { at: null, observationsSinceChange: post[0].n, note: post[0].n ? "No answer since the change cites the exact page yet." : "No AI observation since the change (the weekly schedule is off)." },
  }
}
