import { getOrdersDbPool } from "../orders/db"
import { audit, isActiveOpsUser, requirePermission, hasPermission } from "../ops-auth"
import {
  validateRules,
  emptyRules,
  giftVariantIds,
  type FreeItemsReward,
  type OfferRules,
  type ProductGroup,
  type TierReward,
} from "./catalogue"
import { displayStatus, evaluateOffers } from "./evaluate"
import { randomInt, randomUUID } from "crypto"
import { shareLink } from "./links"
import { CODE_PATTERN, customerFacts, customerPhone, giftInfo, lineFacts, loadUsage, normaliseCode, OfferError } from "./store"
import { deliveryFor } from "../orders/cart"

/**
 * Campaign management for OPS. Who may do what:
 *   any active OPS user      create and edit drafts, see reports and margin checks
 *   offers.publish           publish (a draft or new rules), pause, resume, end
 *   offers.margin_override   publish despite a negative estimated margin, with a reason
 *
 * A discount at or above the high-discount warning level (30% unless changed in OPS) is a warning the
 * publisher confirms, never a block and never anything a customer sees.
 *
 * Publishing freezes the draft rules into a numbered version; orders and redemptions point at the
 * version they used, so editing the draft later never rewrites what a customer was given.
 * Nothing here can make a campaign live except publish, and nothing activates on its own.
 */

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }

async function inTx<T>(fn: (c: Q) => Promise<T>): Promise<T> {
  const client = await getOrdersDbPool().connect()
  try {
    await client.query("BEGIN")
    const out = await fn(client)
    await client.query("COMMIT")
    return out
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

async function activeUser(email: string): Promise<string> {
  const e = (email ?? "").trim().toLowerCase()
  if (!e || !(await isActiveOpsUser(e))) throw new OfferError("not_authorised", "Your OPS account is not active, so nothing was changed.", 403)
  return e
}

async function event(c: Q, campaignId: string, ev: string, actor: string, detail?: string | null) {
  await c.query(
    `INSERT INTO offers.campaign_events (campaign_id, event, detail, actor) VALUES ($1::uuid, $2, $3, $4)`,
    [campaignId, ev, detail ?? null, actor]
  )
}

export interface CampaignSettings {
  name: string
  title?: string
  description?: string
  terms?: string
  startsAt?: string | null
  endsAt?: string | null
  priority?: number
  combinable?: boolean
  requireSignIn?: boolean
  prepaidOnly?: boolean
  totalLimit?: number | null
  perCustomerLimit?: number | null
  giftAllocation?: number | null
  showHome?: boolean
  showListing?: boolean
  showProduct?: boolean
  showCart?: boolean
  showLanding?: boolean
  utmCampaign?: string | null
  estShippingPaise?: number | null
  /** Most money the campaign may take off across all orders; null = no budget. */
  discountBudgetPaise?: number | null
  /** Whether the public offer page may be indexed by search engines. Off unless chosen. */
  seoIndexable?: boolean
  /** automatic (default): every eligible cart. code: only carts holding one of its codes or links. */
  access?: "automatic" | "code"
  /** Listed in the Google Merchant Center promotions feed while it qualifies. Off unless chosen. */
  merchantPromotion?: boolean
}

/** A code-only offer is never indexed: its page would advertise an offer most visitors cannot get. */
function normalised(s: CampaignSettings): CampaignSettings {
  const access = s.access === "code" ? "code" : "automatic"
  return { ...s, access, seoIndexable: access === "code" ? false : s.seoIndexable ?? false, merchantPromotion: s.merchantPromotion === true }
}

const REF_RE = /^[a-z0-9][a-z0-9-]{1,47}$/

function checkSettings(s: CampaignSettings): string[] {
  const p: string[] = []
  if (!s.name?.trim()) p.push("Give the campaign a name.")
  const nn = (v: unknown, min: number) => v === null || v === undefined || (Number.isInteger(v) && (v as number) >= min)
  if (!nn(s.totalLimit, 0)) p.push("Total orders limit must be a whole number, or empty.")
  if (!nn(s.perCustomerLimit, 1)) p.push("Per-customer limit must be 1 or more, or empty.")
  if (!nn(s.giftAllocation, 0)) p.push("Gift allocation must be a whole number, or empty.")
  if (!nn(s.estShippingPaise, 0)) p.push("Estimated shipping must be ₹0 or more, or empty.")
  if (!nn(s.discountBudgetPaise, 0)) p.push("The discount budget must be ₹0 or more, or empty.")
  if (s.priority !== undefined && !Number.isInteger(s.priority)) p.push("Priority must be a whole number.")
  const start = s.startsAt ? new Date(s.startsAt) : null
  const end = s.endsAt ? new Date(s.endsAt) : null
  if (start && isNaN(start.getTime())) p.push("The start date is not a date.")
  if (end && isNaN(end.getTime())) p.push("The end date is not a date.")
  if (start && end && end <= start) p.push("The offer must end after it starts.")
  if (s.utmCampaign && !/^[a-z0-9_-]{1,64}$/i.test(s.utmCampaign)) p.push("The campaign tag may use letters, numbers, - and _ only.")
  if (s.access !== undefined && s.access !== "automatic" && s.access !== "code") p.push("Choose who gets the offer: everyone who qualifies, or only people with a code or link.")
  return p
}

export async function createDraft(input: { actorEmail: string; ref: string; settings: CampaignSettings; rules?: unknown }): Promise<{ id: string }> {
  const actor = await activeUser(input.actorEmail)
  const ref = (input.ref ?? "").trim().toLowerCase()
  if (!REF_RE.test(ref)) throw new OfferError("bad_ref", "The link name must be 2–48 lowercase letters, numbers or dashes, starting with a letter or number.")
  const problems = checkSettings(input.settings)
  if (problems.length) throw new OfferError("invalid", problems.join(" "))
  return inTx(async (c) => {
    const { rows: clash } = await c.query(`SELECT 1 FROM offers.campaigns WHERE ref = $1`, [ref])
    if (clash.length) throw new OfferError("ref_taken", "That link name is already used by another campaign (links are permanent).")
    const s = normalised(input.settings)
    const { rows } = await c.query(
      `INSERT INTO offers.campaigns
         (ref, name, title, description, terms, starts_at, ends_at, priority, combinable, require_sign_in, prepaid_only,
          total_limit, per_customer_limit, gift_allocation, show_home, show_listing, show_product, show_cart, show_landing,
          utm_campaign, est_shipping_paise, draft_rules, created_by, updated_by, discount_budget_paise, seo_indexable,
          access, merchant_promotion)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$23,$24,$25,$26,$27)
       RETURNING id::text`,
      [
        ref, s.name.trim(), s.title ?? "", s.description ?? "", s.terms ?? "", s.startsAt ?? null, s.endsAt ?? null,
        s.priority ?? 100, s.combinable ?? false, s.requireSignIn ?? false, s.prepaidOnly ?? false,
        s.totalLimit ?? null, s.perCustomerLimit ?? null, s.giftAllocation ?? null,
        s.showHome ?? false, s.showListing ?? true, s.showProduct ?? true, s.showCart ?? true, s.showLanding ?? true,
        s.utmCampaign ?? null, s.estShippingPaise ?? null, JSON.stringify(input.rules ?? emptyRules()), actor,
        s.discountBudgetPaise ?? null, s.seoIndexable ?? false, s.access, s.merchantPromotion,
      ]
    )
    await event(c, rows[0].id, "created", actor)
    return { id: rows[0].id }
  })
}

/**
 * Saves settings and draft rules. Settings (dates, limits, where it shows) apply immediately, even
 * to a live campaign — they are operational controls. Rule changes on a live campaign wait in the
 * draft until published.
 */
export async function saveDraft(input: { actorEmail: string; id: string; settings: CampaignSettings; rules: unknown }): Promise<void> {
  const actor = await activeUser(input.actorEmail)
  const problems = checkSettings(input.settings)
  if (problems.length) throw new OfferError("invalid", problems.join(" "))
  await inTx(async (c) => {
    const { rows } = await c.query(`SELECT status FROM offers.campaigns WHERE id = $1::uuid FOR UPDATE`, [input.id])
    if (!rows.length) throw new OfferError("not_found", "No such campaign.", 404)
    if (rows[0].status === "ended") throw new OfferError("ended", "An ended campaign cannot be changed. Create a new one.")
    const live = rows[0].status !== "draft"
    /* Limits, dates and combinability change who gets a gift: on a live campaign they need the publish permission. */
    if (live) await requirePermission(actor, "offers.publish", c)
    const s = normalised(input.settings)
    await c.query(
      `UPDATE offers.campaigns SET
         name=$2, title=$3, description=$4, terms=$5, starts_at=$6, ends_at=$7, priority=$8, combinable=$9,
         require_sign_in=$10, prepaid_only=$11, total_limit=$12, per_customer_limit=$13, gift_allocation=$14,
         show_home=$15, show_listing=$16, show_product=$17, show_cart=$18, show_landing=$19, utm_campaign=$20,
         est_shipping_paise=$21, draft_rules=$22, updated_by=$23, discount_budget_paise=$24, seo_indexable=$25,
         access=$26, merchant_promotion=$27, updated_at=NOW()
       WHERE id=$1::uuid`,
      [
        input.id, s.name.trim(), s.title ?? "", s.description ?? "", s.terms ?? "", s.startsAt ?? null, s.endsAt ?? null,
        s.priority ?? 100, s.combinable ?? false, s.requireSignIn ?? false, s.prepaidOnly ?? false,
        s.totalLimit ?? null, s.perCustomerLimit ?? null, s.giftAllocation ?? null,
        s.showHome ?? false, s.showListing ?? true, s.showProduct ?? true, s.showCart ?? true, s.showLanding ?? true,
        s.utmCampaign ?? null, s.estShippingPaise ?? null, JSON.stringify(input.rules ?? {}), actor,
        s.discountBudgetPaise ?? null, s.seoIndexable ?? false, s.access, s.merchantPromotion,
      ]
    )
    await audit(c, actor, "offers.save", { kind: "campaign", id: input.id }, { live })
    await event(c, input.id, "saved", actor, live ? "settings changed on a live campaign" : null)
  })
}

/* ── settings ─────────────────────────────────────────────────────────────────────────────────── */

export interface OfferSettings {
  /** A discount at or above this share of the qualifying purchase is flagged in OPS (basis points). */
  highDiscountWarnBps: number
}

const DEFAULT_SETTINGS: OfferSettings = { highDiscountWarnBps: 3000 }

export async function getOfferSettings(db: Q = getOrdersDbPool()): Promise<OfferSettings> {
  try {
    const { rows } = await db.query(`SELECT high_discount_warn_bps FROM offers.settings WHERE brand = 'pranajiva'`)
    const n = Number(rows[0]?.high_discount_warn_bps)
    return { highDiscountWarnBps: Number.isInteger(n) && n > 0 ? n : DEFAULT_SETTINGS.highDiscountWarnBps }
  } catch {
    return DEFAULT_SETTINGS
  }
}

export async function saveOfferSettings(input: { actorEmail: string; highDiscountWarnBps: number }): Promise<OfferSettings> {
  const actor = await requirePermission(input.actorEmail, "offers.publish")
  const bps = input.highDiscountWarnBps
  if (!Number.isInteger(bps) || bps < 100 || bps > 10000) {
    throw new OfferError("invalid", "The warning level must be a whole percentage from 1% to 100%.")
  }
  return inTx(async (c) => {
    await c.query(
      `INSERT INTO offers.settings (brand, high_discount_warn_bps, updated_by, updated_at) VALUES ('pranajiva', $1, $2, NOW())
       ON CONFLICT (brand) DO UPDATE SET high_discount_warn_bps = EXCLUDED.high_discount_warn_bps,
              updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [bps, actor]
    )
    await audit(c, actor, "offers.settings", { kind: "offers_settings", id: "pranajiva" }, { highDiscountWarnBps: bps })
    return { highDiscountWarnBps: bps }
  })
}

/* ── margin ───────────────────────────────────────────────────────────────────────────────────── */

export interface MarginCheck {
  /** Lowest qualifying revenue minus discount, qualifying product cost, gift cost and estimated shipping. */
  marginPaise: number | null
  revenuePaise: number | null
  /** Money the offer takes off in that worst case. */
  discountPaise: number
  /** The discount as a share of the qualifying purchase, in basis points; null when there is no revenue. */
  discountBps: number | null
  productCostPaise: number | null
  giftCostPaise: number | null
  giftListPaise: number
  shippingPaise: number | null
  /** At or above the warning level: shown in OPS and confirmed at publish. Never a checkout failure. */
  highDiscount: boolean
  highDiscountWarnBps: number
  level: "ok" | "warning" | "critical"
  messages: string[]
}

interface Cheapest {
  price: number | null
  cost: number | null
  missing: string[]
}

/** The cheapest priced size a product group reaches, with its manufacturing cost (null = unknown). */
async function cheapestIn(db: Q, g: ProductGroup): Promise<Cheapest> {
  const { rows } = await db.query(
    `SELECT v.id,
            (SELECT ma.amount FROM product_variant_money_amount pv JOIN money_amount ma ON ma.id = pv.money_amount_id
              WHERE pv.variant_id = v.id AND ma.price_list_id IS NULL AND ma.deleted_at IS NULL
              ORDER BY ma.region_id NULLS LAST LIMIT 1) AS price,
            pranajiva.estimate_unit_cost(v.id) AS cost
       FROM product_variant v JOIN product p ON p.id = v.product_id
      WHERE v.deleted_at IS NULL AND p.deleted_at IS NULL AND (
            v.id = ANY($1::text[]) OR p.handle = ANY($2::text[])
         OR p.id IN (SELECT pp.product_id FROM pranajiva.product_placements pp
                      WHERE pp.pillar_id::text = ANY($3::text[]) OR pp.subgroup_id::text = ANY($4::text[])))`,
    [g.variantIds ?? [], g.productHandles ?? [], g.pillarIds ?? [], g.subgroupIds ?? []]
  )
  const priced = rows.filter((r) => r.price !== null).sort((a, b) => Number(a.price) - Number(b.price) || String(a.id).localeCompare(String(b.id)))
  if (!priced.length) return { price: null, cost: null, missing: [] }
  const unit = priced[0].cost?.totalPaise
  return {
    price: Number(priced[0].price),
    cost: unit === null || unit === undefined ? null : Number(unit),
    missing: priced[0].cost?.missing ?? [],
  }
}

interface Gifted {
  list: number
  cost: number | null
  messages: string[]
}

async function giftCosts(db: Q, w: FreeItemsReward): Promise<Gifted> {
  const messages: string[] = []
  let cost: number | null = 0
  let list = 0
  const items = w.choice === "one" ? w.items.slice(0, 1) : w.items
  for (const it of items) {
    const { rows } = await db.query(
      `SELECT pranajiva.estimate_unit_cost($1) AS cost,
              (SELECT ma.amount FROM product_variant_money_amount pv JOIN money_amount ma ON ma.id = pv.money_amount_id
                WHERE pv.variant_id = $1 AND ma.price_list_id IS NULL AND ma.deleted_at IS NULL
                ORDER BY ma.region_id NULLS LAST LIMIT 1) AS price`,
      [it.variantId]
    )
    list += Number(rows[0]?.price ?? 0) * it.qty
    const unit = rows[0]?.cost?.totalPaise
    if (unit === null || unit === undefined) {
      cost = null
      messages.push(`Manufacturing cost of a free item is not known yet (missing: ${(rows[0]?.cost?.missing ?? []).join(", ") || "costs"}).`)
    } else if (cost !== null) cost += Number(unit) * it.qty
  }
  if (w.choice === "one" && w.items.length > 1) messages.push("Checked against the first choice of gift.")
  return { list, cost, messages }
}

/** Money a simple reward takes off one qualifying purchase of `revenue`. */
function discountFor(r: TierReward | { type: "set_price"; pricePaise: number }, revenue: number): number {
  if (r.type === "set_price") return Math.max(0, revenue - r.pricePaise)
  if (r.type !== "money_off") return 0
  let d = r.kind === "percent" ? Math.floor((revenue * (r.percentBps ?? 0)) / 10000) : r.amountPaise ?? 0
  if (r.kind === "percent" && r.rounding === "rupee_up") d = Math.ceil((revenue * (r.percentBps ?? 0)) / 1_000_000) * 100
  if (r.kind === "percent" && r.rounding === "rupee_down") d = Math.floor((revenue * (r.percentBps ?? 0)) / 1_000_000) * 100
  if (r.capPaise) d = Math.min(d, r.capPaise)
  return Math.min(d, revenue)
}

/**
 * The worst case for one application: the cheapest way to qualify, against the discount, the cost of
 * making what was bought, the free items and estimated shipping. Tiered offers are checked at each
 * tier's threshold and the worst tier is reported. Unknown costs are named, never taken as zero.
 */
export async function marginCheck(rules: OfferRules, estShippingPaise: number | null, db: Q = getOrdersDbPool()): Promise<MarginCheck> {
  const messages: string[] = []
  const { highDiscountWarnBps } = await getOfferSettings(db)
  const product = rules.conditions.find((c) => c.type === "product_in_cart")
  const value = rules.conditions.find((c) => c.type === "cart_value")
  const bundle = rules.conditions.find((c) => c.type === "bundle")

  let revenue: number | null = null
  let productCost: number | null = null
  let unitPrice: number | null = null
  let unitCost: number | null = null
  if (product && product.type === "product_in_cart") {
    const ch = await cheapestIn(db, product)
    if (ch.price === null) messages.push("No qualifying size has a price.")
    else {
      unitPrice = ch.price
      unitCost = ch.cost
      revenue = ch.price * product.minQty
      if (ch.cost === null) messages.push(`Manufacturing cost of the qualifying product is not known yet (missing: ${ch.missing.join(", ") || "costs"}).`)
      else productCost = ch.cost * product.minQty
    }
  }
  if (bundle && bundle.type === "bundle") {
    let rev = 0
    let cost: number | null = 0
    for (const [i, slot] of bundle.slots.entries()) {
      const ch = await cheapestIn(db, slot)
      if (ch.price === null) {
        messages.push(`Bundle slot ${i + 1} has no priced size.`)
        rev = NaN
        continue
      }
      rev += ch.price * slot.qty
      if (ch.cost === null) {
        cost = null
        messages.push(`Manufacturing cost in bundle slot ${i + 1} is not known yet (missing: ${ch.missing.join(", ") || "costs"}).`)
      } else if (cost !== null) cost += ch.cost * slot.qty
    }
    if (Number.isFinite(rev)) {
      revenue = rev
      productCost = cost
    }
  }
  if (value && value.type === "cart_value") revenue = Math.max(revenue ?? 0, value.minPaise)
  if (value && !product && !bundle) messages.push("For a minimum-spend offer, the basket's own manufacturing cost is not included.")

  /* Each scenario: what is bought, and what the offer gives for it. */
  type Scenario = { revenue: number | null; productCost: number | null; discount: number; gifts: FreeItemsReward[]; label: string | null }
  const scenarios: Scenario[] = []
  const w = rules.reward
  if (w.type === "tiered") {
    w.tiers.forEach((t, i) => {
      const given = w.mode === "highest" ? [t.reward] : w.tiers.slice(0, i + 1).map((x) => x.reward)
      let rev: number | null
      let cost: number | null
      if (w.measure === "cart_value") {
        rev = Math.max(revenue ?? 0, t.min)
        cost = productCost !== null && rev === revenue ? productCost : null
      } else {
        rev = unitPrice === null ? null : unitPrice * t.min
        cost = unitCost === null ? null : unitCost * t.min
      }
      let left = rev ?? 0
      let discount = 0
      for (const r of given) {
        const d = discountFor(r, left)
        discount += d
        left -= d
      }
      scenarios.push({ revenue: rev, productCost: cost, discount, gifts: given.filter((r): r is FreeItemsReward => r.type === "free_items"), label: `Tier ${i + 1}` })
    })
    if (w.measure === "cart_value" && !product && !bundle) {
      /* Basket cost is unknown either way; said once above. */
    }
  } else {
    scenarios.push({
      revenue,
      productCost,
      discount: revenue === null ? 0 : w.type === "money_off" || w.type === "set_price" ? discountFor(w, revenue) : 0,
      gifts: w.type === "free_items" ? [w] : [],
      label: null,
    })
  }
  if (w.type === "free_delivery" || (w.type === "tiered" && w.tiers.some((t) => t.reward.type === "free_delivery"))) {
    messages.push("Free delivery waives the customer's delivery charge; your own shipping cost is counted as before. Delivery is free on every order today, so it changes nothing until a charge is set.")
  }
  if (estShippingPaise === null) messages.push("Estimated shipping is not entered.")

  /* Work out each scenario and keep the worst: a known loss first, then the lowest margin, then the
     largest share taken off. */
  let worst: (MarginCheck & { label: string | null }) | null = null
  for (const sc of scenarios) {
    let giftCost: number | null = 0
    let giftList = 0
    const giftMessages: string[] = []
    for (const g of sc.gifts) {
      const r = await giftCosts(db, g)
      giftList += r.list
      giftCost = giftCost === null || r.cost === null ? null : giftCost + r.cost
      giftMessages.push(...r.messages)
    }
    const known = sc.revenue !== null && sc.productCost !== null && giftCost !== null && estShippingPaise !== null
    const margin = known ? sc.revenue! - sc.discount - sc.productCost! - giftCost! - estShippingPaise! : null
    const discountBps = sc.revenue ? Math.round((sc.discount * 10000) / sc.revenue) : null
    const cand = {
      marginPaise: margin, revenuePaise: sc.revenue, discountPaise: sc.discount, discountBps,
      productCostPaise: sc.productCost, giftCostPaise: giftCost, giftListPaise: giftList, shippingPaise: estShippingPaise,
      highDiscount: discountBps !== null && discountBps >= highDiscountWarnBps, highDiscountWarnBps,
      level: "ok" as MarginCheck["level"], messages: giftMessages, label: sc.label,
    }
    const rank = (m: typeof cand) => [m.marginPaise !== null && m.marginPaise < 0 ? 0 : 1, m.marginPaise ?? Infinity, -(m.discountBps ?? 0)]
    if (!worst) worst = cand
    else {
      const a = rank(cand)
      const b = rank(worst)
      if (a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && a[2] < b[2])))) worst = cand
    }
  }
  const out = worst!
  const all = [...messages, ...out.messages]
  if (out.giftListPaise > (out.revenuePaise ?? 0) && out.revenuePaise !== null) all.push("The free items' shop price is higher than the qualifying purchase.")
  const where = out.label ? ` (${out.label})` : ""
  if (out.highDiscount) {
    all.unshift(
      `Takes ${(out.discountBps! / 100).toFixed(1)}% off the qualifying purchase${where} — at or above the ${(highDiscountWarnBps / 100).toFixed(0)}% warning level.`
    )
  }
  const known = out.marginPaise !== null
  let level: MarginCheck["level"] = known && !out.highDiscount ? "ok" : "warning"
  if (out.marginPaise !== null && out.marginPaise < 0) {
    level = "critical"
    all.unshift(`Estimated margin is negative: ₹${(out.marginPaise / 100).toFixed(2)} per qualifying order${where}.`)
  }
  const { label: _label, ...rest } = out
  return { ...rest, level, messages: Array.from(new Set(all)) }
}

/* ── lifecycle ────────────────────────────────────────────────────────────────────────────────── */

/**
 * Publish the draft rules as the next version and make the campaign live (or keep it paused if it
 * is paused). A negative estimated margin needs offers.margin_override and a reason; unknown costs
 * are warnings only. Gift stock never matters.
 */
export async function publish(input: {
  actorEmail: string
  id: string
  overrideNote?: string | null
  /** The publisher has seen the high-discount warning and is publishing anyway. */
  acknowledgeHighDiscount?: boolean
}): Promise<{ version: number; margin: MarginCheck }> {
  const actor = await requirePermission(input.actorEmail, "offers.publish")
  return inTx(async (c) => {
    const { rows } = await c.query(`SELECT * FROM offers.campaigns WHERE id = $1::uuid FOR UPDATE`, [input.id])
    const camp = rows[0]
    if (!camp) throw new OfferError("not_found", "No such campaign.", 404)
    if (camp.status === "ended") throw new OfferError("ended", "An ended campaign cannot be published again. Create a new one.")
    const problems = validateRules(camp.draft_rules)
    if (problems.length) throw new OfferError("invalid", problems.join(" "))
    const rules = camp.draft_rules as OfferRules

    const gifts = giftVariantIds(rules)
    const { rows: found } = await c.query(
      `SELECT v.id FROM product_variant v JOIN product p ON p.id = v.product_id
        WHERE v.id = ANY($1::text[]) AND v.deleted_at IS NULL AND p.deleted_at IS NULL`,
      [gifts]
    )
    if (found.length !== new Set(gifts).size) throw new OfferError("invalid", "A free item's size no longer exists.")

    const margin = await marginCheck(rules, camp.est_shipping_paise === null ? null : Number(camp.est_shipping_paise), c)
    let override: string | null = null
    if (margin.level === "critical") {
      const note = (input.overrideNote ?? "").trim()
      if (!(await hasPermission(actor, "offers.margin_override", c))) {
        throw new OfferError("margin_negative", `${margin.messages[0]} Publishing needs the "Override margin warnings" permission.`, 409)
      }
      if (note.length < 5) throw new OfferError("margin_reason", `${margin.messages[0]} Give a reason to publish anyway.`, 409)
      override = note
    }
    if (margin.highDiscount && !input.acknowledgeHighDiscount) {
      throw new OfferError("high_discount", `${margin.messages[0]} Confirm to publish.`, 409)
    }

    const { rows: v } = await c.query(
      `INSERT INTO offers.campaign_versions (campaign_id, version, rules, published_by)
       VALUES ($1::uuid, COALESCE((SELECT max(version) FROM offers.campaign_versions WHERE campaign_id = $1::uuid), 0) + 1, $2, $3)
       RETURNING id::text, version`,
      [input.id, JSON.stringify(rules), actor]
    )
    await c.query(
      `UPDATE offers.campaigns SET live_version_id = $2::uuid,
              status = CASE WHEN status = 'paused' THEN 'paused' ELSE 'live' END,
              margin_override_by = $3, margin_override_at = CASE WHEN $3::text IS NULL THEN NULL ELSE NOW() END,
              margin_override_note = $4, updated_by = $5, updated_at = NOW()
        WHERE id = $1::uuid`,
      [input.id, v[0].id, override ? actor : null, override, actor]
    )
    await audit(c, actor, "offers.publish", { kind: "campaign", id: input.id }, { version: v[0].version, margin, override, acknowledgedHighDiscount: margin.highDiscount })
    await event(c, input.id, "published", actor, `Version ${v[0].version}${override ? ` (margin override: ${override})` : ""}`)
    return { version: Number(v[0].version), margin }
  })
}

export async function setStatus(input: { actorEmail: string; id: string; to: "paused" | "live" | "ended" }): Promise<void> {
  const actor = await requirePermission(input.actorEmail, "offers.publish")
  await inTx(async (c) => {
    const { rows } = await c.query(`SELECT status, live_version_id FROM offers.campaigns WHERE id = $1::uuid FOR UPDATE`, [input.id])
    if (!rows.length) throw new OfferError("not_found", "No such campaign.", 404)
    const from = rows[0].status
    const ok =
      (input.to === "paused" && from === "live") ||
      (input.to === "live" && from === "paused") ||
      (input.to === "ended" && (from === "live" || from === "paused"))
    if (!ok) {
      throw new OfferError(
        "bad_transition",
        from === "draft" ? "This campaign has never been published, so there is nothing to pause or end." : `A ${from} campaign cannot be set to ${input.to}.`,
        409
      )
    }
    await c.query(`UPDATE offers.campaigns SET status = $2, updated_by = $3, updated_at = NOW() WHERE id = $1::uuid`, [input.id, input.to, actor])
    await audit(c, actor, `offers.${input.to === "live" ? "resume" : input.to === "paused" ? "pause" : "end"}`, { kind: "campaign", id: input.id })
    await event(c, input.id, input.to === "live" ? "resumed" : input.to, actor)
  })
}

/* ── report ───────────────────────────────────────────────────────────────────────────────────── */

export async function report(id: string, db: Q = getOrdersDbPool()) {
  const now = new Date()
  const { rows: cs } = await db.query(`SELECT * FROM offers.campaigns WHERE id = $1::uuid`, [id])
  const c = cs[0]
  if (!c) throw new OfferError("not_found", "No such campaign.", 404)

  const { rows: r } = await db.query(
    `SELECT
       count(*) FILTER (WHERE r.status = 'confirmed')::int AS confirmed,
       count(*) FILTER (WHERE r.status = 'held' AND r.expires_at > $2)::int AS held,
       count(*) FILTER (WHERE r.status = 'held' AND r.expires_at <= $2)::int AS lapsed,
       count(*) FILTER (WHERE r.status = 'released')::int AS released,
       COALESCE(sum(r.gift_units) FILTER (WHERE r.status = 'confirmed'), 0)::int AS units_confirmed,
       COALESCE(sum(r.gift_units) FILTER (WHERE r.status = 'held' AND r.expires_at > $2), 0)::int AS units_held,
       COALESCE(sum(r.gift_list_paise) FILTER (WHERE r.status = 'confirmed'), 0)::bigint AS gift_list_confirmed,
       COALESCE(sum(r.gift_cost_paise) FILTER (WHERE r.status = 'confirmed'), 0)::bigint AS gift_cost_known,
       count(*) FILTER (WHERE r.status = 'confirmed' AND r.gift_cost_paise IS NULL)::int AS gift_cost_unknown,
       COALESCE(sum(r.discount_paise) FILTER (WHERE r.status = 'confirmed'), 0)::bigint AS discount_confirmed,
       COALESCE(sum(r.discount_paise) FILTER (WHERE r.status = 'held' AND r.expires_at > $2), 0)::bigint AS discount_held,
       COALESCE(sum(r.delivery_waived_paise) FILTER (WHERE r.status = 'confirmed'), 0)::bigint AS delivery_waived,
       COALESCE(sum(o.subtotal_paise - o.discount_paise) FILTER (WHERE r.status = 'confirmed'), 0)::bigint AS revenue,
       count(*) FILTER (WHERE r.status = 'confirmed' AND o.status = 'delivered')::int AS delivered
       FROM offers.redemptions r JOIN orders.orders o ON o.id = r.order_id
      WHERE r.campaign_id = $1::uuid`,
    [id, now]
  )
  const s = r[0]
  const { rows: carts } = await db.query(
    `SELECT outcome, count(DISTINCT cart_id)::int AS n FROM offers.cart_daily WHERE campaign_id = $1::uuid GROUP BY 1`,
    [id]
  )
  /* Orders that arrived through this campaign's link (utm_campaign), whether or not they qualified. */
  const tag = c.utm_campaign || c.ref
  const { rows: attributed } = await db.query(
    `SELECT count(*)::int AS orders, COALESCE(sum(o.subtotal_paise - o.discount_paise), 0)::bigint AS revenue
       FROM orders.order_attribution a JOIN orders.orders o ON o.id = a.order_id
      WHERE o.brand = 'pranajiva' AND o.status <> 'cancelled'
        AND (lower(a.primary_utm_campaign) = lower($1) OR lower(a.assist_utm_campaign) = lower($1)
             OR lower(a.first_utm_campaign) = lower($1))`,
    [tag]
  ).catch(() => ({ rows: [{ orders: null, revenue: null }] }))

  const discountUsed = Number(s.discount_confirmed) + Number(s.discount_held)
  const budget = c.discount_budget_paise === null || c.discount_budget_paise === undefined ? null : Number(c.discount_budget_paise)
  const usage = { redemptions: s.confirmed + s.held, giftUnits: s.units_confirmed + s.units_held, discountPaise: discountUsed }
  const status = displayStatus(
    {
      status: c.status,
      startsAt: c.starts_at ? new Date(c.starts_at) : null,
      endsAt: c.ends_at ? new Date(c.ends_at) : null,
      totalLimit: c.total_limit,
      giftAllocation: c.gift_allocation,
      discountBudgetPaise: budget,
    },
    now,
    usage
  )
  return {
    status,
    qualifyingOrders: s.confirmed,
    pendingPayment: s.held,
    lapsedHolds: s.lapsed,
    cancelledRedemptions: s.released,
    giftsRedeemed: s.units_confirmed,
    giftsReserved: s.units_held,
    allocation: c.gift_allocation,
    allocationRemaining: c.gift_allocation === null ? null : Math.max(0, c.gift_allocation - usage.giftUnits),
    totalLimitRemaining: c.total_limit === null ? null : Math.max(0, c.total_limit - usage.redemptions),
    giftShopValuePaise: Number(s.gift_list_confirmed),
    giftCostPaise: Number(s.gift_cost_known),
    giftCostUnknownOrders: s.gift_cost_unknown,
    qualifyingRevenuePaise: Number(s.revenue),
    discountGivenPaise: Number(s.discount_confirmed),
    discountReservedPaise: Number(s.discount_held),
    discountBudgetPaise: budget,
    discountBudgetRemainingPaise: budget === null ? null : Math.max(0, budget - discountUsed),
    deliveryWaivedPaise: Number(s.delivery_waived),
    deliveredOrders: s.delivered,
    cartsEligible: carts.find((x) => x.outcome === "eligible")?.n ?? 0,
    cartsNear: carts.find((x) => x.outcome === "near")?.n ?? 0,
    attributedOrders: attributed[0]?.orders ?? null,
    attributedRevenuePaise: attributed[0]?.revenue === null ? null : Number(attributed[0]?.revenue ?? 0),
    utmCampaign: tag,
  }
}

/* ── cart simulator ───────────────────────────────────────────────────────────────────────────── */

/**
 * What a cart would get under this campaign's DRAFT rules and current settings, as if it were live
 * now — for OPS to check a campaign before publishing. Reads catalogue prices; writes nothing.
 */
export async function simulate(input: {
  id: string
  items: { variantId: string; qty: number }[]
  signedIn?: boolean
  paymentMethod?: "cod" | "razorpay" | null
  /** Delivery to test against; defaults to what the shop would charge this cart today. */
  deliveryPaise?: number | null
  /** A code of this campaign to test with. A code-only campaign without one is tested as if the shopper had one. */
  code?: string | null
  /** Test as this customer: their real order history, referrals and samples (read only). */
  customerId?: string | null
}) {
  const db = getOrdersDbPool()
  const { rows } = await db.query(`SELECT * FROM offers.campaigns WHERE id = $1::uuid`, [input.id])
  const c = rows[0]
  if (!c) throw new OfferError("not_found", "No such campaign.", 404)
  const problems = validateRules(c.draft_rules)
  if (problems.length) return { problems, evaluation: null }

  const items = input.items.filter((i) => i.variantId && Number.isInteger(i.qty) && i.qty > 0).slice(0, 30)
  const { rows: prices } = await db.query(
    `SELECT v.id,
            (SELECT ma.amount FROM product_variant_money_amount pv JOIN money_amount ma ON ma.id = pv.money_amount_id
              WHERE pv.variant_id = v.id AND ma.price_list_id IS NULL AND ma.deleted_at IS NULL
              ORDER BY ma.region_id NULLS LAST LIMIT 1) AS amount
       FROM product_variant v WHERE v.id = ANY($1::text[])`,
    [items.map((i) => i.variantId)]
  )
  const price = new Map<string, number>(prices.map((r) => [r.id, Number(r.amount ?? 0)]))
  const cartItems = items.map((i, n) => ({ id: `sim-${n}`, kind: "catalogue", refId: i.variantId, qty: i.qty, unitPricePaise: price.get(i.variantId) ?? 0 }))

  const campaign = {
    id: c.id, ref: c.ref, name: c.name, title: c.title, description: c.description, terms: c.terms,
    status: "live" as const,
    startsAt: null, endsAt: null,
    priority: Number(c.priority), combinable: c.combinable, requireSignIn: c.require_sign_in, prepaidOnly: c.prepaid_only,
    totalLimit: c.total_limit, perCustomerLimit: c.per_customer_limit, giftAllocation: c.gift_allocation,
    discountBudgetPaise: c.discount_budget_paise === null || c.discount_budget_paise === undefined ? null : Number(c.discount_budget_paise),
    versionId: "draft", version: 0, rules: c.draft_rules as OfferRules,
    access: (c.access === "code" ? "code" : "automatic") as "code" | "automatic",
  }
  const now = new Date()
  let codeNote: string | null = null
  const codes = new Map<string, { codeId: string; code: string; channel: string | null }>()
  if (campaign.access === "code") {
    const wanted = normaliseCode(input.code)
    if (wanted) {
      const { rows: k } = await db.query(
        `SELECT id::text, code, kind, customer_id, disabled_at FROM offers.codes WHERE code = $1 AND campaign_id = $2::uuid`,
        [wanted, c.id]
      )
      if (!k.length) codeNote = `${wanted} is not a code of this campaign, so the offer does not apply.`
      else if (k[0].disabled_at) codeNote = `${wanted} is disabled, so the offer does not apply.`
      else if (k[0].kind === "assigned" && k[0].customer_id !== (input.customerId ?? null)) codeNote = `${wanted} belongs to another customer, so the offer does not apply.`
      else codes.set(c.id, { codeId: k[0].id, code: k[0].code, channel: null })
    } else {
      codes.set(c.id, { codeId: "simulated", code: "SIMULATED", channel: null })
      codeNote = "Tested as if the shopper has one of this campaign's codes."
    }
  }
  const customerId = input.customerId ? String(input.customerId) : null
  const customer = customerId ? await customerFacts(db, customerId, await customerPhone(db, customerId)) : null
  const merchandisePaise = cartItems.reduce((s, i) => s + i.qty * i.unitPricePaise, 0)
  const deliveryPaise =
    Number.isInteger(input.deliveryPaise) && (input.deliveryPaise as number) >= 0
      ? (input.deliveryPaise as number)
      : await deliveryFor("pranajiva", null, cartItems.map((i) => ({ qty: i.qty, unit_price_paise: i.unitPricePaise })))
  const evaluation = evaluateOffers(await lineFacts(db, cartItems), [campaign], {
    now,
    signedIn: customerId ? true : input.signedIn ?? false,
    paymentMethod: input.paymentMethod ?? null,
    usage: await loadUsage(db, [c.id], { customerId, phone: customerId ? await customerPhone(db, customerId) : null }, now),
    codes,
    customer,
    choices: new Map(),
    gifts: await giftInfo(db, [campaign]),
    deliveryPaise,
  })
  const deliveryCharged = deliveryPaise - evaluation.deliveryWaivedPaise
  return {
    problems: [],
    evaluation,
    codeNote,
    customer: customer
      ? { paidOrders: customer.orders.length, pendingOrders: customer.pendingOrders, referred: customer.referred, paidFriends: customer.paidFriends, samplesDelivered: customer.samplesDelivered.length }
      : null,
    merchandisePaise,
    totals: {
      goodsPaise: merchandisePaise,
      discountPaise: evaluation.discountPaise,
      deliveryPaise: deliveryCharged,
      deliveryWaivedPaise: evaluation.deliveryWaivedPaise,
      /* Before wallet credit, which depends on the customer. */
      payablePaise: merchandisePaise - evaluation.discountPaise + deliveryCharged,
    },
    lines: cartItems.map((i) => ({
      variantId: i.refId,
      qty: i.qty,
      unitPricePaise: i.unitPricePaise,
      linePaise: i.qty * i.unitPricePaise,
      discountPaise: evaluation.lineDiscounts.find((d) => d.lineId === i.id)?.discountPaise ?? 0,
    })),
  }
}

/* ── Phase 3: codes and shared links ──────────────────────────────────────────────────────────── */

/** No 0/O, 1/I/L: generated codes are read aloud and typed from Instagram captions. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"

export function generateCode(prefix = "", length = 8): string {
  let out = normaliseCode(prefix).replace(/[^A-Z0-9]/g, "").slice(0, 8)
  /* At least 4 random characters after any prefix, so a prefix never makes codes guessable. */
  const target = Math.min(24, Math.max(length, out.length + 4))
  while (out.length < target) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
  return out
}

export interface NewCodes {
  actorEmail: string
  campaignId: string
  /** public: one reusable code (yours or generated). single_use: a batch, each usable once. assigned: one per customer. */
  kind: "public" | "single_use" | "assigned"
  code?: string | null
  prefix?: string | null
  count?: number | null
  customerIds?: string[] | null
  maxUses?: number | null
  channel?: string | null
  label?: string | null
  startsAt?: string | null
  endsAt?: string | null
}

const MAX_BATCH = 500

/** Who may add or switch off codes: anyone for a draft; offers.publish once the campaign has gone live. */
async function codeActor(c: Q, actorEmail: string, campaignId: string) {
  const actor = await activeUser(actorEmail)
  const { rows } = await c.query(`SELECT id::text, status, access, ref, utm_campaign FROM offers.campaigns WHERE id = $1::uuid FOR UPDATE`, [campaignId])
  const camp = rows[0]
  if (!camp) throw new OfferError("not_found", "No such campaign.", 404)
  if (camp.status !== "draft") await requirePermission(actor, "offers.publish", c)
  return { actor, camp }
}

export async function createCodes(input: NewCodes): Promise<{ codes: { id: string; code: string; link: string }[] }> {
  const kind = input.kind
  if (!["public", "single_use", "assigned"].includes(kind)) throw new OfferError("invalid", "Choose the kind of code.")
  const channel = input.channel ? String(input.channel).toLowerCase() : null
  if (channel && !/^[a-z0-9_-]{1,32}$/.test(channel)) throw new OfferError("invalid", "The channel may use lowercase letters, numbers, - and _ only (for example instagram).")
  const start = input.startsAt ? new Date(input.startsAt) : null
  const end = input.endsAt ? new Date(input.endsAt) : null
  if ((start && isNaN(start.getTime())) || (end && isNaN(end.getTime()))) throw new OfferError("invalid", "A code date is not a date.")
  if (start && end && end <= start) throw new OfferError("invalid", "The code must end after it starts.")
  const maxUses = input.maxUses === null || input.maxUses === undefined ? null : Number(input.maxUses)
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) throw new OfferError("invalid", "Uses per code must be 1 or more, or empty for no limit.")

  return inTx(async (c) => {
    const { actor, camp } = await codeActor(c, input.actorEmail, input.campaignId)
    if (camp.status === "ended") throw new OfferError("ended", "This campaign has ended. Create a new one.")
    if (camp.access !== "code") throw new OfferError("not_code", "Switch the campaign to “Only people with a code or link” and save it first.")

    type Row = { code: string; customerId: string | null; maxUses: number | null }
    const rows: Row[] = []
    if (kind === "public") {
      const custom = normaliseCode(input.code)
      if (custom && !CODE_PATTERN.test(custom)) throw new OfferError("invalid", "A code is 4–24 letters and numbers (spaces and dashes are ignored).")
      rows.push({ code: custom || generateCode(input.prefix ?? "", 8), customerId: null, maxUses })
    } else if (kind === "single_use") {
      const n = Number(input.count)
      if (!Number.isInteger(n) || n < 1 || n > MAX_BATCH) throw new OfferError("invalid", `Make between 1 and ${MAX_BATCH} single-use codes at a time.`)
      for (let i = 0; i < n; i++) rows.push({ code: generateCode(input.prefix ?? "", 10), customerId: null, maxUses: 1 })
    } else {
      const ids = Array.from(new Set((input.customerIds ?? []).map((x) => String(x).trim()).filter(Boolean)))
      if (!ids.length || ids.length > MAX_BATCH) throw new OfferError("invalid", `Choose between 1 and ${MAX_BATCH} customers.`)
      /* Read only: the Customers module stays as it is; codes just point at customer ids. */
      const { rows: found } = await c.query(`SELECT id FROM customer WHERE id = ANY($1::text[]) AND deleted_at IS NULL`, [ids])
      const known = new Set(found.map((r) => r.id))
      const missing = ids.filter((x) => !known.has(x))
      if (missing.length) throw new OfferError("invalid", `${missing.length} of the chosen customers could not be found. Nothing was created.`)
      for (const id of ids) rows.push({ code: generateCode(input.prefix ?? "", 10), customerId: id, maxUses: maxUses ?? 1 })
    }

    const batchId = rows.length > 1 ? randomUUID() : null
    const out: { id: string; code: string; link: string }[] = []
    for (const r of rows) {
      let code = r.code
      for (let attempt = 0; ; attempt++) {
        const { rows: ins } = await c.query(
          `INSERT INTO offers.codes (campaign_id, code, kind, customer_id, max_uses, channel, label, batch_id, starts_at, ends_at, created_by)
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid, $9, $10, $11)
           ON CONFLICT (code) DO NOTHING RETURNING id::text`,
          [camp.id, code, kind, r.customerId, r.maxUses, channel, input.label ?? null, batchId, start, end, actor]
        )
        if (ins.length) {
          out.push({ id: ins[0].id, code, link: shareLink(code, { channel, utmCampaign: camp.utm_campaign || camp.ref }) })
          break
        }
        if (kind === "public" && normaliseCode(input.code)) throw new OfferError("code_taken", `${code} is already used. Choose another code.`)
        if (attempt > 5) throw new OfferError("invalid", "Could not make unique codes. Try a shorter prefix.")
        code = generateCode(input.prefix ?? "", 10)
      }
    }
    await audit(c, actor, "offers.codes_create", { kind: "campaign", id: camp.id }, { kind, count: out.length, channel, batchId })
    await event(c, camp.id, "codes_created", actor, `${out.length} ${kind.replace("_", "-")} code${out.length === 1 ? "" : "s"}${channel ? ` for ${channel}` : ""}`)
    return { codes: out }
  })
}

/** Switches a code (or a whole batch) off for good. Carts holding it lose the offer on their next read. */
export async function disableCodes(input: { actorEmail: string; campaignId: string; codeIds?: string[]; batchId?: string | null }): Promise<{ disabled: number }> {
  return inTx(async (c) => {
    const { actor, camp } = await codeActor(c, input.actorEmail, input.campaignId)
    const ids = (input.codeIds ?? []).filter(Boolean)
    if (!ids.length && !input.batchId) throw new OfferError("invalid", "Choose the codes to switch off.")
    const { rowCount } = await c.query(
      `UPDATE offers.codes SET disabled_at = NOW(), disabled_by = $4
        WHERE campaign_id = $1::uuid AND disabled_at IS NULL
          AND (id::text = ANY($2::text[]) OR ($3::uuid IS NOT NULL AND batch_id = $3::uuid))`,
      [camp.id, ids, input.batchId ?? null, actor]
    )
    await audit(c, actor, "offers.codes_disable", { kind: "campaign", id: camp.id }, { count: rowCount ?? 0, batchId: input.batchId ?? null })
    await event(c, camp.id, "codes_disabled", actor, `${rowCount ?? 0} code${rowCount === 1 ? "" : "s"} switched off`)
    return { disabled: rowCount ?? 0 }
  })
}

/** Codes of a campaign with their uses, newest first, for the Codes & links tab. */
export async function listCodes(campaignId: string, db: Q = getOrdersDbPool(), now = new Date()) {
  const { rows: camp } = await db.query(`SELECT ref, utm_campaign FROM offers.campaigns WHERE id = $1::uuid`, [campaignId])
  if (!camp.length) throw new OfferError("not_found", "No such campaign.", 404)
  const { rows } = await db.query(
    `SELECT k.id::text, k.code, k.kind, k.customer_id, k.max_uses, k.channel, k.label, k.batch_id::text,
            k.starts_at, k.ends_at, k.disabled_at, k.created_by, k.created_at,
            NULLIF(trim(concat_ws(' ', cu.first_name, cu.last_name)), '') AS customer_name,
            count(r.id) FILTER (WHERE r.status = 'confirmed')::int AS orders,
            count(r.id) FILTER (WHERE r.status = 'held' AND r.expires_at > $2)::int AS pending,
            COALESCE(sum(r.discount_paise) FILTER (WHERE r.status = 'confirmed'), 0)::bigint AS discount
       FROM offers.codes k
       LEFT JOIN customer cu ON cu.id = k.customer_id
       LEFT JOIN offers.redemptions r ON r.code_id = k.id
      WHERE k.campaign_id = $1::uuid
      GROUP BY k.id, cu.first_name, cu.last_name
      ORDER BY k.created_at DESC, k.code
      LIMIT 2000`,
    [campaignId, now]
  )
  const tag = camp[0].utm_campaign || camp[0].ref
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    kind: r.kind as "public" | "single_use" | "assigned",
    customerId: r.customer_id,
    customerName: r.customer_name,
    maxUses: r.max_uses === null ? null : Number(r.max_uses),
    channel: r.channel,
    label: r.label,
    batchId: r.batch_id,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    disabledAt: r.disabled_at,
    createdBy: r.created_by,
    createdAt: r.created_at,
    orders: r.orders,
    pending: r.pending,
    discountPaise: Number(r.discount),
    link: shareLink(r.code, { channel: r.channel, utmCampaign: tag }),
  }))
}

/**
 * Uses by code and by channel, with new vs returning buyers. A buyer is new when they had no genuine
 * PranaJiva order (same rule as the Customers tab) before this one, matched by account or mobile.
 * Offer cost = discount + free items at cost + delivery waived; profit only where every cost is known.
 */
export async function codeReport(campaignId: string, db: Q = getOrdersDbPool()) {
  const { rows } = await db.query(
    `WITH used AS (
       SELECT r.code_id, k.code, COALESCE(r.channel, 'direct') AS channel, o.id AS order_id, o.created_at, o.customer_id,
              right(regexp_replace(COALESCE(o.address->>'phone', ''), '\\D', '', 'g'), 10) AS phone,
              (o.subtotal_paise - o.discount_paise) AS revenue, r.discount_paise, r.gift_cost_paise, r.gift_units,
              r.delivery_waived_paise
         FROM offers.redemptions r
         JOIN orders.orders o ON o.id = r.order_id
         LEFT JOIN offers.codes k ON k.id = r.code_id
        WHERE r.campaign_id = $1::uuid AND r.status = 'confirmed'
     ), judged AS (
       SELECT u.*,
              NOT EXISTS (
                SELECT 1 FROM orders.orders p
                 WHERE p.brand = 'pranajiva' AND p.id <> u.order_id AND p.created_at < u.created_at
                   AND p.payment_status = 'paid' AND p.status <> 'cancelled'
                   AND NOT EXISTS (SELECT 1 FROM seo.order_exclusions e WHERE e.order_id = p.id AND e.restored_at IS NULL)
                   AND (p.customer_id = u.customer_id
                        OR (length(u.phone) = 10 AND right(regexp_replace(COALESCE(p.address->>'phone', ''), '\\D', '', 'g'), 10) = u.phone))
              ) AS is_new,
              (SELECT sum(i.qty * (pranajiva.estimate_unit_cost(i.ref_id)->>'totalPaise')::bigint)
                 FROM orders.order_items i WHERE i.order_id = u.order_id AND i.kind = 'catalogue') AS goods_cost,
              (SELECT bool_and(pranajiva.estimate_unit_cost(i.ref_id)->>'totalPaise' IS NOT NULL)
                 FROM orders.order_items i WHERE i.order_id = u.order_id AND i.kind = 'catalogue') AS goods_cost_known
         FROM used u
     )
     SELECT code, channel, GROUPING(code)::int AS g_code, GROUPING(channel)::int AS g_channel, count(*)::int AS orders,
            count(*) FILTER (WHERE is_new)::int AS new_buyers,
            sum(revenue)::bigint AS revenue, sum(discount_paise)::bigint AS discount,
            sum(delivery_waived_paise)::bigint AS delivery_waived,
            sum(gift_cost_paise)::bigint AS gift_cost,
            bool_and(gift_cost_paise IS NOT NULL OR COALESCE(gift_units, 0) = 0) AS gift_cost_known,
            sum(goods_cost)::bigint AS goods_cost, bool_and(COALESCE(goods_cost_known, false)) AS goods_cost_known
       FROM judged
      GROUP BY GROUPING SETS ((code, channel), (channel), ())
      ORDER BY code NULLS FIRST, channel NULLS FIRST`,
    [campaignId]
  )
  const shape = (r: any) => {
    const orders = Number(r.orders)
    const newBuyers = Number(r.new_buyers)
    const giftKnown = r.gift_cost_known !== false
    const offerCost = Number(r.discount ?? 0) + Number(r.delivery_waived ?? 0) + (giftKnown ? Number(r.gift_cost ?? 0) : 0)
    const costsKnown = giftKnown && r.goods_cost_known === true
    return {
      orders,
      newBuyers,
      returningBuyers: orders - newBuyers,
      revenuePaise: Number(r.revenue ?? 0),
      discountPaise: Number(r.discount ?? 0),
      offerCostPaise: giftKnown ? offerCost : null,
      costPerNewBuyerPaise: giftKnown && newBuyers > 0 ? Math.round(offerCost / newBuyers) : null,
      /* Revenue after discount, less goods at cost, free items at cost and delivery waived. */
      profitPaise: costsKnown ? Number(r.revenue ?? 0) - Number(r.goods_cost ?? 0) - Number(r.gift_cost ?? 0) - Number(r.delivery_waived ?? 0) : null,
    }
  }
  return {
    total: shape(rows.find((r) => r.g_code === 1 && r.g_channel === 1) ?? { orders: 0, new_buyers: 0 }),
    byChannel: rows.filter((r) => r.g_code === 1 && r.g_channel === 0).map((r) => ({ channel: r.channel, ...shape(r) })),
    byCode: rows.filter((r) => r.g_code === 0).map((r) => ({ code: r.code ?? "—", channel: r.channel, ...shape(r) })),
  }
}
