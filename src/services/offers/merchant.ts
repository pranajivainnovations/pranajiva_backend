import { deliveryFor } from "../orders/cart"
import { getOrdersDbPool } from "../orders/db"
import type { OfferRules, ProductGroup } from "./catalogue"
import { displayStatus } from "./evaluate"
import { loadUsage, switchOn } from "./store"

/**
 * Google Merchant Center promotions (Phase 3, owner decision 6). Built only from existing campaign
 * records, for campaigns an authorised person has ticked "List on Google" in OPS. Nothing here
 * changes a price, a product or any structured data; it describes an offer the checkout already gives.
 *
 * A campaign is listed only while it is live and not exhausted, and only when Google can be told the
 * truth about it in Google's own terms. Anything Google cannot express accurately (a set price, a
 * bundle, tiers, a capped percentage, an offer only for some customers, a payment-method condition,
 * single-use or personal codes, free delivery when delivery is already free) stays off the feed with
 * the reason shown in OPS. An offer that is in the feed but has just run out never blocks a purchase:
 * the checkout simply does not apply it, as with every other offer.
 *
 * Google's own limits checked here: long_title up to 60 characters, a generic code up to 20, an end
 * date no more than 183 days after the start, promotion_id letters, numbers, - and _ only.
 */

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }

export interface GooglePromotion {
  promotionId: string
  productApplicability: "ALL_PRODUCTS" | "SPECIFIC_PRODUCTS"
  offerType: "NO_CODE" | "GENERIC_CODE"
  genericRedemptionCode: string | null
  longTitle: string
  /** ISO start/end, joined by "/" in the feed. */
  startsAt: string
  endsAt: string
  itemIds: string[]
  minimumPurchaseAmount: string | null
  buyThisQuantity: number | null
  percentOff: number | null
  moneyOffAmount: string | null
  freeGiftItemId: string | null
  freeGiftDescription: string | null
  freeGiftValue: string | null
  finePrint: string | null
}

export interface MerchantCampaign {
  id: string
  ref: string
  version: number
  name: string
  title: string
  terms: string
  access: "automatic" | "code"
  requireSignIn: boolean
  prepaidOnly: boolean
  startsAt: Date | null
  endsAt: Date | null
  /** When the live version was published; the start Google is given when the campaign has no start date. */
  publishedAt: Date | null
}

export interface MerchantFacts {
  /** SKUs of the products each condition's group reaches (same SKUs as the product feed's ids). */
  skusFor: (g: ProductGroup) => string[]
  /** Free items: SKU, title and shop price of a variant. */
  variant: (variantId: string) => { sku: string | null; title: string; pricePaise: number | null } | undefined
  /** The campaign's usable codes. */
  codes: { code: string; kind: string; maxUses: number | null; customerId: string | null; endsAt: Date | null }[]
  /** Delivery costs nothing on any order, so free delivery is not a promotion. */
  deliveryAlwaysFree: boolean
}

const MAX_DAYS = 183
const inr = (paise: number) => `${(paise / 100).toFixed(2)} INR`

/** What Google would be told about one campaign, or why it cannot be listed. Pure. */
export function describeForGoogle(c: MerchantCampaign, rules: OfferRules, f: MerchantFacts): { promotion: GooglePromotion | null; problems: string[] } {
  const p: string[] = []
  const longTitle = (c.title || c.name).trim()
  if (longTitle.length > 60) p.push(`The customer title is ${longTitle.length} characters; Google allows 60.`)
  if (rules.audience?.length) p.push("Google promotions must be open to every shopper; this offer is only for some customers.")
  if (c.requireSignIn) p.push("Google promotions cannot require signing in.")
  if (c.prepaidOnly) p.push("Google promotions cannot depend on how the customer pays.")

  let offerType: GooglePromotion["offerType"] = "NO_CODE"
  let code: string | null = null
  if (c.access === "code") {
    const open = f.codes.filter((k) => k.kind === "public" && k.maxUses === null && !k.customerId)
    if (open.length !== 1) p.push("A code offer can be listed only with exactly one public, unlimited code.")
    else if (open[0].code.length > 20) p.push("Google allows codes of up to 20 characters.")
    else {
      offerType = "GENERIC_CODE"
      code = open[0].code
    }
  }

  const start = c.startsAt ?? c.publishedAt
  if (!c.endsAt) p.push(`Set an end date: Google needs one, no more than ${MAX_DAYS} days after the start.`)
  else if (start && c.endsAt.getTime() - start.getTime() > MAX_DAYS * 86_400_000) p.push(`Google allows promotions of up to ${MAX_DAYS} days; this one runs longer.`)

  let applicability: GooglePromotion["productApplicability"] = "ALL_PRODUCTS"
  let itemIds: string[] = []
  let minimum: string | null = null
  let buyQty: number | null = null
  for (const cond of rules.conditions) {
    if (cond.type === "cart_value") minimum = inr(cond.minPaise)
    else if (cond.type === "product_in_cart") {
      applicability = "SPECIFIC_PRODUCTS"
      itemIds = f.skusFor(cond)
      if (!itemIds.length) p.push("None of the qualifying products is in the Google product feed (no SKU).")
      if (cond.minQty > 1) buyQty = cond.minQty
    } else p.push("Bundles cannot be described to Google accurately.")
  }

  const out: Pick<GooglePromotion, "percentOff" | "moneyOffAmount" | "freeGiftItemId" | "freeGiftDescription" | "freeGiftValue"> = {
    percentOff: null, moneyOffAmount: null, freeGiftItemId: null, freeGiftDescription: null, freeGiftValue: null,
  }
  const r = rules.reward
  if (r.type === "money_off") {
    if (r.capPaise !== null) p.push("A capped discount cannot be described to Google accurately.")
    if (r.scope === "cart" && applicability === "SPECIFIC_PRODUCTS") p.push("The discount covers the whole bag but the offer needs particular products; Google cannot express that.")
    if (r.kind === "percent") {
      const bps = r.percentBps ?? 0
      if (bps % 100 !== 0) p.push("Google takes whole percentages only.")
      out.percentOff = Math.floor(bps / 100)
    } else {
      if (r.per !== "order") p.push("A fixed amount off each set cannot be described to Google accurately.")
      out.moneyOffAmount = inr(r.amountPaise ?? 0)
    }
  } else if (r.type === "free_items") {
    if (r.per !== "order") p.push("A free item per set cannot be described to Google accurately.")
    const gifts = r.items.map((i) => ({ ...i, v: f.variant(i.variantId) }))
    if (gifts.some((g) => !g.v)) p.push("A free item no longer exists.")
    else {
      const first = gifts[0]
      if (r.choice === "one" && gifts.length > 1) {
        out.freeGiftDescription = `Free choice of ${gifts.map((g) => g.v!.title).join(" or ")}`.slice(0, 1000)
      } else {
        out.freeGiftItemId = gifts.length === 1 && first.qty === 1 ? first.v!.sku : null
        out.freeGiftDescription = `Free ${gifts.map((g) => `${g.qty > 1 ? `${g.qty} × ` : ""}${g.v!.title}`).join(" + ")}`.slice(0, 1000)
        const value = gifts.reduce((s, g) => (s === null || g.v!.pricePaise === null ? null : s + g.v!.pricePaise * g.qty), 0 as number | null)
        out.freeGiftValue = value === null ? null : inr(value)
      }
    }
  } else if (r.type === "free_delivery") {
    p.push(f.deliveryAlwaysFree ? "Delivery is already free on every order, so Google would not accept free delivery as a promotion." : "Free delivery is listed through Merchant Center shipping settings, not promotions.")
  } else if (r.type === "set_price") p.push("A set price cannot be described to Google accurately.")
  else p.push("Tiered offers cannot be described to Google accurately.")

  if (p.length || !start || !c.endsAt) return { promotion: null, problems: p }
  const id = `pj_${c.ref.replace(/[^a-z0-9_-]/gi, "_").slice(0, 40)}_v${c.version}`
  return {
    problems: [],
    promotion: {
      promotionId: id,
      productApplicability: applicability,
      offerType,
      genericRedemptionCode: code,
      longTitle,
      startsAt: start.toISOString(),
      endsAt: c.endsAt.toISOString(),
      itemIds,
      minimumPurchaseAmount: minimum,
      buyThisQuantity: buyQty,
      ...out,
      finePrint: c.terms?.trim() ? c.terms.trim().slice(0, 2000) : null,
    },
  }
}

async function factsLoader(db: Q, campaignIds: string[]) {
  const { rows: variants } = await db.query(
    `SELECT v.id, v.sku, p.handle, p.status, concat_ws(' - ', p.title, NULLIF(v.title, 'Default')) AS title,
            (SELECT ma.amount FROM product_variant_money_amount pv JOIN money_amount ma ON ma.id = pv.money_amount_id
              WHERE pv.variant_id = v.id AND ma.price_list_id IS NULL AND ma.deleted_at IS NULL
              ORDER BY ma.region_id NULLS LAST LIMIT 1) AS price,
            COALESCE((SELECT array_agg(pp.pillar_id::text) FROM pranajiva.product_placements pp WHERE pp.product_id = p.id), '{}') AS pillars,
            COALESCE((SELECT array_agg(pp.subgroup_id::text) FROM pranajiva.product_placements pp WHERE pp.product_id = p.id AND pp.subgroup_id IS NOT NULL), '{}') AS subgroups
       FROM product_variant v JOIN product p ON p.id = v.product_id
      WHERE v.deleted_at IS NULL AND p.deleted_at IS NULL`
  )
  const { rows: codes } = campaignIds.length
    ? await db.query(
        `SELECT campaign_id::text, code, kind, max_uses, customer_id, ends_at FROM offers.codes
          WHERE campaign_id = ANY($1::uuid[]) AND disabled_at IS NULL AND (ends_at IS NULL OR ends_at > NOW())`,
        [campaignIds]
      )
    : { rows: [] as any[] }
  const byId = new Map(variants.map((v) => [v.id, v]))
  return {
    skusFor: (g: ProductGroup) =>
      Array.from(
        new Set(
          variants
            .filter((v) => v.status === "published" && v.sku)
            .filter(
              (v) =>
                g.variantIds?.includes(v.id) ||
                g.productHandles?.includes(v.handle) ||
                (g.pillarIds?.length && (v.pillars as string[]).some((x) => g.pillarIds!.includes(x))) ||
                (g.subgroupIds?.length && (v.subgroups as string[]).some((x) => g.subgroupIds!.includes(x)))
            )
            .map((v) => String(v.sku).trim())
        )
      ).sort(),
    variant: (id: string) => {
      const v = byId.get(id)
      return v ? { sku: v.sku ? String(v.sku).trim() : null, title: v.title, pricePaise: v.price === null ? null : Number(v.price) } : undefined
    },
    codesOf: (campaignId: string) =>
      codes
        .filter((k) => k.campaign_id === campaignId)
        .map((k) => ({ code: k.code, kind: k.kind, maxUses: k.max_uses === null ? null : Number(k.max_uses), customerId: k.customer_id, endsAt: k.ends_at ? new Date(k.ends_at) : null })),
  }
}

/** The smallest possible order is charged nothing: delivery is free on every order. */
async function deliveryIsFree(): Promise<boolean> {
  return (await deliveryFor("pranajiva", null, [{ qty: 1, unit_price_paise: 1 }])) === 0
}

export interface MerchantRow {
  campaignId: string
  name: string
  status: string
  listed: boolean
  problems: string[]
  promotion: GooglePromotion | null
}

/**
 * Every campaign ticked for Google, with what the feed says about it. The public feed is the listed
 * rows only. Reads only. The feed is empty while the Offers switch is off.
 */
export async function merchantPromotions(db: Q = getOrdersDbPool(), now = new Date()): Promise<{ rows: MerchantRow[]; promotions: GooglePromotion[] }> {
  let campaigns: any[] = []
  try {
    ;({ rows: campaigns } = await db.query(
      `SELECT c.*, c.id::text AS id, v.version, v.rules AS live_rules, v.published_at
         FROM offers.campaigns c LEFT JOIN offers.campaign_versions v ON v.id = c.live_version_id
        WHERE c.merchant_promotion AND c.brand = 'pranajiva'
        ORDER BY c.priority, c.created_at`
    ))
  } catch {
    return { rows: [], promotions: [] }
  }
  if (!campaigns.length) return { rows: [], promotions: [] }
  const on = await switchOn("offers", db)
  const facts = await factsLoader(db, campaigns.map((c) => c.id))
  const deliveryAlwaysFree = await deliveryIsFree()
  const usage = await loadUsage(db, campaigns.map((c) => c.id), { customerId: null, phone: null }, now)

  const rows: MerchantRow[] = campaigns.map((c) => {
    const startsAt = c.starts_at ? new Date(c.starts_at) : null
    const endsAt = c.ends_at ? new Date(c.ends_at) : null
    const budget = c.discount_budget_paise === null || c.discount_budget_paise === undefined ? null : Number(c.discount_budget_paise)
    const u = usage.get(c.id)
    const status = displayStatus(
      { status: c.status, startsAt, endsAt, totalLimit: c.total_limit, giftAllocation: c.gift_allocation, discountBudgetPaise: budget },
      now,
      u ? { redemptions: u.redemptions, giftUnits: u.giftUnits, discountPaise: u.discountPaise } : undefined
    )
    const rules = (c.live_rules ?? c.draft_rules) as OfferRules
    const { promotion, problems } = describeForGoogle(
      {
        id: c.id, ref: c.ref, version: Number(c.version ?? 0), name: c.name, title: c.title ?? "", terms: c.terms ?? "",
        access: c.access === "code" ? "code" : "automatic", requireSignIn: c.require_sign_in, prepaidOnly: c.prepaid_only,
        startsAt, endsAt, publishedAt: c.published_at ? new Date(c.published_at) : null,
      },
      rules,
      { skusFor: facts.skusFor, variant: facts.variant, codes: facts.codesOf(c.id), deliveryAlwaysFree }
    )
    const blocked = [...problems]
    if (!on) blocked.unshift("Offers are switched off, so nothing is listed.")
    /* Scheduled offers are listed ahead of their start, as Google expects; the dates carry the start. */
    if (status !== "live" && status !== "scheduled") blocked.unshift(`Not listed while the campaign is ${status}.`)
    return { campaignId: c.id, name: c.name, status, listed: !blocked.length && promotion !== null, problems: blocked, promotion }
  })
  return { rows, promotions: rows.filter((r) => r.listed).map((r) => r.promotion!) }
}
