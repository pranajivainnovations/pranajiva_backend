import type { EntityManager } from "typeorm"

/**
 * What is inside each PranaJiva gift hamper, with the "bought separately" total (Phase 2B).
 *
 * Contents are edited in OPS (pranajiva.hamper_items). Product lines are priced live from their
 * variant's INR price, so a price change in the catalogue flows through without anyone editing the
 * hamper; accessories are listed but never priced, because they are not sold on their own.
 *
 * The saving is published only when every safeguard holds — see `savingsFor`. The hamper's own
 * selling price is read, never written.
 */

export interface HamperLine {
  kind: "variant" | "accessory"
  label: string
  quantity: number
  /** Product lines only. */
  handle: string | null
  variantTitle: string | null
  unitPaise: number | null
  available: boolean
}

export interface PublicHamper {
  handle: string
  pricePaise: number | null
  lines: HamperLine[]
  /** Null unless the saving may be shown (see savingsFor). */
  savings: { separatePaise: number; savePaise: number; percent: number } | null
}

export async function hampersReady(manager: EntityManager): Promise<boolean> {
  const r = await manager.query(`SELECT to_regclass('pranajiva.hamper_items')::text AS t`)
  return Boolean(r[0]?.t)
}

/**
 * The safeguards, in one place:
 *  - someone has checked this hamper's contents in OPS and switched savings on;
 *  - there is at least one product line, and every product line is a published, in-stock product
 *    with an INR price (one unpriced or unbuyable line would make the total a lie by omission);
 *  - the hamper has its own INR price and costs less than the lines bought separately.
 * Accessories never count towards the total.
 */
export function savingsFor(
  showSavings: boolean,
  pricePaise: number | null,
  lines: HamperLine[]
): PublicHamper["savings"] {
  if (!showSavings || pricePaise === null) return null
  const priced = lines.filter((l) => l.kind === "variant")
  if (priced.length === 0 || priced.some((l) => l.unitPaise === null || !l.available)) return null
  const separatePaise = priced.reduce((n, l) => n + (l.unitPaise as number) * l.quantity, 0)
  const savePaise = separatePaise - pricePaise
  if (savePaise <= 0) return null
  return { separatePaise, savePaise, percent: Math.round((savePaise / separatePaise) * 100) }
}

export async function publicHampers(manager: EntityManager): Promise<PublicHamper[]> {
  const rows: any[] = await manager.query(
    `SELECT h.id AS hamper_id, h.handle AS hamper_handle,
            (SELECT ma.amount FROM product_variant hv
               JOIN product_variant_money_amount pvma ON pvma.variant_id = hv.id AND pvma.deleted_at IS NULL
               JOIN money_amount ma ON ma.id = pvma.money_amount_id AND ma.deleted_at IS NULL
              WHERE hv.product_id = h.id AND hv.deleted_at IS NULL
                AND ma.currency_code = 'inr' AND ma.region_id IS NULL AND ma.price_list_id IS NULL
              ORDER BY hv.variant_rank NULLS LAST, hv.created_at LIMIT 1) AS hamper_price,
            COALESCE(c.show_savings, FALSE) AS show_savings,
            i.kind, i.label, i.quantity, i.position,
            v.title AS variant_title, p.handle AS item_handle, p.status AS item_status,
            (p.deleted_at IS NULL AND v.deleted_at IS NULL) AS item_alive,
            (v.manage_inventory IS FALSE OR v.allow_backorder IS TRUE OR COALESCE(v.inventory_quantity, 0) > 0) AS item_in_stock,
            (SELECT ma.amount FROM product_variant_money_amount pvma
               JOIN money_amount ma ON ma.id = pvma.money_amount_id AND ma.deleted_at IS NULL
              WHERE pvma.variant_id = v.id AND pvma.deleted_at IS NULL
                AND ma.currency_code = 'inr' AND ma.region_id IS NULL AND ma.price_list_id IS NULL
              LIMIT 1) AS unit_price
       FROM product h
       JOIN pranajiva.hamper_items i ON i.hamper_product_id = h.id
       LEFT JOIN pranajiva.hamper_controls c ON c.hamper_product_id = h.id
       LEFT JOIN product_variant v ON v.id = i.variant_id
       LEFT JOIN product p ON p.id = v.product_id
      WHERE h.deleted_at IS NULL AND h.status = 'published'
      ORDER BY h.handle, i.position, i.created_at`
  )

  const byHandle = new Map<string, { price: number | null; show: boolean; lines: HamperLine[] }>()
  for (const r of rows) {
    const entry = byHandle.get(r.hamper_handle) ?? {
      price: typeof r.hamper_price === "number" ? r.hamper_price : r.hamper_price ? Number(r.hamper_price) : null,
      show: Boolean(r.show_savings),
      lines: [],
    }
    const isVariant = r.kind === "variant"
    const alive = isVariant && Boolean(r.item_alive) && r.item_status === "published"
    /* Out of stock: still listed (it is in the box), but it cannot be "bought separately". */
    const buyable = alive && r.item_in_stock !== false
    entry.lines.push({
      kind: isVariant ? "variant" : "accessory",
      label: String(r.label),
      quantity: Number(r.quantity) || 1,
      handle: isVariant && alive ? String(r.item_handle) : null,
      variantTitle: isVariant && alive ? String(r.variant_title ?? "") : null,
      unitPaise: isVariant && alive && r.unit_price !== null ? Number(r.unit_price) : null,
      available: isVariant ? buyable : true,
    })
    byHandle.set(r.hamper_handle, entry)
  }

  return [...byHandle.entries()].map(([handle, e]) => ({
    handle,
    pricePaise: e.price,
    lines: e.lines,
    savings: savingsFor(e.show, e.price, e.lines),
  }))
}
