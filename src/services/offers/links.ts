/**
 * Customer-facing links to an offer (Phase 3). Pure: no database. A code link (/o/CODE) puts the code
 * in the visitor's bag and lands on the product; an offer page link (/offers/<ref>) is for offers that
 * need no code. ch= is the channel uses are counted under; utm_* go to analytics like any campaign link.
 */
export const SITE = "https://pranajiva.in"

const CHANNEL = /^[a-z0-9_-]{1,32}$/

function medium(ch: string): string {
  if (["instagram", "facebook", "youtube"].includes(ch)) return "social"
  if (["whatsapp", "sms", "email"].includes(ch)) return "message"
  return "referral"
}

function query(opts: { channel?: string | null; utmCampaign?: string | null }, withCh: boolean): string {
  const q = new URLSearchParams()
  const ch = (opts.channel ?? "").toLowerCase()
  if (CHANNEL.test(ch)) {
    if (withCh) q.set("ch", ch)
    q.set("utm_source", ch)
    q.set("utm_medium", medium(ch))
  }
  if (opts.utmCampaign) q.set("utm_campaign", opts.utmCampaign)
  const s = q.toString()
  return s ? `?${s}` : ""
}

export function shareLink(code: string, opts: { channel?: string | null; utmCampaign?: string | null } = {}): string {
  const clean = String(code ?? "").toUpperCase().replace(/[\s-]+/g, "")
  return `${SITE}/o/${clean}${query(opts, true)}`
}

export function offerPageLink(ref: string, opts: { channel?: string | null; utmCampaign?: string | null } = {}): string {
  return `${SITE}/offers/${encodeURIComponent(ref)}${query(opts, false)}`
}

/**
 * Puts the offer link into a message at send time. With no link (the offer is not running), every
 * line that mentions {offer} is left out, so a message never points at an expired, paused or
 * exhausted offer and never carries a dangling "Shop the offer:".
 */
export function withOfferLink(text: string, link: string | null): string {
  if (!text.includes("{offer}")) return text
  if (link) return text.replace(/\{offer\}/g, link)
  return text
    .split("\n")
    .filter((line) => !line.includes("{offer}"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}
