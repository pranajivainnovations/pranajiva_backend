import { getOrdersDbPool } from "./db"
import { markOrderPaid } from "./order"
import { fetchRazorpayOrder, isConfigured } from "./razorpay"
import { notifyOrderStatus } from "./notify"

/**
 * Orders that need a person — the replacement for cancelling them automatically.
 *
 * ── What this does, and what it never does ────────────────────────────────────────────────────
 * It asks Razorpay what happened to an online payment, records the answer, and texts the owner when
 * an order has waited too long. It never changes an order's status, never cancels, never refunds,
 * and never contacts a customer. Cancelling is a person's decision, made in OPS with a reason
 * (see cancelOrderByOps in ops.ts).
 *
 * The rule for "needs attention" lives in the orders.attention_queue view, not here, so OPS and this
 * job can never disagree about which orders are late.
 */

export interface PaymentCheck {
  outcome: "paid" | "not_paid" | "failed_attempt" | "cash" | "already_paid" | "no_gateway" | "error"
  detail: string
}

/**
 * Ask Razorpay about one order, and record what it says.
 *
 * ── Why this is the gate before cancelling or asking a customer to pay again ──────────────────
 * A webhook can be late or lost. An order that looks unpaid on our side may already be paid on
 * Razorpay's, and cancelling it — or sending the customer a fresh way to pay — is how a customer
 * ends up charged twice. markOrderPaid is the existing reconciliation: it fetches the Razorpay
 * order, checks the amount, and marks the order paid (with its alert) only if money arrived.
 */
export async function checkOrderPayment(input: {
  orderId: string
  actor: string
  /** The job passes false so a routine "still not paid" does not fill the notes every 10 minutes. */
  noteUnchanged?: boolean
}): Promise<PaymentCheck> {
  const db = getOrdersDbPool()
  const { rows } = await db.query(
    `SELECT o.id, o.display_id, o.payment_method, o.payment_status, o.razorpay_order_id,
            a.payment_failed_at
       FROM orders.orders o
       LEFT JOIN orders.order_attention a ON a.order_id = o.id
      WHERE o.id = $1::uuid`,
    [input.orderId]
  )
  if (!rows.length) return { outcome: "error", detail: "No such order." }
  const order = rows[0]

  if (order.payment_status === "paid") return { outcome: "already_paid", detail: "Already marked paid." }
  if (order.payment_method === "cod") {
    return { outcome: "cash", detail: "Cash on delivery — paid at the door, nothing to check online." }
  }
  if (!order.razorpay_order_id || !isConfigured()) {
    return { outcome: "no_gateway", detail: "There is no Razorpay payment to check for this order." }
  }

  let result: PaymentCheck
  try {
    const rp = (await fetchRazorpayOrder(order.razorpay_order_id)) as { status?: string; attempts?: number }

    if (rp.status === "paid") {
      const marked = await markOrderPaid({ razorpayOrderId: order.razorpay_order_id, actor: input.actor })
      result = marked.changed || marked.reason === "already_paid"
        ? { outcome: "paid", detail: "Razorpay shows this order paid. It is now marked paid." }
        : { outcome: "error", detail: `Razorpay shows it paid but it could not be marked paid (${marked.reason}). Check the amount in Razorpay before doing anything else.` }
    } else if (Number(rp.attempts ?? 0) > 0) {
      result = {
        outcome: "failed_attempt",
        detail: `The customer tried to pay (${rp.attempts} attempt${rp.attempts === 1 ? "" : "s"}) and no payment went through.`,
      }
    } else {
      result = { outcome: "not_paid", detail: "No payment attempt on Razorpay — the payment window was closed or never opened." }
    }
  } catch (error) {
    return {
      outcome: "error",
      detail: `Could not reach Razorpay: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const newlyFailed = result.outcome === "failed_attempt" && !order.payment_failed_at
  await db.query(
    `INSERT INTO orders.order_attention (order_id, payment_checked_at, payment_failed_at, payment_failure, updated_at)
     VALUES ($1::uuid, NOW(), CASE WHEN $2 THEN NOW() END, CASE WHEN $2 THEN $3 END, NOW())
     ON CONFLICT (order_id) DO UPDATE
        SET payment_checked_at = NOW(),
            payment_failed_at = COALESCE(orders.order_attention.payment_failed_at, EXCLUDED.payment_failed_at),
            payment_failure   = COALESCE(orders.order_attention.payment_failure, EXCLUDED.payment_failure)`,
    [order.id, result.outcome === "failed_attempt", result.detail]
  )

  if (input.noteUnchanged !== false || newlyFailed || result.outcome === "paid") {
    await addAttentionNote(order.id, "payment", `Payment check: ${result.detail}`, input.actor)
  }

  return result
}

export async function addAttentionNote(
  orderId: string,
  kind: "note" | "state" | "reminder" | "payment" | "cancel",
  note: string,
  actor: string
): Promise<void> {
  await getOrdersDbPool().query(
    `INSERT INTO orders.order_attention_notes (order_id, kind, note, created_by) VALUES ($1::uuid, $2, $3, $4)`,
    [orderId, kind, note.slice(0, 2000), actor]
  )
}

/**
 * The scheduled half: check open online payments, then text the owner about late orders.
 *
 * ── Limits, so this can never become noisy ────────────────────────────────────────────────────
 * Payment checks: open online orders under 7 days old, each at most once per 10 minutes, 20 a run.
 * Texts: one per order per level, ever (orders.notifications' unique index), only for orders that
 * reached that level after the rule was switched on (enabled_at), at most 5 a run, and a level that
 * has failed 3 times is left for the OPS screen rather than retried for ever. An order somebody has
 * marked resolved, or snoozed with a future reminder, is not texted about.
 */
export async function runAttentionSweep(input: { now?: Date } = {}): Promise<{
  checked: number
  paid: number
  texted: number
}> {
  const db = getOrdersDbPool()
  const now = input.now ?? new Date()

  const { rows: toCheck } = await db.query(
    `SELECT o.id
       FROM orders.orders o
       JOIN orders.attention_settings s ON s.brand = o.brand
       LEFT JOIN orders.order_attention a ON a.order_id = o.id
      WHERE o.payment_method <> 'cod' AND o.payment_status = 'awaiting'
        AND o.status NOT IN ('cancelled', 'delivered')
        AND o.razorpay_order_id IS NOT NULL
        AND o.created_at > $1::timestamptz - INTERVAL '7 days'
        AND (a.payment_checked_at IS NULL OR a.payment_checked_at < $1::timestamptz - INTERVAL '10 minutes')
      ORDER BY o.created_at DESC
      LIMIT 20`,
    [now]
  )

  let paid = 0
  for (const row of toCheck) {
    const r = await checkOrderPayment({ orderId: row.id, actor: "system", noteUnchanged: false })
    if (r.outcome === "paid") paid += 1
  }

  /**
   * Which level each order reached, and when: created_at + the threshold. Compared with the rule's
   * enabled_at so switching the alert on never texts about anything that was already late.
   */
  const { rows: due } = await db.query(
    `SELECT q.order_id, q.level,
            'ops_attention_' || q.level AS rule_status
       FROM orders.attention_queue q
       JOIN orders.notify_rules r
         ON r.brand = q.brand AND r.status = 'ops_attention_' || q.level
        AND r.is_enabled AND r.enabled_at IS NOT NULL
      WHERE q.level IN ('escalated', 'critical')
        AND q.visible
        AND (q.remind_at IS NULL OR q.remind_at <= $1::timestamptz)
        AND q.created_at + make_interval(hours => CASE q.level WHEN 'critical' THEN q.critical_hours ELSE q.escalate_hours END)
            >= r.enabled_at
        AND NOT EXISTS (SELECT 1 FROM orders.notifications n
                         WHERE n.order_id = q.order_id AND n.status = r.status AND n.sent_ok)
        AND (SELECT count(*) FROM orders.notifications n
              WHERE n.order_id = q.order_id AND n.status = r.status AND NOT n.sent_ok) < 3
      ORDER BY q.level_rank DESC, q.created_at
      LIMIT 5`,
    [now]
  )

  let texted = 0
  for (const row of due) {
    const outcome = await notifyOrderStatus({ orderId: row.order_id, status: row.rule_status })
    if (outcome.sent) texted += 1
  }

  return { checked: toCheck.length, paid, texted }
}
