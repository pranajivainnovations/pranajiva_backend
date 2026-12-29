/**
 * The offer catalogue: every condition and reward type the engine understands, and the one validator
 * every write goes through. A campaign is data — conditions plus a reward — built only from these
 * types. Adding a type is one entry here plus its evaluation in evaluate.ts; no campaign ever needs
 * code.
 *
 * Phase 1 (24 Dec 2026): free items for buying products (by size, product, pillar or sub-group) or for
 * reaching a spend, once per order or per qualifying set, all listed items or the customer's pick.
 *
 * Phase 2 (approved 28 Dec 2026), added beside Phase 1 so every stored rules document stays valid:
 *   - money_off      fixed ₹ or a percentage, on the qualifying items or the whole cart, optional cap
 *   - set_price      "any 3 for ₹799": each complete set is charged a fixed price
 *   - free_delivery  the brand's delivery charge waived for the order
 *   - tiered         thresholds, each with its own reward; the highest reached or all reached
 *   - bundle         a condition of slots ("one cleanser + one oil"), each filled from its own group
 *
 * Products are always chosen by id — size, product handle, pillar or sub-group — never by name.
 */

export interface ProductGroup {
  /** Any of these qualifies. Empty lists are ignored; at least one list must name something. */
  variantIds?: string[]
  productHandles?: string[]
  pillarIds?: string[]
  subgroupIds?: string[]
}

export interface ProductInCartCondition extends ProductGroup {
  type: "product_in_cart"
  /** Units of qualifying products needed for one application (one "set"). */
  minQty: number
}

export interface CartValueCondition {
  type: "cart_value"
  /**
   * Goods value needed: what the customer pays for goods after item discounts from offers applied
   * before this one, before delivery and wallet credit. Never counts this offer's own reward or any gift.
   */
  minPaise: number
}

export interface BundleSlot extends ProductGroup {
  /** What the slot is called on screen ("a cleanser"). */
  label?: string
  /** Units this slot needs in each set. */
  qty: number
}

export interface BundleCondition {
  type: "bundle"
  /** One set = every slot filled. A unit fills at most one slot of one set. */
  slots: BundleSlot[]
}

export type Condition = ProductInCartCondition | CartValueCondition | BundleCondition

export interface FreeItemsReward {
  type: "free_items"
  items: { variantId: string; qty: number }[]
  /** "all": every listed item is given. "one": the customer picks one (the first is preselected). */
  choice: "all" | "one"
  /** "order": once per order. "qualifying_unit": once per qualifying set. */
  per: "order" | "qualifying_unit"
  /** Most applications in one order; null = no limit beyond the campaign's own limits. */
  maxPerOrder: number | null
}

/** How a percentage is turned into paise. The default never rounds in anyone's favour beyond a paisa. */
export type Rounding = "paise" | "rupee_down" | "rupee_up"

export interface MoneyOffReward {
  type: "money_off"
  kind: "percent" | "fixed"
  /** Percent in basis points (1000 = 10%). Percent offers only. */
  percentBps?: number
  /** Fixed amount. Fixed offers only. */
  amountPaise?: number
  /** "qualifying": only the items that met the condition. "cart": every paid item. */
  scope: "qualifying" | "cart"
  /** Fixed offers: once per order, or once per qualifying set. Percent offers are per order. */
  per: "order" | "qualifying_unit"
  maxPerOrder: number | null
  /** Most this offer takes off one order; null = no cap. */
  capPaise: number | null
  /** Percent offers. Absent = "paise" (rounded down to the paisa). */
  rounding?: Rounding
}

export interface SetPriceReward {
  type: "set_price"
  /** What one complete set costs. A set that would cost more than its items is not discounted. */
  pricePaise: number
  maxPerOrder: number | null
}

export interface FreeDeliveryReward {
  type: "free_delivery"
}

/** What a tier can give: one simple reward each. */
export type TierReward = FreeItemsReward | MoneyOffReward | FreeDeliveryReward

export interface TieredReward {
  type: "tiered"
  /** "highest": only the highest tier reached. "cumulative": every tier reached, together. */
  mode: "highest" | "cumulative"
  /** What the thresholds measure: goods value (paise) or qualifying units. */
  measure: "cart_value" | "qualifying_units"
  /** Ascending, strictly increasing thresholds. */
  tiers: { min: number; reward: TierReward }[]
}

export type Reward = FreeItemsReward | MoneyOffReward | SetPriceReward | FreeDeliveryReward | TieredReward

/**
 * How units are picked into sets (set prices and bundles). Both are deterministic and named for what
 * they do — neither is claimed to be the best possible saving in every basket.
 *   higher_priced_first  the dearer units fill sets first (the larger saving on a fixed set price)
 *   lower_priced_first   the cheaper units fill sets first
 */
export type Matching = "higher_priced_first" | "lower_priced_first"

/**
 * Who an offer is for (Phase 3). Every audience rule in the list must hold. Checked against the
 * signed-in customer's own PranaJiva history when the cart is read and again at placement; a guest
 * never meets one and is asked to sign in, which checkout already does by mobile OTP.
 * "Genuine" orders follow the one rule OPS uses (crossfriend-ops src/lib/genuine-orders.ts):
 * paid, not cancelled, not excluded as a test.
 */
export type Audience =
  /** No genuine PranaJiva order and none waiting for payment, on this customer or this mobile. */
  | { type: "first_order" }
  /** At least minOrders genuine orders; optional spend and days since the last one (lapsed). */
  | { type: "returning"; minOrders: number; minSpendPaise?: number | null; minDaysSinceLast?: number | null; maxDaysSinceLast?: number | null }
  /** Joined through someone's referral and has no genuine PranaJiva order yet (the friend's reward). */
  | { type: "referred_friend" }
  /** Has referred at least minFriends people who went on to place a genuine PranaJiva order (the referrer's reward). */
  | { type: "referrer"; minFriends: number }
  /** A free sample reached them in the last withinDays days and they have not bought since it arrived. */
  | { type: "sample_delivered"; withinDays: number }
  /** Bought one of these products in a genuine order placed between minDays and maxDays ago (refills, reorders). */
  | ({ type: "bought_product"; minDays: number; maxDays: number } & ProductGroup)

export const AUDIENCE_TYPES: Record<Audience["type"], { label: string; help: string }> = {
  first_order: { label: "First order", help: "No paid PranaJiva order yet on this account or mobile." },
  returning: { label: "Returning customer", help: "Paid orders, spend and time since the last order." },
  referred_friend: { label: "Referred friend", help: "Joined through a referral and has not bought yet." },
  referrer: { label: "Referrer", help: "Has referred friends who went on to buy." },
  sample_delivered: { label: "Sample received", help: "A free sample arrived recently and they have not bought since." },
  bought_product: { label: "Bought a product", help: "Refill or reorder window after buying a product." },
}

export interface OfferRules {
  conditions: Condition[]
  reward: Reward
  /** Set prices and bundles only. Absent = "higher_priced_first". */
  matching?: Matching
  /** Phase 3: who the offer is for. Absent or empty = everyone (every Phase 1 and 2 offer). */
  audience?: Audience[]
}

export interface FieldSpec {
  key: string
  label: string
  unit: "paise" | "count" | "variants" | "products" | "pillars" | "subgroups" | "choice" | "bps" | "slots" | "tiers"
  required: boolean
  help: string
  options?: string[]
}

export const CONDITION_TYPES: Record<Condition["type"], { label: string; fields: FieldSpec[] }> = {
  product_in_cart: {
    label: "Buys a product",
    fields: [
      { key: "variantIds", label: "Sizes", unit: "variants", required: false, help: "Specific pack sizes that qualify." },
      { key: "productHandles", label: "Products", unit: "products", required: false, help: "Any size of these products qualifies." },
      { key: "pillarIds", label: "Pillars", unit: "pillars", required: false, help: "Any product placed in these pillars." },
      { key: "subgroupIds", label: "Sub-groups", unit: "subgroups", required: false, help: "Any product placed in these sub-groups." },
      { key: "minQty", label: "Units needed", unit: "count", required: true, help: "Qualifying units needed for one set." },
    ],
  },
  cart_value: {
    label: "Spends at least",
    fields: [
      { key: "minPaise", label: "Minimum spend", unit: "paise", required: true, help: "On goods after item discounts, before delivery and wallet credit." },
    ],
  },
  bundle: {
    label: "Buys a bundle",
    fields: [
      { key: "slots", label: "Slots", unit: "slots", required: true, help: "Each slot: which products fill it and how many. One set = every slot filled." },
    ],
  },
}

export const REWARD_TYPES: Record<Reward["type"], { label: string; fields: FieldSpec[] }> = {
  free_items: {
    label: "Free items",
    fields: [
      { key: "items", label: "Free items", unit: "variants", required: true, help: "Size and quantity of each free item." },
      { key: "choice", label: "Customer gets", unit: "choice", required: true, help: "All the items, or their choice of one.", options: ["all", "one"] },
      { key: "per", label: "How often", unit: "choice", required: true, help: "Once per order, or once per qualifying set of units.", options: ["order", "qualifying_unit"] },
      { key: "maxPerOrder", label: "Most per order", unit: "count", required: false, help: "Leave empty for no per-order limit." },
    ],
  },
  money_off: {
    label: "Money off",
    fields: [
      { key: "kind", label: "Type", unit: "choice", required: true, help: "A percentage or a fixed amount.", options: ["percent", "fixed"] },
      { key: "percentBps", label: "Percent off", unit: "bps", required: false, help: "Percent offers." },
      { key: "amountPaise", label: "Amount off", unit: "paise", required: false, help: "Fixed offers." },
      { key: "scope", label: "Applies to", unit: "choice", required: true, help: "The qualifying items, or the whole cart.", options: ["qualifying", "cart"] },
      { key: "per", label: "How often", unit: "choice", required: true, help: "Fixed offers: once per order or per qualifying set.", options: ["order", "qualifying_unit"] },
      { key: "maxPerOrder", label: "Most per order", unit: "count", required: false, help: "Sets counted at most this many times." },
      { key: "capPaise", label: "Most off one order", unit: "paise", required: false, help: "Leave empty for no cap." },
      { key: "rounding", label: "Rounding", unit: "choice", required: false, help: "Percent offers: to the paisa, or a whole rupee down or up.", options: ["paise", "rupee_down", "rupee_up"] },
    ],
  },
  set_price: {
    label: "Set price",
    fields: [
      { key: "pricePaise", label: "Price per set", unit: "paise", required: true, help: "What one complete set costs." },
      { key: "maxPerOrder", label: "Most sets per order", unit: "count", required: false, help: "Leave empty for no per-order limit." },
    ],
  },
  free_delivery: { label: "Free delivery", fields: [] },
  tiered: {
    label: "Tiers",
    fields: [
      { key: "mode", label: "Tiers given", unit: "choice", required: true, help: "Only the highest tier reached, or every tier reached.", options: ["highest", "cumulative"] },
      { key: "measure", label: "Measured on", unit: "choice", required: true, help: "Goods value, or qualifying units.", options: ["cart_value", "qualifying_units"] },
      { key: "tiers", label: "Tiers", unit: "tiers", required: true, help: "Each tier: a threshold and its reward." },
    ],
  },
}

/** Rewards that take money off the goods. At most one per order unless every offer involved is combinable. */
export const MONETARY: ReadonlySet<Reward["type"]> = new Set(["money_off", "set_price"])

export function isMonetary(reward: Reward): boolean {
  if (MONETARY.has(reward.type)) return true
  return reward.type === "tiered" && reward.tiers.some((t) => MONETARY.has(t.reward.type))
}

/** Every free-item size a rules document can give, tiers included (for loading gift details). */
export function giftVariantIds(rules: OfferRules): string[] {
  const r = rules?.reward as Reward | undefined
  if (!r) return []
  if (r.type === "free_items") return r.items.map((i) => i.variantId)
  if (r.type === "tiered") return r.tiers.flatMap((t) => (t.reward.type === "free_items" ? t.reward.items.map((i) => i.variantId) : []))
  return []
}

const isList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0)
const posInt = (v: unknown, min = 1) => Number.isInteger(v) && (v as number) >= min
const optPosInt = (v: unknown) => v === null || v === undefined || posInt(v)
const GROUP_LISTS = ["variantIds", "productHandles", "pillarIds", "subgroupIds"] as const

function groupProblems(g: any, where: string): string[] {
  const p: string[] = []
  for (const k of GROUP_LISTS) if (g[k] !== undefined && !isList(g[k])) p.push(`${where}: ${k} must be a list of ids.`)
  if (!GROUP_LISTS.some((k) => isList(g[k]) && g[k].length)) p.push(where === "Condition" ? "Choose which products qualify." : `${where}: choose which products fill it.`)
  return p
}

function freeItemsProblems(w: any, hasSets: boolean, inTier: boolean): string[] {
  const p: string[] = []
  if (!Array.isArray(w.items) || !w.items.length) p.push("Add at least one free item.")
  else {
    const ids = new Set<string>()
    for (const it of w.items) {
      if (!it || typeof it.variantId !== "string" || !it.variantId) p.push("Every free item needs a size.")
      else if (ids.has(it.variantId)) p.push("A free item is listed twice.")
      else ids.add(it.variantId)
      if (!posInt(it?.qty)) p.push("Free quantity must be a whole number of 1 or more.")
    }
  }
  if (!["all", "one"].includes(w.choice)) p.push('Choose whether the customer gets "all" items or picks "one".')
  if (!["order", "qualifying_unit"].includes(w.per)) p.push("Choose how often the gift applies.")
  if (!optPosInt(w.maxPerOrder)) p.push("Most per order must be a whole number of 1 or more, or empty.")
  if (w.per === "qualifying_unit" && !hasSets) p.push('"Once per qualifying set" needs a "Buys a product" or "Buys a bundle" condition to count units from.')
  if (inTier && (w.choice !== "all" || w.per !== "order")) p.push("A tier's free items are given once per order, all of them.")
  return p
}

function moneyOffProblems(w: any, hasSets: boolean, inTier: boolean): string[] {
  const p: string[] = []
  if (w.kind === "percent") {
    if (!posInt(w.percentBps) || w.percentBps > 9500) p.push("Percent off must be more than 0% and at most 95%.")
    if (w.rounding !== undefined && !["paise", "rupee_down", "rupee_up"].includes(w.rounding)) p.push("Choose how the percentage is rounded.")
    if (w.per !== "order") p.push("A percentage applies once per order.")
  } else if (w.kind === "fixed") {
    if (!posInt(w.amountPaise)) p.push("Amount off must be more than ₹0.")
  } else p.push('Choose "percent" or "fixed" money off.')
  if (!["qualifying", "cart"].includes(w.scope)) p.push("Choose whether money comes off the qualifying items or the whole cart.")
  if (!["order", "qualifying_unit"].includes(w.per)) p.push("Choose how often the money off applies.")
  if (w.per === "qualifying_unit" && !hasSets) p.push('"Once per qualifying set" needs a "Buys a product" or "Buys a bundle" condition to count units from.')
  if (!optPosInt(w.maxPerOrder)) p.push("Most per order must be a whole number of 1 or more, or empty.")
  if (!optPosInt(w.capPaise)) p.push("The cap must be more than ₹0, or empty.")
  if (inTier && w.per !== "order") p.push("A tier's money off applies once per order.")
  return p
}

const optNonNegInt = (v: unknown) => v === null || v === undefined || (Number.isInteger(v) && (v as number) >= 0)

function audienceProblems(list: unknown): string[] {
  if (!Array.isArray(list)) return ["Who the offer is for must be a list."]
  if (list.length > 4) return ["Use at most 4 audience rules."]
  const p: string[] = []
  const seen = new Set<string>()
  for (const a of list as any[]) {
    if (!a || !(a.type in AUDIENCE_TYPES)) {
      p.push(`Unknown audience "${a?.type}".`)
      continue
    }
    const label = AUDIENCE_TYPES[a.type as Audience["type"]].label
    if (seen.has(a.type)) p.push(`"${label}" is listed twice.`)
    seen.add(a.type)
    if (a.type === "returning") {
      if (!posInt(a.minOrders) || a.minOrders > 100) p.push("Returning customer: paid orders must be a whole number from 1 to 100.")
      if (!optNonNegInt(a.minSpendPaise)) p.push("Returning customer: minimum spend must be ₹0 or more, or empty.")
      if (!optNonNegInt(a.minDaysSinceLast) || !optNonNegInt(a.maxDaysSinceLast)) p.push("Returning customer: days since the last order must be whole numbers, or empty.")
      if (a.minDaysSinceLast != null && a.maxDaysSinceLast != null && a.maxDaysSinceLast <= a.minDaysSinceLast) {
        p.push("Returning customer: the latest day must be after the earliest day.")
      }
    }
    if (a.type === "referrer" && (!posInt(a.minFriends) || a.minFriends > 50)) p.push("Referrer: friends who bought must be a whole number from 1 to 50.")
    if (a.type === "sample_delivered" && (!posInt(a.withinDays) || a.withinDays > 365)) p.push("Sample received: days must be a whole number from 1 to 365.")
    if (a.type === "bought_product") {
      p.push(...groupProblems(a, "Bought a product"))
      if (!optNonNegInt(a.minDays) || a.minDays == null || !posInt(a.maxDays) || a.maxDays > 730 || a.maxDays <= a.minDays) {
        p.push("Bought a product: the window must run from a day (0 or more) to a later day, at most 730.")
      }
    }
  }
  if (seen.has("first_order") && (seen.has("returning") || seen.has("referrer") || seen.has("bought_product"))) {
    p.push('"First order" cannot be combined with rules that need an earlier order.')
  }
  return p
}

/** Who the offer is for, in one plain line ("" = everyone). */
export function describeAudience(list: Audience[] | undefined): string {
  if (!list?.length) return ""
  const money = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`
  return list
    .map((a) => {
      if (a.type === "first_order") return "first orders only"
      if (a.type === "referred_friend") return "friends joining through a referral"
      if (a.type === "referrer") return `customers whose referred friends have bought (${a.minFriends}+)`
      if (a.type === "sample_delivered") return `customers who received a sample in the last ${a.withinDays} days`
      if (a.type === "bought_product") return `customers who bought the product ${a.minDays}–${a.maxDays} days ago`
      const parts = [`${a.minOrders}+ paid order${a.minOrders > 1 ? "s" : ""}`]
      if (a.minSpendPaise) parts.push(`spent ${money(a.minSpendPaise)}+`)
      if (a.minDaysSinceLast != null) parts.push(`last order ${a.minDaysSinceLast}+ days ago`)
      if (a.maxDaysSinceLast != null) parts.push(`last order within ${a.maxDaysSinceLast} days`)
      return `returning customers (${parts.join(", ")})`
    })
    .join("; ")
}

/** Every problem with a rules document, in plain words. Empty = valid. */
export function validateRules(input: unknown): string[] {
  const problems: string[] = []
  const r = input as Partial<OfferRules> | null
  if (!r || typeof r !== "object") return ["The offer has no rules yet."]

  const hasAudience = Array.isArray(r.audience) && r.audience.length > 0
  if (r.audience !== undefined) problems.push(...audienceProblems(r.audience))
  if (!Array.isArray(r.conditions) || (r.conditions.length === 0 && !hasAudience)) {
    problems.push("Add at least one condition (a product to buy, a minimum spend, or who the offer is for).")
  } else {
    const seen = new Set<string>()
    for (const c of r.conditions as any[]) {
      if (!c || !(c.type in CONDITION_TYPES)) {
        problems.push(`Unknown condition type "${c?.type}".`)
        continue
      }
      if (seen.has(c.type)) problems.push(`"${CONDITION_TYPES[c.type as Condition["type"]].label}" is listed twice.`)
      seen.add(c.type)
      if (c.type === "product_in_cart") {
        problems.push(...groupProblems(c, "Condition"))
        if (!posInt(c.minQty)) problems.push("Units needed must be a whole number of 1 or more.")
      }
      if (c.type === "cart_value" && !posInt(c.minPaise)) problems.push("Minimum spend must be more than ₹0.")
      if (c.type === "bundle") {
        if (!Array.isArray(c.slots) || !c.slots.length) problems.push("A bundle needs at least one slot.")
        else if (c.slots.length > 6) problems.push("A bundle can have at most 6 slots.")
        else c.slots.forEach((s: any, i: number) => {
          const name = `Slot ${i + 1}`
          if (!s || typeof s !== "object") return problems.push(`${name} is empty.`)
          problems.push(...groupProblems(s, name))
          if (!posInt(s.qty) || s.qty > 20) problems.push(`${name}: units must be a whole number from 1 to 20.`)
        })
      }
    }
    if (seen.has("product_in_cart") && seen.has("bundle")) problems.push('Use "Buys a product" or "Buys a bundle", not both.')
  }

  const conds = Array.isArray(r.conditions) ? (r.conditions as any[]) : []
  const hasSets = conds.some((c) => c?.type === "product_in_cart" || c?.type === "bundle")
  if (r.matching !== undefined && !["higher_priced_first", "lower_priced_first"].includes(r.matching as string)) {
    problems.push("Choose how units are picked into sets.")
  }

  const w = r.reward as any
  if (!w || !(w.type in REWARD_TYPES)) {
    problems.push("Choose a reward.")
  } else if (w.type === "free_items") {
    problems.push(...freeItemsProblems(w, hasSets, false))
  } else if (w.type === "money_off") {
    problems.push(...moneyOffProblems(w, hasSets, false))
  } else if (w.type === "set_price") {
    if (!posInt(w.pricePaise)) problems.push("The set price must be more than ₹0.")
    if (!optPosInt(w.maxPerOrder)) problems.push("Most sets per order must be a whole number of 1 or more, or empty.")
    if (!hasSets) problems.push('A set price needs a "Buys a product" or "Buys a bundle" condition to make sets from.')
  } else if (w.type === "tiered") {
    if (!["highest", "cumulative"].includes(w.mode)) problems.push("Choose whether the highest tier or every tier reached applies.")
    if (!["cart_value", "qualifying_units"].includes(w.measure)) problems.push("Choose what the tiers are measured on.")
    if (!Array.isArray(w.tiers) || w.tiers.length < 1) problems.push("Add at least one tier.")
    else if (w.tiers.length > 6) problems.push("A campaign can have at most 6 tiers.")
    else {
      let last = 0
      w.tiers.forEach((t: any, i: number) => {
        const name = `Tier ${i + 1}`
        if (!t || !posInt(t.min) || t.min <= last) problems.push(`${name}: thresholds must be whole numbers, each higher than the one before.`)
        else last = t.min
        const tr = t?.reward
        if (!tr || !["free_items", "money_off", "free_delivery"].includes(tr.type)) problems.push(`${name}: choose free items, money off or free delivery.`)
        else if (tr.type === "free_items") problems.push(...freeItemsProblems(tr, hasSets, true).map((x) => `${name}: ${x}`))
        else if (tr.type === "money_off") problems.push(...moneyOffProblems(tr, hasSets, true).map((x) => `${name}: ${x}`))
      })
    }
    if (w.measure === "qualifying_units" && !conds.some((c) => c?.type === "product_in_cart")) {
      problems.push('Tiers measured on units need a "Buys a product" condition to count from.')
    }
  }
  return problems
}

/** A rules document with defaults filled, for a new draft. */
export function emptyRules(): OfferRules {
  return {
    conditions: [{ type: "product_in_cart", variantIds: [], productHandles: [], pillarIds: [], subgroupIds: [], minQty: 1 }],
    reward: { type: "free_items", items: [], choice: "all", per: "order", maxPerOrder: 1 },
  }
}

const rupees = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`
const pct = (bps: number) => `${(bps / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}%`

function describeSimple(w: TierReward | SetPriceReward, giftTitle: (id: string) => string): string {
  if (w.type === "free_delivery") return "Free delivery"
  if (w.type === "set_price") return `${rupees(w.pricePaise)} a set`
  if (w.type === "money_off") {
    const amount = w.kind === "percent" ? `${pct(w.percentBps ?? 0)} off` : `${rupees(w.amountPaise ?? 0)} off`
    const cap = w.capPaise ? ` (up to ${rupees(w.capPaise)})` : ""
    return `${amount}${w.scope === "cart" ? " your order" : ""}${w.per === "qualifying_unit" ? " each set" : ""}${cap}`
  }
  const names = w.items.map((i) => `${i.qty > 1 ? `${i.qty} × ` : ""}${giftTitle(i.variantId)}`)
  return `Free ${w.choice === "one" ? names.join(" or ") : names.join(" + ")}`
}

/**
 * The reward in one plain line for screens that list offers ("10% off", "Any 3 for ₹799").
 * Conditional wording only: never a product's price.
 */
export function describeReward(rules: OfferRules, giftTitle: (id: string) => string = (id) => id): string {
  const w = rules.reward
  if (w.type === "tiered") {
    const unit = (n: number) => (w.measure === "cart_value" ? `Spend ${rupees(n)}` : `Buy ${n}`)
    return w.tiers.map((t) => `${unit(t.min)}: ${describeSimple(t.reward, giftTitle)}`).join(" · ")
  }
  if (w.type === "set_price") {
    const product = rules.conditions.find((c) => c.type === "product_in_cart") as ProductInCartCondition | undefined
    const bundle = rules.conditions.find((c) => c.type === "bundle") as BundleCondition | undefined
    const units = product ? product.minQty : (bundle?.slots ?? []).reduce((n, s) => n + s.qty, 0)
    return `Any ${units} for ${rupees(w.pricePaise)}`
  }
  return describeSimple(w, giftTitle)
}
