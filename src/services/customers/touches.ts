import { getBakerNetworkDbPool } from "../baker-network/db"
import { ATTRIBUTION_RULES_VERSION, buildAttribution, type Classified } from "../orders/attribution"

/**
 * Where a visit came from, recorded at registration and at a sample request. The same browser payload,
 * validation, classes and consent rule as an order (services/orders/attribution.ts):
 *   first    the first visit this browser noted with consent, up to 90 days back (first-touch)
 *   latest   the visit that did it (Direct stays Direct; consent but no knowable source = Unknown)
 *   assist   one earlier qualifying visit within 30 days, from a different source
 * Without consent only the consent state is kept ("Not captured").
 *
 * Insert-only: a registration is recorded once per customer and brand, and never overwritten. Every
 * function here is fail-soft: a sign-in or a sample request never fails because of this.
 */

export type TouchEvent = "registration" | "sample_request"

const part = (c: Classified | null | undefined) =>
  c ? [c.cls, c.provider, c.host, c.utmSource, c.utmMedium, c.utmCampaign, c.utmContent ?? null, c.landingPath, c.landedAt] : [null, null, null, null, null, null, null, null, null]
const cols = (p: string) => ["class", "provider", "host", "utm_source", "utm_medium", "utm_campaign", "utm_content", "landing_path", "landed_at"].map((c) => `${p}_${c}`)

export function touchRow(input: unknown, at: Date) {
  const a = buildAttribution(input, at)
  const latest = part(a.primary)
  latest[0] = a.primaryClass
  return { consent: a.consent, latest, first: part(a.first), assist: part(a.assist) }
}

/**
 * `registration` is written only when this is the customer's first verified sign-in on this brand:
 * a returning customer signing in again is not a registration, and someone who joined before capture
 * began is left as "not captured" rather than credited to today's visit.
 */
export async function recordTouch(p: { customerId: string; brand: string; event: TouchEvent; ref?: string; input: unknown; mobile?: string }): Promise<boolean> {
  try {
    if (p.brand !== "crossfriend" && p.brand !== "pranajiva") return false
    const db = getBakerNetworkDbPool()
    if (p.event === "registration") {
      const flow = p.brand === "pranajiva" ? "pranajiva_login" : "ai_studio_login"
      const { rows } = await db.query(
        `SELECT EXISTS (SELECT 1 FROM crm.customer_brand_first_seen WHERE customer_id = $1 AND brand = $2 AND first_seen_at < NOW() - INTERVAL '2 minutes')
             OR EXISTS (SELECT 1 FROM crossfriend.otp_attempts WHERE mobile = $3 AND flow_key = $4 AND verified_at < NOW() - INTERVAL '2 minutes') AS before`,
        [p.customerId, p.brand, p.mobile ?? "", flow]
      )
      if (rows[0]?.before) return false
    }
    const r = touchRow(p.input, new Date())
    const names = ["customer_id", "brand", "event", "event_ref", "consent", ...cols("latest"), ...cols("first"), ...cols("assist"), "rules_version"]
    const vals = [p.customerId, p.brand, p.event, p.ref ?? "", r.consent, ...r.latest, ...r.first, ...r.assist, ATTRIBUTION_RULES_VERSION]
    const res = await db.query(
      `INSERT INTO crm.customer_touches (${names.join(", ")}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(", ")})
       ON CONFLICT (customer_id, brand, event, event_ref) DO NOTHING`,
      vals
    )
    return Boolean(res.rowCount)
  } catch (error) {
    console.error(`[customers] ${p.event} source not recorded: ${error instanceof Error ? error.message : error}`)
    return false
  }
}
