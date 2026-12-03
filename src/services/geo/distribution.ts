import { seoDb } from "../seo/db"
import { normalizeUrl } from "./evidence"
import { catalogueLookup, cmsList, cmsLookup } from "./intervention-links"
import { questionsOf } from "./intervention-brief"
import { coverageView } from "./intel/service"
import { bucketOf } from "./presence"
import { GeoError } from "./types"

/**
 * Sprint 5C — content distribution. Links content PranaJiva has already published to what it is
 * about, and shows each piece with the stats the existing imports already hold. It is not a second
 * content calendar or analytics store:
 *
 *   Content      imported Instagram/Facebook posts (meta.media, the existing nightly import),
 *                published Knowledge CMS documents (read live, published only), and YouTube /
 *                LinkedIn / other entries of the presence register (manual public URLs — there is no
 *                connector for them, so their stats are "not available", never zero).
 *   About        a benchmark question, a Research topic (432-topic index), a page of the site, or a
 *                Catalogue product — by key only (geo.asset_links). Unlinking keeps the row.
 *   Stats        read where they live, with the date they were fetched and each platform's own
 *                definition. Never added up across platforms; reach is per post, never a count of
 *                unique people; a social view is not a citation.
 *   Suggestions  simple rules (shared words, missing pairings). Nothing is linked, created or
 *                published by itself: a suggestion becomes an improvement only when a person
 *                proposes it through the ordinary improvement path.
 *
 * Captions and titles are external text: returned as plain strings, never interpreted.
 */

export const DISTRIBUTION_VERSION = "distribution-v1"
export const ASSET_KINDS = ["meta_media", "cms", "presence"] as const
export const TARGET_KINDS = ["research", "question", "page", "product"] as const
export type AssetKind = (typeof ASSET_KINDS)[number]
export type TargetKind = (typeof TARGET_KINDS)[number]

const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max)

/** Each platform's own words for what a number means. Unknown keys are shown as they are named. */
export const METRIC_LABELS: Record<string, string> = {
  views: "Views (times shown or played, as the platform counts them)",
  plays: "Plays (older Instagram definition)",
  reach: "Accounts reached (this post only)",
  saved: "Saves",
  shares: "Shares",
  likes: "Likes",
  comments: "Comments",
  total_interactions: "Interactions",
  ig_reels_avg_watch_time: "Average watch time (ms)",
  ig_reels_video_view_total_time: "Total watch time (ms)",
  profile_visits: "Profile visits",
  follows: "Follows from this post",
}

/** Which platforms have imported stats, and what is not available. */
export const PLATFORM_NOTES: Record<string, string> = {
  instagram: "Post stats from the connected account's nightly import (Instagram Insights). Reach is per post; it cannot be added across posts.",
  facebook: "Posts from the connected Page's nightly import. Page post stats are not imported, so they are shown as not available.",
  youtube: "No YouTube connection: entries are public links recorded by a person. Stats are not available.",
  linkedin: "No LinkedIn connection: entries are public links recorded by a person. Stats are not available.",
  cms: "Published Knowledge articles, read live from the CMS. Page visits are Sprint 6 (Google Analytics).",
}

/** Writing system of a caption — a fact about the characters, not a language guess. */
export function scriptOf(s: string | null): "devanagari" | "latin" | "mixed" | "unknown" {
  if (!s) return "unknown"
  const dev = /[ऀ-ॿ]/.test(s)
  const lat = /[A-Za-z]{3,}/.test(s)
  return dev && lat ? "mixed" : dev ? "devanagari" : lat ? "latin" : "unknown"
}

export function formatOf(platform: string, mediaType: string | null, productType: string | null): string {
  if (platform === "youtube") return "video"
  if (productType === "REELS" || productType === "CLIPS") return "reel"
  if (mediaType === "VIDEO") return "video"
  if (mediaType === "CAROUSEL_ALBUM") return "carousel"
  if (mediaType === "IMAGE") return "image"
  if (productType === "STORY") return "story"
  return "post"
}

const STOP = new Set(
  "the and for with that this from your you are what which when how does best into about have has can will its our their them they there than then also only more most some such very just like near buy online india indian price prices good great top which where who whom shop store products product brand brands natural ayurvedic ayurveda".split(" ")
)
export const wordsOf = (s: string | null | undefined) =>
  new Set(
    String(s ?? "")
      .toLowerCase()
      .replace(/#/g, " ")
      .split(/[^a-zऀ-ॿ]+/)
      .filter((w) => w.length >= 4 && !STOP.has(w))
  )

async function siteRow(siteId: string) {
  const { rows } = await seoDb().query(`SELECT slug, base_url FROM seo.sites WHERE id = $1`, [siteId])
  if (!rows[0]) throw new GeoError("That site was not found.")
  return rows[0] as { slug: string; base_url: string }
}

/** Imported posts of this site's connected accounts, with their latest stats where the import has them. */
async function socialAssets(slug: string) {
  return seoDb()
    .query(
      `SELECT a.id AS account_id, a.platform, a.username, a.display_name, m.external_id, m.caption, m.permalink, m.media_type, m.product_type, m.posted_at, m.fetched_at,
              i.like_count, i.comments_count, i.metrics, i.error AS insight_error, i.fetched_at AS insight_at
         FROM meta.accounts a JOIN meta.media m ON m.account_id = a.id
         LEFT JOIN meta.media_insights i ON i.account_id = m.account_id AND i.media_id = m.external_id
        WHERE a.workspace_id = $1 AND a.status = 'active'
        ORDER BY m.posted_at DESC NULLS LAST`,
      [slug]
    )
    .then((r) => r.rows)
    .catch(() => [] as any[])
}

async function followers(slug: string) {
  return seoDb()
    .query(
      `SELECT a.platform, x.day::text AS day, x.metrics FROM meta.accounts a
         JOIN LATERAL (SELECT day, metrics FROM meta.account_insights y WHERE y.account_id = a.id AND (y.metrics ? 'followers_count' OR y.metrics ? 'follower_count') ORDER BY day DESC LIMIT 1) x ON TRUE
        WHERE a.workspace_id = $1 AND a.status = 'active'`,
      [slug]
    )
    .then((r) =>
      r.rows.map((x) => {
        const m = (x.metrics ?? {}) as Record<string, unknown>
        const v = m.follower_count ?? m.followers_count ?? null
        return { platform: x.platform as string, day: x.day as string, followers: typeof v === "number" ? v : v != null && !Number.isNaN(Number(v)) ? Number(v) : null }
      })
    )
    .catch(() => [] as Array<{ platform: string; day: string; followers: number | null }>)
}

function metricsOf(r: any): { stats: Array<{ key: string; label: string; value: number }>; fetchedAt: string | null; note: string | null } {
  if (r.platform !== "instagram") return { stats: [], fetchedAt: null, note: "Not available for this platform" }
  if (!r.insight_at) return { stats: [], fetchedAt: null, note: "Not imported yet" }
  const out: Array<{ key: string; label: string; value: number }> = []
  if (r.like_count != null) out.push({ key: "likes", label: METRIC_LABELS.likes, value: Number(r.like_count) })
  if (r.comments_count != null) out.push({ key: "comments", label: METRIC_LABELS.comments, value: Number(r.comments_count) })
  for (const [k, v] of Object.entries((r.metrics ?? {}) as Record<string, unknown>)) {
    if (k === "likes" || k === "comments") continue
    const n = typeof v === "number" ? v : Number(v)
    if (Number.isFinite(n)) out.push({ key: k, label: METRIC_LABELS[k] ?? k, value: n })
  }
  return { stats: out, fetchedAt: new Date(r.insight_at).toISOString(), note: r.insight_error ? "The last stats fetch reported an error" : null }
}

interface Asset {
  kind: AssetKind
  key: string
  platform: string
  format: string
  title: string
  url: string | null
  publishedAt: string | null
  script: string
  ownership: string
  stats: Array<{ key: string; label: string; value: number }>
  statsAt: string | null
  statsNote: string | null
}

async function liveLinks(siteId: string) {
  const { rows } = await seoDb().query(
    `SELECT id, asset_kind, asset_key, asset_label, target_kind, target_key, target_label, note, linked_by, linked_at FROM geo.asset_links WHERE site_id = $1 AND unlinked_at IS NULL ORDER BY linked_at`,
    [siteId]
  )
  return rows.map((r) => ({
    id: r.id as string,
    assetKind: r.asset_kind as AssetKind,
    assetKey: r.asset_key as string,
    assetLabel: (r.asset_label as string) ?? null,
    targetKind: r.target_kind as TargetKind,
    targetKey: r.target_key as string,
    targetLabel: (r.target_label as string) ?? null,
    note: (r.note as string) ?? null,
    linkedBy: r.linked_by as string,
    linkedAt: new Date(r.linked_at).toISOString(),
  }))
}

/** Everything published, from where it lives. A source that cannot be read is reported, never shown as empty. */
async function allAssets(siteId: string, fetcher?: typeof fetch) {
  const s = await siteRow(siteId)
  const unavailable: Array<{ source: string; reason: string }> = []
  const assets: Asset[] = []
  for (const r of await socialAssets(s.slug)) {
    const m = metricsOf(r)
    assets.push({
      kind: "meta_media",
      key: `${r.account_id}:${r.external_id}`,
      platform: r.platform,
      format: formatOf(r.platform, r.media_type, r.product_type),
      title: text(r.caption, 160) || "(no caption)",
      url: r.permalink ?? null,
      publishedAt: r.posted_at ? new Date(r.posted_at).toISOString() : null,
      script: scriptOf(r.caption),
      ownership: "official",
      stats: m.stats,
      statsAt: m.fetchedAt,
      statsNote: m.note,
    })
  }
  try {
    for (const d of await cmsList(siteId, fetcher))
      assets.push({
        kind: "cms",
        key: d.id,
        platform: "cms",
        format: d.type,
        title: d.title,
        url: d.url,
        publishedAt: d.publishedAt ?? d.updatedAt,
        script: d.language ? `language:${d.language}` : scriptOf(d.title),
        ownership: "official",
        stats: [],
        statsAt: null,
        statsNote: "Page visits are Sprint 6",
      })
  } catch (e) {
    unavailable.push({ source: "cms", reason: (e as Error).message })
  }
  const { rows: reg } = await seoDb().query(
    `SELECT id, channel, kind, url, display_name, affiliation, disclosure, source_type, status, published_on::text AS published_on FROM geo.presences
      WHERE site_id = $1 AND status <> 'retired' AND (kind IN ('content', 'mention') OR (channel IN ('youtube', 'linkedin') AND kind <> 'profile'))
        /* Another organisation with the same name is not content about PranaJiva: it stays in the register and in Identity confusion only. */
        AND affiliation <> 'unrelated' AND source_type <> 'name_clash'`,
    [siteId]
  )
  for (const p of reg)
    assets.push({
      kind: "presence",
      key: p.id,
      platform: p.channel,
      format: p.channel === "youtube" ? "video" : p.kind,
      title: p.display_name,
      url: p.url,
      publishedAt: p.published_on,
      script: scriptOf(p.display_name),
      ownership: bucketOf({ affiliation: p.affiliation, disclosure: p.disclosure, sourceType: p.source_type }),
      stats: [],
      statsAt: null,
      statsNote: "No connection — not available",
    })
  return { assets, unavailable, site: s }
}

const isVideo = (a: Pick<Asset, "format">) => a.format === "reel" || a.format === "video"

/**
 * The view: each piece of content with its links; each benchmark question with what is linked to it;
 * per-platform state; and rule-made suggestions (word overlap for links, missing pairings for ideas).
 */
export async function distributionView(siteId: string, fetcher?: typeof fetch) {
  const { assets, unavailable, site } = await allAssets(siteId, fetcher)
  const links = await liveLinks(siteId)
  const byAsset = new Map<string, typeof links>()
  for (const l of links) byAsset.set(`${l.assetKind}|${l.assetKey}`, [...(byAsset.get(`${l.assetKind}|${l.assetKey}`) ?? []), l])

  const { rows: prompts } = await seoDb().query(
    `SELECT p.key, p.category, v.text, v.branded FROM geo.prompts p
       JOIN LATERAL (SELECT text, branded FROM geo.prompt_versions x WHERE x.prompt_id = p.id AND x.site_id = p.site_id ORDER BY x.version DESC LIMIT 1) v ON TRUE
      WHERE p.site_id = $1 AND p.active ORDER BY p.key`,
    [siteId]
  )
  const coverage = await coverageView(siteId)
    .then((c) => new Map(c.questions.map((q: any) => [q.key as string, { class: (q.class as string) ?? null, page: (q.page?.url as string) ?? null }])))
    .catch(() => new Map<string, { class: string | null; page: string | null }>())

  const assetOf = new Map(assets.map((a) => [`${a.kind}|${a.key}`, a]))
  const questions = prompts
    .map((p) => {
      const linked = links.filter((l) => l.targetKind === "question" && l.targetKey === p.key).map((l) => assetOf.get(`${l.assetKind}|${l.assetKey}`)).filter(Boolean) as Asset[]
      const page = coverage.get(p.key)?.page ?? null
      /* An article whose page is the question's answering page counts as linked through the page. */
      const viaPage = page ? links.filter((l) => l.targetKind === "page" && l.targetKey === page).map((l) => assetOf.get(`${l.assetKind}|${l.assetKey}`)).filter(Boolean) as Asset[] : []
      const all = [...new Map([...linked, ...viaPage].map((a) => [`${a.kind}|${a.key}`, a])).values()]
      return {
        key: p.key as string,
        text: p.text as string,
        category: p.category as string,
        branded: Boolean(p.branded),
        coverage: coverage.get(p.key)?.class ?? null,
        page,
        counts: {
          articles: all.filter((a) => a.kind === "cms").length,
          videos: all.filter((a) => a.ownership === "official" && isVideo(a)).length,
          posts: all.filter((a) => a.kind === "meta_media" && !isVideo(a)).length,
          independent: all.filter((a) => a.ownership === "independent").length,
          other: all.filter((a) => a.kind === "presence" && a.ownership !== "independent" && !isVideo(a)).length,
        },
        assets: all.map((a) => ({ kind: a.kind, key: a.key, title: a.title, platform: a.platform, format: a.format, ownership: a.ownership })),
      }
    })

  /* Link suggestions: shared distinctive words between content and a non-branded question. Never applied by themselves. */
  const qWords = questions.filter((q) => !q.branded).map((q) => ({ key: q.key, words: wordsOf(q.text) }))
  const linkSuggestions: Array<{ assetKind: AssetKind; assetKey: string; assetTitle: string; promptKey: string; shared: string[] }> = []
  for (const a of assets) {
    const mine = byAsset.get(`${a.kind}|${a.key}`) ?? []
    const words = wordsOf(a.title)
    const scored = qWords
      .filter((q) => !mine.some((l) => l.targetKind === "question" && l.targetKey === q.key))
      .map((q) => ({ key: q.key, shared: [...words].filter((w) => q.words.has(w)) }))
      .filter((x) => x.shared.length >= 2)
      .sort((x, y) => y.shared.length - x.shared.length || x.key.localeCompare(y.key, "en", { numeric: true }))
      .slice(0, 2)
    for (const s of scored) linkSuggestions.push({ assetKind: a.kind, assetKey: a.key, assetTitle: a.title, promptKey: s.key, shared: s.shared.slice(0, 6) })
  }
  linkSuggestions.sort((x, y) => y.shared.length - x.shared.length)

  /* Missing pairings on non-branded questions: ideas for the existing Research / improvement workflow. */
  const ideas: Array<{ promptKey: string; kind: "video_for_article" | "article_for_video" | "map_first"; title: string; actionType: "social" | "content"; plan: string }> = []
  for (const q of questions.filter((x) => !x.branded)) {
    if (q.counts.articles > 0 && q.counts.videos === 0)
      ideas.push({
        promptKey: q.key,
        kind: "video_for_article",
        title: `Original video pointing to the article for ${q.key}`,
        actionType: "social",
        plan: `${q.key} has a linked article but no linked video. Check existing reels first; only if none fits, consider one original demonstration or explainer that points to the article. Health statements need review; no treatment promises.`,
      })
    else if (q.counts.videos > 0 && q.counts.articles === 0)
      ideas.push({
        promptKey: q.key,
        kind: "article_for_video",
        title: `Article the video for ${q.key} should point to`,
        actionType: "content",
        plan: `${q.key} has a linked video but no linked article. Link an existing Knowledge article if one answers it; otherwise review the Research topic before writing.`,
      })
    else if (q.counts.articles === 0 && q.counts.videos === 0 && q.counts.posts === 0)
      ideas.push({ promptKey: q.key, kind: "map_first", title: `Map existing content to ${q.key}`, actionType: "social", plan: `Nothing is linked to ${q.key} yet. Map existing articles and reels first; an idea for new content comes only after that.` })
  }

  const platforms = new Map<string, { platform: string; items: number; connected: boolean; statsAvailable: boolean; note: string }>()
  for (const a of assets) {
    const p = platforms.get(a.platform) ?? { platform: a.platform, items: 0, connected: a.kind !== "presence", statsAvailable: a.platform === "instagram", note: PLATFORM_NOTES[a.platform] ?? "Manual entries; stats not available." }
    p.items++
    platforms.set(a.platform, p)
  }
  for (const p of ["instagram", "facebook", "youtube", "linkedin"])
    if (!platforms.has(p)) platforms.set(p, { platform: p, items: 0, connected: false, statsAvailable: false, note: PLATFORM_NOTES[p] })

  return {
    version: DISTRIBUTION_VERSION,
    assets: assets.map((a) => ({ ...a, links: byAsset.get(`${a.kind}|${a.key}`) ?? [] })),
    questions,
    platforms: [...platforms.values()],
    followers: await followers(site.slug),
    linkSuggestions: linkSuggestions.slice(0, 40),
    ideas,
    unavailable,
    totals: { assets: assets.length, linked: new Set(links.map((l) => `${l.assetKind}|${l.assetKey}`)).size, links: links.length },
  }
}

/** Is this piece of content real and this site's? Returns its label. */
async function resolveAsset(siteId: string, kind: AssetKind, key: string, fetcher?: typeof fetch): Promise<string> {
  if (kind === "meta_media") {
    const [accountId, externalId] = key.split(":")
    if (!/^[0-9a-f-]{36}$/i.test(accountId ?? "") || !externalId) throw new GeoError("That is not an imported post.")
    const s = await siteRow(siteId)
    const { rows } = await seoDb()
      .query(`SELECT m.caption, a.platform FROM meta.media m JOIN meta.accounts a ON a.id = m.account_id WHERE m.account_id = $1 AND m.external_id = $2 AND a.workspace_id = $3`, [accountId, externalId, s.slug])
      .catch(() => ({ rows: [] as any[] }))
    if (!rows[0]) throw new GeoError("That post is not among this site's imported posts.")
    return `${rows[0].platform}: ${text(rows[0].caption, 120) || externalId}`
  }
  if (kind === "cms") {
    const docs = await cmsLookup(siteId, { id: key }, fetcher)
    if (!docs[0]) throw new GeoError("No published CMS document has that ID.")
    return docs[0].title
  }
  if (!/^[0-9a-f-]{36}$/i.test(key)) throw new GeoError("That is not a register entry.")
  const { rows } = await seoDb().query(`SELECT display_name, status, affiliation, source_type FROM geo.presences WHERE id = $1 AND site_id = $2`, [key, siteId])
  if (!rows[0]) throw new GeoError("That register entry is not on this site.")
  if (rows[0].status === "retired") throw new GeoError("That register entry is retired.")
  if (rows[0].affiliation === "unrelated" || rows[0].source_type === "name_clash") throw new GeoError("That is another organisation with the same name; it is not PranaJiva content and cannot be mapped.")
  return rows[0].display_name
}

async function resolveTarget(siteId: string, kind: TargetKind, input: Record<string, unknown>): Promise<{ key: string; label: string }> {
  switch (kind) {
    case "research": {
      const key = text(input.targetKey, 40)
      if (!/^[A-Za-z0-9_.:-]{1,40}$/.test(key)) throw new GeoError("That is not a research topic key.")
      return { key, label: text(input.targetLabel, 200) || key }
    }
    case "question": {
      const key = text(input.targetKey, 32)
      const q = await questionsOf(siteId, [key])
      if (!q.get(key)) throw new GeoError("That benchmark question is not on this site.")
      return { key, label: q.get(key)!.text.slice(0, 200) }
    }
    case "page": {
      const s = await siteRow(siteId)
      const n = normalizeUrl(text(input.targetKey, 2000))
      const base = normalizeUrl(s.base_url)
      if (!n || !base || n.host !== base.host) throw new GeoError(`Give a page of ${base?.host ?? "this site"}.`)
      return { key: n.url, label: n.url.replace(/^https?:\/\/[^/]+/, "") || "/" }
    }
    case "product": {
      const p = await catalogueLookup(siteId, { id: text(input.targetKey, 80) || undefined, handle: text(input.handle, 160) || undefined })
      if (!p) throw new GeoError("No product of this brand has that handle.")
      return { key: p.id, label: p.title }
    }
  }
}

/** Link a piece of content to what it is about. Both ends are checked; the same live link cannot be made twice. */
export async function linkAsset(siteId: string, input: Record<string, unknown>, by: string, fetcher?: typeof fetch) {
  const assetKind = String(input.assetKind ?? "") as AssetKind
  if (!(ASSET_KINDS as readonly string[]).includes(assetKind)) throw new GeoError("Choose the content.")
  const targetKind = String(input.targetKind ?? "") as TargetKind
  if (!(TARGET_KINDS as readonly string[]).includes(targetKind)) throw new GeoError("Choose what it is about: a question, a research topic, a page or a product.")
  const assetKey = text(input.assetKey, 200)
  const label = await resolveAsset(siteId, assetKind, assetKey, fetcher)
  const t = await resolveTarget(siteId, targetKind, input)
  const { rows } = await seoDb()
    .query(
      `INSERT INTO geo.asset_links (site_id, asset_kind, asset_key, asset_label, target_kind, target_key, target_label, note, linked_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [siteId, assetKind, assetKey, label, targetKind, t.key, t.label, text(input.note, 500) || null, by]
    )
    .catch((e) => {
      if (e?.code === "23505") throw new GeoError("That link already exists.")
      throw e
    })
  return { id: rows[0].id as string }
}

/** Unlink: the row stays, stamped with who and why. */
export async function unlinkAsset(siteId: string, linkId: unknown, note: unknown, by: string) {
  const id = text(linkId, 64)
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new GeoError("That link was not found.")
  const { rowCount } = await seoDb().query(
    `UPDATE geo.asset_links SET unlinked_at = NOW(), unlinked_by = $3, unlink_note = $4 WHERE id = $1 AND site_id = $2 AND unlinked_at IS NULL`,
    [id, siteId, by, text(note, 500) || null]
  )
  if (!rowCount) throw new GeoError("That link was not found, or is already removed.")
  return { ok: true }
}
