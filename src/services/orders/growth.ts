import { getOrdersDbPool } from "./db"
import { evaluateJoiningCash, isNotGranted, issueJoiningCash } from "../wallet/joining-cash"
import { clawbackOrderRewards } from "../wallet/sweeper"
import { getEffectiveConfig } from "../wallet/reward-config"
import type { Brand } from "./cart"

/**
 * What an order owes the customer who placed it.
 *
 * ── Why this file exists ───────────────────────────────────────────────────────────────────────
 * Joining cash was wired to Medusa through a subscriber on `OrderService.Events.PLACED`. When
 * ordering moved to orders.orders that event stopped happening, and nothing replaced it — so from
 * the cutover a first order earned nobody anything, silently, with the whole mechanism still built
 * and working behind it. Nobody noticed because no real order has been placed since.
 *
 * ── Why it fires on PAID rather than on placed ─────────────────────────────────────────────────
 * The Medusa subscriber ran at placement and worked out separately whether the order was prepaid,
 * because in Medusa an order exists only once payment has been authorised. Here an order exists
 * before any money moves, so "placed" means nothing has been paid yet — and granting joining cash
 * there would hand credit to anybody who reached the checkout and walked away.
 *
 * Paid is also the one moment that is identical for both payment methods. A card order becomes paid
 * when Razorpay confirms it; a cash order becomes paid when ops marks it delivered. Hooking the
 * state rather than the method means cash on delivery needed no special case here at all.
 *
 * ── Why nothing here can break an order ────────────────────────────────────────────────────────
 * Every path returns a reason instead of throwing, and callers do not await a result they act on.
 * A grant that fails is money we owe and can pay later; an order that fails because a grant did is
 * a customer who did not get their cake.
 */

export type GrantOutcome =
  | { granted: false; reason: string }
  | { granted: true; which: number; amountPaise: number }

/** Medusa's sales channel names map to brands; ours carries the brand on the order itself. */
function brandOf(value: string | null | undefined): Brand {
  return value === "pranajiva" ? "pranajiva" : "crossfriend"
}

/**
 * Settle what a newly paid order earns.
 *
 * Idempotent through the ledger rather than through a flag here: joining cash is written with the
 * order id on it and a unique index refuses a second grant of the same type for the same order. So
 * a webhook and a browser callback both arriving, or ops correcting a delivery twice, costs one
 * wasted query and grants nothing extra.
 */
export async function onOrderPaid(orderId: string): Promise<GrantOutcome> {
  try {
    const { rows } = await getOrdersDbPool().query(
      `SELECT o.id, o.customer_id, o.brand, o.payable_paise, o.subtotal_paise, o.delivery_paise,
              o.payment_method, o.address,
              COALESCE((to_jsonb(o)->>'discount_paise')::int, 0) AS discount_paise
         FROM orders.orders o
        WHERE o.id = $1::uuid`,
      [orderId]
    )
    if (!rows.length) return { granted: false, reason: "no_such_order" }

    const order = rows[0]
    /* A guest order has nobody to credit. Nothing is wrong; there is simply no wallet. */
    if (!order.customer_id) return { granted: false, reason: "guest" }

    const address = (order.address ?? {}) as Record<string, string>

    const outcome = await issueJoiningCash({
      customerId: order.customer_id,
      orderId: order.id,
      brand: brandOf(order.brand),
      pincode: address.postal_code ?? null,
      /**
       * What the customer paid, delivery included.
       *
       * The minimum order is a figure somebody recognises from their own basket, and a ₹699 minimum
       * that silently meant ₹699-before-delivery would refuse a customer who saw ₹720 on their
       * screen and would be right to complain. Referral commission takes the opposite view for a
       * different reason — see referral-payout.
       */
      /* Offer discounts come off (free gifts are ₹0 lines and were never in the subtotal). */
      totalPaise:
        Number(order.subtotal_paise ?? 0) - Number(order.discount_paise ?? 0) + Number(order.delivery_paise ?? 0),
      /**
       * Paid before it shipped, or paid at the door.
       *
       * This is called only when an order has become paid, so both are true in the ordinary sense —
       * but `prepaid_only` exists to exclude cash, where the money arrives after the cost has been
       * incurred and a refused delivery is a total loss. So the method is what answers it, not the
       * status that got us here.
       */
      isPrepaid: order.payment_method !== "cod",
      shippingAddress: address.address_1
        ? {
            line1: address.address_1,
            line2: address.address_2 ?? null,
            city: address.city,
            postalCode: address.postal_code,
          }
        : null,
    })

    if (isNotGranted(outcome)) {
      return { granted: false, reason: outcome.reason }
    }

    console.log(
      `[orders/growth] order ${order.id}: joining cash ${outcome.which} of 2, ` +
        `₹${(outcome.amountPaise / 100).toFixed(2)}`
    )
    return { granted: true, which: outcome.which, amountPaise: outcome.amountPaise }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`[orders/growth] joining cash failed for order ${orderId}: ${detail}`)
    return { granted: false, reason: "error" }
  }
}

/**
 * Take back what a cancelled order earned.
 *
 * ── Why this is not simply the opposite of onOrderPaid ─────────────────────────────────────────
 * It is a policy question, not an arithmetic one, and the policy lives in the wallet: whether a
 * grant is reclaimed, written off, or left alone depends on whether the customer has already spent
 * it. clawbackOrderRewards owns that and keys on the order id, which is why it needed no change for
 * our orders — only somebody to call it, since the Medusa CANCELED event it listened for no longer
 * happens.
 *
 * Reversing a redemption is a different matter and deliberately not done here: credit the customer
 * SPENT on a cancelled order is returned by the order service when it closes the order, because
 * that is their money rather than a reward.
 */
export async function onOrderCancelled(orderId: string): Promise<void> {
  try {
    const result = await clawbackOrderRewards(orderId)
    if (result.grantsReversed > 0) {
      console.log(
        `[orders/growth] order ${orderId} cancelled: reversed ${result.grantsReversed} grant(s), ` +
          `₹${(result.paiseReclaimed / 100).toFixed(2)} reclaimed` +
          (result.paiseWrittenOff > 0
            ? `, ₹${(result.paiseWrittenOff / 100).toFixed(2)} written off (already spent)`
            : "")
      )
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`[orders/growth] clawback failed for order ${orderId}: ${detail}`)
  }
}

/**
 * A refund was recorded. Takes back the referral reward when the order no longer qualifies.
 *
 * Only the referral reward: joining cash and cashback keep their existing behaviour on refunds, which
 * this change was not asked to alter. Before the reward is paid nothing needs undoing — the payout
 * reads the refund itself (an order refunded in full is no longer "paid", and the minimum is measured
 * after refunds). After it is paid, a full refund, or a partial one that takes the goods below the
 * minimum in force, reverses it. Credit already spent or expired is handled by the clawback policy
 * (write it off, or carry a debt) — never by inventing an entry.
 */
export async function onOrderRefunded(orderId: string): Promise<void> {
  try {
    const db = getOrdersDbPool()
    const { rows: grants } = await db.query(
      `SELECT e.brand, e.pincode FROM wallet.entries e
        WHERE e.order_id = $1 AND e.entry_type = 'referral_earn'
          AND NOT EXISTS (SELECT 1 FROM wallet.entries r WHERE r.entry_type = 'reversal' AND r.source_entry_id = e.id)
        LIMIT 1`,
      [orderId]
    )
    if (!grants.length) return
    const { rows } = await db.query(
      `SELECT o.subtotal_paise, o.payment_status,
              COALESCE((SELECT SUM(p.amount_paise) FROM orders.payment_entries p
                         WHERE p.order_id = o.id AND p.kind = 'refund'), 0)::int AS refunded_paise
         FROM orders.orders o WHERE o.id = $1::uuid`,
      [orderId]
    )
    if (!rows.length) return
    const config = await getEffectiveConfig(grants[0].brand, grants[0].pincode ?? null, "referral")
    const minPaise = Number(config?.params?.min_order_paise ?? 0)
    const left = Number(rows[0].subtotal_paise ?? 0) - Number(rows[0].refunded_paise ?? 0)
    const reverse = rows[0].payment_status === "refunded" || left <= 0 || (minPaise > 0 && left < minPaise)
    if (!reverse) return
    const result = await clawbackOrderRewards(orderId, ["referral_earn"], "Friend's order refunded.")
    if (result.grantsReversed > 0) {
      console.log(
        `[orders/growth] order ${orderId} refunded: referral reward reversed, ` +
          `₹${(result.paiseReclaimed / 100).toFixed(2)} reclaimed, ₹${(result.paiseWrittenOff / 100).toFixed(2)} written off`
      )
    } else if (result.paiseWrittenOff > 0) {
      /* Nothing left to take back: the referrer had already spent it or it had expired. No entry is
         written for that — there is no money movement to record. */
      console.log(`[orders/growth] order ${orderId} refunded: referral reward already spent or expired, nothing to reclaim`)
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`[orders/growth] referral refund check failed for order ${orderId}: ${detail}`)
  }
}

export function onOrderRefundedDetached(orderId: string): void {
  void onOrderRefunded(orderId).catch(() => {
    /* onOrderRefunded already logs. */
  })
}

export function onOrderCancelledDetached(orderId: string): void {
  void onOrderCancelled(orderId).catch(() => {
    /* onOrderCancelled already logs. */
  })
}

/** Fire and forget, for callers whose own job must not wait on a grant. */
export function onOrderPaidDetached(orderId: string): void {
  void onOrderPaid(orderId).catch(() => {
    /* onOrderPaid already logs; this only stops an unhandled rejection. */
  })
}

/**
 * What an order WOULD earn, without granting it.
 *
 * For OPS and for tests: the same decision, with its reasoning, and nothing written. Useful when
 * somebody asks why a particular customer did not get joining cash they expected.
 */
export async function previewOrderGrant(orderId: string) {
  const { rows } = await getOrdersDbPool().query(
    `SELECT id, customer_id, brand, subtotal_paise, delivery_paise, payment_method, address
       FROM orders.orders WHERE id = $1::uuid`,
    [orderId]
  )
  if (!rows.length) return null

  const order = rows[0]
  if (!order.customer_id) return null
  const address = (order.address ?? {}) as Record<string, string>

  return evaluateJoiningCash({
    customerId: order.customer_id,
    orderId: order.id,
    brand: brandOf(order.brand),
    pincode: address.postal_code ?? null,
    totalPaise: Number(order.subtotal_paise ?? 0) + Number(order.delivery_paise ?? 0),
    isPrepaid: order.payment_method !== "cod",
    shippingAddress: address.address_1
      ? {
          line1: address.address_1,
          line2: address.address_2 ?? null,
          city: address.city,
          postalCode: address.postal_code,
        }
      : null,
  })
}
