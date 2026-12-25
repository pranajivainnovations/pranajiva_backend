import { getOrdersDbPool } from "../orders/db"
import { audit, isActiveOpsUser, requirePermission, hasPermission } from "../ops-auth"
import { validateRules, emptyRules, type OfferRules } from "./catalogue"
import { displayStatus, evaluateOffers } from "./evaluate"
import { giftInfo, lineFacts, loadUsage, OfferError } from "./store"

/**
 * Campaign management for OPS. Who may do what:
 *   any active OPS user      create and edit drafts, see reports and margin checks
 *   offers.publish           publish (a draft or new rules), pause, resume, end
 *   offers.margin_override   publish despite a negative estimated margin, with a reason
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
          utm_campaign, est_shipping_paise, draft_rules, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$23)
       RETURNING id::text`,
      [
        ref, s.name.trim(), s.title ?? "", s.description ?? "", s.terms ?? "", s.startsAt ?? null, s.endsAt ?? null,
        s.priority ?? 100, s.combinable ?? false, s.requireSignIn ?? false, s.prepaidOnly ?? false,
        s.totalLimit ?? null, s.perCustomerLimit ?? null, s.giftAllocation ?? null,
        s.showHome ?? false, s.showListing ?? true, s.showProduct ?? true, s.showCart ?? true, s.showLanding ?? true,
        s.utmCampaign ?? null, s.estShippingPaise ?? null, JSON.stringify(input.rules ?? emptyRules()), actor,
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
         est_shipping_paise=$21, draft_rules=$22, updated_by=$23, updated_at=NOW()
       WHERE id=$1::uuid`,
      [
        input.id, s.name.trim(), s.title ?? "", s.description ?? "", s.terms ?? "", s.startsAt ?? null, s.endsAt ?? null,
        s.priority ?? 100, s.combinable ?? false, s.requireSignIn ?? false, s.prepaidOnly ?? false,
        s.totalLimit ?? null, s.perCustomerLimit ?? null, s.giftAllocation ?? null,
        s.showHome ?? false, s.showListing ?? true, s.showProduct ?? true, s.showCart ?? true, s.showLanding ?? true,
        s.utmCampaign ?? null, s.estShippingPaise ?? null, JSON.stringify(input.rules ?? {}), actor,
      ]
    )
    await audit(c, actor, "offers.save", { kind: "campaign", id: input.id }, { live })
    await event(c, input.id, "saved", actor, live ? "settings changed on a live campaign" : null)
  })
}

/* ── margin ───────────────────────────────────────────────────────────────────────────────────── */

export interface MarginCheck {
  /** Lowest qualifying revenue minus qualifying product cost, gift cost and estimated shipping. */
  marginPaise: number | null
  revenuePaise: number | null
  productCostPaise: number | null
  giftCostPaise: number | null
  giftListPaise: number
  shippingPaise: number | null
  level: "ok" | "warning" | "critical"
  messages: string[]
}

/**
 * The worst case for one application: the cheapest way to qualify, against the cost of making what
 * was bought plus the gifts, plus estimated shipping. Unknown costs are named, never taken as zero.
 */
export async function marginCheck(rules: OfferRules, estShippingPaise: number | null, db: Q = getOrdersDbPool()): Promise<MarginCheck> {
  const messages: string[] = []
  const product = rules.conditions.find((c) => c.type === "product_in_cart") as any
  const value = rules.conditions.find((c) => c.type === "cart_value") as any

  let revenue: number | null = null
  let productCost: number | null = null
  if (product) {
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
      [product.variantIds ?? [], product.productHandles ?? [], product.pillarIds ?? [], product.subgroupIds ?? []]
    )
    const priced = rows.filter((r) => r.price !== null)
    if (!priced.length) messages.push("No qualifying size has a price.")
    else {
      const cheapest = priced.sort((a, b) => Number(a.price) - Number(b.price))[0]
      revenue = Number(cheapest.price) * product.minQty
      const unit = cheapest.cost?.totalPaise
      if (unit === null || unit === undefined) messages.push(`Manufacturing cost of the qualifying product is not known yet (missing: ${(cheapest.cost?.missing ?? []).join(", ") || "costs"}).`)
      else productCost = Number(unit) * product.minQty
    }
  }
  if (value) revenue = Math.max(revenue ?? 0, value.minPaise)
  if (value && !product) messages.push("For a minimum-spend offer, the basket's own manufacturing cost is not included.")

  let giftCost: number | null = 0
  let giftList = 0
  const items = rules.reward.choice === "one" ? rules.reward.items.slice(0, 1) : rules.reward.items
  for (const it of items) {
    const { rows } = await db.query(
      `SELECT pranajiva.estimate_unit_cost($1) AS cost,
              (SELECT ma.amount FROM product_variant_money_amount pv JOIN money_amount ma ON ma.id = pv.money_amount_id
                WHERE pv.variant_id = $1 AND ma.price_list_id IS NULL AND ma.deleted_at IS NULL
                ORDER BY ma.region_id NULLS LAST LIMIT 1) AS price`,
      [it.variantId]
    )
    giftList += Number(rows[0]?.price ?? 0) * it.qty
    const unit = rows[0]?.cost?.totalPaise
    if (unit === null || unit === undefined) {
      giftCost = null
      messages.push(`Manufacturing cost of a free item is not known yet (missing: ${(rows[0]?.cost?.missing ?? []).join(", ") || "costs"}).`)
    } else if (giftCost !== null) giftCost += Number(unit) * it.qty
  }
  if (rules.reward.choice === "one" && rules.reward.items.length > 1) messages.push("Checked against the first choice of gift.")
  if (estShippingPaise === null) messages.push("Estimated shipping is not entered.")
  if (giftList > (revenue ?? 0) && revenue !== null) messages.push("The free items' shop price is higher than the qualifying purchase.")

  const known = revenue !== null && productCost !== null && giftCost !== null && estShippingPaise !== null
  const margin = known ? revenue! - productCost! - giftCost! - estShippingPaise! : null
  let level: MarginCheck["level"] = known ? "ok" : "warning"
  if (margin !== null && margin < 0) {
    level = "critical"
    messages.unshift(`Estimated margin is negative: ₹${(margin / 100).toFixed(2)} per qualifying order.`)
  }
  return {
    marginPaise: margin, revenuePaise: revenue, productCostPaise: productCost, giftCostPaise: giftCost,
    giftListPaise: giftList, shippingPaise: estShippingPaise, level, messages,
  }
}

/* ── lifecycle ────────────────────────────────────────────────────────────────────────────────── */

/**
 * Publish the draft rules as the next version and make the campaign live (or keep it paused if it
 * is paused). A negative estimated margin needs offers.margin_override and a reason; unknown costs
 * are warnings only. Gift stock never matters.
 */
export async function publish(input: { actorEmail: string; id: string; overrideNote?: string | null }): Promise<{ version: number; margin: MarginCheck }> {
  const actor = await requirePermission(input.actorEmail, "offers.publish")
  return inTx(async (c) => {
    const { rows } = await c.query(`SELECT * FROM offers.campaigns WHERE id = $1::uuid FOR UPDATE`, [input.id])
    const camp = rows[0]
    if (!camp) throw new OfferError("not_found", "No such campaign.", 404)
    if (camp.status === "ended") throw new OfferError("ended", "An ended campaign cannot be published again. Create a new one.")
    const problems = validateRules(camp.draft_rules)
    if (problems.length) throw new OfferError("invalid", problems.join(" "))
    const rules = camp.draft_rules as OfferRules

    const gifts = rules.reward.items.map((i) => i.variantId)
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
    await audit(c, actor, "offers.publish", { kind: "campaign", id: input.id }, { version: v[0].version, margin, override })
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

  const usage = { redemptions: s.confirmed + s.held, giftUnits: s.units_confirmed + s.units_held }
  const status = displayStatus(
    {
      status: c.status,
      startsAt: c.starts_at ? new Date(c.starts_at) : null,
      endsAt: c.ends_at ? new Date(c.ends_at) : null,
      totalLimit: c.total_limit,
      giftAllocation: c.gift_allocation,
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
    versionId: "draft", version: 0, rules: c.draft_rules as OfferRules,
  }
  const now = new Date()
  const evaluation = evaluateOffers(await lineFacts(db, cartItems), [campaign], {
    now,
    signedIn: input.signedIn ?? false,
    paymentMethod: input.paymentMethod ?? null,
    usage: await loadUsage(db, [c.id], { customerId: null, phone: null }, now),
    choices: new Map(),
    gifts: await giftInfo(db, [campaign]),
  })
  return { problems: [], evaluation, merchandisePaise: cartItems.reduce((s, i) => s + i.qty * i.unitPricePaise, 0) }
}
