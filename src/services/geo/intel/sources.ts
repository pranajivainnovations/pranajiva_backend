import { normalizeDomain } from "../settings"
import { MARKETPLACES } from "./entities"

/**
 * What kind of website a cited host is. A person's label (geo.source_labels) always wins; these
 * rules only suggest one, and the screen says which it is. Owned means an exact approved host —
 * never a look-alike (pranajiva.com is someone else).
 */

export type SourceLabel = "owned" | "editorial" | "marketplace" | "competitor" | "institution" | "community" | "unknown"

const COMMUNITY = ["youtube.com", "youtu.be", "instagram.com", "facebook.com", "reddit.com", "quora.com", "pinterest.com", "linkedin.com", "x.com", "twitter.com", "medium.com", "tiktok.com"]
const MARKET_HOSTS = [...new Set([...MARKETPLACES.values(), "amazon.com", "flipkart.com", "snapdeal.com", "etsy.com", "ajio.com", "tatacliq.com"])]
const INSTITUTION = [/\.gov(\.[a-z]{2})?$/, /\.nic\.in$/, /\.ac\.in$/, /\.edu(\.[a-z]{2})?$/, /(^|\.)who\.int$/, /(^|\.)nih\.gov$/, /(^|\.)ayush\.gov\.in$/, /(^|\.)ccras\.nic\.in$/]

const endsWith = (host: string, d: string) => host === d || host.endsWith(`.${d}`)

export function suggestLabel(host: string, ownDomains: string[], competitorDomains: string[]): SourceLabel {
  const h = normalizeDomain(host)
  if (ownDomains.map(normalizeDomain).includes(h)) return "owned"
  if (competitorDomains.map(normalizeDomain).includes(h)) return "competitor"
  if (MARKET_HOSTS.some((d) => endsWith(h, d))) return "marketplace"
  if (COMMUNITY.some((d) => endsWith(h, d))) return "community"
  if (INSTITUTION.some((r) => r.test(h))) return "institution"
  return "unknown"
}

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
