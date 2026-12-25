import { getOrdersDbPool } from "../orders/db"
import { audit, requirePermission } from "../ops-auth"
import { switchOn } from "../offers/store"
import { forgetAvailabilityRules } from "./availability"

/**
 * Finished-goods stock for PranaJiva (Phase 1A) — for planning and warnings only.
 *
 * ── Never blocks an order (owner decision, 24 Dec 2026) ────────────────────────────────────────
 * Nothing in this file is called on the way to placing an order, and nothing here can refuse one.
 * Physical stock is Medusa's inventory_quantity (the number OPS already sets and the shop already
 * reads), changed only through pranajiva.stock_move(), which never lets it go below zero. A shortage
 * is production demand and an OPS warning.
 *
 * ── When stock moves ───────────────────────────────────────────────────────────────────────────
 *   dispatch      the order is marked "On the way" — PranaJiva's hand-over to the courier. Every
 *                 unit leaves: paid lines, free gifts and a hamper's contents. Once per order and
 *                 variant (idempotent key), and only while Stock tracking is on.
 *   production    a production batch completes (OPS, same function).
 *   count         an opening or periodic count entered in OPS.
 *   adjustment    a correction with a reason.
 *   return        a parcel that came back: restocked only after a person checks it.
 *
 * "Reserved" is not stored. It is the open orders, counted the way Production counts them.
 */

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }

export class StockError extends Error {
  status = 400
  constructor(public code: string, message: string) {
    super(message)
    this.name = "StockError"
  }
}

/** Every variant unit an order sends out: its catalogue lines (gifts included), hampers opened up. */
export async function orderVariantUnits(db: Q, orderId: string): Promise<{ variantId: string; qty: number }[]> {
  const { rows } = await db.query(
    `WITH lines AS (
       SELECT oi.ref_id AS variant_id, oi.qty, v.product_id
         FROM orders.order_items oi
         LEFT JOIN product_variant v ON v.id = oi.ref_id
        WHERE oi.order_id = $1::uuid AND oi.kind = 'catalogue'
     ), opened AS (
       SELECT h.variant_id, l.qty * h.quantity AS qty
         FROM lines l JOIN pranajiva.hamper_items h ON h.hamper_product_id = l.product_id
        WHERE h.kind = 'variant' AND h.variant_id IS NOT NULL
       UNION ALL
       SELECT l.variant_id, l.qty FROM lines l
        WHERE NOT EXISTS (SELECT 1 FROM pranajiva.hamper_items h WHERE h.hamper_product_id = l.product_id)
     )
     SELECT variant_id, SUM(qty)::int AS qty FROM opened GROUP BY variant_id`,
    [orderId]
  )
  return rows.map((r) => ({ variantId: r.variant_id, qty: Number(r.qty) }))
}

/**
 * The parcel went out. Never throws: a stock record that cannot be updated is an OPS warning, never
 * a reason the dispatch did not happen.
 */
export async function recordDispatch(orderId: string, actor: string): Promise<{ moved: number; skipped?: string }> {
  const db = getOrdersDbPool()
  try {
    if (!(await switchOn("stock", db))) return { moved: 0, skipped: "stock tracking is off" }
    const units = await orderVariantUnits(db, orderId)
    let moved = 0
    for (const u of units) {
      if (u.qty <= 0) continue
      await db.query(`SELECT pranajiva.stock_move($1, $2, 'dispatch', 'order', $3, $4, NULL, $5)`, [
        u.variantId, -u.qty, orderId, `dispatch:${orderId}:${u.variantId}`, actor,
      ])
      moved += 1
    }
    return { moved }
  } catch (error) {
    console.error(`[stock] dispatch record failed for ${orderId}: ${error instanceof Error ? error.message : String(error)}`)
    return { moved: 0, skipped: "error" }
  }
}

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

async function assertPranajivaVariant(db: Q, variantId: string): Promise<void> {
  const { rows } = await db.query(
    `SELECT 1 FROM product_variant v JOIN product p ON p.id = v.product_id
       LEFT JOIN product_collection pc ON pc.id = p.collection_id
      WHERE v.id = $1 AND v.deleted_at IS NULL AND p.deleted_at IS NULL
        AND (p.metadata->>'brand' = 'pranajiva' OR pc.metadata->>'brand' = 'pranajiva')`,
    [variantId]
  )
  if (!rows.length) throw new StockError("no_variant", "That size does not exist.")
}

/**
 * Counted quantities, in bulk. Each becomes a "count" movement of (counted − recorded) and marks the
 * size verified. A count id makes a resubmitted form harmless.
 */
export async function recordCounts(input: {
  actorEmail: string
  countId: string
  counts: { variantId: string; counted: number }[]
  note?: string | null
}): Promise<{ applied: number }> {
  const actor = await requirePermission(input.actorEmail, "stock.adjust")
  if (!/^[a-z0-9-]{8,64}$/i.test(input.countId)) throw new StockError("bad_count", "This count form is out of date. Reload and enter it again.")
  if (!input.counts.length) throw new StockError("empty", "Enter at least one counted quantity.")
  for (const c of input.counts) {
    if (!Number.isInteger(c.counted) || c.counted < 0 || c.counted > 1_000_000) {
      throw new StockError("bad_qty", "Counted quantities must be whole numbers from 0 to 1,000,000.")
    }
  }
  return inTx(async (c) => {
    let applied = 0
    for (const row of input.counts) {
      await assertPranajivaVariant(c, row.variantId)
      const { rows } = await c.query(
        `SELECT GREATEST(COALESCE(inventory_quantity, 0), 0) AS q FROM product_variant WHERE id = $1 FOR UPDATE`,
        [row.variantId]
      )
      const delta = row.counted - Number(rows[0].q)
      await c.query(`SELECT pranajiva.stock_move($1, $2, 'count', 'count', $3, $4, $5, $6)`, [
        row.variantId, delta, input.countId, `count:${input.countId}:${row.variantId}`, input.note ?? null, actor,
      ])
      await c.query(
        `INSERT INTO pranajiva.variant_controls (variant_id, stock_verified, verified_qty, verified_by, verified_at, updated_by, updated_at)
         VALUES ($1, TRUE, $2, $3, NOW(), $3, NOW())
         ON CONFLICT (variant_id) DO UPDATE SET stock_verified = TRUE, verified_qty = EXCLUDED.verified_qty,
           verified_by = EXCLUDED.verified_by, verified_at = NOW(), updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [row.variantId, row.counted, actor]
      )
      applied += 1
    }
    await audit(c, actor, "stock.count", { kind: "count", id: input.countId }, { counts: input.counts, note: input.note ?? null })
    return { applied }
  })
}

export async function adjustStock(input: {
  actorEmail: string
  variantId: string
  delta: number
  reason: string
  requestId: string
}): Promise<{ physical: number }> {
  const actor = await requirePermission(input.actorEmail, "stock.adjust")
  if (!Number.isInteger(input.delta) || input.delta === 0) throw new StockError("bad_qty", "Enter a whole number to add or remove.")
  if ((input.reason ?? "").trim().length < 5) throw new StockError("reason_required", "Give a reason for the adjustment.")
  if (!/^[a-z0-9-]{8,64}$/i.test(input.requestId)) throw new StockError("bad_request", "Reload and try again.")
  return inTx(async (c) => {
    await assertPranajivaVariant(c, input.variantId)
    try {
      const { rows } = await c.query(`SELECT pranajiva.stock_move($1, $2, 'adjustment', 'manual', NULL, $3, $4, $5) AS q`, [
        input.variantId, input.delta, `adjust:${input.requestId}`, input.reason.trim(), actor,
      ])
      await audit(c, actor, "stock.adjust", { kind: "variant", id: input.variantId }, { delta: input.delta, reason: input.reason.trim() })
      return { physical: Number(rows[0].q) }
    } catch (e: any) {
      if (e?.code === "23514") throw new StockError("below_zero", "That would take physical stock below zero.")
      throw e
    }
  })
}

/**
 * A returned parcel's units, checked by a person: restocked (back on the shelf), damaged, quarantined
 * (held to decide later) or written off. Only "restock" adds to physical stock. A quarantined entry
 * can later be resolved to restock or written off. Never more than went out.
 */
export async function recordReturn(input: {
  actorEmail: string
  orderId: string
  variantId: string
  qty: number
  outcome: "restock" | "damaged" | "quarantine" | "written_off"
  note?: string | null
  resolvesId?: string | null
}): Promise<{ id: string }> {
  const actor = await requirePermission(input.actorEmail, "stock.adjust")
  if (!["restock", "damaged", "quarantine", "written_off"].includes(input.outcome)) throw new StockError("bad_outcome", "Choose what happened to the returned units.")
  if (!Number.isInteger(input.qty) || input.qty < 1) throw new StockError("bad_qty", "Enter how many units.")
  return inTx(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`return:${input.orderId}`])
    const { rows: o } = await c.query(`SELECT status, brand FROM orders.orders WHERE id = $1::uuid`, [input.orderId])
    if (!o.length || o[0].brand !== "pranajiva") throw new StockError("no_order", "No such PranaJiva order.")
    const { rows: out } = await c.query(
      `SELECT COALESCE(SUM(discrepancy - delta), 0)::int AS sent
         FROM pranajiva.stock_movements WHERE reason = 'dispatch' AND source_id = $1 AND variant_id = $2`,
      [input.orderId, input.variantId]
    )
    const sent = Number(out[0].sent)
    if (sent <= 0) throw new StockError("not_dispatched", "No dispatch of that size was recorded for this order.")

    if (input.resolvesId) {
      const { rows: q } = await c.query(
        `SELECT qty, outcome FROM pranajiva.stock_returns r
          WHERE id = $1::uuid AND order_id = $2::uuid AND variant_id = $3
            AND NOT EXISTS (SELECT 1 FROM pranajiva.stock_returns x WHERE x.resolves_id = r.id)`,
        [input.resolvesId, input.orderId, input.variantId]
      )
      if (!q.length || q[0].outcome !== "quarantine") throw new StockError("bad_resolve", "That quarantined entry is already decided.")
      if (input.outcome === "quarantine") throw new StockError("bad_outcome", "Decide the quarantined units: restock, damaged or written off.")
      if (input.qty !== Number(q[0].qty)) throw new StockError("bad_qty", `Decide all ${q[0].qty} quarantined units at once.`)
    } else {
      const { rows: done } = await c.query(
        `SELECT COALESCE(SUM(qty), 0)::int AS n FROM pranajiva.stock_returns WHERE order_id = $1::uuid AND variant_id = $2 AND resolves_id IS NULL`,
        [input.orderId, input.variantId]
      )
      if (Number(done[0].n) + input.qty > sent) {
        throw new StockError("too_many", `Only ${sent - Number(done[0].n)} more unit(s) of that size went out on this order.`)
      }
    }

    const { rows } = await c.query(
      `INSERT INTO pranajiva.stock_returns (order_id, variant_id, qty, outcome, resolves_id, note, actor)
       VALUES ($1::uuid, $2, $3, $4, $5::uuid, $6, $7) RETURNING id::text`,
      [input.orderId, input.variantId, input.qty, input.outcome, input.resolvesId ?? null, input.note ?? null, actor]
    )
    if (input.outcome === "restock") {
      await c.query(`SELECT pranajiva.stock_move($1, $2, 'return_restock', 'return', $3, $4, $5, $6)`, [
        input.variantId, input.qty, rows[0].id, `return:${rows[0].id}`, input.note ?? null, actor,
      ])
    }
    await audit(c, actor, "stock.return", { kind: "order", id: input.orderId }, {
      variantId: input.variantId, qty: input.qty, outcome: input.outcome, resolvesId: input.resolvesId ?? null,
    })
    return { id: rows[0].id }
  })
}

export async function saveVariantControls(input: {
  actorEmail: string
  variantId: string
  promotionOnly?: boolean
  /** Shown on the website as unavailable (the page stays up). Takes effect within 30 seconds. */
  salePaused?: boolean
  targetStock?: number | null
  lowStockThreshold?: number | null
  processingPaise?: number | null
  overheadPaise?: number | null
  wastagePercent?: number | null
}): Promise<void> {
  const actor = await requirePermission(input.actorEmail, "stock.adjust")
  const nonNegInt = (v: unknown) => v === null || v === undefined || (Number.isInteger(v) && (v as number) >= 0)
  for (const k of ["targetStock", "lowStockThreshold", "processingPaise", "overheadPaise"] as const) {
    if (!nonNegInt(input[k])) throw new StockError("bad_value", "Levels and costs must be whole numbers of 0 or more, or empty.")
  }
  if (input.wastagePercent !== null && input.wastagePercent !== undefined && !(input.wastagePercent >= 0 && input.wastagePercent < 100)) {
    throw new StockError("bad_value", "Wastage must be from 0 to under 100%.")
  }
  await inTx(async (c) => {
    await assertPranajivaVariant(c, input.variantId)
    await c.query(
      `INSERT INTO pranajiva.variant_controls
         (variant_id, promotion_only, sale_paused, target_stock, low_stock_threshold, processing_paise, overhead_paise, wastage_percent, updated_by, updated_at)
       VALUES ($1, COALESCE($2, FALSE), COALESCE($9, FALSE), $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (variant_id) DO UPDATE SET
         promotion_only = COALESCE($2, pranajiva.variant_controls.promotion_only),
         sale_paused = COALESCE($9, pranajiva.variant_controls.sale_paused),
         target_stock = $3, low_stock_threshold = $4, processing_paise = $5, overhead_paise = $6,
         wastage_percent = $7, updated_by = $8, updated_at = NOW()`,
      [
        input.variantId, input.promotionOnly ?? null, input.targetStock ?? null, input.lowStockThreshold ?? null,
        input.processingPaise ?? null, input.overheadPaise ?? null, input.wastagePercent ?? null, actor,
        input.salePaused ?? null,
      ]
    )
    await audit(c, actor, "stock.variant_settings", { kind: "variant", id: input.variantId }, { ...input, actorEmail: undefined })
  })
  forgetAvailabilityRules()
}

export async function savePackaging(input: {
  actorEmail: string
  variantId: string
  items: { rawMaterialId: string; role: "primary" | "secondary" | "label" | "other"; qtyPerUnit: number }[]
}): Promise<void> {
  const actor = await requirePermission(input.actorEmail, "stock.adjust")
  const ids = new Set<string>()
  for (const it of input.items) {
    if (ids.has(it.rawMaterialId)) throw new StockError("dup", "A packaging item is listed twice.")
    ids.add(it.rawMaterialId)
    if (!["primary", "secondary", "label", "other"].includes(it.role)) throw new StockError("bad_role", "Choose what each packaging item is.")
    if (!(it.qtyPerUnit > 0)) throw new StockError("bad_qty", "Each packaging item needs a quantity above 0.")
  }
  await inTx(async (c) => {
    await assertPranajivaVariant(c, input.variantId)
    if (ids.size) {
      const { rows } = await c.query(
        `SELECT count(*)::int AS n FROM pranajiva.raw_materials WHERE id = ANY($1::uuid[]) AND unit = 'pcs'`,
        [Array.from(ids)]
      )
      if (rows[0].n !== ids.size) throw new StockError("bad_item", "Packaging items must be stock items counted in pieces.")
    }
    await c.query(`DELETE FROM pranajiva.variant_packaging WHERE variant_id = $1`, [input.variantId])
    for (const it of input.items) {
      await c.query(
        `INSERT INTO pranajiva.variant_packaging (variant_id, raw_material_id, role, qty_per_unit, updated_by)
         VALUES ($1, $2::uuid, $3, $4, $5)`,
        [input.variantId, it.rawMaterialId, it.role, it.qtyPerUnit, actor]
      )
    }
    await audit(c, actor, "stock.packaging", { kind: "variant", id: input.variantId }, { items: input.items })
  })
}

/** Offers or Stock tracking on/off. Turning a switch off never changes past orders or stock. */
export async function setSwitch(input: { actorEmail: string; key: "offers" | "stock"; enabled: boolean }): Promise<void> {
  const actor = await requirePermission(input.actorEmail, "features.manage")
  if (!["offers", "stock"].includes(input.key)) throw new StockError("bad_switch", "Unknown switch.")
  await inTx(async (c) => {
    const { rowCount } = await c.query(
      `UPDATE pranajiva.feature_switches SET enabled = $2, updated_by = $3, updated_at = NOW()
        WHERE brand = 'pranajiva' AND key = $1 AND enabled <> $2`,
      [input.key, input.enabled, actor]
    )
    if (rowCount) await audit(c, actor, input.enabled ? "feature.on" : "feature.off", { kind: "feature", id: input.key })
  })
  forgetAvailabilityRules()
}
