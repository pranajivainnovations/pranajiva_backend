import { createHash } from "crypto"

import { seoDb } from "../seo/db"
import { normalizeUrl } from "./evidence"
import { normalizeDomain } from "./settings"
import { GeoError } from "./types"
import { AFFILIATIONS, isLookalike, SOURCE_LABELS, type Affiliation, type SourceLabel } from "./intel/sources"

/**
 * Sprint 5B — the verified external presence register: the accounts, listings, pages and mentions
 * outside pranajiva.in that refer to PranaJiva. Entered by a person (or a validated CSV preview a
 * person confirms). Nothing here fetches a URL, scrapes a platform, edits a third-party listing,
 * changes an account or contacts anyone.
 *
 *   Identity   one row per normalised address or platform id (instagram:pranajiva.in, amazon:B0…),
 *              so the same account or listing cannot be entered twice.
 *   Kept apart official profiles (owned), marketplace listings (commercial — our own seller listing is
 *              owned, someone else's is commercial), partners and events, independent editorial
 *              mentions, and same-name organisations (unrelated). "Independent" is only ever set by a
 *              person, never for a marketplace listing or a competitor, and a sponsored, affiliate or
 *              gifted mention is never counted as an independent endorsement.
 *   Impostors  a name or address that contains PranaJiva's name but is not an approved domain or a
 *              connected account is flagged as a look-alike and held for review; a host on the
 *              approved list of same-name organisations (GEO settings) is recorded as unrelated.
 *   History    every check, correction, status and detail change is an append-only observation.
 *              A blocked or login-only page stays unverified — it is never recorded as missing.
 *   Facts      observed identity facts are compared with the latest approved fact snapshot only:
 *              aligned, conflict, unknown, legitimate channel variation or review. Nothing is
 *              inferred from marketing copy (certification, organic, lab tests, clinical results,
 *              partnerships are always "review").
 *   Text       excerpts and names from outside are stored and shown as plain text, never followed.
 */

export const CHANNELS = ["website", "instagram", "facebook", "youtube", "linkedin", "x", "google_business", "amazon", "flipkart", "meesho", "nykaa", "marketplace", "publication", "podcast", "event", "directory", "other"] as const
export type Channel = (typeof CHANNELS)[number]
export const KINDS = ["profile", "listing", "mention", "content"] as const
export const STATUSES = ["proposed", "verified", "needs_review", "unavailable", "retired"] as const
export const ACCESS = ["public", "login", "blocked", "not_found", "unknown"] as const
export const DISCLOSURES = ["none", "sponsored", "affiliate", "gifted", "unknown"] as const
export const RESULTS = ["aligned", "conflict", "unknown", "channel_variation", "review"] as const
const MARKETPLACE_CHANNELS = new Set(["amazon", "flipkart", "meesho", "nykaa", "marketplace"])
const SOCIAL_CHANNELS = new Set(["instagram", "facebook", "youtube", "linkedin", "x"])

const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max)
const compact = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "")
const oneOf = <T extends string>(v: unknown, list: readonly T[], fallback: T | null, what: string): T => {
  const s = v === undefined || v === null || v === "" ? fallback : String(v)
  if (!s || !(list as readonly string[]).includes(s)) throw new GeoError(`Choose ${what}.`)
  return s as T
}
const keysOf = (v: unknown, max = 30) =>
  [...new Set((Array.isArray(v) ? v : String(v ?? "").split(/[,;\s]+/)).map((x) => String(x).trim()).filter((x) => /^[A-Za-z0-9:._-]{1,80}$/.test(x)))].slice(0, max)

/* ── Identity ─────────────────────────────────────────────────────────────────────────────────── */

const HOST_CHANNEL: Array<[RegExp, Channel]> = [
  [/(^|\.)instagram\.com$/, "instagram"],
  [/(^|\.)(facebook\.com|fb\.com)$/, "facebook"],
  [/(^|\.)(youtube\.com|youtu\.be)$/, "youtube"],
  [/(^|\.)linkedin\.com$/, "linkedin"],
  [/(^|\.)(x\.com|twitter\.com)$/, "x"],
  [/(^|\.)amazon\.(in|com)$/, "amazon"],
  [/(^|\.)flipkart\.com$/, "flipkart"],
  [/(^|\.)meesho\.com$/, "meesho"],
  [/(^|\.)nykaa\.com$/, "nykaa"],
  [/(^|\.)(business\.google\.com|g\.page)$/, "google_business"],
]

export function channelOfHost(host: string): Channel | null {
  for (const [re, c] of HOST_CHANNEL) if (re.test(host)) return c
  return null
}

/**
 * The identity of an external presence, from its address or a platform id. Profiles and listings
 * on shared platforms are told apart by account or product, never by host alone.
 */
export function identityOf(input: { channel?: unknown; url?: unknown; entityId?: unknown }): { channel: Channel; key: string; url: string | null; host: string | null } {
  const entityId = text(input.entityId, 200)
  const rawUrl = text(input.url, 2000)
  let channel = input.channel ? oneOf(input.channel, CHANNELS, null, "a channel") : null
  if (!rawUrl) {
    if (!entityId || !channel) throw new GeoError("Give the public address, or the channel and its platform id.")
    if (!/^[A-Za-z0-9@._:-]{1,200}$/.test(entityId)) throw new GeoError("That platform id has characters it cannot have.")
    return { channel, key: `${channel}:${entityId.toLowerCase()}`, url: null, host: null }
  }
  let u: URL
  try {
    u = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`)
  } catch {
    throw new GeoError("That is not a web address.")
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new GeoError("Only http(s) addresses can be recorded.")
  const host = normalizeDomain(u.hostname)
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) throw new GeoError("That is not a public web address.")
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(u.hostname) || /\.(local|internal)$/.test(host)) throw new GeoError("Private addresses cannot be recorded.")
  const fromHost = channelOfHost(host)
  channel = channel ?? fromHost ?? "website"
  const seg = u.pathname.split("/").filter(Boolean)
  const first = (seg[0] ?? "").toLowerCase()
  const norm = normalizeUrl(u.toString())?.url ?? u.toString()
  let key: string | null = null
  switch (fromHost) {
    case "instagram":
      if (first && !["p", "reel", "reels", "tv", "stories", "explore"].includes(first)) key = `instagram:${first}`
      else if (seg[1]) key = `instagram:post:${seg[1]}`
      break
    case "facebook":
      if (first === "profile.php" && u.searchParams.get("id")) key = `facebook:id:${u.searchParams.get("id")}`
      else if (first && !["groups", "watch", "share", "events"].includes(first)) key = seg.length > 1 && /^(posts|videos|reel|photos)$/.test((seg[1] ?? "").toLowerCase()) ? `facebook:post:${seg.slice(0, 3).join("/").toLowerCase()}` : `facebook:${first}`
      break
    case "youtube":
      if (host === "youtu.be" && first) key = `youtube:video:${seg[0]}`
      else if (first === "watch" && u.searchParams.get("v")) key = `youtube:video:${u.searchParams.get("v")}`
      else if (first === "shorts" && seg[1]) key = `youtube:video:${seg[1]}`
      else if (first.startsWith("@")) key = `youtube:${first}`
      else if ((first === "channel" || first === "c" || first === "user") && seg[1]) key = `youtube:${first}:${seg[1]}`
      break
    case "linkedin":
      if (["company", "in", "school", "showcase"].includes(first) && seg[1]) key = `linkedin:${first}:${seg[1].toLowerCase()}`
      else if (first === "posts" && seg[1]) key = `linkedin:post:${seg[1].toLowerCase()}`
      break
    case "x":
      if (first && !["i", "home", "search"].includes(first)) key = seg[1] === "status" && seg[2] ? `x:status:${seg[2]}` : `x:${first}`
      break
    case "amazon": {
      const asin = u.pathname.match(/\/(?:dp|gp\/product|product)\/([A-Z0-9]{10})/i)?.[1]
      if (asin) key = `amazon:${asin.toUpperCase()}`
      break
    }
    case "flipkart": {
      const pid = u.searchParams.get("pid") ?? u.pathname.match(/\/p\/(itm[a-z0-9]+)/i)?.[1]
      if (pid) key = `flipkart:${pid.toLowerCase()}`
      break
    }
    case "meesho": {
      const id = u.pathname.match(/\/p\/([a-z0-9]+)/i)?.[1]
      if (id) key = `meesho:${id.toLowerCase()}`
      break
    }
  }
  return { channel, key: key ?? `url:${norm}`, url: norm, host }
}

/* ── Context: approved identities and the approved fact snapshot ──────────────────────────────── */

interface Ctx {
  brandDomains: string[]
  aliases: string[]
  unrelated: Array<{ name: string; hosts: string[] }>
  /** Accounts connected through the existing Meta integration: official by connection. */
  connected: Array<{ id: string; platform: string; externalId: string; username: string | null; displayName: string | null }>
  snapshot: { version: number; facts: Array<{ key: string; type: string; label: string; value: string; status: string }> } | null
}

async function context(siteId: string): Promise<Ctx> {
  const { rows } = await seoDb().query(
    `SELECT slug, settings->'geo'->'brandDomains' AS d, settings->'geo'->'brandAliases' AS a, settings->'geo'->'unrelatedEntities' AS u FROM seo.sites WHERE id = $1`,
    [siteId]
  )
  if (!rows[0]) throw new GeoError("That site was not found.")
  const connected = await seoDb()
    .query(`SELECT id, platform, external_id, username, display_name FROM meta.accounts WHERE workspace_id = $1 AND status = 'active'`, [rows[0].slug])
    .then((r) => r.rows.map((x) => ({ id: x.id, platform: x.platform, externalId: String(x.external_id), username: x.username, displayName: x.display_name })))
    .catch(() => [])
  const { rows: snap } = await seoDb().query(`SELECT version, facts FROM geo.fact_snapshots WHERE site_id = $1 ORDER BY version DESC LIMIT 1`, [siteId])
  return {
    brandDomains: ((rows[0].d ?? []) as string[]).map(normalizeDomain),
    aliases: (rows[0].a ?? []) as string[],
    unrelated: (Array.isArray(rows[0].u) ? rows[0].u : []).map((u: any) => ({ name: String(u.name ?? ""), hosts: (u.hosts ?? []).map((h: string) => normalizeDomain(String(h))) })),
    connected,
    snapshot: snap[0] ? { version: snap[0].version, facts: snap[0].facts } : null,
  }
}

const stems = (ctx: Ctx) => [...ctx.aliases, ...ctx.brandDomains.map((d) => d.split(".")[0])]

/** Is this identity one of ours by approval: an approved domain, or an account connected through the Meta integration? */
function officialMatch(ctx: Ctx, id: { channel: Channel; key: string; host: string | null }) {
  if (id.channel === "website" && id.host && ctx.brandDomains.some((d) => id.host === d || id.host!.endsWith(`.${d}`))) return { by: "approved domain" }
  for (const a of ctx.connected) {
    if (a.platform === "instagram" && id.key === `instagram:${(a.username ?? "").toLowerCase()}`) return { by: "connected Instagram account", accountId: a.id }
    const fbHandle = id.key.startsWith("facebook:") ? id.key.slice("facebook:".length) : null
    if (a.platform === "facebook" && fbHandle && (fbHandle === `id:${a.externalId}` || fbHandle === a.externalId || (!!a.displayName && compact(fbHandle) === compact(a.displayName))))
      return { by: "connected Facebook Page", accountId: a.id }
  }
  return null
}

/** Same-name or look-alike: an address or handle carrying PranaJiva's name that is not an approved identity. */
function identityRisk(ctx: Ctx, id: { channel: Channel; key: string; host: string | null }, name: string): { unrelated: string | null; lookalike: boolean } {
  const u = id.host ? ctx.unrelated.find((x) => x.hosts.some((h) => id.host === h || id.host!.endsWith(`.${h}`))) : null
  if (u) return { unrelated: u.name, lookalike: true }
  if (officialMatch(ctx, id)) return { unrelated: null, lookalike: false }
  if (id.host && !SOCIAL_CHANNELS.has(id.channel) && !MARKETPLACE_CHANNELS.has(id.channel) && isLookalike(id.host, ctx.brandDomains, stems(ctx))) return { unrelated: null, lookalike: true }
  /* A social handle or page named like the brand that is not a connected account. */
  const handle = id.key.split(":").slice(1).join(":")
  if (SOCIAL_CHANNELS.has(id.channel) && stems(ctx).some((s) => compact(s).length >= 5 && compact(handle).includes(compact(s)))) return { unrelated: null, lookalike: true }
  void name
  return { unrelated: null, lookalike: false }
}

function defaultType(channel: Channel, host: string | null, ctx: Ctx): SourceLabel {
  if (MARKETPLACE_CHANNELS.has(channel)) return "marketplace"
  if (SOCIAL_CHANNELS.has(channel)) return "community"
  if (channel === "google_business" || channel === "directory") return "directory"
  if (channel === "publication" || channel === "podcast") return "editorial"
  if (channel === "event") return "partner"
  if (host && ctx.brandDomains.includes(host)) return "owned"
  return "unknown"
}

/* ── Fact comparison ──────────────────────────────────────────────────────────────────────────── */

export const IDENTITY_FIELDS = ["name", "website", "handle", "bio", "seller", "title", "sku", "price", "availability", "claims"] as const
export type IdentityField = (typeof IDENTITY_FIELDS)[number]
export interface Comparison {
  field: IdentityField
  observed: string
  approved: string | null
  factKey: string | null
  result: (typeof RESULTS)[number]
  note: string | null
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim()
const num = (s: string | null) => {
  const m = (s ?? "").replace(/,/g, "").match(/\d+(?:\.\d+)?/)
  return m ? Number(m[0]) : null
}
const factValue = (value: string, part: string) => value.match(new RegExp(`${part}=([^;]+)`))?.[1]?.trim() ?? null

/**
 * Compare what a person observed on an external page with the approved fact snapshot. Rules only:
 * a match is "aligned", no approved fact is "unknown", anything else is "review" for a person (who
 * may then record conflict or legitimate channel variation as a correction). Never "conflict" from a
 * guess, except a link to a look-alike of the brand's own domain.
 */
export function compareIdentity(observed: Partial<Record<IdentityField, string>>, ctx: Pick<Ctx, "brandDomains" | "aliases" | "snapshot" | "connected">, productFactKey: string | null): Comparison[] {
  const out: Comparison[] = []
  const facts = ctx.snapshot?.facts ?? []
  const product = productFactKey ? facts.find((f) => f.key === productFactKey) ?? null : null
  for (const field of IDENTITY_FIELDS) {
    const v = text(observed[field], 1000)
    if (!v) continue
    const c: Comparison = { field, observed: v, approved: null, factKey: null, result: "unknown", note: null }
    switch (field) {
      case "name":
      case "seller": {
        c.approved = ctx.aliases.join(" / ") || null
        if (c.approved) c.result = ctx.aliases.some((a) => compact(v).includes(compact(a))) ? "aligned" : "review"
        break
      }
      case "website": {
        c.approved = ctx.brandDomains.join(", ") || null
        let host: string | null = null
        try {
          host = normalizeDomain(new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).hostname)
        } catch {
          host = null
        }
        if (!host) c.result = "review"
        else if (ctx.brandDomains.includes(host)) c.result = "aligned"
        else if (isLookalike(host, ctx.brandDomains, [...ctx.aliases, ...ctx.brandDomains.map((d) => d.split(".")[0])])) {
          c.result = "conflict"
          c.note = "Links to a look-alike of PranaJiva's own domain."
        } else c.result = "review"
        break
      }
      case "handle": {
        const handles = ctx.connected.map((a) => a.username).filter(Boolean) as string[]
        c.approved = handles.join(", ") || null
        if (c.approved) c.result = handles.some((h) => compact(h) === compact(v)) ? "aligned" : "review"
        break
      }
      case "title":
      case "sku": {
        if (product) {
          c.factKey = product.key
          c.approved = field === "title" ? product.label : product.key.replace(/^product:/, "")
          c.result = field === "title" ? (norm(v).includes(norm(product.label)) || norm(product.label).includes(norm(v)) ? "aligned" : "review") : compact(v) === compact(c.approved) ? "aligned" : "review"
        }
        break
      }
      case "price": {
        if (product) {
          c.factKey = product.key
          c.approved = factValue(product.value, "price")
          const a = num(c.approved)
          const o = num(v)
          c.result = a !== null && o !== null && Math.abs(a - o) < 0.005 ? "aligned" : "review"
          if (c.result === "review") c.note = "Prices can differ legitimately by channel (promotions, fees, shipping). Record channel variation or a conflict after review."
        }
        break
      }
      case "availability": {
        if (product) {
          c.factKey = product.key
          c.approved = factValue(product.value, "availability")
          c.result = c.approved && compact(c.approved) === compact(v) ? "aligned" : "review"
        }
        break
      }
      case "bio":
        c.result = "review"
        break
      case "claims":
        c.result = "review"
        c.note = "Certification, organic status, lab testing, clinical results and partnerships are never inferred from marketing copy."
        break
    }
    out.push(c)
  }
  return out
}

/* ── Register ─────────────────────────────────────────────────────────────────────────────────── */

const rowOut = (r: any) => ({
  id: r.id as string,
  channel: r.channel as Channel,
  kind: r.kind as (typeof KINDS)[number],
  identityKey: r.identity_key as string,
  url: r.url as string | null,
  host: r.host as string | null,
  displayName: r.display_name as string,
  sourceType: r.source_type as SourceLabel,
  affiliation: r.affiliation as Affiliation,
  disclosure: r.disclosure as string,
  linksToSite: r.links_to_site as string,
  topics: (r.topics ?? []) as string[],
  productIds: (r.product_ids ?? []) as string[],
  metaAccountId: r.meta_account_id as string | null,
  status: r.status as (typeof STATUSES)[number],
  lookalike: r.lookalike as boolean,
  publishedOn: r.published_on_text ?? null,
  firstObservedAt: new Date(r.first_observed_at).toISOString(),
  lastVerifiedAt: r.last_verified_at ? new Date(r.last_verified_at).toISOString() : null,
  note: r.note as string | null,
  createdBy: r.created_by as string,
  createdAt: new Date(r.created_at).toISOString(),
})

const SELECT = `SELECT *, published_on::text AS published_on_text FROM geo.presences`

async function getRow(siteId: string, id: string) {
  const { rows } = await seoDb().query(`${SELECT} WHERE id = $1 AND site_id = $2`, [id, siteId])
  if (!rows[0]) throw new GeoError("That presence was not found.")
  return rows[0]
}

async function observe(
  siteId: string,
  presenceId: string,
  o: { kind: string; access?: string | null; evidenceUrl?: string | null; excerpt?: string | null; identity?: object; comparison?: object; factVersion?: number | null; before?: string | null; after?: string | null; changes?: object | null; note?: string | null; checkedAt?: Date | null },
  by: string
) {
  const { rows } = await seoDb().query(
    `INSERT INTO geo.presence_observations (site_id, presence_id, kind, checked_at, access, evidence_url, excerpt, identity, comparison, fact_snapshot_version, status_before, status_after, changes, note, actor)
     VALUES ($1, $2, $3, COALESCE($4, NOW()), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
    [
      siteId,
      presenceId,
      o.kind,
      o.checkedAt ?? null,
      o.access ?? null,
      o.evidenceUrl ?? null,
      o.excerpt ?? null,
      JSON.stringify(o.identity ?? {}),
      JSON.stringify(o.comparison ?? []),
      o.factVersion ?? null,
      o.before ?? null,
      o.after ?? null,
      o.changes ? JSON.stringify(o.changes) : null,
      o.note ?? null,
      by,
    ]
  )
  return rows[0].id as string
}

async function audit(siteId: string, id: string, action: string, before: unknown, after: unknown, note: string | null, by: string) {
  await seoDb().query(`INSERT INTO geo.review_log (site_id, object, object_id, action, before, after, note, actor) VALUES ($1, 'presence', $2, $3, $4, $5, $6, $7)`, [
    siteId,
    id,
    action,
    before ? JSON.stringify(before) : null,
    after ? JSON.stringify(after) : null,
    note,
    by,
  ])
}

/** Validate a new entry. Shared by the form and the CSV preview, so both refuse the same things. */
async function prepare(siteId: string, input: Record<string, unknown>, ctx: Ctx) {
  const id = identityOf({ channel: input.channel, url: input.url, entityId: input.entityId })
  /* A connected Facebook Page entered by its vanity address is the same Page: one identity, its id. */
  const fbOfficial = officialMatch(ctx, id)
  if (id.channel === "facebook" && fbOfficial && "accountId" in fbOfficial) {
    const a = ctx.connected.find((x) => x.id === fbOfficial.accountId)
    if (a) id.key = `facebook:id:${a.externalId}`
  }
  const displayName = text(input.displayName, 200)
  if (!displayName) throw new GeoError("Give it a name (as shown on the page).")
  const kind = oneOf(input.kind, KINDS, MARKETPLACE_CHANNELS.has(id.channel) ? "listing" : SOCIAL_CHANNELS.has(id.channel) || id.channel === "google_business" ? "profile" : "mention", "what it is (profile, listing, mention or content)")
  const risk = identityRisk(ctx, id, displayName)
  const official = officialMatch(ctx, id)
  let sourceType = oneOf(input.sourceType, SOURCE_LABELS, defaultType(id.channel, id.host, ctx), "the kind of source")
  let affiliation = oneOf(input.affiliation, AFFILIATIONS, official ? "owned" : MARKETPLACE_CHANNELS.has(id.channel) ? "commercial" : "unknown", "who it belongs to")
  const disclosure = oneOf(input.disclosure, DISCLOSURES, "unknown", "whether it is sponsored, affiliate or gifted")
  const linksToSite = oneOf(input.linksToSite, ["yes", "no", "unknown"] as const, "unknown", "whether it links to the website")
  const note = text(input.note, 1000) || null
  if (risk.unrelated) {
    if (affiliation === "owned") throw new GeoError(`${id.host} belongs to ${risk.unrelated}, another organisation with the same name.`)
    affiliation = "unrelated"
    sourceType = "name_clash"
  }
  if (affiliation === "owned" && !official) {
    if (input.confirmOwned !== true || !note) throw new GeoError("Only approved domains and connected accounts are owned automatically. To record another official account, confirm it is PranaJiva's and say how you know.")
    if (risk.lookalike && !note) throw new GeoError("This looks like a look-alike of PranaJiva's name; say how you know it is official.")
  }
  if (affiliation === "independent") {
    if (MARKETPLACE_CHANNELS.has(id.channel) && kind === "listing") throw new GeoError("A marketplace listing is commercial, never an independent endorsement.")
    if (["owned", "competitor", "marketplace", "name_clash", "navigation"].includes(sourceType)) throw new GeoError("An owned page, competitor, marketplace or same-name organisation cannot be independent.")
  }
  if (sourceType === "owned" && affiliation !== "owned") throw new GeoError("An owned source must belong to PranaJiva.")
  const published = text(input.publishedOn, 10)
  if (published && !/^\d{4}-\d{2}-\d{2}$/.test(published)) throw new GeoError("The publication date must be a date.")
  const holdForReview = risk.lookalike && affiliation !== "owned" ? true : false
  return {
    id,
    displayName,
    kind,
    sourceType,
    affiliation,
    disclosure,
    linksToSite,
    topics: keysOf(input.topics),
    productIds: keysOf(input.productIds, 20),
    metaAccountId: official && "accountId" in official ? (official.accountId as string) : null,
    status: (holdForReview ? "needs_review" : "proposed") as (typeof STATUSES)[number],
    lookalike: risk.lookalike,
    unrelated: risk.unrelated,
    officialBy: official?.by ?? (affiliation === "owned" ? "confirmed by a person" : null),
    publishedOn: published || null,
    note,
  }
}

export async function createPresence(siteId: string, input: Record<string, unknown>, by: string) {
  const ctx = await context(siteId)
  const p = await prepare(siteId, input, ctx)
  const { rows: dup } = await seoDb().query(`SELECT id, display_name FROM geo.presences WHERE site_id = $1 AND identity_key = $2`, [siteId, p.id.key])
  if (dup[0]) throw new GeoError(`Already in the register as "${dup[0].display_name}".`)
  const { rows } = await seoDb()
    .query(
      `INSERT INTO geo.presences (site_id, channel, kind, identity_key, url, host, display_name, source_type, affiliation, disclosure, links_to_site, topics, product_ids, meta_account_id, status, lookalike, published_on, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING *, published_on::text AS published_on_text`,
      [siteId, p.id.channel, p.kind, p.id.key, p.id.url, p.id.host, p.displayName, p.sourceType, p.affiliation, p.disclosure, p.linksToSite, p.topics, p.productIds, p.metaAccountId, p.status, p.lookalike, p.publishedOn, p.note, by]
    )
    .catch((e) => {
      if (e?.code === "23505") throw new GeoError("That account, listing or page is already in the register.")
      throw e
    })
  const row = rows[0]
  await observe(siteId, row.id, { kind: "created", after: row.status, note: [p.officialBy ? `Official: ${p.officialBy}.` : null, p.unrelated ? `Same name as ${p.unrelated}.` : p.lookalike ? "Possible look-alike of PranaJiva's name — held for review." : null, p.note].filter(Boolean).join(" ") || null }, by)
  await audit(siteId, row.id, "presence_added", null, { identity: p.id.key, status: row.status, affiliation: row.affiliation, sourceType: row.source_type }, p.note, by)
  return rowOut(row)
}

/** A person's check of the public page: what they saw, when, and how it compares with the approved facts. */
export async function checkPresence(siteId: string, presenceId: string, input: Record<string, unknown>, by: string) {
  const row = await getRow(siteId, presenceId)
  const ctx = await context(siteId)
  const access = oneOf(input.access, ACCESS, null, "whether the page was public, needed a login, was blocked or was gone")
  const evidenceUrl = input.evidenceUrl ? normalizeUrl(String(input.evidenceUrl))?.url ?? null : null
  if (input.evidenceUrl && !evidenceUrl) throw new GeoError("The evidence link must be an http(s) address.")
  const excerpt = text(input.excerpt, 1000) || null
  const checkedAt = input.checkedAt ? new Date(String(input.checkedAt)) : null
  if (checkedAt && (Number.isNaN(checkedAt.getTime()) || checkedAt.getTime() > Date.now() + 60_000)) throw new GeoError("The check date cannot be in the future.")
  const identity: Partial<Record<IdentityField, string>> = {}
  const raw = (input.identity ?? {}) as Record<string, unknown>
  for (const f of IDENTITY_FIELDS) if (raw[f]) identity[f] = text(raw[f], 1000)
  const productFactKey = input.productFactKey ? text(input.productFactKey, 120) : null
  if (productFactKey && !(ctx.snapshot?.facts ?? []).some((f) => f.key === productFactKey)) throw new GeoError("That product is not in the approved fact snapshot.")
  const comparison = compareIdentity(identity, ctx, productFactKey)
  const links = input.linksToSite ? oneOf(input.linksToSite, ["yes", "no", "unknown"] as const, null, "whether it links to the website") : null
  const note = text(input.note, 1000) || null
  if (access === "public" && !evidenceUrl && !excerpt) throw new GeoError("Record what you saw: the page address or a short excerpt.")
  await observe(siteId, presenceId, { kind: "check", access, evidenceUrl, excerpt, identity, comparison, factVersion: ctx.snapshot?.version ?? null, checkedAt, note }, by)
  if (links && links !== row.links_to_site) await seoDb().query(`UPDATE geo.presences SET links_to_site = $3, updated_at = NOW() WHERE id = $1 AND site_id = $2`, [presenceId, siteId, links])
  return presenceDetail(siteId, presenceId)
}

/** A person's correction of a comparison result (e.g. a price difference that is legitimate channel variation). */
export async function correctPresence(siteId: string, presenceId: string, input: Record<string, unknown>, by: string) {
  await getRow(siteId, presenceId)
  const field = oneOf(input.field, IDENTITY_FIELDS, null, "the field")
  const result = oneOf(input.result, RESULTS, null, "the result")
  const note = text(input.note, 1000)
  if (!note) throw new GeoError("Say why.")
  if (field === "claims" && result === "aligned" && !text(input.evidenceUrl, 2000)) throw new GeoError("A claim is aligned only with evidence (a link to the certificate or approved document).")
  await observe(siteId, presenceId, { kind: "correction", comparison: [{ field, result, note }], evidenceUrl: input.evidenceUrl ? normalizeUrl(String(input.evidenceUrl))?.url ?? null : null, note }, by)
  return presenceDetail(siteId, presenceId)
}

/**
 * Status, by a person. Verified needs a public check with evidence; unavailable needs a check that
 * found the page gone. A blocked or login-only page stays unverified — never "missing".
 */
export async function setPresenceStatus(siteId: string, presenceId: string, input: Record<string, unknown>, by: string) {
  const row = await getRow(siteId, presenceId)
  const status = oneOf(input.status, STATUSES, null, "a status")
  const note = text(input.note, 1000)
  if (status === row.status) throw new GeoError("It already has that status.")
  if (!note && status !== "verified") throw new GeoError("Say why.")
  const { rows: last } = await seoDb().query(
    `SELECT access, evidence_url, excerpt, checked_at FROM geo.presence_observations WHERE presence_id = $1 AND site_id = $2 AND kind = 'check' ORDER BY at DESC LIMIT 1`,
    [presenceId, siteId]
  )
  if (status === "verified") {
    if (!last[0]) throw new GeoError("Record a check of the public page first.")
    if (last[0].access === "login" || last[0].access === "blocked") throw new GeoError("The last check could not see the page (login or blocked). It stays unverified until someone sees it publicly.")
    if (last[0].access !== "public" || (!last[0].evidence_url && !last[0].excerpt)) throw new GeoError("Verified needs a check that saw the public page, with its address or an excerpt.")
    if (row.lookalike && row.affiliation !== "owned" && row.affiliation !== "unrelated" && !note) throw new GeoError("This looks like a look-alike; say what you confirmed.")
  }
  if (status === "unavailable" && last[0]?.access !== "not_found") throw new GeoError("Unavailable needs a check that found the page gone. A blocked or login-only page is not missing.")
  await seoDb().query(
    `UPDATE geo.presences SET status = $3, last_verified_at = CASE WHEN $5 THEN COALESCE($4, NOW()) ELSE last_verified_at END, updated_at = NOW() WHERE id = $1 AND site_id = $2`,
    [presenceId, siteId, status, status === "verified" ? last[0]?.checked_at ?? null : null, status === "verified"]
  )
  await observe(siteId, presenceId, { kind: "status", before: row.status, after: status, note: note || null }, by)
  await audit(siteId, presenceId, "presence_status", { status: row.status }, { status }, note || null, by)
  return presenceDetail(siteId, presenceId)
}

/** Details a person may change (name, kind, who it belongs to, disclosure, links). Each change is recorded. */
export async function updatePresence(siteId: string, presenceId: string, input: Record<string, unknown>, by: string) {
  const row = await getRow(siteId, presenceId)
  const ctx = await context(siteId)
  const p = await prepare(
    siteId,
    {
      channel: row.channel,
      url: row.url,
      entityId: row.url ? undefined : row.identity_key.split(":").slice(1).join(":"),
      kind: input.kind ?? row.kind,
      displayName: input.displayName ?? row.display_name,
      sourceType: input.sourceType ?? row.source_type,
      affiliation: input.affiliation ?? row.affiliation,
      disclosure: input.disclosure ?? row.disclosure,
      linksToSite: input.linksToSite ?? row.links_to_site,
      topics: input.topics ?? row.topics,
      productIds: input.productIds ?? row.product_ids,
      publishedOn: input.publishedOn ?? row.published_on_text,
      note: input.note ?? row.note,
      confirmOwned: input.confirmOwned ?? (row.affiliation === "owned" ? true : undefined),
    },
    ctx
  )
  const next = { kind: p.kind, display_name: p.displayName, source_type: p.sourceType, affiliation: p.affiliation, disclosure: p.disclosure, links_to_site: p.linksToSite, topics: p.topics, product_ids: p.productIds, published_on_text: p.publishedOn, note: p.note }
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const [k, v] of Object.entries(next)) if (JSON.stringify((row as any)[k] ?? null) !== JSON.stringify(v ?? null)) changes[k] = { from: (row as any)[k] ?? null, to: v }
  if (!Object.keys(changes).length) throw new GeoError("Nothing changed.")
  const why = text(input.reason, 500)
  if ((changes.affiliation || changes.source_type) && !why) throw new GeoError("Say why who it belongs to, or its kind, changes.")
  await seoDb().query(
    `UPDATE geo.presences SET kind = $3, display_name = $4, source_type = $5, affiliation = $6, disclosure = $7, links_to_site = $8, topics = $9, product_ids = $10, published_on = $11, note = $12, updated_at = NOW() WHERE id = $1 AND site_id = $2`,
    [presenceId, siteId, p.kind, p.displayName, p.sourceType, p.affiliation, p.disclosure, p.linksToSite, p.topics, p.productIds, p.publishedOn, p.note]
  )
  await observe(siteId, presenceId, { kind: "details", changes, note: why || null }, by)
  await audit(siteId, presenceId, "presence_changed", Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.from])), Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.to])), why || null, by)
  return presenceDetail(siteId, presenceId)
}

/** The latest result per field: the last check's comparison, overridden by any later correction. */
function currentComparison(obs: any[]): Comparison[] {
  const by = new Map<string, Comparison>()
  for (const o of [...obs].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())) {
    if (o.kind === "check") for (const c of o.comparison ?? []) by.set(c.field, c)
    if (o.kind === "correction") for (const c of o.comparison ?? []) by.set(c.field, { ...(by.get(c.field) ?? { observed: "", approved: null, factKey: null }), field: c.field, result: c.result, note: c.note })
  }
  return [...by.values()]
}

export async function presenceDetail(siteId: string, presenceId: string) {
  const row = await getRow(siteId, presenceId)
  const { rows: obs } = await seoDb().query(`SELECT * FROM geo.presence_observations WHERE presence_id = $1 AND site_id = $2 ORDER BY at DESC`, [presenceId, siteId])
  /* Where AI engines cited this exact page (or, for a website, its host) — observed citations only. */
  const { rows: cites } = row.url
    ? await seoDb().query(
        `SELECT c.request_id::text AS request_id, c.kind, p.key, u.config->>'provider' AS provider, u.trigger, COALESCE(u.observation_window, to_char(u.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')) AS w
           FROM geo.citations c JOIN geo.requests r ON r.id = c.request_id AND r.site_id = c.site_id JOIN geo.runs u ON u.id = r.run_id AND u.site_id = r.site_id
           JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
          WHERE c.site_id = $1 AND c.kind <> 'text_link' AND (c.url = $2 OR ($3 AND c.host = $4)) AND u.purpose IN ('baseline', 'weekly', 'capture')
          ORDER BY w DESC LIMIT 50`,
        [siteId, row.url, row.channel === "website", row.host]
      )
    : { rows: [] as any[] }
  return {
    presence: rowOut(row),
    comparison: currentComparison(obs),
    observations: obs.map((o) => ({
      id: o.id,
      kind: o.kind,
      checkedAt: new Date(o.checked_at).toISOString(),
      access: o.access,
      evidenceUrl: o.evidence_url,
      excerpt: o.excerpt,
      identity: o.identity,
      comparison: o.comparison,
      factSnapshotVersion: o.fact_snapshot_version,
      statusBefore: o.status_before,
      statusAfter: o.status_after,
      changes: o.changes,
      note: o.note,
      by: o.actor,
      at: new Date(o.at).toISOString(),
    })),
    aiCitations: cites.map((c) => ({ requestId: c.request_id, kind: c.kind, promptKey: c.key, engine: `${c.provider} ${c.trigger === "capture" ? "app" : "API"}`, window: c.w })),
  }
}

/* ── The register and its channel checklist ───────────────────────────────────────────────────── */

/** Where each entry is counted. Never mixed: owned, commercial, partner, independent, unrelated, not yet known. */
export function bucketOf(p: { affiliation: string; disclosure: string; sourceType: string }): "official" | "commercial" | "partner" | "independent" | "paid" | "unrelated" | "unknown" {
  if (p.affiliation === "owned") return "official"
  if (p.affiliation === "unrelated" || p.sourceType === "name_clash") return "unrelated"
  if (p.affiliation === "commercial") return "commercial"
  if (p.affiliation === "partner") return "partner"
  if (p.affiliation === "independent") return p.disclosure === "sponsored" || p.disclosure === "affiliate" || p.disclosure === "gifted" ? "paid" : "independent"
  return "unknown"
}

const CHECKLIST: Array<{ key: string; label: string; channels: Channel[]; topic?: string; hint: string }> = [
  { key: "website", label: "Official website", channels: ["website"], hint: "pranajiva.in (approved domain)" },
  { key: "instagram", label: "Instagram", channels: ["instagram"], hint: "The connected account counts as official" },
  { key: "facebook", label: "Facebook Page", channels: ["facebook"], hint: "The connected Page counts as official" },
  { key: "founder", label: "Founder's public professional profile", channels: [], topic: "founder", hint: "Tag the entry with the topic 'founder'; approved names and qualifications only" },
  { key: "youtube", label: "YouTube", channels: ["youtube"], hint: "Only if a channel is confirmed" },
  { key: "linkedin", label: "LinkedIn", channels: ["linkedin"], hint: "Only if a page is confirmed" },
  { key: "google_business", label: "Google Business Profile", channels: ["google_business"], hint: "Its actual listing and verification status — no invented addresses or reviews" },
  { key: "amazon", label: "Amazon", channels: ["amazon"], hint: "Actual listing ids only" },
  { key: "flipkart", label: "Flipkart", channels: ["flipkart"], hint: "Actual listing ids only" },
  { key: "meesho", label: "Meesho", channels: ["meesho"], hint: "Actual listing ids only" },
  { key: "corporate", label: "Corporate workshops and events", channels: ["event"], hint: "Confirmed pages, with permission where needed" },
  { key: "editorial", label: "Independent editorial and educational mentions", channels: ["publication", "podcast"], hint: "Genuine mentions only; note whether it links to pranajiva.in" },
]

export async function presenceView(siteId: string) {
  const ctx = await context(siteId)
  const { rows } = await seoDb().query(`${SELECT} WHERE site_id = $1 ORDER BY channel, display_name`, [siteId])
  const list = rows.map(rowOut)
  const { rows: lastChecks } = await seoDb().query(
    `SELECT DISTINCT ON (presence_id) presence_id::text, access, checked_at FROM geo.presence_observations WHERE site_id = $1 AND kind = 'check' ORDER BY presence_id, at DESC`,
    [siteId]
  )
  const checkOf = new Map(lastChecks.map((c) => [c.presence_id, { access: c.access as string, checkedAt: new Date(c.checked_at).toISOString() }]))
  const entries = list.map((p) => ({ ...p, bucket: bucketOf(p), lastCheck: checkOf.get(p.id) ?? null }))
  const recorded = new Set(entries.map((e) => e.identityKey))
  /* The connected accounts that are not in the register yet: offered, never added by themselves. */
  const connectable = ctx.connected
    .map((a) => ({ accountId: a.id, platform: a.platform, name: a.displayName ?? a.username ?? a.externalId, identityKey: a.platform === "instagram" ? `instagram:${(a.username ?? "").toLowerCase()}` : `facebook:id:${a.externalId}`, url: a.platform === "instagram" && a.username ? `https://www.instagram.com/${a.username}/` : null }))
    .filter((a) => (a.platform === "instagram" || a.platform === "facebook") && !recorded.has(a.identityKey))
  const count = (f: (e: (typeof entries)[number]) => boolean) => entries.filter(f).length
  return {
    entries,
    connectable,
    checklist: CHECKLIST.map((c) => {
      const mine = entries.filter((e) => (c.topic ? e.topics.includes(c.topic) : c.channels.includes(e.channel)) && e.bucket !== "unrelated")
      return { key: c.key, label: c.label, hint: c.hint, recorded: mine.length, verified: mine.filter((e) => e.status === "verified").length, needsReview: mine.filter((e) => e.status === "needs_review").length }
    }),
    totals: {
      byBucket: Object.fromEntries(["official", "commercial", "partner", "independent", "paid", "unrelated", "unknown"].map((b) => [b, count((e) => e.bucket === b)])),
      byStatus: Object.fromEntries(STATUSES.map((s) => [s, count((e) => e.status === s)])),
      lookalikes: count((e) => e.lookalike),
    },
    snapshot: ctx.snapshot ? { version: ctx.snapshot.version, products: ctx.snapshot.facts.filter((f) => f.type === "product" && f.status !== "retired").map((f) => ({ key: f.key, label: f.label })) } : null,
  }
}

/** Add a connected Instagram account or Facebook Page as official — a person clicks; nothing is added on its own. */
export async function addConnected(siteId: string, accountId: string, by: string) {
  const ctx = await context(siteId)
  const a = ctx.connected.find((x) => x.id === accountId)
  if (!a) throw new GeoError("That account is not connected for this site.")
  if (a.platform === "instagram") return createPresence(siteId, { channel: "instagram", url: `https://www.instagram.com/${a.username}/`, displayName: a.displayName ?? a.username, kind: "profile", affiliation: "owned", sourceType: "community", disclosure: "none" }, by)
  if (a.platform === "facebook") return createPresence(siteId, { channel: "facebook", entityId: `id:${a.externalId}`, displayName: a.displayName ?? a.externalId, kind: "profile", affiliation: "owned", sourceType: "community", disclosure: "none" }, by)
  throw new GeoError("Only Instagram accounts and Facebook Pages can be added from a connection.")
}

/* ── CSV import (preview first; a person confirms; entries start as proposed) ──────────────────── */

const CSV_COLUMNS = ["channel", "url", "entity_id", "display_name", "kind", "source_type", "affiliation", "disclosure", "links_to_site", "topics", "published_on", "note"]

export function parseCsv(body: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ""
  let q = false
  const s = body.replace(/^﻿/, "")
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (q) {
      if (ch === '"' && s[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') q = false
      else cell += ch
    } else if (ch === '"') q = true
    else if (ch === ",") {
      row.push(cell)
      cell = ""
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++
      row.push(cell)
      if (row.some((c) => c.trim())) rows.push(row)
      row = []
      cell = ""
    } else cell += ch
  }
  row.push(cell)
  if (row.some((c) => c.trim())) rows.push(row)
  return rows
}

export async function previewCsv(siteId: string, body: unknown) {
  const raw = String(body ?? "")
  if (raw.length > 500_000) throw new GeoError("The file is too large (500 KB at most).")
  const rows = parseCsv(raw)
  if (!rows.length) throw new GeoError("The file is empty.")
  const head = rows[0].map((h) => h.trim().toLowerCase())
  const unknownCols = head.filter((h) => !CSV_COLUMNS.includes(h))
  if (unknownCols.length) throw new GeoError(`Unknown column(s): ${unknownCols.join(", ")}. Columns: ${CSV_COLUMNS.join(", ")}.`)
  if (!head.includes("display_name") || (!head.includes("url") && !head.includes("entity_id"))) throw new GeoError("The file needs display_name and url (or channel + entity_id).")
  if (rows.length > 501) throw new GeoError("At most 500 rows at a time.")
  const ctx = await context(siteId)
  const { rows: existing } = await seoDb().query(`SELECT identity_key, display_name FROM geo.presences WHERE site_id = $1`, [siteId])
  const known = new Map(existing.map((e) => [e.identity_key, e.display_name]))
  const seen = new Set<string>()
  const out: Array<{ line: number; action: "add" | "duplicate" | "error"; identityKey: string | null; displayName: string; channel: string | null; affiliation: string | null; status: string | null; message: string | null; input: Record<string, unknown> }> = []
  for (let i = 1; i < rows.length; i++) {
    const r = Object.fromEntries(head.map((h, j) => [h, (rows[i][j] ?? "").trim()]))
    const input = { channel: r.channel || undefined, url: r.url || undefined, entityId: r.entity_id || undefined, displayName: r.display_name, kind: r.kind || undefined, sourceType: r.source_type || undefined, affiliation: r.affiliation || undefined, disclosure: r.disclosure || undefined, linksToSite: r.links_to_site || undefined, topics: r.topics, publishedOn: r.published_on || undefined, note: r.note || undefined }
    try {
      if (input.affiliation === "owned") throw new GeoError("Official accounts are added one at a time (they need a person's confirmation), not by import.")
      const p = await prepare(siteId, input, ctx)
      if (known.has(p.id.key)) out.push({ line: i + 1, action: "duplicate", identityKey: p.id.key, displayName: p.displayName, channel: p.id.channel, affiliation: p.affiliation, status: null, message: `Already in the register as "${known.get(p.id.key)}".`, input })
      else if (seen.has(p.id.key)) out.push({ line: i + 1, action: "duplicate", identityKey: p.id.key, displayName: p.displayName, channel: p.id.channel, affiliation: p.affiliation, status: null, message: "Repeated earlier in this file.", input })
      else {
        seen.add(p.id.key)
        out.push({ line: i + 1, action: "add", identityKey: p.id.key, displayName: p.displayName, channel: p.id.channel, affiliation: p.affiliation, status: p.status, message: p.lookalike ? "Possible look-alike — will be held for review." : null, input })
      }
    } catch (e) {
      out.push({ line: i + 1, action: "error", identityKey: null, displayName: String(r.display_name ?? ""), channel: r.channel || null, affiliation: null, status: null, message: e instanceof Error ? e.message : String(e), input })
    }
  }
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16)
  return { digest, rows: out, counts: { add: out.filter((r) => r.action === "add").length, duplicate: out.filter((r) => r.action === "duplicate").length, error: out.filter((r) => r.action === "error").length } }
}

/** Import exactly the previewed file (same digest): only its "add" rows, each as proposed (or held for review). */
export async function importCsv(siteId: string, body: unknown, digest: unknown, by: string) {
  const preview = await previewCsv(siteId, body)
  if (preview.digest !== String(digest ?? "")) throw new GeoError("The file changed since the preview. Preview it again.")
  let added = 0
  for (const r of preview.rows.filter((x) => x.action === "add")) {
    await createPresence(siteId, { ...r.input, affiliation: r.input.affiliation === "owned" ? undefined : r.input.affiliation }, by)
    added++
  }
  return { added, skipped: preview.counts.duplicate + preview.counts.error }
}

export function exportCsv(entries: Array<ReturnType<typeof rowOut>>): string {
  const esc = (v: unknown) => {
    const s = Array.isArray(v) ? v.join(" ") : String(v ?? "")
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = [[...CSV_COLUMNS, "status", "identity_key"].join(",")]
  for (const e of entries)
    lines.push(
      [e.channel, e.url ?? "", e.url ? "" : e.identityKey.split(":").slice(1).join(":"), e.displayName, e.kind, e.sourceType, e.affiliation, e.disclosure, e.linksToSite, e.topics, e.publishedOn ?? "", e.note ?? "", e.status, e.identityKey].map(esc).join(",")
    )
  return lines.join("\n")
}
