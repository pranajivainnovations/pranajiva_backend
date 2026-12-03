import { normalizeDomain } from "../settings"
import { MARKETPLACES } from "./entities"

/**
 * What kind of website a cited host is. A person's label (geo.source_labels) always wins; these
 * rules only suggest one, and the screen says which it is. Owned means an exact approved host —
 * never a look-alike (pranajiva.com is someone else).
 */

export type SourceLabel = "owned" | "editorial" | "marketplace" | "competitor" | "institution" | "community" | "directory" | "partner" | "navigation" | "name_clash" | "unknown"
export const SOURCE_LABELS: SourceLabel[] = ["owned", "editorial", "institution", "directory", "partner", "marketplace", "community", "competitor", "name_clash", "navigation", "unknown"]

/**
 * Sprint 5 — who a website belongs to, kept apart from what kind of website it is: a marketplace
 * listing or a brand's own social post is never an independent endorsement.
 *   owned        PranaJiva's own (approved domains / connected accounts only)
 *   partner      a corporate partner or event PranaJiva worked with
 *   commercial   a seller, marketplace or brand with a commercial interest
 *   independent  an independent publisher, educator or institution (only ever set by a person)
 *   unrelated    another organisation that happens to share the name
 *   unknown      not decided — never counted as independent
 */
export type Affiliation = "owned" | "partner" | "commercial" | "independent" | "unrelated" | "unknown"
export const AFFILIATIONS: Affiliation[] = ["owned", "partner", "commercial", "independent", "unrelated", "unknown"]

/** The affiliation a kind of website implies when nobody has set one. Never "independent": that needs a person. */
export function impliedAffiliation(label: SourceLabel): Affiliation {
  if (label === "owned") return "owned"
  if (label === "partner") return "partner"
  if (label === "marketplace" || label === "competitor") return "commercial"
  if (label === "name_clash") return "unrelated"
  return "unknown"
}

const COMMUNITY = ["youtube.com", "youtu.be", "instagram.com", "facebook.com", "reddit.com", "quora.com", "pinterest.com", "linkedin.com", "x.com", "twitter.com", "medium.com", "tiktok.com"]
const MARKET_HOSTS = [...new Set([...MARKETPLACES.values(), "amazon.com", "flipkart.com", "snapdeal.com", "etsy.com", "ajio.com", "tatacliq.com"])]
const INSTITUTION = [/\.gov(\.[a-z]{2})?$/, /\.nic\.in$/, /\.ac\.in$/, /\.edu(\.[a-z]{2})?$/, /(^|\.)who\.int$/, /(^|\.)nih\.gov$/, /(^|\.)ayush\.gov\.in$/, /(^|\.)ccras\.nic\.in$/]

/** Publishers: health, beauty and news media whose articles engines cite. */
const PUBLISHERS = [
  "healthline.com", "webmd.com", "medicalnewstoday.com", "verywellhealth.com", "clevelandclinic.org", "mayoclinic.org", "wikipedia.org", "vogue.in", "vogue.com",
  "elle.in", "femina.in", "grazia.co.in", "cosmopolitan.in", "healthshots.com", "ndtv.com", "indiatoday.in", "hindustantimes.com", "timesofindia.indiatimes.com",
  "indiatimes.com", "thehindu.com", "livemint.com", "economictimes.com", "yourstory.com", "news18.com", "thebetterindia.com", "byrdie.com", "allure.com",
  "harpersbazaar.com", "scroll.in", "theprint.in", "outlookindia.com", "financialexpress.com", "business-standard.com", "forbes.com", "forbesindia.com",
  "indianretailer.com", "passionateinmarketing.com", "afaqs.com", "exchange4media.com",
]

const endsWith = (host: string, d: string) => host === d || host.endsWith(`.${d}`)
const compact = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "")

/** The brand whose own website this host appears to be ("khadinatural.com" → Khadi Natural). A hint, never a verification. */
export function brandForHost(host: string, brandNames: string[]): string | null {
  const h = normalizeDomain(host)
  const stem = compact(h.split(".").slice(0, -1).join("") || h)
  let best: string | null = null
  for (const n of brandNames) {
    const c = compact(n)
    if (c.length >= 5 && stem.includes(c) && (!best || c.length > compact(best).length)) best = n
  }
  return best
}

/**
 * The suggested kind of website. Order matters: our own; a competitor's verified domain; a
 * marketplace; a community; a brand's own website by its name (rules-v2: brand sites are commercial
 * competitors, not "sources engines trust"); an institution; a publisher; otherwise unknown.
 */
export function suggestLabel(
  host: string,
  ownDomains: string[],
  competitorDomains: string[],
  brandNames: string[] = [],
  identity: { unrelatedHosts?: string[]; brandStems?: string[] } = {}
): SourceLabel {
  const h = normalizeDomain(host)
  if (ownDomains.map(normalizeDomain).includes(h)) return "owned"
  /* Another organisation with the same name (approved list in GEO settings), or a look-alike of our own name: identity confusion, never a competitor. */
  if ((identity.unrelatedHosts ?? []).map(normalizeDomain).some((d) => endsWith(h, d))) return "name_clash"
  if (isLookalike(h, ownDomains, identity.brandStems ?? [])) return "name_clash"
  if (competitorDomains.map(normalizeDomain).includes(h)) return "competitor"
  if (MARKET_HOSTS.some((d) => endsWith(h, d))) return "marketplace"
  if (COMMUNITY.some((d) => endsWith(h, d))) return "community"
  if (brandForHost(h, brandNames)) return "competitor"
  if (INSTITUTION.some((r) => r.test(h))) return "institution"
  if (PUBLISHERS.some((d) => endsWith(h, d))) return "editorial"
  return "unknown"
}

/**
 * A website whose name contains PranaJiva's name but is not one of its approved domains (pranajiva.com,
 * pranajiva-shop.in…). A flag for a person to review, never proof of anything.
 */
export function isLookalike(host: string, ownDomains: string[], brandStems: string[]): boolean {
  const h = normalizeDomain(host)
  if (ownDomains.map(normalizeDomain).some((d) => endsWith(h, d))) return false
  if (MARKET_HOSTS.some((d) => endsWith(h, d)) || COMMUNITY.some((d) => endsWith(h, d))) return false
  const stem = compact(h.split(".").slice(0, -1).join(""))
  return brandStems.map(compact).some((b) => b.length >= 5 && stem.includes(b))
}

/** Map, search and directions links are navigation, not sources: they are never counted as citations of authority. */
export const isNavigation = (url: string) =>
  /^(?:https?:\/\/)?(?:www\.)?(?:google\.[a-z.]+\/(?:maps|search)|maps\.google\.[a-z.]+|maps\.app\.goo\.gl|goo\.gl\/maps|bing\.com\/(?:search|maps))/i.test(url)

/** Only http(s) links are ever shown as links; anything else is shown as text. */
export const safeHref = (url: string | null | undefined): string | null => {
  if (!url) return null
  try {
    const u = new URL(url)
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null
  } catch {
    return null
  }
}
