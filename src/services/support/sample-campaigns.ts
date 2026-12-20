/**
 * Controlled Free Samples — the storefront side.
 *
 * Every rule that limits what a free sample costs is enforced here, on the server: the campaign must
 * be active, today (IST) must fall within its dates, the product must be one it offers, the total
 * and daily caps must have room, and the requester must have verified their mobile number. The
 * storefront only decides what to show.
 *
 * ── Why the campaign row is locked ─────────────────────────────────────────────────────────────
 * Used capacity is a count of the campaign's unreleased requests. Counting and inserting are two
 * statements, so two people asking for the last slot at once would both see one free. Locking the
 * campaign row (FOR UPDATE) for the check-and-insert serialises requests per campaign, so exactly
 * one of them gets it. Volume is a handful an hour; serialising costs nothing.
 *
 * ── Why a retry is answered before anything else is checked ────────────────────────────────────
 * A person who already has a request in this campaign gets that request back — same id, same
 * status — even if the campaign has since been paused or filled. Checking state first would tell
 * someone whose sample is on its way that "samples are paused", which is false for them.
 *
 * ── No SMS ─────────────────────────────────────────────────────────────────────────────────────
 * The only message involved is the existing sign-in code. Accepting, approving or posting a sample
 * sends nothing, as before.
 */

import { Pool, type PoolClient } from "pg"

import { SampleRequestError } from "./sample-requests"

let pool: Pool | null = null
function getPool(): Pool {
  if (pool) return pool
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error("[support] DATABASE_URL is not set")
  pool = new Pool({ connectionString, max: 3 })
  return pool
}

/** Today's date in India, YYYY-MM-DD. Campaign dates are IST calendar days. */
export function istToday(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10)
}

export async function sampleCampaignsReady(): Promise<boolean> {
  try {
    const { rows } = await getPool().query(`SELECT to_regclass('support.sample_campaigns')::text AS t`)
    return Boolean(rows[0]?.t)
  } catch {
    return false
  }
}

export interface OpenCampaign {
  id: string
  name: string
  offerText: string
  products: string[]
}

/**
 * Campaigns a visitor can request from right now. Nothing about remaining numbers is returned —
 * "3 left" invites a rush, and the server is the authority anyway.
 */
const OPEN_SQL = `
  SELECT c.id::text, c.name, c.offer_text,
         ARRAY(SELECT p.product_handle FROM support.sample_campaign_products p
                WHERE p.campaign_id = c.id ORDER BY p.product_handle) AS products
    FROM support.sample_campaigns c
   WHERE c.brand = 'pranajiva'
     AND c.state = 'active'
     AND c.total_cap IS NOT NULL
     AND (c.starts_on IS NULL OR c.starts_on <= $1::date)
     AND (c.ends_on   IS NULL OR c.ends_on   >= $1::date)
     AND (SELECT count(*) FROM support.sample_requests r
           WHERE r.campaign_id = c.id AND r.released_at IS NULL) < c.total_cap
     AND (c.daily_cap IS NULL OR
          (SELECT count(*) FROM support.sample_requests r
            WHERE r.campaign_id = c.id AND r.released_at IS NULL
              AND (r.created_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date) < c.daily_cap)
   ORDER BY c.ends_on NULLS LAST, c.created_at`

export async function listOpenCampaigns(now = new Date()): Promise<OpenCampaign[]> {
  if (!(await sampleCampaignsReady())) return []
  const { rows } = await getPool().query(OPEN_SQL, [istToday(now)])
  return rows
    .map((r) => ({ id: r.id, name: r.name, offerText: r.offer_text ?? "", products: r.products ?? [] }))
    .filter((c) => c.products.length > 0)
}

/** True when an offer is running and has samples left, but today's are gone: "come back tomorrow", not "ended". */
export async function samplesBackTomorrow(now = new Date()): Promise<boolean> {
  if (!(await sampleCampaignsReady())) return false
  const { rows } = await getPool().query(
    `SELECT EXISTS (
       SELECT 1 FROM support.sample_campaigns c
         CROSS JOIN LATERAL (
           SELECT count(*) AS total,
                  count(*) FILTER (WHERE (r.created_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date) AS today
             FROM support.sample_requests r WHERE r.campaign_id = c.id AND r.released_at IS NULL) u
        WHERE c.brand = 'pranajiva' AND c.state = 'active'
          AND (c.starts_on IS NULL OR c.starts_on <= $1::date)
          AND (c.ends_on IS NULL OR c.ends_on > $1::date)
          AND u.total < c.total_cap AND u.today >= c.daily_cap
          AND EXISTS (SELECT 1 FROM support.sample_campaign_products p WHERE p.campaign_id = c.id)) AS yes`,
    [istToday(now)]
  )
  return rows[0].yes === true
}

/** The ten-digit verified mobile of a signed-in customer, or null. */
async function verifiedMobile(db: Pool | PoolClient, customerId: string): Promise<string | null> {
  const { rows } = await db.query(`SELECT phone FROM customer WHERE id = $1 AND deleted_at IS NULL`, [customerId])
  const digits = String(rows[0]?.phone ?? "").replace(/\D/g, "")
  const ten = digits.length > 10 ? digits.slice(-10) : digits
  return /^[6-9]\d{9}$/.test(ten) ? ten : null
}

export interface MyCampaignRequest {
  id: string
  campaignId: string
  productHandle: string
  status: string
  createdAt: string
}

/** A signed-in customer's own campaign requests, so the page can show "yours is in" instead of a form. */
export async function myCampaignRequests(customerId: string): Promise<MyCampaignRequest[]> {
  if (!(await sampleCampaignsReady())) return []
  const db = getPool()
  const phone = await verifiedMobile(db, customerId)
  if (!phone) return []
  const { rows } = await db.query(
    `SELECT id::text, campaign_id::text, product_handle, status, created_at
       FROM support.sample_requests
      WHERE brand = 'pranajiva' AND campaign_id IS NOT NULL AND phone = $1
      ORDER BY created_at DESC`,
    [phone]
  )
  return rows.map((r) => ({
    id: r.id,
    campaignId: r.campaign_id,
    productHandle: r.product_handle,
    status: r.status,
    createdAt: new Date(r.created_at).toISOString(),
  }))
}

export interface CampaignRequestInput {
  campaignId?: string
  productHandle?: string
  customerId: string | null | undefined
  name?: string
  addressLine1?: string
  addressLine2?: string
  landmark?: string
  city?: string
  state?: string
  pincode?: string
  email?: string
  marketingOptIn?: boolean
}

export interface CampaignRequestResult {
  id: string
  status: string
  productHandle: string
  createdAt: string
  /** True when this is an earlier request being returned, not a new one. */
  existing: boolean
}

const clean = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null
  const t = v.trim()
  return t ? t.slice(0, max) : null
}

const ROW = (r: any, existing: boolean): CampaignRequestResult => ({
  id: String(r.id),
  status: String(r.status),
  productHandle: String(r.product_handle),
  createdAt: new Date(r.created_at).toISOString(),
  existing,
})

const EXISTING_SQL = `SELECT id, status, product_handle, created_at FROM support.sample_requests
                       WHERE campaign_id = $1 AND phone = $2`

export async function requestCampaignSample(input: CampaignRequestInput, now = new Date()): Promise<CampaignRequestResult> {
  if (!input.customerId) {
    throw new SampleRequestError("auth_required", "Please verify your mobile number to request a sample.", 401)
  }
  const campaignId = clean(input.campaignId, 64)
  if (!campaignId || !/^[0-9a-f-]{36}$/i.test(campaignId)) {
    throw new SampleRequestError("campaign_invalid", "That sample offer is not available.", 404)
  }

  const db = getPool()
  const phone = await verifiedMobile(db, input.customerId)
  if (!phone) {
    throw new SampleRequestError("auth_required", "Please verify your mobile number to request a sample.", 401)
  }

  const client = await db.connect()
  try {
    await client.query("BEGIN")
    const { rows: camp } = await client.query(
      `SELECT id, state, total_cap, daily_cap, starts_on::text AS starts_on, ends_on::text AS ends_on
         FROM support.sample_campaigns WHERE id = $1 AND brand = 'pranajiva' FOR UPDATE`,
      [campaignId]
    )
    const c = camp[0]
    if (!c) throw new SampleRequestError("campaign_invalid", "That sample offer is not available.", 404)

    /* A retry, or a second attempt by the same number: the answer they already have. */
    const prior = await client.query(EXISTING_SQL, [campaignId, phone])
    if (prior.rows[0]) {
      await client.query("COMMIT")
      return ROW(prior.rows[0], true)
    }

    const today = istToday(now)
    if (c.state !== "active" || c.total_cap === null) {
      throw new SampleRequestError("campaign_closed", "Free samples are not available right now.", 409)
    }
    if ((c.starts_on && c.starts_on > today) || (c.ends_on && c.ends_on < today)) {
      throw new SampleRequestError("campaign_closed", "Free samples are not available right now.", 409)
    }

    const productHandle = clean(input.productHandle, 160)
    const { rows: elig } = await client.query(
      `SELECT 1 FROM support.sample_campaign_products WHERE campaign_id = $1 AND product_handle = $2`,
      [campaignId, productHandle]
    )
    if (!productHandle || !elig.length) {
      throw new SampleRequestError("product_invalid", "Please choose one of the samples listed.")
    }

    const { rows: used } = await client.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date)::int AS today
         FROM support.sample_requests WHERE campaign_id = $1 AND released_at IS NULL`,
      [campaignId, today]
    )
    if (used[0].total >= c.total_cap) {
      throw new SampleRequestError("campaign_full", "All the free samples in this round have been claimed.", 409)
    }
    if (c.daily_cap !== null && used[0].today >= c.daily_cap) {
      throw new SampleRequestError("campaign_full_today", "Today's free samples have all been claimed. Please try again tomorrow.", 409)
    }

    const name = clean(input.name, 200)
    const addressLine1 = clean(input.addressLine1, 300)
    const city = clean(input.city, 120)
    const state = clean(input.state, 120)
    const pincode = (clean(input.pincode, 12) ?? "").replace(/\D/g, "")
    const email = clean(input.email, 320)
    if (!name) throw new SampleRequestError("name_required", "Please tell us your name.")
    if (!addressLine1) throw new SampleRequestError("address_required", "Please give a street address we can post the sample to.")
    if (!/^[1-9]\d{5}$/.test(pincode)) throw new SampleRequestError("pincode_invalid", "That pincode does not look right.")
    if (!city || !state) throw new SampleRequestError("city_state_required", "Please add the town and state.")
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      throw new SampleRequestError("email_invalid", "That email address does not look right.")
    }

    const { rows } = await client.query(
      `INSERT INTO support.sample_requests
         (brand, name, phone, email, product_handle, address_line1, address_line2, landmark,
          city, state, pincode, marketing_opt_in, customer_id, campaign_id)
       VALUES ('pranajiva', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id, status, product_handle, created_at`,
      [
        name, phone, email ?? "", productHandle, addressLine1, clean(input.addressLine2, 300),
        clean(input.landmark, 200), city, state, pincode, Boolean(input.marketingOptIn), input.customerId, campaignId,
      ]
    )
    await client.query("COMMIT")
    return ROW(rows[0], false)
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    /* The unique index caught a concurrent duplicate from the same number: return theirs. */
    if ((error as { code?: string })?.code === "23505") {
      const { rows } = await db.query(EXISTING_SQL, [campaignId, phone])
      if (rows[0]) return ROW(rows[0], true)
    }
    throw error
  } finally {
    client.release()
  }
}
