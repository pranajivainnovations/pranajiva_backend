import type { PoolClient } from "pg"

import { getOrdersDbPool } from "./db"
import { addAttentionNote } from "./attention"
import { notifyOrderStatusDetached } from "./notify"
import { onOrderPaidDetached, onOrderRefundedDetached } from "./growth"

/**
 * Sprint 8 Phase E — money that actually moved (orders.payment_entries).
 *
 *   Razorpay   one collection per Razorpay order, written in markOrderPaid's own transaction. Its
 *              reference is the Razorpay order id, so the browser return, the webhook and a manual
 *              payment check can all arrive and only one collection is ever recorded.
 *   Cash (COD) entered in OPS: the amount due is prefilled, the operator confirms what was actually
 *              collected and on which date. Partial collections are allowed (the order stays
 *              "awaiting" until the total reaches the amount due). Delivery and payment are separate:
 *              marking delivered no longer marks a COD order paid.
 *   Refunds    entered in OPS with the actual amount and date (and the Razorpay refund id when there
 *              is one), never more than was collected. Fully refunded → payment_status "refunded".
 *
 * Every OPS entry carries a one-time token from the form, so a double press records once.
 * payment_status keeps its existing values; orders paid before this table existed have no entry and
 * the reports call their collected amount unknown.
 */

export class PaymentEntryError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message)
    this.name = "PaymentEntryError"
  }
}

const METHODS = ["cash", "upi", "bank", "other", "razorpay"] as const
type Method = (typeof METHODS)[number]

const istToday = (now = new Date()) => new Date(now.getTime() + 5.5 * 36e5).toISOString().slice(0, 10)
const istDay = (d: Date) => istToday(d)
const rupees = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`

/** Called by markOrderPaid inside its transaction. Returns false when this Razorpay order already has its collection. */
export async function recordRazorpayCollection(
  client: PoolClient | { query: PoolClient["query"] },
  input: { orderId: string; razorpayOrderId: string; razorpayPaymentId?: string | null; amountPaise: number; actor: string; now?: Date }
): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO orders.payment_entries (order_id, kind, amount_paise, occurred_on, method, reference, source, note, recorded_by)
     VALUES ($1, 'collection', $2, $3, 'razorpay', $4, 'razorpay', $5, $6)
     ON CONFLICT (kind, reference) WHERE reference IS NOT NULL DO NOTHING`,
    [
      input.orderId,
      input.amountPaise,
      istDay(input.now ?? new Date()),
      `rzp_order:${input.razorpayOrderId}`,
      input.razorpayPaymentId ? `Razorpay payment ${input.razorpayPaymentId}` : "Razorpay order confirmed paid",
      input.actor,
    ]
  )
  return (res.rowCount ?? 0) > 0
}

async function totals(client: PoolClient, orderId: string) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(amount_paise) FILTER (WHERE kind = 'collection'), 0)::int AS col,
            COALESCE(SUM(amount_paise) FILTER (WHERE kind = 'refund'), 0)::int AS ref,
            COUNT(*)::int AS n
       FROM orders.payment_entries WHERE order_id = $1`,
    [orderId]
  )
  return { collected: rows[0].col as number, refunded: rows[0].ref as number, entries: rows[0].n as number }
}

function checkDate(raw: unknown, orderCreated: Date, now: Date): string {
  const s = String(raw ?? "").trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())) throw new PaymentEntryError("bad_date", "Give the date the money moved.")
  if (s > istToday(now)) throw new PaymentEntryError("future_date", "That date is in the future.")
  if (s < istDay(orderCreated)) throw new PaymentEntryError("early_date", "That date is before the order was placed.")
  return s
}

function checkAmount(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new PaymentEntryError("bad_amount", "Give the amount in paise, above zero.")
  return n
}

function checkToken(raw: unknown): string {
  const t = String(raw ?? "")
  if (!/^[A-Za-z0-9-]{16,64}$/.test(t)) throw new PaymentEntryError("no_token", "Reload the page and try again.")
  return t
}

/** A form (or Razorpay refund id) already recorded: checked first, so a repeat never hits the amount checks. */
async function alreadyRecorded(client: PoolClient, kind: "collection" | "refund", reference: string): Promise<boolean> {
  const { rows } = await client.query(`SELECT 1 FROM orders.payment_entries WHERE kind = $1 AND reference = $2`, [kind, reference])
  return rows.length > 0
}

async function lockOrder(client: PoolClient, orderId: string) {
  const { rows } = await client.query(
    `SELECT id, display_id, brand, status, payment_method, payment_status, payable_paise, created_at FROM orders.orders WHERE id = $1::uuid FOR UPDATE`,
    [orderId]
  )
  if (!rows.length) throw new PaymentEntryError("not_found", "No such order.", 404)
  return rows[0]
}

/** A cash-on-delivery collection, as confirmed by an operator. */
export async function recordCollection(input: {
  orderId: string
  amountPaise: unknown
  occurredOn: unknown
  method?: unknown
  note?: unknown
  clientToken: unknown
  opsUserId: string
  actorEmail?: string | null
  now?: Date
}): Promise<{ duplicate: boolean; collectedPaise: number; duePaise: number; nowPaid: boolean }> {
  const now = input.now ?? new Date()
  const amount = checkAmount(input.amountPaise)
  const token = checkToken(input.clientToken)
  const method = (METHODS.includes(input.method as Method) && input.method !== "razorpay" ? input.method : "cash") as Method
  const client = await getOrdersDbPool().connect()
  let result: { duplicate: boolean; collectedPaise: number; duePaise: number; nowPaid: boolean }
  let order: any
  try {
    await client.query("BEGIN")
    order = await lockOrder(client, input.orderId)
    if (await alreadyRecorded(client, "collection", `ops:${token}`)) {
      const t = await totals(client, order.id)
      await client.query("ROLLBACK")
      return { duplicate: true, collectedPaise: t.collected, duePaise: Number(order.payable_paise), nowPaid: false }
    }
    if (order.payment_method !== "cod") throw new PaymentEntryError("not_cod", "Online payments are recorded from Razorpay, not here.", 409)
    if (order.status === "cancelled") throw new PaymentEntryError("cancelled", "That order is cancelled.", 409)
    const day = checkDate(input.occurredOn, new Date(order.created_at), now)
    const before = await totals(client, order.id)
    const payable = Number(order.payable_paise)
    if (before.collected + amount > payable) {
      throw new PaymentEntryError("too_much", `That is more than is due: ${rupees(payable - before.collected)} left to collect.`, 409)
    }
    const ins = await client.query(
      `INSERT INTO orders.payment_entries (order_id, kind, amount_paise, occurred_on, method, reference, source, note, recorded_by)
       VALUES ($1, 'collection', $2, $3, $4, $5, 'ops', $6, $7)
       ON CONFLICT (kind, reference) WHERE reference IS NOT NULL DO NOTHING`,
      [order.id, amount, day, method, `ops:${token}`, String(input.note ?? "").trim().slice(0, 500) || null, input.actorEmail || input.opsUserId]
    )
    if (!ins.rowCount) {
      await client.query("ROLLBACK")
      return { duplicate: true, collectedPaise: before.collected, duePaise: payable, nowPaid: false }
    }
    const collected = before.collected + amount
    let nowPaid = false
    if (collected >= payable && order.payment_status === "awaiting") {
      await client.query(`UPDATE orders.orders SET payment_status = 'paid', updated_at = NOW() WHERE id = $1`, [order.id])
      nowPaid = true
    }
    await client.query("COMMIT")
    result = { duplicate: false, collectedPaise: collected, duePaise: payable, nowPaid }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }
  await addAttentionNote(
    order.id,
    "payment",
    `Collected ${rupees(amount)} (${method}) on ${String(input.occurredOn)}. ${
      result.nowPaid ? "Paid in full." : `${rupees(result.collectedPaise)} of ${rupees(result.duePaise)} collected so far.`
    }`,
    input.actorEmail || input.opsUserId
  ).catch(() => {})
  if (result.nowPaid) {
    /* What delivering a COD order used to trigger: the "paid" message rule and what the order earns. */
    notifyOrderStatusDetached({ orderId: order.id, status: "paid" })
    onOrderPaidDetached(order.id)
  }
  return result
}

/** A refund, with the actual amount and date. Restricted to the people allowed to cancel PranaJiva orders. */
export async function recordRefund(input: {
  orderId: string
  amountPaise: unknown
  occurredOn: unknown
  method?: unknown
  reference?: unknown
  reason: unknown
  clientToken: unknown
  opsUserId: string
  actorEmail?: string | null
  now?: Date
}): Promise<{ duplicate: boolean; netPaise: number; fullyRefunded: boolean }> {
  const now = input.now ?? new Date()
  const amount = checkAmount(input.amountPaise)
  const token = checkToken(input.clientToken)
  const reason = String(input.reason ?? "").trim()
  if (reason.length < 5) throw new PaymentEntryError("reason_required", "Give a reason for the refund — it is kept with the order.")
  const rzpRef = String(input.reference ?? "").trim()
  if (rzpRef && !/^rfnd_[A-Za-z0-9]{6,40}$/.test(rzpRef)) throw new PaymentEntryError("bad_reference", "A Razorpay refund id looks like rfnd_…")
  const method = (METHODS.includes(input.method as Method) ? input.method : "razorpay") as Method
  const client = await getOrdersDbPool().connect()
  let order: any
  let out: { duplicate: boolean; netPaise: number; fullyRefunded: boolean }
  try {
    await client.query("BEGIN")
    order = await lockOrder(client, input.orderId)
    if (await alreadyRecorded(client, "refund", rzpRef || `ops:${token}`)) {
      const t = await totals(client, order.id)
      await client.query("ROLLBACK")
      return { duplicate: true, netPaise: t.collected - t.refunded, fullyRefunded: false }
    }
    const { rows: perm } = await client.query(`SELECT cancel_allowed_emails FROM orders.attention_settings WHERE brand = $1`, [order.brand])
    const allowed: string[] = (perm[0]?.cancel_allowed_emails ?? []).map((e: string) => e.toLowerCase())
    const actor = (input.actorEmail ?? "").trim().toLowerCase()
    if (!actor || !allowed.includes(actor)) {
      throw new PaymentEntryError("not_authorised", "Only the people named in the follow-up settings can record refunds.", 403)
    }
    const day = checkDate(input.occurredOn, new Date(order.created_at), now)
    const t = await totals(client, order.id)
    /* A paid order from before entries existed has no verified collection: up to the order value may be refunded. */
    const ceiling = t.entries ? t.collected - t.refunded : order.payment_status === "paid" ? Number(order.payable_paise) - t.refunded : 0
    if (amount > ceiling) {
      throw new PaymentEntryError("too_much", ceiling > 0 ? `At most ${rupees(ceiling)} can be refunded on this order.` : "Nothing has been collected on this order, so there is nothing to refund.", 409)
    }
    const ins = await client.query(
      `INSERT INTO orders.payment_entries (order_id, kind, amount_paise, occurred_on, method, reference, source, note, recorded_by)
       VALUES ($1, 'refund', $2, $3, $4, $5, 'ops', $6, $7)
       ON CONFLICT (kind, reference) WHERE reference IS NOT NULL DO NOTHING`,
      [order.id, amount, day, method, rzpRef || `ops:${token}`, reason.slice(0, 500), input.actorEmail || input.opsUserId]
    )
    if (!ins.rowCount) {
      await client.query("ROLLBACK")
      return { duplicate: true, netPaise: ceiling, fullyRefunded: false }
    }
    const net = ceiling - amount
    const fully = net <= 0
    if (fully && order.payment_status === "paid") {
      await client.query(`UPDATE orders.orders SET payment_status = 'refunded', updated_at = NOW() WHERE id = $1`, [order.id])
    }
    await client.query("COMMIT")
    out = { duplicate: false, netPaise: net, fullyRefunded: fully }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }
  onOrderRefundedDetached(order.id)
  await addAttentionNote(order.id, "payment", `Refunded ${rupees(amount)} on ${String(input.occurredOn)}${rzpRef ? ` (${rzpRef})` : ""}. Reason: ${reason}`, input.actorEmail || input.opsUserId).catch(() => {})
  return out
}
