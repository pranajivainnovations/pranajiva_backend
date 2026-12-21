import { getBakerNetworkDbPool } from "../baker-network/db"

/**
 * Marketing permission: one ledger for both brands (crm.consent_events). Owner rules, 22 Dec 2026:
 *   - per brand, per channel (WhatsApp, SMS, email, notifications), and a separate cross-brand scope;
 *   - every yes and every withdrawal kept with time, where it was given and the wording version;
 *   - only words the owner has approved can be recorded against; boxes are never pre-ticked;
 *   - nothing here sends a message. Using a permission is a separate, later decision.
 */

export const CHANNELS = ["whatsapp", "sms", "email", "push"] as const
export type Channel = (typeof CHANNELS)[number]
export type Scope = "brand" | "cross_brand"
const BRANDS = ["crossfriend", "pranajiva"]
const SOURCES = ["sample_form", "checkout", "account", "sign_in"]

export class ConsentError extends Error {
  constructor(message: string, public status = 400) {
    super(message)
  }
}

export interface ConsentChoice {
  brand: string
  scope: Scope
  channel: Channel
  allowed: boolean
}

/** The approved words for a brand, both scopes, or nothing (then no box is shown anywhere). */
export async function liveWording(brand: string) {
  if (!BRANDS.includes(brand)) return []
  const { rows } = await getBakerNetworkDbPool().query(
    `SELECT version, scope, text_en, text_hi FROM crm.consent_wording WHERE brand = $1 AND status = 'approved' ORDER BY scope`,
    [brand]
  )
  return rows.map((r) => ({ version: r.version as string, scope: r.scope as Scope, en: r.text_en as string, hi: r.text_hi as string }))
}

/** Validates what the browser sent. Throws ConsentError on anything out of shape. */
export function parseChoices(raw: unknown): ConsentChoice[] {
  if (!Array.isArray(raw) || raw.length > 20) throw new ConsentError("Choices are a short list.")
  return raw.map((c) => {
    const r = (c ?? {}) as Record<string, unknown>
    if (!BRANDS.includes(String(r.brand))) throw new ConsentError("Unknown brand.")
    if (r.scope !== "brand" && r.scope !== "cross_brand") throw new ConsentError("Unknown scope.")
    if (!CHANNELS.includes(r.channel as Channel)) throw new ConsentError("Unknown channel.")
    if (typeof r.allowed !== "boolean") throw new ConsentError("Say yes or no.")
    return { brand: String(r.brand), scope: r.scope, channel: r.channel as Channel, allowed: r.allowed }
  })
}

/**
 * Records changes only: a "yes" when not already yes, a withdrawal when currently yes. An unticked box
 * for someone who never said yes records nothing (silence is not a "no" event and not a "yes").
 * A yes needs the approved wording for that brand and scope; a withdrawal never does.
 */
export async function recordChoices(customerId: string, source: string, choices: ConsentChoice[]): Promise<number> {
  if (!SOURCES.includes(source)) throw new ConsentError("Unknown source.")
  if (!choices.length) return 0
  const client = await getBakerNetworkDbPool().connect()
  try {
    await client.query("BEGIN")
    const { rows: words } = await client.query(`SELECT brand, scope, version FROM crm.consent_wording WHERE status = 'approved'`)
    const { rows: now } = await client.query(`SELECT brand, channel, scope, allowed FROM crm.consent_current WHERE customer_id = $1`, [customerId])
    let written = 0
    for (const c of choices) {
      const current = now.find((n) => n.brand === c.brand && n.channel === c.channel && n.scope === c.scope)?.allowed === true
      if (c.allowed === current) continue
      if (!c.allowed && !current) continue
      const version = words.find((w) => w.brand === c.brand && w.scope === c.scope)?.version ?? null
      if (c.allowed && !version) throw new ConsentError("These words are not approved yet.", 409)
      await client.query(
        `INSERT INTO crm.consent_events (customer_id, brand, channel, scope, action, source, wording_version, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
        [customerId, c.brand, c.channel, c.scope, c.allowed ? "granted" : "withdrawn", source, c.allowed ? version : null]
      )
      written++
    }
    await client.query("COMMIT")
    return written
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export async function currentChoices(customerId: string) {
  const { rows } = await getBakerNetworkDbPool().query(
    `SELECT brand, channel, scope, allowed, occurred_at FROM crm.consent_current WHERE customer_id = $1 AND channel <> 'unspecified' ORDER BY brand, scope, channel`,
    [customerId]
  )
  return rows.map((r) => ({ brand: r.brand, channel: r.channel, scope: r.scope, allowed: r.allowed === true, since: new Date(r.occurred_at).toISOString() }))
}

/** Fail-soft wrapper for forms where permission rides along (sample request, checkout). */
export async function recordChoicesQuietly(customerId: string | null | undefined, source: string, raw: unknown): Promise<void> {
  if (!customerId || raw === undefined || raw === null) return
  try {
    await recordChoices(customerId, source, parseChoices(raw))
  } catch (error) {
    console.error(`[consent] not recorded from ${source}: ${error instanceof Error ? error.message : error}`)
  }
}
