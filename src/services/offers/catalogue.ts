/**
 * The offer catalogue: every condition and reward type the engine understands, and the one validator
 * every write goes through. A campaign is data — conditions plus a reward — built only from these
 * types. Adding a type is one entry here plus its evaluation in evaluate.ts; no campaign ever needs
 * code.
 *
 * Phase 1 (approved 24 Dec 2026) is gifts: free items for buying products (by variant, product or
 * category) or for reaching a cart value, one gift per order or one per qualifying unit, a fixed set
 * of items or the customer's choice of one. Money-off types arrive in Phase 2 in this same file.
 */

export interface ProductInCartCondition {
  type: "product_in_cart"
  /** Any of these qualifies. Empty lists are ignored; at least one list must name something. */
  variantIds?: string[]
  productHandles?: string[]
  pillarIds?: string[]
  subgroupIds?: string[]
  /** Units of qualifying products needed for one application. */
  minQty: number
}

export interface CartValueCondition {
  type: "cart_value"
  /** Merchandise value (what the customer pays for goods, before delivery and credit). */
  minPaise: number
}

export type Condition = ProductInCartCondition | CartValueCondition

export interface FreeItemsReward {
  type: "free_items"
  items: { variantId: string; qty: number }[]
  /** "all": every listed item is given. "one": the customer picks one (the first is preselected). */
  choice: "all" | "one"
  /** "order": once per order. "qualifying_unit": once per minQty qualifying units. */
  per: "order" | "qualifying_unit"
  /** Most applications in one order; null = no limit beyond the campaign's own limits. */
  maxPerOrder: number | null
}

export type Reward = FreeItemsReward

export interface OfferRules {
  conditions: Condition[]
  reward: Reward
}

export interface FieldSpec {
  key: string
  label: string
  unit: "paise" | "count" | "variants" | "products" | "pillars" | "subgroups" | "choice"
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
      { key: "minQty", label: "Units needed", unit: "count", required: true, help: "Qualifying units needed for one gift." },
    ],
  },
  cart_value: {
    label: "Spends at least",
    fields: [
      { key: "minPaise", label: "Minimum spend", unit: "paise", required: true, help: "On goods, before delivery and wallet credit." },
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
}

const isList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0)
const posInt = (v: unknown, min = 1) => Number.isInteger(v) && (v as number) >= min

/** Every problem with a rules document, in plain words. Empty = valid. */
export function validateRules(input: unknown): string[] {
  const problems: string[] = []
  const r = input as Partial<OfferRules> | null
  if (!r || typeof r !== "object") return ["The offer has no rules yet."]

  if (!Array.isArray(r.conditions) || r.conditions.length === 0) {
    problems.push("Add at least one condition (a product to buy, or a minimum spend).")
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
        const lists = ["variantIds", "productHandles", "pillarIds", "subgroupIds"]
        for (const k of lists) if (c[k] !== undefined && !isList(c[k])) problems.push(`${k} must be a list of ids.`)
        if (!lists.some((k) => isList(c[k]) && c[k].length)) problems.push("Choose which products qualify.")
        if (!posInt(c.minQty)) problems.push("Units needed must be a whole number of 1 or more.")
      }
      if (c.type === "cart_value" && !posInt(c.minPaise)) problems.push("Minimum spend must be more than ₹0.")
    }
  }

  const w = r.reward as any
  if (!w || !(w.type in REWARD_TYPES)) {
    problems.push("Choose a reward.")
  } else if (w.type === "free_items") {
    if (!Array.isArray(w.items) || !w.items.length) problems.push("Add at least one free item.")
    else {
      const ids = new Set<string>()
      for (const it of w.items) {
        if (!it || typeof it.variantId !== "string" || !it.variantId) problems.push("Every free item needs a size.")
        else if (ids.has(it.variantId)) problems.push("A free item is listed twice.")
        else ids.add(it.variantId)
        if (!posInt(it?.qty)) problems.push("Free quantity must be a whole number of 1 or more.")
      }
    }
    if (!["all", "one"].includes(w.choice)) problems.push('Choose whether the customer gets "all" items or picks "one".')
    if (!["order", "qualifying_unit"].includes(w.per)) problems.push("Choose how often the gift applies.")
    if (w.maxPerOrder !== null && w.maxPerOrder !== undefined && !posInt(w.maxPerOrder)) {
      problems.push("Most per order must be a whole number of 1 or more, or empty.")
    }
    const hasProduct = Array.isArray(r.conditions) && r.conditions.some((c: any) => c?.type === "product_in_cart")
    if (w.per === "qualifying_unit" && !hasProduct) {
      problems.push('"Once per qualifying set" needs a "Buys a product" condition to count units from.')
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
