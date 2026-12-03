import { seoDb } from "../seo/db"
import { normalizeUrl } from "./evidence"
import { GeoError } from "./types"

/**
 * 4B — where the work on an improvement actually happens, by reference only. GEO never copies or
 * edits what these systems own:
 *
 *   research   a topic of the 432-topic index (Drive; OPS checks the key exists before linking)
 *   cms        a published Knowledge CMS document (read from the CMS's public, published-only API:
 *              id, type, slug, title, revision, last update — drafts are never visible here)
 *   catalogue  a product of this site's brand (the Catalogue stays the only source of product facts)
 *   board      a Team Board task (created on the Board or an existing one linked; its assignee, due
 *              date and done state are read live from the Board)
 *   website    a commit, pull request or issue for code-owned pages (About, rituals, corporate)
 *   presence   an entry of the external presence register (5D: the listing, profile or mention the
 *              outside work is about; its verification stays in the register)
 *
 * Linking or unlinking is recorded in the improvement's history.
 */

export const REF_KINDS = ["research", "cms", "catalogue", "board", "website", "presence"] as const
export type RefKind = (typeof REF_KINDS)[number]

const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max)

/** Where each CMS type is published (same map as the Studio's IndexNow hook). */
const CMS_PATHS: Record<string, string> = {
  article: "/knowledge/",
  remedy: "/knowledge/",
  practice: "/knowledge/",
  concern: "/knowledge/for/",
  category: "/knowledge/topic/",
  author: "/knowledge/author/",
}

async function site(siteId: string) {
  const { rows } = await seoDb().query(`SELECT slug, base_url, settings->'cms' AS cms FROM seo.sites WHERE id = $1`, [siteId])
  if (!rows[0]) throw new GeoError("That site was not found.")
  return rows[0] as { slug: string; base_url: string; cms: { provider?: string; projectId?: string; dataset?: string } | null }
}

/** Published CMS documents only, through the CMS's public read API. Never drafts, never a write. */
export async function cmsLookup(siteId: string, by: { id?: string; slug?: string }, fetcher?: typeof fetch) {
  const s = await site(siteId)
  if (s.cms?.provider !== "sanity" || !s.cms.projectId) throw new GeoError("No Knowledge CMS is set up for this site.")
  const id = text(by.id, 120)
  const slug = text(by.slug, 160)
  if (!id && !slug) throw new GeoError("Give the document's address or ID.")
  if ((id && !/^[A-Za-z0-9._-]+$/.test(id)) || (slug && !/^[a-z0-9-]+$/i.test(slug))) throw new GeoError("That is not a CMS document address.")
  const query = `*[_type in $types && ${id ? "_id == $id" : "slug.current == $slug"} && !(_id in path("drafts.**"))][0...5]{_id,_type,_rev,_updatedAt,"slug":slug.current,title,name}`
  const params = new URLSearchParams({ query, $types: JSON.stringify(Object.keys(CMS_PATHS)), ...(id ? { $id: JSON.stringify(id) } : { $slug: JSON.stringify(slug) }) })
  const res = await (fetcher ?? fetch)(`https://${s.cms.projectId}.apicdn.sanity.io/v2024-10-01/data/query/${s.cms.dataset ?? "production"}?${params}`)
  const j: any = await res.json().catch(() => null)
  if (!res.ok || !Array.isArray(j?.result)) throw new GeoError(`The CMS did not answer (${res.status}).`)
  const base = normalizeUrl(s.base_url)!.url
  return (j.result as any[]).map((d) => ({
    id: String(d._id),
    type: String(d._type),
    slug: d.slug ? String(d.slug) : null,
    title: String(d.title ?? d.name ?? d.slug ?? d._id).slice(0, 200),
    rev: String(d._rev),
    updatedAt: String(d._updatedAt),
    url: d.slug && CMS_PATHS[d._type] ? `${base}${CMS_PATHS[d._type]}${d.slug}` : null,
  }))
}

/** Every published CMS document of the content types (articles, remedies, practices), newest first — same public read API, never drafts. */
export async function cmsList(siteId: string, fetcher?: typeof fetch, limit = 300) {
  const s = await site(siteId)
  if (s.cms?.provider !== "sanity" || !s.cms.projectId) throw new GeoError("No Knowledge CMS is set up for this site.")
  const types = ["article", "remedy", "practice"]
  const query = `*[_type in $types && defined(slug.current) && !(_id in path("drafts.**"))] | order(_updatedAt desc)[0...${Math.min(Math.max(limit, 1), 500)}]{_id,_type,_rev,_updatedAt,"slug":slug.current,title,name,publishedAt,language}`
  const params = new URLSearchParams({ query, $types: JSON.stringify(types) })
  const res = await (fetcher ?? fetch)(`https://${s.cms.projectId}.apicdn.sanity.io/v2024-10-01/data/query/${s.cms.dataset ?? "production"}?${params}`)
  const j: any = await res.json().catch(() => null)
  if (!res.ok || !Array.isArray(j?.result)) throw new GeoError(`The CMS did not answer (${res.status}).`)
  const base = normalizeUrl(s.base_url)!.url
  return (j.result as any[]).map((d) => ({
    id: String(d._id),
    type: String(d._type),
    slug: d.slug ? String(d.slug) : null,
    title: String(d.title ?? d.name ?? d.slug ?? d._id).slice(0, 200),
    rev: String(d._rev),
    updatedAt: String(d._updatedAt),
    publishedAt: d.publishedAt ? String(d.publishedAt) : null,
    language: d.language ? String(d.language).slice(0, 8) : null,
    url: d.slug && CMS_PATHS[d._type] ? `${base}${CMS_PATHS[d._type]}${d.slug}` : null,
  }))
}

/** A product of this site's brand (own metadata or its collection's), read from the Catalogue. */
export async function catalogueLookup(siteId: string, by: { id?: string; handle?: string }) {
  const s = await site(siteId)
  const id = text(by.id, 80)
  const handle = text(by.handle, 160)
  if (!id && !handle) throw new GeoError("Give the product's handle or ID.")
  const { rows } = await seoDb()
    .query(
      `SELECT p.id, p.handle, p.title, p.status, p.updated_at FROM product p LEFT JOIN product_collection pc ON pc.id = p.collection_id
        WHERE ${id ? "p.id = $1" : "p.handle = $1"} AND p.deleted_at IS NULL AND (p.metadata->>'brand' = $2 OR pc.metadata->>'brand' = $2) LIMIT 1`,
      [id || handle, s.slug]
    )
    .catch(() => ({ rows: [] as any[] }))
  return rows[0] ? { id: rows[0].id as string, handle: rows[0].handle as string, title: rows[0].title as string, status: rows[0].status as string, updatedAt: new Date(rows[0].updated_at).toISOString() } : null
}

/** A Team Board task (not deleted). */
export async function boardTask(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  const { rows } = await seoDb()
    .query(
      `SELECT m.id, m.body, m.is_task, m.is_done, m.due_on::text AS due_on, m.done_at, m.created_at, m.deleted_at, COALESCE(u.name, u.email) AS assignee
         FROM crossfriend.team_messages m LEFT JOIN baker_network.ops_users u ON u.id = m.assignee_id WHERE m.id = $1`,
      [id]
    )
    .catch(() => ({ rows: [] as any[] }))
  const r = rows[0]
  if (!r) return null
  return {
    id: r.id as string,
    body: String(r.body).slice(0, 200),
    isTask: Boolean(r.is_task),
    done: Boolean(r.is_done),
    assignee: (r.assignee as string) ?? null,
    /* A calendar date, read as text: converting it through a Date would shift it by the time zone. */
    dueOn: (r.due_on as string) ?? null,
    doneAt: r.done_at ? new Date(r.done_at).toISOString() : null,
    deleted: Boolean(r.deleted_at),
  }
}

/** Add or remove one reference. The reference is checked against its source before it is kept. */
export async function setRef(siteId: string, interventionId: string, input: Record<string, unknown>, by: string, fetcher?: typeof fetch) {
  const kind = String(input.kind ?? "") as RefKind
  if (!(REF_KINDS as readonly string[]).includes(kind)) throw new GeoError("Choose what to link.")
  const { rows } = await seoDb().query(`SELECT refs, status FROM geo.interventions WHERE id = $1 AND site_id = $2`, [interventionId, siteId])
  if (!rows[0]) throw new GeoError("That improvement was not found.")
  const refs: Record<string, Array<Record<string, unknown>>> = { ...(rows[0].refs ?? {}) }
  const list = [...(refs[kind] ?? [])]
  const remove = input.remove === true
  let entry: Record<string, unknown>
  if (remove) {
    const key = text(input.key, 200)
    const i = list.findIndex((x) => String(x.key) === key)
    if (i < 0) throw new GeoError("That link is not on this improvement.")
    entry = list[i]
    list.splice(i, 1)
  } else {
    entry = await resolve(siteId, kind, input, fetcher)
    if (list.some((x) => x.key === entry.key)) throw new GeoError("That is already linked.")
    if (list.length >= 20) throw new GeoError("Twenty links of one kind is the limit.")
    list.push({ ...entry, linkedBy: by, linkedAt: new Date().toISOString() })
  }
  refs[kind] = list
  await seoDb().query(`UPDATE geo.interventions SET refs = $3, updated_at = NOW() WHERE id = $1 AND site_id = $2`, [interventionId, siteId, JSON.stringify(refs)])
  await seoDb().query(`INSERT INTO geo.intervention_events (intervention_id, site_id, kind, before, after, note, actor) VALUES ($1, $2, 'refs', $3, $4, $5, $6)`, [
    interventionId,
    siteId,
    remove ? JSON.stringify({ kind, ...entry }) : null,
    remove ? null : JSON.stringify({ kind, ...entry }),
    text(input.note, 500) || null,
    by,
  ])
  return { refs }
}

async function resolve(siteId: string, kind: RefKind, input: Record<string, unknown>, fetcher: typeof fetch): Promise<Record<string, unknown>> {
  switch (kind) {
    case "research": {
      const key = text(input.key, 40)
      if (!/^[A-Za-z0-9_.:-]{1,40}$/.test(key)) throw new GeoError("That is not a research topic key.")
      return { key, title: text(input.title, 200) || key }
    }
    case "cms": {
      const docs = await cmsLookup(siteId, { id: text(input.id, 120) || undefined, slug: text(input.slug, 160) || undefined }, fetcher)
      if (!docs.length) throw new GeoError("No published CMS document has that address. Drafts cannot be linked until they are published; link the research topic instead.")
      const d = docs[0]
      return { key: d.id, type: d.type, slug: d.slug, title: d.title, url: d.url, revAtLink: d.rev, updatedAtLink: d.updatedAt }
    }
    case "catalogue": {
      const p = await catalogueLookup(siteId, { id: text(input.id, 80) || undefined, handle: text(input.handle, 160) || undefined })
      if (!p) throw new GeoError("No product of this brand has that handle.")
      return { key: p.id, handle: p.handle, title: p.title }
    }
    case "board": {
      const t = await boardTask(text(input.id, 64))
      if (!t || t.deleted) throw new GeoError("That Team Board message was not found.")
      if (!t.isTask) throw new GeoError("That Team Board message is not a task.")
      return { key: t.id, title: t.body }
    }
    case "presence": {
      const id = text(input.id, 64)
      if (!/^[0-9a-f-]{36}$/i.test(id)) throw new GeoError("Choose a register entry.")
      const { rows } = await seoDb().query(`SELECT id, display_name, channel, status FROM geo.presences WHERE id = $1 AND site_id = $2`, [id, siteId])
      if (!rows[0]) throw new GeoError("That register entry is not on this site.")
      return { key: rows[0].id, title: rows[0].display_name, channel: rows[0].channel, statusAtLink: rows[0].status }
    }
    case "website": {
      const k = text(input.refKind, 10)
      if (!["commit", "pr", "issue", "note"].includes(k)) throw new GeoError("Choose commit, pull request, issue or note.")
      const value = text(input.value, 300)
      if (!value) throw new GeoError("Give the commit, pull request or issue.")
      const url = text(input.url, 500)
      if (url && !/^https:\/\//i.test(url)) throw new GeoError("A link must start with https://.")
      return { key: `${k}:${value}`, refKind: k, value, url: url || null }
    }
  }
}

/** Each reference with its live state where the source has one (CMS revision, product status, task done). */
export async function refsView(siteId: string, interventionId: string, fetcher?: typeof fetch) {
  const { rows } = await seoDb().query(`SELECT refs, targets FROM geo.interventions WHERE id = $1 AND site_id = $2`, [interventionId, siteId])
  if (!rows[0]) throw new GeoError("That improvement was not found.")
  const refs = (rows[0].refs ?? {}) as Record<string, Array<Record<string, any>>>
  const out: Record<string, unknown[]> = { research: refs.research ?? [], website: refs.website ?? [] }
  out.cms = await Promise.all(
    (refs.cms ?? []).map(async (r) => {
      const live = await cmsLookup(siteId, { id: r.key }, fetcher).then((d) => d[0] ?? null).catch(() => undefined)
      return { ...r, live: live === undefined ? { unavailable: true } : live ? { rev: live.rev, updatedAt: live.updatedAt, title: live.title, changedSinceLink: live.rev !== r.revAtLink } : { unpublished: true } }
    })
  )
  out.catalogue = await Promise.all((refs.catalogue ?? []).map(async (r) => ({ ...r, live: (await catalogueLookup(siteId, { id: r.key })) ?? { missing: true } })))
  out.board = await Promise.all((refs.board ?? []).map(async (r) => ({ ...r, live: (await boardTask(r.key)) ?? { missing: true } })))
  out.presence = await Promise.all(
    (refs.presence ?? []).map(async (r) => {
      const { rows: p } = await seoDb().query(`SELECT display_name, status, last_verified_at FROM geo.presences WHERE id = $1 AND site_id = $2`, [r.key, siteId])
      return { ...r, live: p[0] ? { title: p[0].display_name, status: p[0].status, lastVerifiedAt: p[0].last_verified_at ? new Date(p[0].last_verified_at).toISOString() : null } : { missing: true } }
    })
  )
  /* Suggestions from the pages themselves: a /shop/ page is a product, a /knowledge/ page a CMS document. */
  const suggestions: Array<{ kind: RefKind; label: string; input: Record<string, string> }> = []
  for (const t of rows[0].targets as string[]) {
    const path = new URL(t).pathname
    const shop = /^\/shop\/([^/]+)$/.exec(path)
    if (shop && !(refs.catalogue ?? []).some((r) => r.handle === shop[1])) suggestions.push({ kind: "catalogue", label: `Product ${shop[1]}`, input: { handle: shop[1] } })
    const kn = /^\/knowledge\/(?:(?:for|topic|author)\/)?([^/]+)$/.exec(path)
    if (kn && !(refs.cms ?? []).some((r) => r.slug === kn[1])) suggestions.push({ kind: "cms", label: `CMS document ${kn[1]}`, input: { slug: kn[1] } })
  }
  return { refs: out, suggestions }
}
