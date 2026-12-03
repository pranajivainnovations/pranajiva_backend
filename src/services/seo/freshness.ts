import { pageType, type PageType } from "../geo/intel/opportunities"
import { seoDb } from "./db"

/**
 * Sprint 3E — content freshness, from what is already collected (no new crawling):
 *
 *   declared   the page's own structured-data dateModified / datePublished (seo.pages, daily crawl)
 *   sitemap    the sitemap's lastmod (seo.indexnow_urls)
 *   observed   when the crawl first saw the page's current text (seo.page_versions); history starts on
 *              the day fingerprinting began, so an unchanged page reads "unchanged since <date>"
 *   visits     Google's last crawl (URL Inspection) and the last trusted AI-crawler visit (collector)
 *
 * Flags are prompts for a review, not ranking promises; nothing is changed and no date is refreshed:
 *   stale                    the best available date is older than the threshold for that kind of page
 *   unknown_date             no declared or sitemap date and no observed change: the age is not known
 *   date_without_change      a declared date moved after fingerprinting began, but the text did not change
 *   change_without_date      the text changed, but the declared date is older than the change
 *   recrawl_pending          the text changed after Google last crawled the page
 *   ai_not_since_change      no trusted AI-crawler visit since the text changed
 * Utility, tool and "other" pages are not assessed.
 */

export const FRESHNESS_VERSION = "freshness-v1"

/** Days after which a page of each kind is due for a review (owner-adjustable in site settings: freshness.thresholds). */
export const DEFAULT_THRESHOLDS: Partial<Record<PageType, number>> = {
  home: 90,
  catalogue: 90,
  product: 180,
  corporate: 180,
  topic: 180,
  article: 365,
  ritual: 365,
  ingredient: 365,
  brand: 365,
}

export type FreshFlag = "stale" | "unknown_date" | "date_without_change" | "change_without_date" | "recrawl_pending" | "ai_not_since_change"

const DAY = 864e5
const SLACK = 2 * DAY

export interface PageFreshnessIn {
  url: string
  title: string | null
  declaredModified: Date | null
  declaredPublished: Date | null
  sitemapLastmod: Date | null
  /** First time the current text was seen; and when fingerprinting of this page began. */
  contentSince: Date | null
  trackedSince: Date | null
  versions: number
  googleCrawl: Date | null
  aiVisit: Date | null
}

export function assess(p: PageFreshnessIn, thresholds: Partial<Record<PageType, number>>, now: Date) {
  const type = pageType(p.url).type
  const threshold = thresholds[type] ?? null
  const observedChange = p.versions > 1 && p.contentSince ? p.contentSince : null
  const candidates: Array<[Date, "declared" | "sitemap" | "observed"]> = []
  if (p.declaredModified ?? p.declaredPublished) candidates.push([(p.declaredModified ?? p.declaredPublished)!, "declared"])
  if (p.sitemapLastmod) candidates.push([p.sitemapLastmod, "sitemap"])
  if (observedChange) candidates.push([observedChange, "observed"])
  /* The latest date any source gives; the report shows which source it came from. */
  const best = candidates.sort((a, b) => b[0].getTime() - a[0].getTime())[0] ?? null
  const ageDays = best ? Math.floor((now.getTime() - best[0].getTime()) / DAY) : null
  const flags: FreshFlag[] = []
  if (threshold != null) {
    if (!best) flags.push("unknown_date")
    else if (ageDays! > threshold) flags.push("stale")
  }
  const declared = p.declaredModified
  if (declared && p.trackedSince && declared.getTime() > p.trackedSince.getTime() + SLACK && !(observedChange && Math.abs(observedChange.getTime() - declared.getTime()) <= SLACK))
    flags.push("date_without_change")
  if (observedChange && declared && declared.getTime() + SLACK < observedChange.getTime()) flags.push("change_without_date")
  if (observedChange && p.googleCrawl && p.googleCrawl < observedChange) flags.push("recrawl_pending")
  if (observedChange && (!p.aiVisit || p.aiVisit < observedChange)) flags.push("ai_not_since_change")
  return {
    url: p.url,
    title: p.title,
    pageType: type,
    assessed: threshold != null,
    thresholdDays: threshold,
    date: best ? best[0].toISOString() : null,
    dateSource: best ? best[1] : null,
    ageDays,
    declaredModified: p.declaredModified?.toISOString() ?? null,
    sitemapLastmod: p.sitemapLastmod?.toISOString() ?? null,
    contentSince: p.contentSince?.toISOString() ?? null,
    trackedSince: p.trackedSince?.toISOString() ?? null,
    contentChanges: Math.max(0, p.versions - 1),
    googleCrawl: p.googleCrawl?.toISOString() ?? null,
    aiVisit: p.aiVisit?.toISOString() ?? null,
    flags,
  }
}

const d = (v: unknown) => (v ? new Date(v as string) : null)

export async function freshnessView(siteId: string, now = new Date()) {
  const { rows: site } = await seoDb().query(`SELECT settings->'freshness'->'thresholds' AS t FROM seo.sites WHERE id = $1`, [siteId])
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(site[0]?.t ?? {}) }
  const { rows } = await seoDb().query(
    `SELECT p.url, p.title, p.declared_modified, p.declared_published, n.lastmod,
            v.content_since, v.tracked_since, COALESCE(v.versions, 0)::int AS versions, i.last_crawl_at, c.ai_visit
       FROM seo.pages p
       LEFT JOIN seo.indexnow_urls n ON n.site_id = p.site_id AND RTRIM(n.url, '/') = RTRIM(p.url, '/')
       LEFT JOIN LATERAL (SELECT MAX(first_seen_at) AS content_since, MIN(first_seen_at) AS tracked_since, COUNT(*) AS versions
                            FROM seo.page_versions x WHERE x.site_id = p.site_id AND x.url = p.url) v ON TRUE
       LEFT JOIN LATERAL (SELECT last_crawl_at FROM seo.index_inspections x WHERE x.site_id = p.site_id AND RTRIM(x.url, '/') = RTRIM(p.url, '/') ORDER BY inspected_at DESC LIMIT 1) i ON TRUE
       LEFT JOIN LATERAL (SELECT MAX(last_seen) AS ai_visit FROM seo.crawler_daily x
                           WHERE x.site_id = p.site_id AND x.category <> 'classic' AND x.verification IN ('verified', 'unverifiable')
                             AND x.path = COALESCE(NULLIF(RTRIM(regexp_replace(p.url, '^https?://[^/]+', ''), '/'), ''), '/')) c ON TRUE
      WHERE p.site_id = $1 AND p.status = 200 AND p.in_sitemap`,
    [siteId]
  )
  const pages = rows
    .map((r) =>
      assess(
        {
          url: r.url,
          title: r.title,
          declaredModified: d(r.declared_modified),
          declaredPublished: d(r.declared_published),
          sitemapLastmod: d(r.lastmod),
          contentSince: d(r.content_since),
          trackedSince: d(r.tracked_since),
          versions: r.versions,
          googleCrawl: d(r.last_crawl_at),
          aiVisit: d(r.ai_visit),
        },
        thresholds,
        now
      )
    )
    .sort((a, b) => b.flags.length - a.flags.length || (b.ageDays ?? 1e9) - (a.ageDays ?? 1e9) || a.url.localeCompare(b.url))
  const { rows: facts } = await seoDb()
    .query(
      `SELECT key, label, status, as_of::text AS as_of FROM geo.facts
        WHERE site_id = $1 AND status <> 'retired' AND origin <> 'catalogue' AND (status = 'needs_evidence' OR as_of IS NULL OR as_of < CURRENT_DATE - 180)
        ORDER BY status, as_of NULLS FIRST, key`,
      [siteId]
    )
    .catch((e) => {
      if (e?.code === "42P01") return { rows: [] as any[] }
      throw e
    })
  const { rows: tracked } = await seoDb().query(`SELECT MIN(first_seen_at) AS d FROM seo.page_versions WHERE site_id = $1`, [siteId])
  const count = (f: FreshFlag) => pages.filter((p) => p.flags.includes(f)).length
  return {
    version: FRESHNESS_VERSION,
    asOf: now.toISOString(),
    thresholds,
    fingerprintingSince: tracked[0]?.d ? new Date(tracked[0].d).toISOString() : null,
    summary: {
      pages: pages.length,
      assessed: pages.filter((p) => p.assessed).length,
      stale: count("stale"),
      unknownDate: count("unknown_date"),
      dateWithoutChange: count("date_without_change"),
      changeWithoutDate: count("change_without_date"),
      recrawlPending: count("recrawl_pending"),
      aiNotSinceChange: count("ai_not_since_change"),
      factsToReview: facts.length,
    },
    pages,
    facts: facts.map((f) => ({ key: f.key, label: f.label, status: f.status, asOf: f.as_of })),
  }
}
