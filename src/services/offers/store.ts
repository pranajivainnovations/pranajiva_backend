import { getOrdersDbPool } from "../orders/db"
import { variantThumbnails } from "../orders/variant-image"
import { describeAudience, describeReward, giftVariantIds, type OfferRules } from "./catalogue"
import { offerPageLink, shareLink } from "./links"
import {
  displayStatus,
  evaluateOffers,
  type AppliedOffer,
  type CampaignForEval,
  type CartLineFacts,
  type CodeState,
  type CustomerFacts,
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
    discountBudgetPaise: r.discount_budget_paise == null ? null : Number(r.discount_budget_paise),
    versionId: r.version_id,
    version: Number(r.version),
    rules: r.rules as OfferRules,
    access: r.access === "code" ? "code" : "automatic",
  }
}

const CAMPAIGN_COLUMNS = `
  c.id::text, c.ref, c.name, c.title, c.description, c.terms, c.status, c.starts_at, c.ends_at,
  c.priority, c.combinable, c.require_sign_in, c.prepaid_only, c.total_limit, c.per_customer_limit,
  c.gift_allocation, c.discount_budget_paise, c.seo_indexable, c.access, c.merchant_promotion, c.show_home, c.show_listing, c.show_product, c.show_cart, c.show_landing,
  v.id::text AS version_id, v.version, v.rules`

/** Live campaigns whose dates include now. Paused, ended and draft never reach the engine. */
export async function loadLiveCampaigns(db: Q = getOrdersDbPool(), now = new Date()): Promise<(CampaignForEval & { show: Record<string, boolean>; seoIndexable: boolean; merchantPromotion: boolean })[]> {
  const { rows } = await db.query(
    `SELECT ${CAMPAIGN_COLUMNS}
       FROM offers.campaigns c JOIN offers.campaign_versions v ON v.id = c.live_version_id
      WHERE c.brand = 'pranajiva' AND c.status = 'live'
        AND (c.starts_at IS NULL OR c.starts_at <= $1) AND (c.ends_at IS NULL OR c.ends_at > $1)`,
    [now]
  )
  return rows.map((r) => ({
    ...campaignFrom(r),
    seoIndexable: r.seo_indexable === true,
    merchantPromotion: r.merchant_promotion === true,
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
            COALESCE(sum(r.discount_paise) FILTER (WHERE ${ACTIVE}), 0)::bigint AS discount,
            count(*) FILTER (WHERE ${ACTIVE} AND (
              ($3::text IS NOT NULL AND r.customer_id = $3) OR ($4::text IS NOT NULL AND r.phone = $4)
            ))::int AS mine
       FROM offers.redemptions r
      WHERE r.campaign_id = ANY($1::uuid[])
      GROUP BY 1`,
    [campaignIds, now, who.customerId, who.phone]
  )
  const known = Boolean(who.customerId || who.phone)
  for (const id of campaignIds) out.set(id, { redemptions: 0, giftUnits: 0, discountPaise: 0, mine: known ? 0 : null })
  for (const r of rows) out.set(r.id, { redemptions: r.n, giftUnits: r.units, discountPaise: Number(r.discount), mine: known ? r.mine : null })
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
  const ids = Array.from(new Set(campaigns.flatMap((c) => giftVariantIds(c.rules))))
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
  /** The delivery charge before offers (0 while delivery is free), so a free-delivery offer can waive it. */
  deliveryPaise?: number
  now?: Date
}

const EMPTY: Evaluation = {
  applied: [], gifts: [], choices: [], near: [], skipped: [],
  discountPaise: 0, lineDiscounts: [], deliveryWaivedPaise: 0, signature: "",
}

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
    const phone = input.phone ?? (input.customerId ? await customerPhone(db, input.customerId) : null)
    const held = await cartCodes(db, input.cartId, campaigns, { customerId: input.customerId }, now)
    const needFacts = Boolean(input.customerId) && campaigns.some((c) => c.rules.audience?.length && (c.access !== "code" || held.valid.has(c.id)))
    /* A failed read only costs the audience offers ("could not check"), never the other offers. */
    const customer = needFacts ? await customerFacts(db, input.customerId!, phone).catch(() => null) : null
    const ev = evaluateOffers(lines, campaigns, {
      now,
      signedIn: Boolean(input.customerId),
      paymentMethod: input.paymentMethod ?? null,
      usage,
      choices,
      gifts,
      deliveryPaise: input.deliveryPaise ?? 0,
      codes: held.valid,
      customer,
    })
    return held.states.length ? { ...ev, codes: codeStates(held.states, ev) } : ev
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
  const w = rules?.reward
  if (!w || w.type !== "free_items" || w.choice !== "one" || !w.items.some((i) => i.variantId === variantId)) {
    throw new OfferError("bad_choice", "That gift is not one of this offer's choices.")
  }
  await db.query(
    `INSERT INTO offers.cart_choices (cart_id, campaign_id, variant_id) VALUES ($1::uuid, $2::uuid, $3)
     ON CONFLICT (cart_id, campaign_id) DO UPDATE SET variant_id = EXCLUDED.variant_id, updated_at = NOW()`,
    [cartId, campaignId, variantId]
  )
}

/* ───────────────────────────── Phase 3: codes, links and customer facts ───────────────────────────── */

/** Codes are stored upper-case without spaces or dashes, so "glow-10 " and "GLOW10" are one code. */
export function normaliseCode(raw: unknown): string {
  return String(raw ?? "").toUpperCase().replace(/[\s-]+/g, "")
}
export const CODE_PATTERN = /^[A-Z0-9]{4,24}$/

/** Ten-digit mobile, the same rule placement uses. */
function tenDigits(raw: unknown): string | null {
  const d = String(raw ?? "").replace(/\D/g, "")
  return d.length >= 10 ? d.slice(-10) : null
}

export async function customerPhone(db: Q, customerId: string): Promise<string | null> {
  try {
    const { rows } = await db.query(`SELECT phone FROM customer WHERE id = $1`, [customerId])
    return tenDigits(rows[0]?.phone)
  } catch {
    return null
  }
}

interface HeldCode {
  codeId: string
  code: string
  campaignId: string
  title: string | null
  channel: string | null
  /** Why it cannot be used right now; null = usable. */
  problem: string | null
  waiting: boolean
}

/**
 * The codes a cart holds, checked against their campaign and their own limits. Pure read. A code that
 * cannot be used never blocks the cart: it is reported with the reason and the cart carries on.
 */
export async function cartCodes(
  db: Q,
  cartId: string,
  campaigns: CampaignForEval[],
  who: { customerId: string | null },
  now = new Date()
): Promise<{ valid: Map<string, { codeId: string; code: string; channel: string | null }>; states: HeldCode[] }> {
  const valid = new Map<string, { codeId: string; code: string; channel: string | null }>()
  let rows: any[] = []
  try {
    ;({ rows } = await db.query(
      `SELECT k.id::text AS code_id, k.code, k.kind, k.customer_id, k.max_uses, k.starts_at, k.ends_at, k.disabled_at,
              k.campaign_id::text AS campaign_id, cc.channel, COALESCE(c.title, c.name) AS title,
              (SELECT count(*) FROM offers.redemptions r
                WHERE r.code_id = k.id AND (r.status = 'confirmed' OR (r.status = 'held' AND r.expires_at > $2)))::int AS used
         FROM offers.cart_codes cc
         JOIN offers.codes k ON k.id = cc.code_id
         JOIN offers.campaigns c ON c.id = k.campaign_id
        WHERE cc.cart_id = $1::uuid
        ORDER BY cc.applied_at`,
      [cartId, now]
    ))
  } catch {
    /* Before the Phase 3 migration, or a read failure: no codes, exactly the cart as it was. */
    return { valid, states: [] }
  }
  const live = new Map(campaigns.map((c) => [c.id, c]))
  const states: HeldCode[] = []
  for (const r of rows) {
    const c = live.get(r.campaign_id)
    let problem: string | null = null
    let waiting = false
    if (r.disabled_at) problem = "This code is no longer active."
    else if (!c || c.access !== "code") problem = "This offer is not running right now."
    else if (r.starts_at && now < new Date(r.starts_at)) problem = "This code is not active yet."
    else if (r.ends_at && now >= new Date(r.ends_at)) problem = "This code has expired."
    else if (r.max_uses !== null && r.used >= Number(r.max_uses)) problem = "This code has already been used."
    else if (r.kind === "assigned" && !who.customerId) {
      problem = "Sign in at checkout to use this code."
      waiting = true
    } else if (r.kind === "assigned" && r.customer_id !== who.customerId) problem = "This code belongs to another account."
    else if (valid.has(r.campaign_id)) problem = "Another code for this offer is already applied."
    if (!problem) valid.set(r.campaign_id, { codeId: r.code_id, code: r.code, channel: r.channel ?? null })
    states.push({ codeId: r.code_id, code: r.code, campaignId: r.campaign_id, title: r.title ?? null, channel: r.channel ?? null, problem, waiting })
  }
  return { valid, states }
}

/** What each held code did on this cart, for the bag and checkout. */
function codeStates(held: HeldCode[], ev: Evaluation): CodeState[] {
  return held.map((h) => {
    if (h.problem) return { code: h.code, campaignId: h.campaignId, title: h.title, status: h.waiting ? "waiting" : "inactive", message: h.problem }
    if (ev.applied.some((a) => a.codeId === h.codeId)) return { code: h.code, campaignId: h.campaignId, title: h.title, status: "applied", message: "Applied." }
    const skipped = ev.skipped.find((x) => x.campaignId === h.campaignId)
    if (skipped) return { code: h.code, campaignId: h.campaignId, title: h.title, status: "inactive", message: skipped.reason }
    const near = ev.near.find((x) => x.campaignId === h.campaignId)
    if (near) return { code: h.code, campaignId: h.campaignId, title: h.title, status: "waiting", message: near.message }
    return { code: h.code, campaignId: h.campaignId, title: h.title, status: "waiting", message: "Add the qualifying items to use this code." }
  })
}

/* The genuine-order rule, identical to crossfriend-ops src/lib/genuine-orders.ts (GENUINE_ORDER_SQL). */
const IS_TEST_ORDER = `EXISTS (SELECT 1 FROM seo.order_exclusions e WHERE e.order_id = o.id AND e.restored_at IS NULL)`
const GENUINE_ORDER = `(o.payment_status = 'paid' AND o.status <> 'cancelled' AND NOT ${IS_TEST_ORDER})`
const PENDING_ORDER = `(o.payment_status <> 'paid' AND o.status <> 'cancelled' AND NOT ${IS_TEST_ORDER})`

/**
 * The signed-in customer's own PranaJiva history for audience rules: read-only, from the same tables
 * the Customers module reads (orders, referrals, sample requests). Matched by customer id or by the
 * ten-digit mobile, so a second account on the same mobile is still recognised.
 */
export async function customerFacts(db: Q, customerId: string, phone: string | null): Promise<CustomerFacts> {
  const mine = `(o.customer_id = $1 OR ($2::text IS NOT NULL AND right(regexp_replace(COALESCE(o.address->>'phone', ''), '\\D', '', 'g'), 10) = $2))`
  const { rows: orders } = await db.query(
    `SELECT o.id::text, o.created_at, o.payable_paise,
            CASE WHEN ${GENUINE_ORDER} THEN 'genuine' WHEN ${PENDING_ORDER} THEN 'pending' ELSE 'other' END AS kind
       FROM orders.orders o
      WHERE o.brand = 'pranajiva' AND ${mine}
      ORDER BY o.created_at`,
    [customerId, phone]
  )
  const genuine = orders.filter((o) => o.kind === "genuine")
  const { rows: items } = genuine.length
    ? await db.query(
        `SELECT oi.order_id::text, oi.ref_id FROM orders.order_items oi WHERE oi.order_id = ANY($1::uuid[]) AND oi.kind = 'catalogue'`,
        [genuine.map((o) => o.id)]
      )
    : { rows: [] as any[] }
  const facts = await lineFacts(db, items.map((i, n) => ({ id: String(n), kind: "catalogue", refId: i.ref_id, qty: 1, unitPricePaise: 0 })))
  const byVariant = new Map(facts.map((f) => [f.variantId, f]))

  let referred = false
  let paidFriends = 0
  try {
    const { rows } = await db.query(
      `SELECT EXISTS (SELECT 1 FROM wallet.referrals WHERE customer_id = $1 AND brand = 'pranajiva') AS referred,
              (SELECT count(DISTINCT r.customer_id) FROM wallet.referrals r
                WHERE r.referred_by_customer_id = $1 AND r.brand = 'pranajiva'
                  AND EXISTS (SELECT 1 FROM orders.orders o WHERE o.customer_id = r.customer_id AND o.brand = 'pranajiva' AND ${GENUINE_ORDER}))::int AS friends`,
      [customerId]
    )
    referred = rows[0]?.referred === true
    paidFriends = Number(rows[0]?.friends ?? 0)
  } catch {
    /* No wallet schema: no referral facts. */
  }

  let samplesDelivered: Date[] = []
  try {
    const { rows } = await db.query(
      `SELECT delivered_at FROM support.sample_requests
        WHERE brand = 'pranajiva' AND delivered_at IS NOT NULL AND cancelled_at IS NULL
          AND (customer_id = $1 OR ($2::text IS NOT NULL AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $2))`,
      [customerId, phone]
    )
    samplesDelivered = rows.map((r) => new Date(r.delivered_at))
  } catch {
    /* No samples schema: none delivered. */
  }

  return {
    orders: genuine.map((o) => ({
      placedAt: new Date(o.created_at),
      payablePaise: Number(o.payable_paise),
      items: items
        .filter((i) => i.order_id === o.id)
        .map((i) => {
          const f = byVariant.get(i.ref_id)
          return { variantId: i.ref_id, productHandle: f?.productHandle ?? null, pillarIds: f?.pillarIds ?? [], subgroupIds: f?.subgroupIds ?? [] }
        }),
    })),
    pendingOrders: orders.filter((o) => o.kind === "pending").length,
    referred,
    paidFriends,
    samplesDelivered,
  }
}

/* Failed code attempts, per cart and per visitor: at most 10 an hour each. In memory: the backend is one
   process, and a restart forgetting the count only ever lets a shopper try again sooner. */
const ATTEMPTS = new Map<string, number[]>()
const ATTEMPT_LIMIT = 10
const ATTEMPT_WINDOW_MS = 3_600_000
function tooManyAttempts(keys: string[], now: number): boolean {
  return keys.some((k) => (ATTEMPTS.get(k) ?? []).filter((t) => now - t < ATTEMPT_WINDOW_MS).length >= ATTEMPT_LIMIT)
}
function noteFailure(keys: string[], now: number): void {
  for (const k of keys) {
    const list = (ATTEMPTS.get(k) ?? []).filter((t) => now - t < ATTEMPT_WINDOW_MS)
    list.push(now)
    ATTEMPTS.set(k, list)
  }
  if (ATTEMPTS.size > 50_000) ATTEMPTS.clear()
}
export function resetCodeAttempts(): void {
  ATTEMPTS.clear()
}

const SAME_ANSWER = "That code is not valid."
const CHANNEL_PATTERN = /^[a-z0-9_-]{1,32}$/

/**
 * Put a code on a cart (typed in the bag, or from a shared /o/CODE link). Only checks that the code
 * exists for a running code-only offer; whether it gives anything is the engine's answer on the next
 * cart read. A wrong, ended or someone else's code gets the same plain answer, so codes cannot be
 * probed, and failures are rate-limited.
 */
export async function applyCode(input: {
  cartId: string
  brand: string
  code: unknown
  source: "typed" | "link"
  channel?: unknown
  visitor?: string | null
  now?: Date
}, db: Q = getOrdersDbPool()): Promise<{ code: string }> {
  const now = input.now ?? new Date()
  const keys = [`cart:${input.cartId}`, ...(input.visitor ? [`v:${input.visitor}`] : [])]
  if (input.brand !== "pranajiva") throw new OfferError("bad_code", SAME_ANSWER)
  if (tooManyAttempts(keys, now.getTime())) throw new OfferError("too_many_codes", "Too many attempts. Please try again in an hour.", 429)
  const code = normaliseCode(input.code)
  const fail = () => {
    noteFailure(keys, now.getTime())
    return new OfferError("bad_code", SAME_ANSWER)
  }
  if (!CODE_PATTERN.test(code)) throw fail()
  if (!(await switchOn("offers", db))) throw fail()
  const { rows } = await db.query(
    `SELECT k.id::text, k.disabled_at, k.starts_at, k.ends_at, c.status, c.access, c.starts_at AS c_starts, c.ends_at AS c_ends
       FROM offers.codes k JOIN offers.campaigns c ON c.id = k.campaign_id
      WHERE k.code = $1 AND c.brand = 'pranajiva'`,
    [code]
  )
  const k = rows[0]
  const running = k && !k.disabled_at && k.status === "live" && k.access === "code" &&
    (!k.ends_at || now < new Date(k.ends_at)) && (!k.c_ends || now < new Date(k.c_ends))
  if (!running) throw fail()
  const { rows: count } = await db.query(`SELECT count(*)::int AS n FROM offers.cart_codes WHERE cart_id = $1::uuid`, [input.cartId])
  if (Number(count[0]?.n) >= 5) throw new OfferError("too_many_codes", "A cart can hold up to 5 codes. Remove one first.")
  const channel = typeof input.channel === "string" && CHANNEL_PATTERN.test(input.channel.toLowerCase()) ? input.channel.toLowerCase() : null
  await db.query(
    `INSERT INTO offers.cart_codes (cart_id, code_id, source, channel) VALUES ($1::uuid, $2::uuid, $3, $4)
     ON CONFLICT (cart_id, code_id) DO UPDATE SET channel = COALESCE(offers.cart_codes.channel, EXCLUDED.channel)`,
    [input.cartId, k.id, input.source, channel]
  )
  return { code }
}

export async function removeCode(cartId: string, code: unknown, db: Q = getOrdersDbPool()): Promise<void> {
  await db.query(
    `DELETE FROM offers.cart_codes cc USING offers.codes k
      WHERE cc.cart_id = $1::uuid AND cc.code_id = k.id AND k.code = $2`,
    [cartId, normaliseCode(code)]
  )
}

/**
 * Where a shared /o/CODE link should land. Says nothing about whether the code exists beyond the
 * landing page: an unknown code lands on /offers like any other. The storefront attaches the code to
 * the cart itself (POST /store/cart/codes), so this needs no cart.
 */
export async function linkTarget(code: unknown, db: Q = getOrdersDbPool(), now = new Date()): Promise<{ path: string }> {
  const clean = normaliseCode(code)
  if (!CODE_PATTERN.test(clean)) return { path: "/offers" }
  try {
    const { rows } = await db.query(
      `SELECT v.rules FROM offers.codes k
         JOIN offers.campaigns c ON c.id = k.campaign_id
         JOIN offers.campaign_versions v ON v.id = c.live_version_id
        WHERE k.code = $1 AND k.disabled_at IS NULL AND c.status = 'live' AND c.access = 'code'
          AND (c.ends_at IS NULL OR c.ends_at > $2) AND (k.ends_at IS NULL OR k.ends_at > $2)`,
      [clean, now]
    )
    if (!rows.length) return { path: "/offers" }
    const rules = rows[0].rules as OfferRules
    const product = rules.conditions.find((x) => x.type === "product_in_cart") as any
    const bundle = rules.conditions.find((x) => x.type === "bundle") as any
    const handles = await handlesFor(db, product ? [product] : bundle ? bundle.slots : [])
    return { path: handles.length === 1 ? `/shop/${handles[0]}` : "/shop" }
  } catch {
    return { path: "/offers" }
  }
}

/** On sign-in, a guest cart's codes move with its lines into the customer's cart. */
export async function moveCartCodes(c: Q, fromCartId: string, toCartId: string): Promise<void> {
  await c.query(
    `INSERT INTO offers.cart_codes (cart_id, code_id, source, channel, applied_at)
     SELECT $2::uuid, code_id, source, channel, applied_at FROM offers.cart_codes WHERE cart_id = $1::uuid
     ON CONFLICT (cart_id, code_id) DO NOTHING`,
    [fromCartId, toCartId]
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
              c.total_limit, c.per_customer_limit, c.gift_allocation, c.discount_budget_paise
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
    // Held and confirmed money both count, so retries, failed payments and races never overspend.
    if (c.discount_budget_paise !== null && a.discountPaise > 0 && (usage.discountPaise ?? 0) + a.discountPaise > Number(c.discount_budget_paise)) return null

    // Phase 3: the code is rechecked under the campaign lock (held above), so a single-use code can
    // never be redeemed twice, even by two carts paying at the same moment.
    let channel: string | null = null
    if (a.codeId) {
      const { rows: k } = await client.query(
        `SELECT k.kind, k.customer_id, k.max_uses, k.starts_at, k.ends_at, k.disabled_at,
                (SELECT count(*) FROM offers.redemptions r
                  WHERE r.code_id = k.id AND (r.status = 'confirmed' OR (r.status = 'held' AND r.expires_at > $2)))::int AS used
           FROM offers.codes k WHERE k.id = $1::uuid AND k.campaign_id = $3::uuid`,
        [a.codeId, input.now, a.campaignId]
      )
      const code = k[0]
      if (!code || code.disabled_at) return null
      if (code.starts_at && input.now < new Date(code.starts_at)) return null
      if (code.ends_at && input.now >= new Date(code.ends_at)) return null
      if (code.max_uses !== null && code.used + 1 > Number(code.max_uses)) return null
      if (code.kind === "assigned" && code.customer_id !== input.customerId) return null
      channel = a.channel ?? null
    }

    const held = input.paymentMethod === "razorpay"
    const { rows: ins } = await client.query(
      `INSERT INTO offers.redemptions
         (campaign_id, version_id, order_id, customer_id, phone, status, expires_at, applications,
          gift_units, gift_list_paise, discount_paise, delivery_waived_paise, snapshot${a.codeId ? ", code_id, channel" : ""})
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13${a.codeId ? ", $14::uuid, $15" : ""})
       RETURNING id::text`,
      [
        a.campaignId, a.versionId, input.orderId, input.customerId, input.phone,
        held ? "held" : "confirmed",
        held ? new Date(input.now.getTime() + hold * 60_000) : null,
        a.applications, units, a.giftListPaise, a.discountPaise, a.deliveryWaivedPaise ?? 0,
        JSON.stringify(a),
        ...(a.codeId ? [a.codeId, channel] : []),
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

/** Every product handle a product group reaches (sizes, products, pillars or sub-groups). */
async function handlesFor(db: Q, groups: { variantIds?: string[]; productHandles?: string[]; pillarIds?: string[]; subgroupIds?: string[] }[]): Promise<string[]> {
  if (!groups.length) return []
  const all = (k: "variantIds" | "productHandles" | "pillarIds" | "subgroupIds") => groups.flatMap((g) => g[k] ?? [])
  const { rows } = await db.query(
    `SELECT DISTINCT p.handle FROM product p
      WHERE p.deleted_at IS NULL AND (
            p.handle = ANY($1::text[])
         OR p.id IN (SELECT v.product_id FROM product_variant v WHERE v.id = ANY($2::text[]))
         OR p.id IN (SELECT pp.product_id FROM pranajiva.product_placements pp
                      WHERE pp.pillar_id::text = ANY($3::text[]) OR pp.subgroup_id::text = ANY($4::text[])))`,
    [all("productHandles"), all("variantIds"), all("pillarIds"), all("subgroupIds")]
  )
  return rows.map((r) => r.handle).filter(Boolean).sort()
}

/**
 * Public, visible offers for the storefront: what is live now, with its products and reward.
 * Wording is always conditional ("10% off when you buy 2"): an offer never becomes a product's price,
 * so nothing here feeds structured data or the Merchant feed as a price.
 */
export async function publicOffers(db: Q = getOrdersDbPool(), now = new Date()) {
  if (!(await switchOn("offers", db))) return []
  const campaigns = await loadLiveCampaigns(db, now)
  if (!campaigns.length) return []
  const usage = await loadUsage(db, campaigns.map((c) => c.id), { customerId: null, phone: null }, now)
  const gifts = await giftInfo(db, campaigns)
  const out = []
  for (const c of campaigns) {
    // Code-only offers are private: never listed, never badged, never given a public page.
    if (c.access === "code") continue
    const u = usage.get(c.id)!
    if (c.totalLimit !== null && u.redemptions >= c.totalLimit) continue
    if (c.giftAllocation !== null && u.giftUnits >= c.giftAllocation) continue
    if (c.discountBudgetPaise != null && (u.discountPaise ?? 0) >= c.discountBudgetPaise) continue
    const product = c.rules.conditions.find((x) => x.type === "product_in_cart") as any
    const value = c.rules.conditions.find((x) => x.type === "cart_value") as any
    const bundle = c.rules.conditions.find((x) => x.type === "bundle") as any
    /* Every product that qualifies, as handles, so a page can say "this product has an offer" without
       knowing how the condition was written (sizes, products, pillars, sub-groups or bundle slots). */
    const handles = await handlesFor(db, product ? [product] : bundle ? bundle.slots : [])
    const w = c.rules.reward
    const giftTitle = (id: string) => gifts.get(id)?.title ?? "a gift"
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
      indexable: c.seoIndexable,
      /** Who it is for, in plain words ("first orders only"); "" = everyone. */
      audience: describeAudience(c.rules.audience),
      /** The same, as rule types ("first_order", "referred_friend", …), for the shop to decide where to mention it. */
      audienceTypes: (c.rules.audience ?? []).map((a) => a.type),
      qualifying: product
        ? { variantIds: product.variantIds ?? [], productHandles: product.productHandles ?? [], pillarIds: product.pillarIds ?? [], subgroupIds: product.subgroupIds ?? [], minQty: product.minQty }
        : null,
      bundle: bundle ? { slots: bundle.slots.map((s: any) => ({ label: s.label ?? null, qty: s.qty })) } : null,
      minSpendPaise: value ? value.minPaise : null,
      reward: {
        type: w.type,
        summary: describeReward(c.rules, giftTitle),
        choice: w.type === "free_items" ? w.choice : "all",
        per: w.type === "free_items" || w.type === "money_off" ? w.per : "order",
        items: giftVariantIds(c.rules)
          .map((id) => {
            const qty =
              w.type === "free_items"
                ? w.items.find((i) => i.variantId === id)?.qty ?? 1
                : w.type === "tiered"
                  ? w.tiers.flatMap((t) => (t.reward.type === "free_items" ? t.reward.items : [])).find((i) => i.variantId === id)?.qty ?? 1
                  : 1
            return { ...gifts.get(id), qty }
          })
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

/**
 * The link an Instagram DM may carry for an offer, checked at the moment of sending (Phase 3, owner
 * decision 5). null whenever the offer must not be advertised: Offers switched off, the campaign not
 * live (draft, paused, ended, scheduled, expired) or exhausted (limit, free-item allocation or budget),
 * or a code offer with no public code that can still be used. The DM then goes without the offer line.
 */
export async function offerLinkFor(offerCampaignId: string | null | undefined, channel = "instagram", db: Q = getOrdersDbPool(), now = new Date()): Promise<string | null> {
  if (!offerCampaignId) return null
  try {
    if (!(await switchOn("offers", db))) return null
    const campaigns = await loadLiveCampaigns(db, now)
    const c = campaigns.find((x) => x.id === offerCampaignId)
    if (!c) return null
    const usage = (await loadUsage(db, [c.id], { customerId: null, phone: null }, now)).get(c.id)
    if (displayStatus(c, now, usage) !== "live") return null
    const { rows: meta } = await db.query(`SELECT ref, utm_campaign FROM offers.campaigns WHERE id = $1::uuid`, [c.id])
    const tag = meta[0]?.utm_campaign || meta[0]?.ref || null
    if (c.access !== "code") return offerPageLink(meta[0].ref, { channel, utmCampaign: tag })
    const { rows } = await db.query(
      `SELECT k.code FROM offers.codes k
        WHERE k.campaign_id = $1::uuid AND k.kind = 'public' AND k.customer_id IS NULL AND k.disabled_at IS NULL
          AND (k.starts_at IS NULL OR k.starts_at <= $2) AND (k.ends_at IS NULL OR k.ends_at > $2)
          AND (k.max_uses IS NULL OR k.max_uses > (SELECT count(*) FROM offers.redemptions r
                 WHERE r.code_id = k.id AND (r.status = 'confirmed' OR (r.status = 'held' AND r.expires_at > $2))))
        ORDER BY (k.channel = $3) DESC NULLS LAST, k.max_uses IS NULL DESC, k.created_at
        LIMIT 1`,
      [c.id, now, channel]
    )
    return rows.length ? shareLink(rows[0].code, { channel, utmCampaign: tag }) : null
  } catch {
    return null
  }
}
