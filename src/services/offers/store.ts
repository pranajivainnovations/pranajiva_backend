import { getOrdersDbPool } from "../orders/db"
import { variantThumbnails } from "../orders/variant-image"
import type { OfferRules } from "./catalogue"
import {
  evaluateOffers,
  type AppliedOffer,
  type CampaignForEval,
  type CartLineFacts,
  type Evaluation,
  type GiftInfo,
  type Usage,
} from "./evaluate"

/**
 * Loading what the engine needs, and recording what an order used.
 *
 * ── Limits are counted from rows, under a lock ─────────────────────────────────────────────────
 * The same pattern Sample campaigns proved: a campaign's usage is the count of its active
 * redemptions (confirmed, or held for a pending card payment and not yet expired). Placement locks
 * each campaign row it uses (in id order, so two checkouts cannot deadlock), recounts, and inserts.
 * Two checkouts racing for the last gift: one gets it, the other is told before paying.
 *
 * ── Held, confirmed, released ──────────────────────────────────────────────────────────────────
 * A card order's redemption is held until Razorpay confirms payment, for the same window OPS already
 * uses to flag an unpaid order (orders.attention_settings.payment_pending_minutes). An expired hold
 * stops counting against the limit; a payment that lands later is still honoured — the customer paid
 * for what they were shown. Cash on delivery is confirmed when placed. Cancelling releases.
 */

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }

const DEFAULT_HOLD_MINUTES = 30

export async function switchOn(key: "offers" | "stock", db: Q = getOrdersDbPool()): Promise<boolean> {
  try {
    const { rows } = await db.query(
      `SELECT enabled FROM pranajiva.feature_switches WHERE brand = 'pranajiva' AND key = $1`,
      [key]
    )
    return rows[0]?.enabled === true
  } catch {
    /* Before the migration has run, or a read failure: off. Off is today's behaviour. */
    return false
  }
}

function campaignFrom(r: any): CampaignForEval {
  return {
    id: r.id,
    ref: r.ref,
    name: r.name,
    title: r.title,
    description: r.description,
    terms: r.terms,
    status: r.status,
    startsAt: r.starts_at ? new Date(r.starts_at) : null,
    endsAt: r.ends_at ? new Date(r.ends_at) : null,
    priority: Number(r.priority),
    combinable: r.combinable,
    requireSignIn: r.require_sign_in,
    prepaidOnly: r.prepaid_only,
    totalLimit: r.total_limit === null ? null : Number(r.total_limit),
    perCustomerLimit: r.per_customer_limit === null ? null : Number(r.per_customer_limit),
    giftAllocation: r.gift_allocation === null ? null : Number(r.gift_allocation),
    versionId: r.version_id,
    version: Number(r.version),
    rules: r.rules as OfferRules,
  }
}

const CAMPAIGN_COLUMNS = `
  c.id::text, c.ref, c.name, c.title, c.description, c.terms, c.status, c.starts_at, c.ends_at,
  c.priority, c.combinable, c.require_sign_in, c.prepaid_only, c.total_limit, c.per_customer_limit,
  c.gift_allocation, c.show_home, c.show_listing, c.show_product, c.show_cart, c.show_landing,
  v.id::text AS version_id, v.version, v.rules`

/** Live campaigns whose dates include now. Paused, ended and draft never reach the engine. */
export async function loadLiveCampaigns(db: Q = getOrdersDbPool(), now = new Date()): Promise<(CampaignForEval & { show: Record<string, boolean> })[]> {
  const { rows } = await db.query(
    `SELECT ${CAMPAIGN_COLUMNS}
       FROM offers.campaigns c JOIN offers.campaign_versions v ON v.id = c.live_version_id
      WHERE c.brand = 'pranajiva' AND c.status = 'live'
        AND (c.starts_at IS NULL OR c.starts_at <= $1) AND (c.ends_at IS NULL OR c.ends_at > $1)`,
    [now]
  )
  return rows.map((r) => ({
    ...campaignFrom(r),
    show: { home: r.show_home, listing: r.show_listing, product: r.show_product, cart: r.show_cart, landing: r.show_landing },
  }))
}

const ACTIVE = `(r.status = 'confirmed' OR (r.status = 'held' AND r.expires_at > $2))`

export async function loadUsage(
  db: Q,
  campaignIds: string[],
  who: { customerId: string | null; phone: string | null },
  now = new Date()
): Promise<Map<string, Usage>> {
  const out = new Map<string, Usage>()
  if (!campaignIds.length) return out
  const { rows } = await db.query(
    `SELECT r.campaign_id::text AS id,
            count(*) FILTER (WHERE ${ACTIVE})::int AS n,
            COALESCE(sum(r.gift_units) FILTER (WHERE ${ACTIVE}), 0)::int AS units,
            count(*) FILTER (WHERE ${ACTIVE} AND (
              ($3::text IS NOT NULL AND r.customer_id = $3) OR ($4::text IS NOT NULL AND r.phone = $4)
            ))::int AS mine
       FROM offers.redemptions r
      WHERE r.campaign_id = ANY($1::uuid[])
      GROUP BY 1`,
    [campaignIds, now, who.customerId, who.phone]
  )
  const known = Boolean(who.customerId || who.phone)
  for (const id of campaignIds) out.set(id, { redemptions: 0, giftUnits: 0, mine: known ? 0 : null })
  for (const r of rows) out.set(r.id, { redemptions: r.n, giftUnits: r.units, mine: known ? r.mine : null })
  return out
}

/** The facts the conditions need about each catalogue line: product, handle and taxonomy places. */
export async function lineFacts(
  db: Q,
  items: { id: string; kind: string; refId: string; qty: number; unitPricePaise: number }[]
): Promise<CartLineFacts[]> {
  const catalogue = items.filter((i) => i.kind === "catalogue")
  if (!catalogue.length) return []
  const { rows } = await db.query(
    `SELECT v.id AS variant_id, p.id AS product_id, p.handle,
            COALESCE(array_agg(DISTINCT pp.pillar_id::text) FILTER (WHERE pp.pillar_id IS NOT NULL), '{}') AS pillars,
            COALESCE(array_agg(DISTINCT pp.subgroup_id::text) FILTER (WHERE pp.subgroup_id IS NOT NULL), '{}') AS subgroups
       FROM product_variant v
       JOIN product p ON p.id = v.product_id
       LEFT JOIN pranajiva.product_placements pp ON pp.product_id = p.id
      WHERE v.id = ANY($1::text[])
      GROUP BY v.id, p.id, p.handle`,
    [catalogue.map((i) => i.refId)]
  )
  const by = new Map(rows.map((r) => [r.variant_id, r]))
  return catalogue.map((i) => {
    const f = by.get(i.refId)
    return {
      lineId: i.id,
      variantId: i.refId,
      productId: f?.product_id ?? null,
      productHandle: f?.handle ?? null,
      pillarIds: f?.pillars ?? [],
      subgroupIds: f?.subgroups ?? [],
      qty: i.qty,
      unitPricePaise: i.unitPricePaise,
    }
  })
}

/** Title, picture and list price of every possible gift, from the catalogue (never from a browser). */
export async function giftInfo(db: Q, campaigns: CampaignForEval[]): Promise<Map<string, GiftInfo>> {
  const ids = Array.from(new Set(campaigns.flatMap((c) => c.rules.reward.items.map((i) => i.variantId))))
  const out = new Map<string, GiftInfo>()
  if (!ids.length) return out
  const { rows } = await db.query(
    `SELECT v.id, v.title AS variant_title, p.title AS product_title, p.handle, p.thumbnail,
            (SELECT ma.amount FROM product_variant_money_amount pv JOIN money_amount ma ON ma.id = pv.money_amount_id
              WHERE pv.variant_id = v.id AND ma.price_list_id IS NULL AND ma.deleted_at IS NULL
              ORDER BY ma.region_id NULLS LAST LIMIT 1) AS amount
       FROM product_variant v JOIN product p ON p.id = v.product_id
      WHERE v.id = ANY($1::text[]) AND v.deleted_at IS NULL AND p.deleted_at IS NULL`,
    [ids]
  )
  const shots = await variantThumbnails(db, rows.map((r) => r.id))
  for (const r of rows) {
    out.set(r.id, {
      variantId: r.id,
      title: [r.product_title, r.variant_title].filter(Boolean).join(" — "),
      productHandle: r.handle,
      thumbnail: shots.get(r.id) ?? r.thumbnail ?? null,
      listUnitPaise: Number(r.amount ?? 0),
    })
  }
  return out
}

export async function cartChoices(db: Q, cartId: string): Promise<Map<string, string>> {
  try {
    const { rows } = await db.query(
      `SELECT campaign_id::text, variant_id FROM offers.cart_choices WHERE cart_id = $1::uuid`,
      [cartId]
    )
    return new Map(rows.map((r) => [r.campaign_id, r.variant_id]))
  } catch {
    return new Map()
  }
}

export interface CartOfferInput {
  cartId: string
  brand: string
  customerId: string | null
  phone?: string | null
  paymentMethod?: "cod" | "razorpay" | null
  items: { id: string; kind: string; refId: string; qty: number; unitPricePaise: number }[]
  now?: Date
}

const EMPTY: Evaluation = { applied: [], gifts: [], choices: [], near: [], skipped: [], discountPaise: 0, signature: "" }

/**
 * Offers for a cart. Off (switch, brand, no campaigns, or a read failure) means none — exactly
 * today's cart. Never throws: an offer that cannot be worked out is an offer not shown, never a cart
 * that will not load.
 */
export async function offersForCart(input: CartOfferInput, db: Q = getOrdersDbPool()): Promise<Evaluation> {
  if (input.brand !== "pranajiva") return EMPTY
  try {
    if (!(await switchOn("offers", db))) return EMPTY
    const now = input.now ?? new Date()
    const campaigns = await loadLiveCampaigns(db, now)
    if (!campaigns.length) return EMPTY
    const lines = await lineFacts(db, input.items)
    const usage = await loadUsage(db, campaigns.map((c) => c.id), { customerId: input.customerId, phone: input.phone ?? null }, now)
    const gifts = await giftInfo(db, campaigns)
    const choices = await cartChoices(db, input.cartId)
    return evaluateOffers(lines, campaigns, {
      now,
      signedIn: Boolean(input.customerId),
      paymentMethod: input.paymentMethod ?? null,
      usage,
      choices,
      gifts,
    })
  } catch (error) {
    console.error(`[offers] evaluation failed for cart ${input.cartId}: ${error instanceof Error ? error.message : String(error)}`)
    return EMPTY
  }
}

/** Counts a cart once a day per campaign as eligible or near, for the report. Best effort. */
export async function recordCartDaily(cartId: string, ev: Evaluation): Promise<void> {
  const rows = [
    ...ev.applied.map((a) => [a.campaignId, "eligible"]),
    ...ev.near.map((n) => [n.campaignId, "near"]),
  ]
  if (!rows.length) return
  try {
    for (const [campaignId, outcome] of rows) {
      await getOrdersDbPool().query(
        `INSERT INTO offers.cart_daily (campaign_id, day, cart_id, outcome)
         VALUES ($1::uuid, (NOW() AT TIME ZONE 'Asia/Kolkata')::date, $2::uuid, $3)
         ON CONFLICT (campaign_id, day, cart_id) DO UPDATE
           SET outcome = CASE WHEN offers.cart_daily.outcome = 'eligible' THEN 'eligible' ELSE EXCLUDED.outcome END`,
        [campaignId, cartId, outcome]
      )
    }
  } catch {
    /* A report counter must never cost a cart. */
  }
}

export async function setGiftChoice(cartId: string, campaignId: string, variantId: string): Promise<void> {
  const db = getOrdersDbPool()
  const { rows } = await db.query(
    `SELECT v.rules FROM offers.campaigns c JOIN offers.campaign_versions v ON v.id = c.live_version_id
      WHERE c.id = $1::uuid AND c.status = 'live'`,
    [campaignId]
  )
  const rules = rows[0]?.rules as OfferRules | undefined
  if (!rules || rules.reward.choice !== "one" || !rules.reward.items.some((i) => i.variantId === variantId)) {
    throw new OfferError("bad_choice", "That gift is not one of this offer's choices.")
  }
  await db.query(
    `INSERT INTO offers.cart_choices (cart_id, campaign_id, variant_id) VALUES ($1::uuid, $2::uuid, $3)
     ON CONFLICT (cart_id, campaign_id) DO UPDATE SET variant_id = EXCLUDED.variant_id, updated_at = NOW()`,
    [cartId, campaignId, variantId]
  )
}

export class OfferError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message)
    this.name = "OfferError"
  }
}

export async function holdMinutes(db: Q): Promise<number> {
  try {
    const { rows } = await db.query(
      `SELECT payment_pending_minutes FROM orders.attention_settings WHERE brand = 'pranajiva'`
    )
    const n = Number(rows[0]?.payment_pending_minutes)
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_HOLD_MINUTES
  } catch {
    return DEFAULT_HOLD_MINUTES
  }
}

/**
 * Inside placement's transaction: lock each applied campaign, recount against the live row, and write
 * the redemptions. Returns null when anything changed since the evaluation (a limit was reached,
 * the campaign was paused or re-published) — the caller then tells the customer before payment.
 */
export async function reserveRedemptions(
  client: Q,
  input: {
    orderId: string
    applied: AppliedOffer[]
    customerId: string | null
    phone: string | null
    paymentMethod: "cod" | "razorpay"
    now: Date
  }
): Promise<Map<string, string> | null> {
  const ids = new Map<string, string>()
  if (!input.applied.length) return ids
  const hold = await holdMinutes(client)
  const sorted = input.applied.slice().sort((a, b) => a.campaignId.localeCompare(b.campaignId))

  for (const a of sorted) {
    const { rows } = await client.query(
      `SELECT c.id, c.status, c.live_version_id::text AS version_id, c.starts_at, c.ends_at,
              c.total_limit, c.per_customer_limit, c.gift_allocation
         FROM offers.campaigns c WHERE c.id = $1::uuid FOR UPDATE`,
      [a.campaignId]
    )
    const c = rows[0]
    if (!c || c.status !== "live" || c.version_id !== a.versionId) return null
    if (c.starts_at && input.now < new Date(c.starts_at)) return null
    if (c.ends_at && input.now >= new Date(c.ends_at)) return null

    const usage = (await loadUsage(client, [a.campaignId], { customerId: input.customerId, phone: input.phone }, input.now)).get(a.campaignId)!
    const units = a.gifts.reduce((n, g) => n + g.qty, 0)
    if (c.total_limit !== null && usage.redemptions + 1 > Number(c.total_limit)) return null
    if (c.gift_allocation !== null && usage.giftUnits + units > Number(c.gift_allocation)) return null
    if (c.per_customer_limit !== null && usage.mine !== null && usage.mine + 1 > Number(c.per_customer_limit)) return null

    const held = input.paymentMethod === "razorpay"
    const { rows: ins } = await client.query(
      `INSERT INTO offers.redemptions
         (campaign_id, version_id, order_id, customer_id, phone, status, expires_at, applications,
          gift_units, gift_list_paise, discount_paise, snapshot)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id::text`,
      [
        a.campaignId, a.versionId, input.orderId, input.customerId, input.phone,
        held ? "held" : "confirmed",
        held ? new Date(input.now.getTime() + hold * 60_000) : null,
        a.applications, units, a.giftListPaise, a.discountPaise,
        JSON.stringify(a),
      ]
    )
    ids.set(a.campaignId, ins[0].id)
  }
  return ids
}

/** Payment confirmed: every held redemption on the order becomes confirmed, once. */
export async function confirmRedemptions(client: Q, orderId: string): Promise<number> {
  const { rowCount } = await client.query(
    `UPDATE offers.redemptions SET status = 'confirmed', expires_at = NULL, updated_at = NOW()
      WHERE order_id = $1::uuid AND status = 'held'`,
    [orderId]
  )
  return rowCount ?? 0
}

/** Order cancelled: its redemptions stop counting against limits. Repeating changes nothing. */
export async function releaseRedemptions(orderId: string, reason: string, db: Q = getOrdersDbPool()): Promise<number> {
  try {
    const { rowCount } = await db.query(
      `UPDATE offers.redemptions SET status = 'released', expires_at = NULL, release_reason = $2, updated_at = NOW()
        WHERE order_id = $1::uuid AND status <> 'released'`,
      [orderId, reason]
    )
    return rowCount ?? 0
  } catch (error) {
    console.error(`[offers] release failed for order ${orderId}: ${error instanceof Error ? error.message : String(error)}`)
    return 0
  }
}

/** Public, visible offers for the storefront: what is live now, with its products and gifts. */
export async function publicOffers(db: Q = getOrdersDbPool(), now = new Date()) {
  if (!(await switchOn("offers", db))) return []
  const campaigns = await loadLiveCampaigns(db, now)
  if (!campaigns.length) return []
  const usage = await loadUsage(db, campaigns.map((c) => c.id), { customerId: null, phone: null }, now)
  const gifts = await giftInfo(db, campaigns)
  const out = []
  for (const c of campaigns) {
    const u = usage.get(c.id)!
    if (c.totalLimit !== null && u.redemptions >= c.totalLimit) continue
    if (c.giftAllocation !== null && u.giftUnits >= c.giftAllocation) continue
    const product = c.rules.conditions.find((x) => x.type === "product_in_cart") as any
    const value = c.rules.conditions.find((x) => x.type === "cart_value") as any
    /* Every product that qualifies, as handles, so a page can say "this product has an offer" without
       knowing how the condition was written (sizes, products, pillars or sub-groups). */
    let handles: string[] = []
    if (product) {
      const { rows } = await db.query(
        `SELECT DISTINCT p.handle FROM product p
          WHERE p.deleted_at IS NULL AND (
                p.handle = ANY($1::text[])
             OR p.id IN (SELECT v.product_id FROM product_variant v WHERE v.id = ANY($2::text[]))
             OR p.id IN (SELECT pp.product_id FROM pranajiva.product_placements pp
                          WHERE pp.pillar_id::text = ANY($3::text[]) OR pp.subgroup_id::text = ANY($4::text[])))`,
        [product.productHandles ?? [], product.variantIds ?? [], product.pillarIds ?? [], product.subgroupIds ?? []]
      )
      handles = rows.map((r) => r.handle).filter(Boolean)
    }
    out.push({
      qualifyingHandles: handles,
      id: c.id,
      ref: c.ref,
      title: c.title || c.name,
      description: c.description,
      terms: c.terms,
      startsAt: c.startsAt?.toISOString() ?? null,
      endsAt: c.endsAt?.toISOString() ?? null,
      show: c.show,
      qualifying: product
        ? { variantIds: product.variantIds ?? [], productHandles: product.productHandles ?? [], pillarIds: product.pillarIds ?? [], subgroupIds: product.subgroupIds ?? [], minQty: product.minQty }
        : null,
      minSpendPaise: value ? value.minPaise : null,
      reward: {
        choice: c.rules.reward.choice,
        per: c.rules.reward.per,
        items: c.rules.reward.items
          .map((i) => ({ ...gifts.get(i.variantId), qty: i.qty }))
          .filter((g) => g.variantId),
      },
    })
  }
  return out
}

/**
 * One campaign's public page (/offers/<ref>): the offer when it is live and visible; otherwise just
 * enough to say it has ended, so a shared link never dead-ends. Drafts are never public. Null = 404.
 */
export async function publicOfferByRef(ref: string, db: Q = getOrdersDbPool(), now = new Date()) {
  const clean = String(ref ?? "").trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(clean)) return null
  if (!(await switchOn("offers", db))) return null
  const live = (await publicOffers(db, now)).find((o) => o.ref === clean)
  if (live) return live.show.landing ? { state: "live" as const, offer: live } : null
  const { rows } = await db.query(
    `SELECT ref, name, title, starts_at, ends_at, status FROM offers.campaigns WHERE ref = $1 AND status <> 'draft'`,
    [clean]
  )
  if (!rows.length) return null
  const r = rows[0]
  return {
    state: (r.starts_at && new Date(r.starts_at) > now ? "upcoming" : "ended") as "upcoming" | "ended",
    offer: { ref: r.ref, title: r.title || r.name },
  }
}
