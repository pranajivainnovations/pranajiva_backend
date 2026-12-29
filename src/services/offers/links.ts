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

/*
 * Wording that promises an offer, in English, Hinglish and Hindi. Hindi is matched as plain text
 * (Devanagari has no \b) after the nukta is stripped, so फ़्री and फ्री read the same.
 */
const OFFER_WORDING: RegExp[] = [
  /\d+\s*%/,
  /\b(discount|coupon|promo(tion)?|voucher|cashback|offer|deal|sale)s?\b/i,
  /(₹|\brs\.?|\binr)\s*\d[\d,]*\s*off\b/i,
  /\b\d[\d,]*\s*off\b/i,
  /\bsave\s*(₹|rs\.?|inr)?\s*\d/i,
  /\bfree\s+(gift|refill|sample|delivery|shipping|jar|pouch|pack|product|item)s?\b/i,
  /\bbuy\s+\d+\s+get\b/i,
  /\bcode\b/i,
  /ऑफर|मुफ्त|फ्री|छूट|डिस्काउंट|कूपन|कोड|सेल/,
]

function promisesOffer(line: string): boolean {
  const s = line.normalize("NFD").replace(/\u093C/g, "")
  return OFFER_WORDING.some((re) => re.test(s))
}

/**
 * For a message tied to an offer: the first line that talks about the offer but is not the {offer}
 * line, or null. Such a line would stay in the message after the offer stops, so saving refuses it.
 */
export function offerWordingOutsideLink(texts: string[]): string | null {
  for (const text of texts) {
    for (const line of String(text ?? "").split("\n")) {
      if (line.includes("{offer}")) continue
      if (promisesOffer(line)) return line.trim()
    }
  }
  return null
}

/**
 * Puts the offer link into a message at send time. With no link (the offer is not running), every
 * line that mentions {offer} is left out, so a message never points at an expired, paused or
 * exhausted offer and never carries a dangling "Shop the offer:". Any other line that still talks
 * about the offer goes too (saving already refuses these; this covers messages saved before that).
 */
export function withOfferLink(text: string, link: string | null): string {
  if (!text.includes("{offer}")) return text
  if (link) return text.replace(/\{offer\}/g, link)
  return text
    .split("\n")
    .filter((line) => !line.includes("{offer}") && !promisesOffer(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}
