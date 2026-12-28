import { getOrdersDbPool } from "./db"
import { getCart, withOfferTotals, type Brand, type Cart } from "./cart"
import { createRazorpayOrder, verifyPaid } from "./razorpay"
import { applyCartCredit, releaseCartCredit } from "../wallet/cart-credit"
import { getEffectiveConfig } from "../wallet/reward-config"
import { notifyOrderStatusDetached } from "./notify"
import { onOrderCancelledDetached, onOrderPaidDetached } from "./growth"
import { recordOrderAttribution } from "./attribution"
import { recordRazorpayCollection } from "./payments"
import { confirmRedemptions, offersForCart, reserveRedemptions } from "../offers/store"
import { allocate, type Evaluation } from "../offers/evaluate"

/**
 * Orders.
 *
 * ── The decision this file exists to enforce ───────────────────────────────────────────────────
 * The order is written BEFORE the payment. Medusa creates it at `cart.complete()` — inside the
 * browser's return path — so a closed tab leaves a successful Razorpay payment and an abandoned
 * cart with nothing connecting them. That is what makes every checkout on the internet beg you not
 * to refresh the page.
 *
 * Here the order exists first, carrying the Razorpay order id, and `payment_status` moves
 * separately. The browser coming back is then a convenience rather than the only way an order can
 * come into being — and UPI collect, where the customer may approve minutes later on another phone,
 * stops being a special case.
 *
 * ── Why markOrderPaid is idempotent ────────────────────────────────────────────────────────────
 * Two paths lead to it and both fire in the ordinary case: the browser returning, and the webhook.
 * Whichever lands first wins and the second is a no-op. That is not an optimisation; it is the only
 * thing that makes running both safe.
 */

export type PaymentMethod = "razorpay" | "cod"

export interface PlacedOrder {
  id: string
  paymentMethod?: PaymentMethod
  displayId: number
  payablePaise: number
  subtotalPaise: number
  discountPaise?: number
  deliveryPaise?: number
  creditAppliedPaise: number
  razorpayOrderId: string | null
  paymentStatus: string
  status: string
}

export class OrderError extends Error {
  constructor(public code: string, message: string, public status = 400, public detail?: Record<string, unknown>) {
    super(message)
    this.name = "OrderError"
  }
}

type Client = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>
}

/**
 * Turn a cart into an order, then ask Razorpay for something to pay against.
 *
 * ── Order of operations, which is the whole point ──────────────────────────────────────────────
 * Cart is validated, the order row is committed, and only then is Razorpay called. If Razorpay is
 * unreachable the customer has an unpaid order they can return to rather than a lost cart — and if
 * the customer vanishes between the two, an order sits in `awaiting` where OPS can see it, instead
 * of nothing existing at all.
 *
 * The reverse order — Razorpay first — is what produces a payment nothing can be matched to.
 */
export async function placeOrder(input: {
  cartId: string
  customerId: string
  address: Record<string, unknown>
  /** Defaults to prepaid. "cod" is refused unless the brand's fulfilment config allows it. */
  paymentMethod?: PaymentMethod
  /** Optional, untrusted: where the visit came from (Sprint 8 Phase E). Never blocks the order. */
  attribution?: unknown
  /**
   * The offers the customer was shown (Cart.offers.signature). When given and no longer true — a gift
   * ran out, a campaign was paused or changed — the order is not placed and the customer sees the
   * updated cart before paying. Not a block: pressing pay again places it with what is true now.
   */
  offerSignature?: string | null
}): Promise<{ order: PlacedOrder; cart: Cart }> {
  const paymentMethod: PaymentMethod = input.paymentMethod === "cod" ? "cod" : "razorpay"
  let cart = await getCart(input.cartId)

  if (!cart) throw new OrderError("no_cart", "Your cart has expired. Please start again.")
  if (cart.status !== "active") {
    /* Already ordered. Returned rather than refused, so a double-submitted checkout lands on the
       order it already made instead of an error. */
    const existing = await findOrderByCart(input.cartId)
    if (existing) return { order: existing, cart }
    throw new OrderError("cart_closed", "That cart has already been ordered.")
  }
  if (!cart.items.length) throw new OrderError("empty_cart", "Your cart is empty.")
  if (cart.customerId && cart.customerId !== input.customerId) {
    throw new OrderError("not_your_cart", "Please start a new cart.", 403)
  }
  /**
   * Cash on delivery, only where the brand allows it.
   *
   * Checked against the config rather than hard-coded by brand, because which brands offer it is a
   * business decision — and checked on the SERVER because "cod" arriving in a request body is
   * otherwise a way to place a CrossFriend order that skips payment entirely. A cake is made before
   * it travels; a refused delivery is a total loss rather than a return to stock, which is exactly
   * why CrossFriend has it switched off.
   */
  if (paymentMethod === "cod") {
    const config = await getEffectiveConfig(cart.brand, cart.pincode, "fulfilment")
    if (!config?.params.cod_enabled) {
      throw new OrderError("cod_not_offered", "Cash on delivery is not available for this order.")
    }
  }

  if (cart.payablePaise <= 0) {
    /* Fully covered by credit is a real case and needs its own path — there is nothing for Razorpay
       to collect. Refused here rather than sent to a gateway that would reject a zero amount. */
    throw new OrderError(
      "nothing_to_pay",
      "This order is fully covered by your credit. Please contact us to place it."
    )
  }

  /* Offers (PranaJiva, switch on). Never throws: no offers is the fallback. Evaluated outside the
     lock; reserveRedemptions re-checks every limit under the campaign row lock. */
  const phone = normalisePhone((input.address as any)?.phone)
  const now = new Date()
  const offers: Evaluation = await offersForCart({
    cartId: cart.id,
    brand: cart.brand,
    customerId: input.customerId,
    phone,
    paymentMethod,
    items: cart.items,
    deliveryPaise: cart.deliveryPaise,
    now,
  })
  if (typeof input.offerSignature === "string" && input.offerSignature !== offers.signature) {
    throw offersChanged()
  }

  /* The money from offers — line discounts, order discount, waived delivery — from the same
     evaluation the redemptions are written from, so the order and its offers always agree. */
  if (offers.discountPaise > 0 || offers.deliveryWaivedPaise > 0) {
    cart = withOfferTotals(cart, offers)
    await fitCredit(cart)
    if (cart.payablePaise <= 0) {
      throw new OrderError("nothing_to_pay", "This order is fully covered by your credit. Please contact us to place it.")
    }
  }

  const pool = getOrdersDbPool()
  const client = await pool.connect()
  let order: PlacedOrder

  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`cart:${input.cartId}`])

    /* Re-read inside the lock: a second press that got here first has already closed the cart. */
    const { rows: still } = await client.query(
      `SELECT status FROM orders.carts WHERE id = $1`, [input.cartId])
    if (!still.length || still[0].status !== "active") {
      await client.query("ROLLBACK")
      const existing = await findOrderByCart(input.cartId)
      if (existing) return { order: existing, cart }
      throw new OrderError("cart_closed", "That cart has already been ordered.")
    }

    const { rows: created } = await client.query(
      `INSERT INTO orders.orders
         (cart_id, customer_id, brand, subtotal_paise, delivery_paise,
          credit_applied_paise, payable_paise, address, payment_method,
          discount_paise, delivery_waived_paise)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING id, display_id, subtotal_paise, discount_paise, delivery_paise, credit_applied_paise,
                 payable_paise, razorpay_order_id, payment_status, status, payment_method`,
      [
        input.cartId,
        input.customerId,
        cart.brand,
        cart.subtotalPaise,
        cart.deliveryPaise,
        cart.creditAppliedPaise,
        cart.payablePaise,
        JSON.stringify(input.address),
        paymentMethod,
        cart.discountPaise,
        cart.deliveryWaivedPaise ?? 0,
      ]
    )
    order = shape(created[0])

    /* A copy, not a view. What was ordered and what it cost must survive the catalogue and the
       pricing rules moving on — see the note on freezing in the cart service.
       Each line also keeps its offer discount and its share of the wallet credit (split in
       proportion to what the line costs after its discount, in whole paise, adding up exactly), so a
       refund can return money and credit in the proportions they were paid. */
    const nets = cart.items.map((i) => i.linePaise - (i.discountPaise ?? 0))
    const creditShares = allocate(cart.creditAppliedPaise, nets)
    for (const [n, item] of cart.items.entries()) {
      await client.query(
        `INSERT INTO orders.order_items
           (order_id, kind, ref_id, title, qty, unit_price_paise, spec, price_evaluation_id,
            discount_paise, credit_paise)
         SELECT $1, ci.kind, ci.ref_id, $3, ci.qty, ci.unit_price_paise, ci.spec,
                ci.price_evaluation_id, $4, $5
           FROM orders.cart_items ci WHERE ci.id = $2`,
        [order.id, item.id, item.title, item.discountPaise ?? 0, creditShares[n]]
      )
    }

    if (cart.brand === "pranajiva") {
      await recordOfferLines(client, order.id, offers, {
        customerId: input.customerId,
        phone,
        paymentMethod,
        now,
      })
    }

    await client.query(
      `UPDATE orders.carts SET status = 'ordered', updated_at = now() WHERE id = $1`,
      [input.cartId]
    )
    /* Behind its own savepoint: a bad or failed attribution write never stops the order. */
    await recordOrderAttribution(client, order.id, cart.brand, new Date(), input.attribution)
    await recordEvent(
      client,
      order.id,
      "placed",
      "system",
      paymentMethod === "cod" ? "Order placed, to be paid on delivery" : "Order placed, awaiting payment"
    )

    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }

  /**
   * A cash order is finished here.
   *
   * No gateway, no payment to wait on, and the database refuses a razorpay_order_id on it. The money
   * arrives at the door; an operator records what was collected, and when, in OPS (payments.ts).
   */
  if (paymentMethod === "cod") {
    /**
     * Confirmed to the customer here, and only for cash.
     *
     * This is the moment the storefront shows "Your order is confirmed · Order #1082", so it is the
     * moment the text should arrive — the screen and the SMS say the same thing about the same
     * number, because `ORDER` is the display_id that screen prints.
     *
     * A card order deliberately does NOT get this. Its order row exists before any money has moved,
     * so firing here would confirm an order to somebody who then closes the Razorpay window without
     * paying — which has already happened once. For that path the confirmation is the `paid` rule,
     * fired by confirmOrderPaid below, at the moment the same screen appears for them.
     *
     * Detached because an eight-second MSG91 timeout must not sit inside the shopper's Place Order
     * press, and the order is already committed above regardless of what the provider does.
     */
    notifyOrderStatusDetached({ orderId: order.id, status: "placed" })

    /* And us, on the same occasion and for the same reason — a cash order is real the moment it
       exists, so this is the moment somebody has work to do. The rule carries the number. */
    notifyOrderStatusDetached({ orderId: order.id, status: "ops_new_order" })
    return { order, cart }
  }

  /**
   * Razorpay, after the order is safely committed.
   *
   * A failure here leaves a real order in `awaiting` with no razorpay_order_id — recoverable, and
   * visible to OPS. The customer is told to try again, and trying again attaches a payment to the
   * order that already exists rather than creating a second one.
   */
  try {
    const rzp = await createRazorpayOrder({
      amountPaise: order.payablePaise,
      receipt: order.id,
      notes: { order_id: order.id, display_id: String(order.displayId) },
    })
    await getOrdersDbPool().query(
      `UPDATE orders.orders SET razorpay_order_id = $2, updated_at = now() WHERE id = $1`,
      [order.id, rzp.id]
    )
    order.razorpayOrderId = rzp.id
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[orders] order ${order.id} created but Razorpay refused: ${message}`)
    throw new OrderError(
      "gateway_failed",
      "Your order is saved but we could not start the payment. Please try again in a moment.",
      502
    )
  }

  return { order, cart }
}

/**
 * Mark an order paid, once, whichever path gets here first.
 *
 * ── Why it verifies rather than trusts its caller ──────────────────────────────────────────────
 * Both callers are notifications from outside: a browser saying Razorpay told it so, and a webhook
 * saying the same. Neither is evidence. This asks Razorpay directly, every time, and only a
 * `status: "paid"` from them moves anything.
 *
 * ── Why the amount is checked ──────────────────────────────────────────────────────────────────
 * The order Razorpay reports must be for what we asked. Without this, a Razorpay order created for
 * a different cart — or an amount edited between creation and payment — would confirm an order that
 * was never paid for in full.
 */
function offersChanged(): OrderError {
  return new OrderError(
    "offers_changed",
    "The offers on your cart have changed. Please check your cart and place the order again.",
    409
  )
}

/**
 * Wallet credit must still fit once offers are applied: never more than the goods after discounts,
 * and never more than the brand's cap of what is paid. Credit applied before a discount appeared can
 * be too much; it is then put back, re-applied at what fits, and the customer is shown the revised
 * total before paying. Never silently changes what they pay.
 */
async function fitCredit(cart: Cart): Promise<void> {
  if (cart.creditAppliedPaise <= 0 || !cart.customerId) return
  const economics = await getEffectiveConfig(cart.brand, cart.pincode, "economics")
  const capBps = Number(economics?.params.promo_redemption_cap_bps ?? 10000)
  const payableBeforeCredit = cart.subtotalPaise + cart.deliveryPaise - cart.discountPaise
  const redeemable = cart.subtotalPaise - cart.discountPaise
  const ceiling = Math.max(0, Math.min(redeemable, Math.floor((payableBeforeCredit * capBps) / 10000)))
  if (cart.creditAppliedPaise <= ceiling) return
  await releaseCartCredit({ cartId: cart.id, reason: "Credit re-fitted after an offer discount" })
  await applyCartCredit({
    customerId: cart.customerId,
    cartId: cart.id,
    brand: cart.brand,
    pincode: cart.pincode,
    payablePaise: payableBeforeCredit,
    redeemablePaise: redeemable,
  })
  throw new OrderError(
    "credit_changed",
    "Your offer lowered the order total, so the credit used has been adjusted. Please check your total and place the order again.",
    409
  )
}

/** Ten digits, for matching one person across orders. Null when there is nothing usable. */
function normalisePhone(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "")
  return digits.length >= 10 ? digits.slice(-10) : null
}

/**
 * Inside placement's transaction (PranaJiva only):
 *   1. redemptions for every applied offer, counted against limits under the campaign lock — a limit
 *      reached since the cart was shown rolls the order back with offers_changed;
 *   2. each gift as a real ₹0 order line (list price, campaign, redemption), so Production, dispatch
 *      and the packing list see it like any other line;
 *   3. list price and a manufacturing-cost snapshot on every catalogue line, for margins later.
 *
 * Step 3 runs under a savepoint and is best effort: a cost that cannot be worked out is recorded as
 * unknown, never a reason the order fails. Before the Offers migration, offers are off (step 1 and 2
 * have nothing to do) and step 3 quietly does nothing.
 */
async function recordOfferLines(
  client: Client,
  orderId: string,
  offers: Evaluation,
  who: { customerId: string; phone: string | null; paymentMethod: PaymentMethod; now: Date }
): Promise<void> {
  if (offers.applied.length) {
    const ids = await reserveRedemptions(client, {
      orderId,
      applied: offers.applied,
      customerId: who.customerId,
      phone: who.phone,
      paymentMethod: who.paymentMethod,
      now: who.now,
    })
    if (!ids) throw offersChanged()

    for (const a of offers.applied) {
      for (const g of a.gifts) {
        await client.query(
          `INSERT INTO orders.order_items
             (order_id, kind, ref_id, title, qty, unit_price_paise, spec,
              list_unit_price_paise, is_complimentary, offer_campaign_id, offer_redemption_id)
           VALUES ($1, 'catalogue', $2, $3, $4, 0, $5, $6, TRUE, $7::uuid, $8::uuid)`,
          [
            orderId,
            g.variantId,
            g.title,
            g.qty,
            JSON.stringify({
              title: g.title,
              thumbnail: g.thumbnail,
              complimentary: true,
              offer: { ref: a.ref, title: a.title },
            }),
            g.listUnitPaise,
            a.campaignId,
            ids.get(a.campaignId),
          ]
        )
      }
    }
  }

  await client.query("SAVEPOINT order_costs")
  try {
    await client.query(
      `UPDATE orders.order_items oi
          SET list_unit_price_paise = COALESCE(oi.list_unit_price_paise, oi.unit_price_paise),
              cost_snapshot = c.est,
              unit_cost_paise = (c.est->>'totalPaise')::numeric::int
         FROM (SELECT id, pranajiva.estimate_unit_cost(ref_id) AS est
                 FROM orders.order_items WHERE order_id = $1 AND kind = 'catalogue') c
        WHERE oi.id = c.id`,
      [orderId]
    )
    if (offers.applied.length) {
      /* Gift cost per redemption, only when every gift line's cost is known. */
      await client.query(
        `UPDATE offers.redemptions r
            SET gift_cost_paise = s.cost
           FROM (SELECT offer_redemption_id AS id,
                        CASE WHEN bool_and(unit_cost_paise IS NOT NULL) THEN sum(unit_cost_paise * qty)::int END AS cost
                   FROM orders.order_items WHERE order_id = $1 AND is_complimentary GROUP BY 1) s
          WHERE r.id = s.id`,
        [orderId]
      )
    }
    await client.query("RELEASE SAVEPOINT order_costs")
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT order_costs")
  }
}

export async function markOrderPaid(input: {
  razorpayOrderId: string
  razorpayPaymentId?: string | null
  actor?: string
}): Promise<{ changed: boolean; orderId: string | null; reason?: string }> {
  const pool = getOrdersDbPool()

  const { rows } = await pool.query(
    `SELECT id, payable_paise, payment_status FROM orders.orders WHERE razorpay_order_id = $1`,
    [input.razorpayOrderId]
  )
  if (!rows.length) {
    /* A payment for an order we have no record of. Logged loudly: it means money moved against a
       Razorpay order this system did not create, which is either a stale environment pointing at
       the same keys, or something worth a person looking at. */
    console.error(`[orders] paid notification for unknown razorpay order ${input.razorpayOrderId}`)
    return { changed: false, orderId: null, reason: "unknown_order" }
  }

  const order = rows[0]
  if (order.payment_status === "paid") {
    /* The other path got here first. The ordinary case, not an error. */
    return { changed: false, orderId: order.id, reason: "already_paid" }
  }

  const verdict = await verifyPaid(input.razorpayOrderId)
  if (!verdict.paid) {
    return { changed: false, orderId: order.id, reason: `not_paid:${verdict.status}` }
  }
  if (verdict.amountPaise !== order.payable_paise) {
    console.error(
      `[orders] amount mismatch on ${order.id}: razorpay ${verdict.amountPaise}, order ${order.payable_paise}`
    )
    return { changed: false, orderId: order.id, reason: "amount_mismatch" }
  }

  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    /* Conditional on still being unpaid, so two simultaneous callers cannot both write the event. */
    const res = await client.query(
      `UPDATE orders.orders
          SET payment_status = 'paid',
              razorpay_payment_id = COALESCE($2, razorpay_payment_id),
              updated_at = now()
        WHERE id = $1 AND payment_status <> 'paid'`,
      [order.id, input.razorpayPaymentId ?? null]
    )

    if (!res.rowCount) {
      await client.query("ROLLBACK")
      return { changed: false, orderId: order.id, reason: "already_paid" }
    }

    /* The money itself, once per Razorpay order: a repeated notification cannot add a second collection. */
    await recordRazorpayCollection(client, {
      orderId: order.id,
      razorpayOrderId: input.razorpayOrderId,
      razorpayPaymentId: input.razorpayPaymentId ?? null,
      amountPaise: Number(order.payable_paise),
      actor: input.actor ?? "system",
    })

    /* Gifts held for this card payment are now the customer's. Under a savepoint: before the Offers
       migration there is nothing to confirm, and that must never stand between a payment and its order. */
    await client.query("SAVEPOINT offer_confirm")
    try {
      await confirmRedemptions(client, order.id)
      await client.query("RELEASE SAVEPOINT offer_confirm")
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT offer_confirm")
    }

    await recordEvent(
      client as unknown as Client,
      order.id,
      "placed",
      input.actor ?? "system",
      "Payment confirmed by Razorpay"
    )
    await client.query("COMMIT")

    /**
     * Told after the money is committed, never before, and never awaited.
     *
     * After the COMMIT because a text saying "payment confirmed" must not be able to go out ahead of
     * a transaction that then rolls back. Not awaited because this is also the webhook's response
     * path — Razorpay retries anything slow, and an 8-second SMS timeout inside it would turn one
     * confirmed payment into a stream of duplicate deliveries.
     */
    notifyOrderStatusDetached({ orderId: order.id, status: "paid" })

    /**
     * And us — but only now, not when the order row was written.
     *
     * A card order exists before any money has moved, and an order whose shopper then closes the
     * Razorpay window is not work for anybody. Alerting at creation would have paged somebody for
     * order 1088, which was exactly that. Payment is the first moment a card order is real, so it
     * is the moment the alert belongs, and the unique index on the log means an order alerted here
     * can never be alerted twice.
     */
    notifyOrderStatusDetached({ orderId: order.id, status: "ops_new_order" })

    /* And whatever this order earns them. Detached for the same reason: this is the webhook's
       response path, and Razorpay retries anything slow. */
    onOrderPaidDetached(order.id)

    return { changed: true, orderId: order.id }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** Every movement, appended. This is what the MSG91 flows hang off. */
export async function recordEvent(
  client: Client,
  orderId: string,
  status: string,
  actor: string,
  note?: string
): Promise<void> {
  await client.query(
    `INSERT INTO orders.order_events (order_id, status, actor, note) VALUES ($1,$2,$3,$4)`,
    [orderId, status, actor, note ?? null]
  )
}

export async function getOrder(orderId: string): Promise<PlacedOrder | null> {
  const { rows } = await getOrdersDbPool().query(
    `SELECT id, display_id, subtotal_paise, credit_applied_paise, payable_paise,
            razorpay_order_id, payment_status, status
       FROM orders.orders WHERE id = $1`,
    [orderId]
  )
  return rows.length ? shape(rows[0]) : null
}

async function findOrderByCart(cartId: string): Promise<PlacedOrder | null> {
  const { rows } = await getOrdersDbPool().query(
    `SELECT id, display_id, subtotal_paise, credit_applied_paise, payable_paise,
            razorpay_order_id, payment_status, status
       FROM orders.orders WHERE cart_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [cartId]
  )
  return rows.length ? shape(rows[0]) : null
}

function shape(r: any): PlacedOrder {
  return {
    id: r.id,
    displayId: r.display_id,
    subtotalPaise: r.subtotal_paise,
    discountPaise: r.discount_paise ?? 0,
    deliveryPaise: r.delivery_paise ?? undefined,
    creditAppliedPaise: r.credit_applied_paise,
    payablePaise: r.payable_paise,
    razorpayOrderId: r.razorpay_order_id,
    paymentStatus: r.payment_status,
    status: r.status,
    paymentMethod: r.payment_method,
  }
}

/**
 * Give back credit on orders nobody paid for.
 *
 * ── The hole this closes ───────────────────────────────────────────────────────────────────────
 * Credit leaves the wallet the moment a customer applies it at the cart, because the amount they
 * are charged drops at that moment and the two have to agree. release-abandoned-cart-credit gives
 * it back when a cart never becomes an order. Nothing gave it back when the cart DID become an
 * order and the order was never paid — the customer closed the tab, the payment failed, they
 * changed their mind — and the redemption simply stood for ever.
 *
 * Found in production with a real balance: a ₹100 signup bonus consumed by two orders that were
 * placed and never paid, leaving the customer at zero with nothing on any screen explaining where
 * their money went.
 *
 * ── Why it cancels rather than just refunding the credit ───────────────────────────────────────
 * Because payable_paise is subtotal + delivery − credit, enforced by orders_totals_ck, and a
 * Razorpay order was created for that figure. Returning the credit while leaving the order open
 * would leave an order whose total no longer matches what the customer can pay, and the constraint
 * would refuse the update anyway. An order that has been unpaid this long is not a live order, so
 * it is closed and the money returned together.
 *
 * ── What it will never touch ───────────────────────────────────────────────────────────────────
 * Anything paid. The guard is on payment_status, not on elapsed time, because a slow UPI collect
 * that lands after the cutoff must not have its order cancelled underneath it — markOrderPaid is
 * the authority on whether money arrived, and it always asks Razorpay.
 *
 * And no PranaJiva order at all, prepaid or cash (owner decision, 9 Dec 2026). The sweep had been
 * cancelling PranaJiva cash orders not dispatched within a day — #1091 (27 Nov) was lost that way,
 * with nobody told. The filter is in both the SELECT and the UPDATE so neither can drift. A PranaJiva order is
 * never closed by elapsed time or missing payment; it is surfaced in OPS for a person to follow up,
 * and only a person cancels it. Razorpay's own payment-session expiry and markOrderPaid's
 * reconciliation are untouched — an unpaid PranaJiva order simply stays open until someone acts.
 * CrossFriend keeps the sweep exactly as it was before 9 Dec, cash on delivery included (its
 * wallet-credit release depends on it). Commit 8e31901 had briefly also exempted CrossFriend COD;
 * that was scoped back to PranaJiva only — CrossFriend had never taken a COD order, so nothing
 * was affected in between.
 */
export async function cancelAbandonedOrders(input: {
  olderThanHours?: number
  at?: Date
} = {}): Promise<{ orders: number; releasedPaise: number }> {
  const hours = input.olderThanHours ?? 24
  const at = input.at ?? new Date()
  const db = getOrdersDbPool()

  const { rows } = await db.query(
    `SELECT id, display_id, cart_id, credit_applied_paise
       FROM orders.orders
      WHERE payment_status = 'awaiting'
        AND status = 'placed'
        AND brand <> 'pranajiva'
        AND created_at < $1::timestamptz - ($2 || ' hours')::interval`,
    [at, String(hours)]
  )

  let releasedPaise = 0
  let orders = 0

  for (const order of rows) {
    /* One order's failure must not strand every later one, so each is handled on its own. */
    try {
      /**
       * Re-checked inside the loop against the live row, not the snapshot above.
       *
       * The webhook runs concurrently with this job. An order that was awaiting when the query ran
       * can be paid by the time its turn comes, and cancelling it then would take the credit back
       * off an order the customer has actually paid for. The UPDATE carries the condition itself,
       * so the database decides rather than this process.
       */
      const { rowCount } = await db.query(
        `UPDATE orders.orders
            SET status = 'cancelled', updated_at = NOW()
          WHERE id = $1::uuid AND payment_status = 'awaiting' AND status = 'placed'
            AND brand <> 'pranajiva'`,
        [order.id]
      )
      if (!rowCount) continue

      if (Number(order.credit_applied_paise) > 0 && order.cart_id) {
        const { releasedPaise: back } = await releaseCartCredit({
          cartId: String(order.cart_id),
          reason: `Order #${order.display_id} was not paid — credit returned`,
        })
        releasedPaise += back
      }

      await recordEvent(
        db,
        order.id,
        "cancelled",
        "system",
        "Not paid — order closed and any credit returned"
      )
      /* And anything it earned. An unpaid order that never happened must not leave a grant behind. */
      onOrderCancelledDetached(order.id)
      orders += 1
    } catch (error) {
      console.error(
        `[orders] could not close unpaid order ${order.id}: ` +
          (error instanceof Error ? error.message : String(error))
      )
    }
  }

  return { orders, releasedPaise }
}
