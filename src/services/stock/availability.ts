import { getOrdersDbPool } from "../orders/db"

/**
 * What the shop is told about a PranaJiva size's availability — one rule, applied to Medusa's public
 * product responses (GET /store/products…) by a middleware, so every page, card, feed and the
 * product schema agree without each knowing about stock tracking.
 *
 * ── Why the response is adjusted rather than the records ───────────────────────────────────────
 * The storefront's rule (lib/product-facts inStock) reads manage_inventory, allow_backorder and
 * inventory_quantity. Once Stock tracking is on, inventory_quantity is the PHYSICAL count — and the
 * owner's decision (24 Dec 2026) is that a size is never unavailable just because none are on the
 * shelf: PranaJiva makes to order. Rewriting the Medusa records to say so would be a second meaning
 * for the same columns and a data change to undo; adjusting what is published keeps the records
 * true and the rule in one place.
 *
 *   Stock tracking off   nothing changes (today's behaviour), except the two controls below.
 *   Stock tracking on    a size is shown as available, without an "only N left" count.
 *   Paused (OPS)         shown as unavailable, whatever the switch. The page stays up.
 *   Promotion-only       not offered for sale at all (it only ever arrives as a free gift).
 *
 * Never fails a product request: any error leaves the response exactly as Medusa produced it.
 */

export interface AvailabilityRules {
  stockOn: boolean
  pjProducts: Set<string>
  paused: Set<string>
  promotionOnly: Set<string>
}

const TTL_MS = 30_000
let cached: { at: number; rules: AvailabilityRules } | null = null

export function forgetAvailabilityRules(): void {
  cached = null
}

export async function availabilityRules(): Promise<AvailabilityRules | null> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.rules
  try {
    const db = getOrdersDbPool()
    const [sw, products, controls] = await Promise.all([
      db.query(`SELECT enabled FROM pranajiva.feature_switches WHERE brand = 'pranajiva' AND key = 'stock'`),
      db.query(
        `SELECT p.id FROM product p LEFT JOIN product_collection pc ON pc.id = p.collection_id
          WHERE p.deleted_at IS NULL AND (p.metadata->>'brand' = 'pranajiva' OR pc.metadata->>'brand' = 'pranajiva')`
      ),
      db.query(
        `SELECT variant_id, sale_paused, promotion_only FROM pranajiva.variant_controls
          WHERE sale_paused OR promotion_only`
      ),
    ])
    const rules: AvailabilityRules = {
      stockOn: sw.rows[0]?.enabled === true,
      pjProducts: new Set(products.rows.map((r: any) => r.id)),
      paused: new Set(controls.rows.filter((r: any) => r.sale_paused).map((r: any) => r.variant_id)),
      promotionOnly: new Set(controls.rows.filter((r: any) => r.promotion_only).map((r: any) => r.variant_id)),
    }
    cached = { at: Date.now(), rules }
    return rules
  } catch {
    /* Before the migration, or a read failure: publish what Medusa says, unchanged. */
    return null
  }
}

function adjustProduct(p: any, r: AvailabilityRules): any | null {
  if (!p || typeof p !== "object" || !r.pjProducts.has(p.id) || !Array.isArray(p.variants)) return p
  const had = p.variants.length
  const variants = p.variants
    .filter((v: any) => !r.promotionOnly.has(v?.id))
    .map((v: any) => {
      if (!v || typeof v !== "object") return v
      if (r.paused.has(v.id)) return { ...v, manage_inventory: true, allow_backorder: false, inventory_quantity: 0 }
      if (r.stockOn) return { ...v, allow_backorder: true }
      return v
    })
  /* A product whose every size is promotion-only is not for sale on its own. */
  if (had > 0 && variants.length === 0) return null
  return { ...p, variants }
}

/** Applies the rules to a /store/products (list) or /store/products/:id (single) response body. */
export function applyAvailability(body: any, r: AvailabilityRules | null): any {
  if (!r || !body || typeof body !== "object") return body
  if (!r.stockOn && !r.paused.size && !r.promotionOnly.size) return body
  try {
    if (Array.isArray(body.products)) {
      const before = body.products.length
      const products = body.products.map((p: any) => adjustProduct(p, r)).filter((p: any) => p !== null)
      const removed = before - products.length
      return {
        ...body,
        products,
        ...(typeof body.count === "number" && removed ? { count: Math.max(0, body.count - removed) } : {}),
      }
    }
    if (body.product) {
      const product = adjustProduct(body.product, r)
      return product ? { ...body, product } : body
    }
    return body
  } catch {
    return body
  }
}
