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
import { giftInfo, lineFacts, loadUsage, OfferError } from "./store"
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
    const s = input.settings
    const { rows } = await c.query(
      `INSERT INTO offers.campaigns
         (ref, name, title, description, terms, starts_at, ends_at, priority, combinable, require_sign_in, prepaid_only,
          total_limit, per_customer_limit, gift_allocation, show_home, show_listing, show_product, show_cart, show_landing,
          utm_campaign, est_shipping_paise, draft_rules, created_by, updated_by, discount_budget_paise, seo_indexable)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$23,$24,$25)
       RETURNING id::text`,
      [
        ref, s.name.trim(), s.title ?? "", s.description ?? "", s.terms ?? "", s.startsAt ?? null, s.endsAt ?? null,
        s.priority ?? 100, s.combinable ?? false, s.requireSignIn ?? false, s.prepaidOnly ?? false,
        s.totalLimit ?? null, s.perCustomerLimit ?? null, s.giftAllocation ?? null,
        s.showHome ?? false, s.showListing ?? true, s.showProduct ?? true, s.showCart ?? true, s.showLanding ?? true,
        s.utmCampaign ?? null, s.estShippingPaise ?? null, JSON.stringify(input.rules ?? emptyRules()), actor,
        s.discountBudgetPaise ?? null, s.seoIndexable ?? false,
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
    const s = input.settings
    await c.query(
      `UPDATE offers.campaigns SET
         name=$2, title=$3, description=$4, terms=$5, starts_at=$6, ends_at=$7, priority=$8, combinable=$9,
         require_sign_in=$10, prepaid_only=$11, total_limit=$12, per_customer_limit=$13, gift_allocation=$14,
         show_home=$15, show_listing=$16, show_product=$17, show_cart=$18, show_landing=$19, utm_campaign=$20,
         est_shipping_paise=$21, draft_rules=$22, updated_by=$23, discount_budget_paise=$24, seo_indexable=$25,
         updated_at=NOW()
       WHERE id=$1::uuid`,
      [
        input.id, s.name.trim(), s.title ?? "", s.description ?? "", s.terms ?? "", s.startsAt ?? null, s.endsAt ?? null,
        s.priority ?? 100, s.combinable ?? false, s.requireSignIn ?? false, s.prepaidOnly ?? false,
        s.totalLimit ?? null, s.perCustomerLimit ?? null, s.giftAllocation ?? null,
        s.showHome ?? false, s.showListing ?? true, s.showProduct ?? true, s.showCart ?? true, s.showLanding ?? true,
        s.utmCampaign ?? null, s.estShippingPaise ?? null, JSON.stringify(input.rules ?? {}), actor,
        s.discountBudgetPaise ?? null, s.seoIndexable ?? false,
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
  }
  const now = new Date()
  const merchandisePaise = cartItems.reduce((s, i) => s + i.qty * i.unitPricePaise, 0)
  const deliveryPaise =
    Number.isInteger(input.deliveryPaise) && (input.deliveryPaise as number) >= 0
      ? (input.deliveryPaise as number)
      : await deliveryFor("pranajiva", null, cartItems.map((i) => ({ qty: i.qty, unit_price_paise: i.unitPricePaise })))
  const evaluation = evaluateOffers(await lineFacts(db, cartItems), [campaign], {
    now,
    signedIn: input.signedIn ?? false,
    paymentMethod: input.paymentMethod ?? null,
    usage: await loadUsage(db, [c.id], { customerId: null, phone: null }, now),
    choices: new Map(),
    gifts: await giftInfo(db, [campaign]),
    deliveryPaise,
  })
  const deliveryCharged = deliveryPaise - evaluation.deliveryWaivedPaise
  return {
    problems: [],
    evaluation,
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
