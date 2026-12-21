import { createHash } from "crypto"

import { getBakerNetworkDbPool } from "../baker-network/db"

/**
 * Printed QR codes: pranajiva.in/k/<token>/<product> counts the scan, then sends the visitor on to the
 * product page with the Print Kit's own UTM tags plus utm_content=<token>.
 *
 * Counting here is operational and needs no cookie consent: no IP or user agent is stored, only a key
 * hashed with a secret and the date (so it cannot be followed from one day to the next), used for an
 * estimate of unique scans and cleared after 35 days. Whether a scan led to a purchase comes only from
 * consented visits (utm_content on the order), never from joining a scan to a person.
 */

const TOKEN = /^[0-9a-f]{16}$/
const HANDLE = /^[a-z0-9][a-z0-9-]{0,199}$/
const CAMPAIGN = /^[a-z0-9._-]{1,100}$/
/* Link previews, crawlers, monitors and scripts: counted, but reported apart from people. */
const AUTOMATED = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegrambot|twitterbot|linkedinbot|skypeuripreview|discordbot|headless|curl|wget|python|httpclient|okhttp|go-http|java\/|monitor|uptime|lighthouse|pingdom/i

export const isAutomated = (ua: string | null | undefined, method?: string) => !ua || method === "HEAD" || AUTOMATED.test(ua)

export function dayHash(ip: string, ua: string, secret: string, now = new Date()): string {
  return createHash("sha256").update(`${secret}|${now.toISOString().slice(0, 10)}|${ip}|${ua}`).digest("hex").slice(0, 16)
}

const SHOP = "https://pranajiva.in"
const fallback = `${SHOP}/shop`

/** Where the QR should go, built only from the parcel's own campaign and a validated product handle. */
export function destination(kind: "sample" | "order", link: "guide" | "full_size", handle: string, token: string, campaign: string | null): string {
  const q =
    link === "full_size"
      ? new URLSearchParams({ utm_source: "sample", utm_medium: "print_kit", utm_campaign: campaign || "sample", utm_content: token })
      : new URLSearchParams({ utm_source: "print_kit", utm_medium: "product_guide", utm_campaign: campaign || kind, utm_content: token })
  return `${SHOP}/shop/${encodeURIComponent(handle)}?${q.toString()}`
}

/**
 * Looks up the parcel, records the scan (fail-soft) and returns where to send the visitor. An unknown
 * token or handle still gets a working page (the shop), never an error.
 */
export async function scan(p: { token: string; handle: string; link: string; ip: string; ua: string; method?: string }): Promise<string> {
  const token = String(p.token ?? "").toLowerCase()
  const handle = String(p.handle ?? "").toLowerCase()
  const link = p.link === "full_size" ? "full_size" : "guide"
  if (!TOKEN.test(token) || !HANDLE.test(handle)) return fallback
  try {
    const db = getBakerNetworkDbPool()
    const { rows } = await db.query(
      `SELECT 'sample' AS kind, c.ref AS campaign FROM support.sample_requests s LEFT JOIN support.sample_campaigns c ON c.id = s.campaign_id WHERE s.qr_token = $1
       UNION ALL SELECT 'order', NULL FROM orders.orders WHERE qr_token = $1 LIMIT 1`,
      [token]
    )
    if (!rows.length) return `${SHOP}/shop/${encodeURIComponent(handle)}`
    const kind = rows[0].kind as "sample" | "order"
    const campaign = CAMPAIGN.test(String(rows[0].campaign ?? "")) ? String(rows[0].campaign) : null
    const secret = process.env.QR_SCAN_SECRET || process.env.COOKIE_SECRET || process.env.JWT_SECRET || ""
    await db
      .query(`INSERT INTO crm.qr_scans (token, parcel_kind, product_handle, link, visitor_day_hash, automated) VALUES ($1, $2, $3, $4, $5, $6)`, [
        token,
        kind,
        handle,
        link,
        secret ? dayHash(p.ip, p.ua, secret) : null,
        isAutomated(p.ua, p.method),
      ])
      .catch((error) => console.error(`[qr] scan not recorded: ${error instanceof Error ? error.message : error}`))
    /* Retention without a scheduled job: each scan clears visitor keys older than 35 days (index-free, tiny table). */
    await db.query(CLEAR_SCAN_KEYS_SQL).catch(() => {})
    return destination(kind, link, handle, token, campaign)
  } catch (error) {
    console.error(`[qr] lookup failed: ${error instanceof Error ? error.message : error}`)
    return `${SHOP}/shop/${encodeURIComponent(handle)}`
  }
}

/** Retention: the per-day visitor key is not needed once the day's estimate is made; cleared after 35 days, on the next scan. */
export const CLEAR_SCAN_KEYS_SQL = `UPDATE crm.qr_scans SET visitor_day_hash = NULL WHERE visitor_day_hash IS NOT NULL AND scanned_at < NOW() - INTERVAL '35 days'`
