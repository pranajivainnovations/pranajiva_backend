import { getOrdersDbPool } from "./db"
import { recordEvent } from "./order"
import { notifyOrderStatusDetached } from "./notify"
import { onOrderCancelledDetached, onOrderPaidDetached } from "./growth"
import { addAttentionNote, checkOrderPayment } from "./attention"
import { releaseCartCredit } from "../wallet/cart-credit"

/**
 * What ops needs to run an order.
 *
 * ── Why this exists ────────────────────────────────────────────────────────────────────────────
 * The checkout was rebuilt onto orders.orders and nothing could see what it produced. OPS's orders
 * screen queries public."order" — Medusa's table — so every order placed through the new pipeline
 * landed somewhere no screen looked. The pipeline worked and the business could not operate it.
 *
 * ── Why a baker is assigned per ITEM, not per order ────────────────────────────────────────────
 * baker_id sits on orders.order_items. One cart can hold a custom cake and a ready-to-deliver box
 * that come from different kitchens, and forcing a single baker onto the order would either split
 * the order or lie about who is making what. Assigning all items at once is the common case and is
 * what the route does when no item ids are given — but it is a convenience, not the model.
 *
 * ── Why there is no read here ──────────────────────────────────────────────────────────────────
 * OPS queries the database directly for everything it displays, as every other OPS screen does: it
 * sits beside the database and a round trip through this service would be a slower copy of a query
 * that can then drift from the one on the page. What lives here is the WRITES — where the rules,
 * the validation and the attribution belong, and where a screen must not be trusted.
 *
 * ── Why status moves are attributed and recorded ───────────────────────────────────────────────
 * orders.order_events is append-only and it is the only record of who moved an order and when. The
 * customer's confirmation page reads the same rows, so an event written here is also the sentence
 * the customer sees. There is no "quiet" status change.
 */

export type OrderStatus =
  | "placed"
  | "accepted"
  | "making"
  | "out_for_delivery"
  | "delivered"
  | "cancelled"

/**
 * What may follow what.
 *
 * Forward one step at a time, and cancelled from anywhere that has not been delivered. Deliberately
 * not a free-for-all: the confirmation page draws a progress rail from these, and an order that
 * jumps from placed to delivered produces a timeline that cannot be read. Ops can still cancel at
 * any point, because that is the correction that actually comes up.
 */
const CROSSFRIEND_NEXT: Record<OrderStatus, OrderStatus[]> = {
  placed: ["accepted", "cancelled"],
  accepted: ["making", "cancelled"],
  making: ["out_for_delivery", "cancelled"],
  out_for_delivery: ["delivered", "cancelled"],
  delivered: [],
  cancelled: [],
}

/**
 * ── Why PranaJiva has its own, shorter path ───────────────────────────────────────────────────
 * The four CrossFriend steps exist because a cake is made to order by somebody else: `accepted`
 * means a baker has taken it on, `making` means they have started. PranaJiva sells finished jars
 * off a shelf. There is no baker to accept it and nothing to make, so those two steps would be a
 * person clicking through screens to record events that did not happen — and `accepted` in
 * particular would put "a baker has taken this on" in front of a customer who bought neem powder.
 *
 * What is left is what is actually true of a parcel: it was ordered, it went out, it arrived.
 *
 * ── Why no new status words ───────────────────────────────────────────────────────────────────
 * A `packed` step was tempting and rejected. Three things read `orders.orders.status` — this map,
 * the CHECK constraint, and the customer's own order page — and a new value means touching all
 * three plus `notify_rules` to say something the customer cannot act on. Every status PranaJiva
 * uses here is one all three already understand, and each one is accurate for a parcel without
 * being relabelled.
 */
const PRANAJIVA_NEXT: Record<OrderStatus, OrderStatus[]> = {
  placed: ["out_for_delivery", "cancelled"],
  accepted: ["out_for_delivery", "cancelled"],
  making: ["out_for_delivery", "cancelled"],
  out_for_delivery: ["delivered", "cancelled"],
  delivered: [],
  cancelled: [],
}

/**
 * `accepted` and `making` keep an exit on the PranaJiva map although nothing there can produce
 * them. An order moved by hand in psql, or one placed before this split existed, would otherwise be
 * stuck with no legal move at all — and a dead-ended order is a support problem that needs a
 * developer rather than an operator.
 */
function transitionsFor(brand: string): Record<OrderStatus, OrderStatus[]> {
  return brand === "pranajiva" ? PRANAJIVA_NEXT : CROSSFRIEND_NEXT
}

export class OpsOrderError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message)
    this.name = "OpsOrderError"
  }
}

/**
 * Hand items to a baker.
 *
 * ── Why the baker is checked, not trusted ──────────────────────────────────────────────────────
 * An id arriving from a screen is a value somebody could get wrong, and an order assigned to a
 * baker who is not onboarded is an order nobody is making. The same rule the customer-facing finder
 * applies — active and onboarded — applies here, so ops cannot hand work to a bakery the storefront
 * would not have offered in the first place.
 */
export async function assignBaker(input: {
  orderId: string
  bakerId: string
  itemIds?: string[]
  opsUserId: string
}): Promise<{ assigned: number; bakerName: string }> {
  const db = getOrdersDbPool()

  const { rows: bakers } = await db.query(
    `SELECT id, name FROM baker_network.bakers
      WHERE id = $1::uuid AND is_active AND status = 'onboarded'`,
    [input.bakerId]
  )
  if (!bakers.length) {
    throw new OpsOrderError(
      "baker_not_available",
      "That baker is not onboarded and active, so they cannot be given work.",
      404
    )
  }

  const { rows: orders } = await db.query(
    `SELECT id, status FROM orders.orders WHERE id = $1::uuid`,
    [input.orderId]
  )
  if (!orders.length) throw new OpsOrderError("not_found", "No such order.", 404)
  if (orders[0].status === "cancelled") {
    throw new OpsOrderError("cancelled", "That order is cancelled.", 409)
  }

  /* No item ids means every item on the order — the common case, and the one ops will use most. */
  const { rowCount } = input.itemIds?.length
    ? await db.query(
        `UPDATE orders.order_items SET baker_id = $1
          WHERE order_id = $2::uuid AND id = ANY($3::uuid[])`,
        [input.bakerId, input.orderId, input.itemIds]
      )
    : await db.query(
        `UPDATE orders.order_items SET baker_id = $1 WHERE order_id = $2::uuid`,
        [input.bakerId, input.orderId]
      )

  await recordEvent(
    db,
    input.orderId,
    orders[0].status,
    input.opsUserId,
    `Assigned to ${bakers[0].name}`
  )

  return { assigned: rowCount ?? 0, bakerName: bakers[0].name }
}

/**
 * Move an order along.
 *
 * ── Why accepting needs a baker ────────────────────────────────────────────────────────────────
 * "Accepted" is the step the customer reads as *a baker has taken this on*, and the confirmation
 * page labels it "Baker assigned". Letting it move with every item unassigned would put a sentence
 * on a customer's screen that is not true yet, which is the whole class of problem this rebuild was
 * meant to end.
 *
 * ── Why payment is not a gate ──────────────────────────────────────────────────────────────────
 * Deliberately. A UPI collect can settle minutes after the order exists, and ops watching an order
 * they know is good should not be blocked by a webhook that has not landed. The payment status is
 * shown beside the order instead, so the decision is informed rather than prevented.
 */
export async function moveOrderStatus(input: {
  orderId: string
  next: OrderStatus
  opsUserId: string
  note?: string | null
  /** Who pressed it, as a person reads it — kept with a cancellation reason. */
  actorEmail?: string | null
}): Promise<{ from: string; to: string }> {
  const db = getOrdersDbPool()

  const { rows } = await db.query(
    `SELECT o.id, o.status, o.brand, o.payment_method, o.payment_status, o.display_id,
            o.razorpay_order_id, o.credit_applied_paise, o.cart_id,
            (SELECT count(*)::int FROM orders.order_items i
              WHERE i.order_id = o.id AND i.baker_id IS NULL) AS unassigned
       FROM orders.orders o WHERE o.id = $1::uuid`,
    [input.orderId]
  )
  if (!rows.length) throw new OpsOrderError("not_found", "No such order.", 404)

  const from = rows[0].status as OrderStatus
  const allowed = transitionsFor(rows[0].brand)[from] ?? []

  if (!allowed.includes(input.next)) {
    throw new OpsOrderError(
      "bad_transition",
      allowed.length
        ? `An order that is ${from} can only move to ${allowed.join(" or ")}.`
        : `An order that is ${from} cannot be moved again.`,
      409
    )
  }

  /* Only CrossFriend can reach `accepted` at all, so this is already unreachable for PranaJiva —
     the brand is named anyway, because a gate about bakers should say which brand has bakers rather
     than rely on a transition table two screens away to make it true. */
  if (rows[0].brand !== "pranajiva" && input.next === "accepted" && rows[0].unassigned > 0) {
    throw new OpsOrderError(
      "no_baker",
      "Assign a baker before accepting — the customer is told a baker has taken this on.",
      409
    )
  }

  /**
   * Cancelling a PranaJiva order is a person's decision with a reason, made after asking Razorpay.
   *
   * Since 9 Dec 2026 nothing cancels a PranaJiva order automatically, so this is the only way one
   * is cancelled. The reason is required and kept in the follow-up notes — NOT in order_events,
   * which the customer's own order page reads. And a payment that landed late (webhook lost or
   * slow) must not be cancelled underneath the customer, so Razorpay is asked first: if the money
   * is there the order is marked paid instead and the cancel refused; if Razorpay cannot be
   * reached the cancel is refused rather than guessed.
   */
  const pjCancel = input.next === "cancelled" && rows[0].brand === "pranajiva"
  const reason = (input.note ?? "").trim()
  if (pjCancel) {
    /* Only people named in OPS → Orders → Follow-up settings may cancel. Enforced here as well as in
       OPS so that no screen or script can go round it, and an EMPTY list denies everyone — nobody
       is authorised until somebody is named. */
    const { rows: perm } = await db.query(
      `SELECT cancel_allowed_emails FROM orders.attention_settings WHERE brand = 'pranajiva'`
    )
    const allowedEmails: string[] = (perm[0]?.cancel_allowed_emails ?? []).map((e: string) => e.toLowerCase())
    const actor = (input.actorEmail ?? "").trim().toLowerCase()
    if (!actor || !allowedEmails.includes(actor)) {
      throw new OpsOrderError(
        "not_authorised",
        allowedEmails.length
          ? "Only the people named in the follow-up settings can cancel PranaJiva orders."
          : "Nobody is authorised to cancel PranaJiva orders yet — name who may in the follow-up settings first.",
        403
      )
    }
    if (reason.length < 5) {
      throw new OpsOrderError("reason_required", "Give a reason for cancelling — it is kept with the order.", 400)
    }
    if (rows[0].payment_method !== "cod" && rows[0].payment_status !== "paid" && rows[0].razorpay_order_id) {
      const check = await checkOrderPayment({ orderId: input.orderId, actor: input.actorEmail ?? input.opsUserId })
      if (check.outcome === "paid") {
        throw new OpsOrderError(
          "paid_now",
          "Razorpay shows this order paid, so it has been marked paid and was not cancelled. If it must still be cancelled, refund it in Razorpay first.",
          409
        )
      }
      if (check.outcome === "error") {
        throw new OpsOrderError("reconcile_failed", `Not cancelled — the payment could not be confirmed with Razorpay. ${check.detail}`, 503)
      }
    }
  }

  /**
   * Delivering a cash order is also collecting the money.
   *
   * For COD there is no gateway and no webhook — the payment happens at the door, and the only
   * moment anybody learns it happened is when the order is marked delivered. Doing it in the same
   * UPDATE rather than a second statement means an order cannot end up delivered but unpaid because
   * the process died between the two.
   *
   * Only from `awaiting`: a cash order somebody already reconciled by hand must not be re-marked,
   * and a prepaid order's payment is Razorpay's to confirm, never this screen's.
   */
  const collectsCash =
    input.next === "delivered" &&
    rows[0].payment_method === "cod" &&
    rows[0].payment_status === "awaiting"

  /* The condition travels with the UPDATE so two ops users pressing at once cannot both win. */
  const { rowCount } = await db.query(
    collectsCash
      ? `UPDATE orders.orders
            SET status = $1, payment_status = 'paid', updated_at = NOW()
          WHERE id = $2::uuid AND status = $3 AND payment_status = 'awaiting'`
      : `UPDATE orders.orders SET status = $1, updated_at = NOW()
          WHERE id = $2::uuid AND status = $3`,
    [input.next, input.orderId, from]
  )
  if (!rowCount) {
    throw new OpsOrderError("changed", "Somebody else moved that order. Reload and try again.", 409)
  }

  /* A PranaJiva cancellation reason is internal; the customer-visible event carries none. */
  await recordEvent(db, input.orderId, input.next, input.opsUserId, pjCancel ? undefined : (input.note ?? undefined))

  if (pjCancel) {
    await addAttentionNote(input.orderId, "cancel", `Cancelled. Reason: ${reason}`, input.actorEmail ?? input.opsUserId)
    await db.query(
      `INSERT INTO orders.order_attention (order_id, state, resolved_level, updated_by, updated_at)
       VALUES ($1::uuid, 'resolved', 'critical', $2, NOW())
       ON CONFLICT (order_id) DO UPDATE SET state = 'resolved', resolved_level = 'critical',
              updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [input.orderId, input.actorEmail ?? input.opsUserId]
    )
    /* Credit the customer applied to an order that was never paid goes back to their wallet — what
       the old sweep did, now done when a person cancels. A paid order's credit was spent. */
    if (rows[0].payment_status !== "paid" && Number(rows[0].credit_applied_paise) > 0 && rows[0].cart_id) {
      await releaseCartCredit({
        cartId: String(rows[0].cart_id),
        reason: `Order #${rows[0].display_id} was cancelled — credit returned`,
      })
    }
  }

  /**
   * The customer hears about it, if there is an approved template for this status.
   *
   * Detached on purpose: this sits inside an ops user's button press and MSG91's timeout is eight
   * seconds. A courtesy must not be able to make the screen feel broken, and the move has already
   * happened by the time this runs — the order is the fact, the text is the kindness.
   */
  if (collectsCash) {
    await recordEvent(db, input.orderId, input.next, input.opsUserId, "Cash collected on delivery")
    notifyOrderStatusDetached({ orderId: input.orderId, status: "paid" })
    /* A cash order earns joining cash at the door, which is the moment it becomes paid. Whether it
       QUALIFIES is a separate question the mechanic answers — prepaid_only exists precisely to say
       cash does not count, and that decision belongs there rather than in a condition here. */
    onOrderPaidDetached(input.orderId)
  }

  /* A cancelled order takes back what it earned — the wallet decides reclaim or write-off. */
  if (input.next === "cancelled") onOrderCancelledDetached(input.orderId)

  notifyOrderStatusDetached({ orderId: input.orderId, status: input.next })

  return { from, to: input.next }
}
