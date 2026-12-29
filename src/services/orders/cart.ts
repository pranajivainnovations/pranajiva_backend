import { getOrdersDbPool } from "./db"
import { variantThumbnails } from "./variant-image"
import { evaluatePrice, persistEvaluation } from "../pricing/pricing-engine"
import { getCartCredit, quoteCartCredit } from "../wallet/cart-credit"
import { getEffectiveConfig } from "../wallet/reward-config"
import { moveCartCodes, offersForCart, recordCartDaily } from "../offers/store"
import type { AppliedOffer, CodeState, GiftChoice, GiftLine, NearOffer, SkippedOffer } from "../offers/evaluate"

/**
 * The cart.
 *
 * ── The one rule that matters ──────────────────────────────────────────────────────────────────
 * A caller says WHAT they want, never what it costs. `addItem` takes a kind, a reference and a
 * spec; the price is resolved here, server-side, from the pricing engine or from the catalogue.
 * There is no parameter anywhere in this file that a browser could use to choose its own price —
 * the same reasoning that keeps the wallet's redemption cap on the server.
 *
 * ── Why a design is an item and not a product ──────────────────────────────────────────────────
 * Because it never needed to be one. A draft Medusa product with a variant, a shipping profile, a
 * sales channel and an `inventory_quantity` of zero existed for exactly one reason: `addItem` took a
 * variantId, so a cake had to become a catalogue entry before it could be bought. Here `kind` says
 * what a line is and `ref_id` says which one, so a design goes in as itself.
 *
 * ── Money ──────────────────────────────────────────────────────────────────────────────────────
 * Integers of paise throughout. The pricing engine returns RUPEES — `500.00` — so the conversion
 * happens once, in resolvePrice, and never again. Catalogue prices are already paise in
 * money_amount, so they are not converted at all. Getting this wrong in either direction is a 100x
 * price bug, which is why there is exactly one place it can happen.
 */

export type ItemKind = "catalogue" | "studio_design"
export type Brand = "crossfriend" | "pranajiva"

export interface CartItem {
  id: string
  kind: ItemKind
  refId: string
  title: string
  /** Null for a studio design, whose image is reached through ai_studio by its own id. */
  thumbnail: string | null
  /** The catalogue product's metadata, frozen at add time — category badges read it. */
  metadata: Record<string, unknown> | null
  qty: number
  unitPricePaise: number
  linePaise: number
  /** Offer discount on this line (PranaJiva offers); 0 or absent when none. */
  discountPaise?: number
  spec: Record<string, unknown>
}

export interface Cart {
  id: string
  customerId: string | null
  brand: Brand
  pincode: string | null
  status: string
  items: CartItem[]
  subtotalPaise: number
  /** From the brand's fulfilment config. Zero everywhere today, and a setting rather than a rule. */
  deliveryPaise: number
  creditAppliedPaise: number
  /** Offer discounts, set by attachOffers; 0 without offers. Never more than the goods less ₹1. */
  discountPaise: number
  /** Delivery an offer waived; deliveryPaise is then what is still charged. */
  deliveryWaivedPaise?: number
  payablePaise: number
  /**
   * Offers on this cart (PranaJiva, when the Offers switch is on). Attached at the route boundary by
   * attachOffers, like credit. Gifts are shown at ₹0 and are not cart lines: placement adds them to
   * the order from the same evaluation, so a gift can never be bought, edited or carried by itself.
   */
  offers?: CartOffers | null
  /**
   * What the customer could spend here, for the screen to explain itself.
   *
   * Null for a guest, and null if the wallet could not be read — never an error, because a cart
   * that cannot quote credit still shows the right price to pay. Absent from the internal reads
   * that place an order; it is attached at the route boundary by attachCreditQuote below.
   */
  credit?: CreditQuote | null
}

/**
 * The three numbers a customer needs, and the reason behind them.
 *
 * "You have ₹500" alone is not enough — if only ₹200 of it can go on this order the screen has to
 * say so before the button is pressed, or the total changes by less than expected and the only
 * explanation available is that something is broken. `limitedBy` is what turns a number into a
 * sentence.
 */
export interface CreditQuote {
  balancePaise: number
  applicablePaise: number
  appliedPaise: number
  limitedBy: "balance" | "cap" | "order" | "nothing_to_apply"
  /** The redemption cap as a whole percentage, so the screen can name the rule it is explaining. */
  capPercent: number
}

export interface CartOffers {
  applied: AppliedOffer[]
  gifts: GiftLine[]
  choices: GiftChoice[]
  near: NearOffer[]
  skipped: SkippedOffer[]
  /** Sent back with the order; a mismatch means the offers changed and the customer is shown why. */
  signature: string
  /** Phase 3: the codes this cart holds and what each did. Absent when the cart holds none. */
  codes?: CodeState[]
}

type Client = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>
}

const MAX_QTY = 99

/* ── reading ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * The cart as the customer should see it.
 *
 * Totals are summed from the frozen `unit_price_paise` on each line, never recomputed from the
 * pricing engine. A rule changed this morning must not silently restate what somebody was quoted
 * last night — and if a price genuinely needs to move, that is a deliberate re-add, not a surprise
 * at the bottom of a page they were already reading.
 */
/**
 * Whether a string can be a cart id at all.
 *
 * ── Why this exists ────────────────────────────────────────────────────────────────────────────
 * orders.carts.id is a uuid. Medusa's cart ids were ULIDs of the form `cart_01KW68Y0DG...`, and
 * browsers that used this site before ordering moved off Medusa still hold one in localStorage.
 * Passing it to Postgres does not return "no rows" — it raises
 *
 *     invalid input syntax for type uuid: "cart_01KW68Y0DGT5GFG202ZWZ3H7PF"
 *
 * which surfaced as a 500 on POST /store/cart and POST /store/cart/items. Every returning visitor
 * from before the migration had a permanently broken cart: they could not add anything, and they
 * could not even get a new cart, because the storefront sends its stored id along when asking for
 * one. A visitor with empty localStorage was fine, which is why it never showed up in testing.
 *
 * Treating an unparseable id as "no such cart" is the correct reading of it — that cart genuinely
 * does not exist here — and it lets getOrCreateCart fall through and issue a fresh one, which
 * repairs the browser on the next request with no action from anybody.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isCartId(value: string | null | undefined): boolean {
  return typeof value === "string" && UUID_RE.test(value.trim())
}

export async function getCart(cartId: string, client?: Client): Promise<Cart | null> {
  /* A stale Medusa id, or anything else that is not a uuid, is not a cart we have. */
  if (!isCartId(cartId)) return null

  const db = client ?? getOrdersDbPool()

  const { rows: carts } = await db.query(
    `SELECT id, customer_id, brand, pincode, status FROM orders.carts WHERE id = $1`,
    [cartId]
  )
  if (!carts.length) return null

  const { rows: items } = await db.query(
    `SELECT id, kind, ref_id, qty, unit_price_paise, spec
       FROM orders.cart_items WHERE cart_id = $1 ORDER BY created_at`,
    [cartId]
  )

  const [creditApplied, deliveryPaise] = await Promise.all([
    creditOn(cartId, client),
    deliveryFor(carts[0].brand, carts[0].pincode, items),
  ])

  return shape(carts[0], items, creditApplied, deliveryPaise)
}

/**
 * What the wallet says is already on this cart.
 *
 * Read from the ledger rather than held as a column here, because the ledger is where redemption
 * actually happens and a second copy would be a second thing that can be wrong. Never fatal: a cart
 * that cannot read its credit still shows the right price to pay, just without the discount — which
 * is recoverable, whereas showing a discount that was never redeemed is not.
 */
async function creditOn(cartId: string, client?: Client): Promise<number> {
  try {
    const credit = await getCartCredit(cartId, client as any)
    return credit?.amountPaise ?? 0
  } catch {
    return 0
  }
}

/**
 * What delivery costs this cart.
 *
 * ── Why it is a config read and not a constant ─────────────────────────────────────────────────
 * It was `const deliveryPaise = 0`, which was true and is still true, but it was true in a place
 * nobody could change. The two brands deliver differently — a cake across a city, a jar across the
 * country — and the number has to be movable from OPS without a deploy when that stops being free.
 *
 * Never fatal: a config that cannot be read means free delivery, because the alternative is a cart
 * that will not render over a number that is currently zero everywhere.
 */
export async function deliveryFor(brand: Brand, pincode: string | null, items: any[]): Promise<number> {
  try {
    const subtotal = items.reduce((sum, r) => sum + r.qty * r.unit_price_paise, 0)
    const config = await getEffectiveConfig(brand, pincode, "fulfilment")
    const flat = Number(config?.params.delivery_flat_paise ?? 0)
    const freeAbove = Number(config?.params.delivery_free_above_paise ?? 0)

    if (!flat) return 0
    /* A threshold of zero means always free — set the charge first, then the threshold. */
    if (freeAbove > 0 && subtotal >= freeAbove) return 0
    /* An empty cart is not charged for delivery it is not having. */
    return items.length ? flat : 0
  } catch {
    return 0
  }
}

function shape(
  cart: any,
  items: any[],
  creditAppliedPaise: number,
  deliveryPaise: number
): Cart {
  const shaped: CartItem[] = items.map((r) => ({
    id: r.id,
    kind: r.kind,
    refId: r.ref_id,
    title: String(r.spec?.title ?? titleFor(r.kind, r.spec)),
    thumbnail: (r.spec?.thumbnail as string | null) ?? null,
    metadata: (r.spec?.metadata as Record<string, unknown> | null) ?? null,
    qty: r.qty,
    unitPricePaise: r.unit_price_paise,
    linePaise: r.qty * r.unit_price_paise,
    spec: r.spec ?? {},
  }))

  const subtotalPaise = shaped.reduce((sum, i) => sum + i.linePaise, 0)
  const discountPaise = 0

  return {
    id: cart.id,
    customerId: cart.customer_id,
    brand: cart.brand,
    pincode: cart.pincode,
    status: cart.status,
    items: shaped,
    subtotalPaise,
    deliveryPaise,
    creditAppliedPaise,
    discountPaise,
    /* Floored at zero: credit can never make an order owe the customer money. The same rule is a
       CHECK constraint on orders.orders, so this is the screen agreeing with the database. */
    payablePaise: Math.max(0, subtotalPaise + deliveryPaise - discountPaise - creditAppliedPaise),
  }
}

function titleFor(kind: ItemKind, spec: any): string {
  if (kind === "studio_design") {
    const parts = [spec?.weight, spec?.flavor].filter(Boolean)
    return parts.length ? `Custom cake — ${parts.join(", ")}` : "Custom cake"
  }
  return "Item"
}

/* ── pricing, which the caller never supplies ─────────────────────────────────────────────────── */

async function resolvePrice(input: {
  kind: ItemKind
  refId: string
  spec: Record<string, unknown>
  pincode: string | null
  customerId: string | null
}): Promise<{
  unitPricePaise: number
  title: string
  /** Frozen onto the line, like the title — see the note on freezing below. */
  thumbnail: string | null
  /** The product's own metadata, which the storefronts read for category badges and flags. */
  metadata: Record<string, unknown> | null
  priceEvaluationId: string | null
}> {
  if (input.kind === "catalogue") {
    const db = getOrdersDbPool()
    const { rows } = await db.query(
      `SELECT v.title AS variant_title, p.title AS product_title, p.thumbnail, p.metadata, ma.amount
         FROM product_variant v
         JOIN product p ON p.id = v.product_id
         JOIN product_variant_money_amount pv ON pv.variant_id = v.id
         JOIN money_amount ma ON ma.id = pv.money_amount_id
        WHERE v.id = $1 AND v.deleted_at IS NULL AND ma.price_list_id IS NULL
        ORDER BY ma.region_id NULLS LAST
        LIMIT 1`,
      [input.refId]
    )
    if (!rows.length) {
      throw new CartError("not_purchasable", "That item is no longer available.")
    }
    /* Already paise in money_amount — deliberately not multiplied. */
    return {
      unitPricePaise: Number(rows[0].amount),
      title: [rows[0].product_title, rows[0].variant_title].filter(Boolean).join(" — "),
      /* Frozen with the title and for the same reason: a cart that re-reads the catalogue to draw
         itself shows a picture that can change under somebody between adding and paying. */
      thumbnail: (await variantThumbnails(db, [input.refId])).get(input.refId) ?? rows[0].thumbnail ?? null,
      metadata: rows[0].metadata ?? null,
      priceEvaluationId: null,
    }
  }

  /* A studio design: the pricing engine owns the number, from the spec the customer configured. */
  const spec = input.spec as {
    weight?: string
    selections?: Record<string, string | boolean | undefined>
  }
  if (!spec?.weight) {
    throw new CartError("incomplete_spec", "That cake is missing its size. Please choose one.")
  }

  const result = await evaluatePrice({
    categoryKey: "cake",
    pincode: input.pincode ?? undefined,
    weight: spec.weight,
    selections: spec.selections ?? {},
  })

  /* The receipt: which rule set, which region, what it added up to. Kept so "why was I charged
     this" stays answerable after the rules have moved on. */
  const priceEvaluationId = await persistEvaluation({
    result,
    pincode: input.pincode ?? undefined,
    selections: spec.selections ?? {},
    customerId: input.customerId ?? undefined,
  }).catch(() => null)

  return {
    /* RUPEES to paise — the one conversion in this file. */
    unitPricePaise: Math.round(result.total * 100),
    title: titleFor("studio_design", spec),
    /* A design's picture lives in ai_studio and is reached by its own id, not carried here. */
    thumbnail: null,
    metadata: null,
    priceEvaluationId,
  }
}

export class CartError extends Error {
  constructor(public code: string, message: string) {
    super(message)
    this.name = "CartError"
  }
}

/* ── writing ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * Every write runs inside a transaction holding an advisory lock on the cart.
 *
 * Not ceremony: add-to-cart is a button people press twice when nothing visible happens, and the
 * merge in claimCart reads one cart to write another. Without the lock, two presses can produce two
 * lines for one intent, and a sign-in racing an add can lose an item.
 */
async function withCart<T>(cartId: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const pool = getOrdersDbPool()
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`cart:${cartId}`])
    const out = await fn(client as unknown as Client)
    await client.query("COMMIT")
    return out
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/**
 * The cart this request should use.
 *
 * A signed-in customer has one active cart per brand, found by customer. A visitor who has not
 * signed in has whichever cart their cookie names. Nobody is asked to sign in to hold a cake —
 * that requirement belongs at the order, and asking earlier is how a cart gets abandoned.
 */
export async function getOrCreateCart(input: {
  customerId?: string | null
  cartId?: string | null
  brand: Brand
  pincode?: string | null
}): Promise<Cart> {
  const db = getOrdersDbPool()

  /**
   * A cart filled before signing in becomes theirs here, not at the till.
   *
   * `claimCart` was wired to one caller: the place-order route. So everything between signing in
   * and paying treated a guest's cart as still nobody's — and the branch below, which looks a
   * customer up by id, would find their own (usually empty) cart and return that instead. The
   * basket someone filled as a guest simply stopped being shown, while still sitting in the table
   * as an unclaimed active cart. That is not hypothetical: cart 08ae427d held four items at 23:17
   * on 2026-10-15 and the order placed twenty minutes later by the customer who filled it
   * contained one, because they had to add it again after signing in.
   *
   * Claiming here covers every route that resolves a cart, so it happens on the first request
   * after sign-in instead of at the end. `claimCart` is the same function the till used: it
   * attaches the cart when the customer has no other, and merges into theirs when they do.
   */
  if (input.customerId && input.cartId) {
    const guest = await getCart(input.cartId)
    if (guest && guest.status === "active" && guest.brand === input.brand) {
      const claimed = await claimCart({ cartId: guest.id, customerId: input.customerId })
      if (input.pincode) await setPincode(claimed.id, input.pincode)
      return (await getCart(claimed.id))!
    }
  }

  if (input.customerId) {
    const { rows } = await db.query(
      `SELECT id FROM orders.carts
        WHERE customer_id = $1 AND brand = $2 AND status = 'active' LIMIT 1`,
      [input.customerId, input.brand]
    )
    if (rows.length) {
      if (input.pincode) await setPincode(rows[0].id, input.pincode)
      return (await getCart(rows[0].id))!
    }
  }

  if (input.cartId) {
    const existing = await getCart(input.cartId)
    /**
     * The brand check is not decoration.
     *
     * A cart id carries no brand with it, and this branch used to accept any active cart it named.
     * One mobile number is one customer across CrossFriend and PranaJiva, so a browser on one site
     * holding the other site's cart id was handed that cart — its lines, its total — and the
     * storefront then stored its id and added to it. Two shops sharing one basket.
     */
    if (existing && existing.status === "active" && existing.brand === input.brand) {
      if (input.pincode) await setPincode(existing.id, input.pincode)
      return (await getCart(existing.id))!
    }
  }

  const { rows } = await db.query(
    `INSERT INTO orders.carts (customer_id, brand, pincode) VALUES ($1, $2, $3) RETURNING id`,
    [input.customerId ?? null, input.brand, input.pincode ?? null]
  )
  return (await getCart(rows[0].id))!
}

async function setPincode(cartId: string, pincode: string): Promise<void> {
  await getOrdersDbPool().query(
    `UPDATE orders.carts SET pincode = $2, updated_at = now()
      WHERE id = $1 AND (pincode IS DISTINCT FROM $2)`,
    [cartId, pincode]
  )
}

export async function addItem(input: {
  cartId: string
  kind: ItemKind
  refId: string
  qty?: number
  spec?: Record<string, unknown>
}): Promise<Cart> {
  const qty = clampQty(input.qty ?? 1)
  const spec = input.spec ?? {}

  if (!isCartId(input.cartId)) {
    throw new CartError("no_cart", "Your cart has expired. Please start again.")
  }

  return withCart(input.cartId, async (c) => {
    const { rows: carts } = await c.query(
      `SELECT id, customer_id, pincode, status FROM orders.carts WHERE id = $1`,
      [input.cartId]
    )
    if (!carts.length) throw new CartError("no_cart", "Your cart has expired. Please start again.")
    if (carts[0].status !== "active") {
      throw new CartError("cart_closed", "That cart has already been ordered.")
    }

    if (input.kind === "catalogue" && (await promotionOnly(c, input.refId))) {
      throw new CartError("not_purchasable", "That size comes free with an offer and cannot be bought on its own.")
    }

    const priced = await resolvePrice({
      kind: input.kind,
      refId: input.refId,
      spec,
      pincode: carts[0].pincode,
      customerId: carts[0].customer_id,
    })

    /**
     * The same thing twice is one line with a higher quantity.
     *
     * Matched on kind and reference rather than on the spec, because two lines for the same design
     * are a cart the customer has to reason about rather than read. A design configured differently
     * is a different ref_id by the time it gets here.
     */
    const { rows: same } = await c.query(
      `SELECT id, qty FROM orders.cart_items
        WHERE cart_id = $1 AND kind = $2 AND ref_id = $3 LIMIT 1`,
      [input.cartId, input.kind, input.refId]
    )

    if (same.length) {
      await c.query(
        `UPDATE orders.cart_items SET qty = $2, unit_price_paise = $3 WHERE id = $1`,
        [same[0].id, clampQty(same[0].qty + qty), priced.unitPricePaise]
      )
    } else {
      await c.query(
        `INSERT INTO orders.cart_items
           (cart_id, kind, ref_id, qty, unit_price_paise, spec, price_evaluation_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          input.cartId,
          input.kind,
          input.refId,
          qty,
          priced.unitPricePaise,
          JSON.stringify({
            ...spec,
            title: priced.title,
            thumbnail: priced.thumbnail,
            metadata: priced.metadata,
          }),
          priced.priceEvaluationId,
        ]
      )
    }

    await touch(c, input.cartId)
    return (await getCart(input.cartId, c))!
  })
}

export async function setItemQty(input: {
  cartId: string
  itemId: string
  qty: number
}): Promise<Cart> {
  if (!isCartId(input.cartId)) {
    throw new CartError("no_cart", "Your cart has expired. Please start again.")
  }

  return withCart(input.cartId, async (c) => {
    if (input.qty <= 0) {
      await c.query(`DELETE FROM orders.cart_items WHERE id = $1 AND cart_id = $2`,
        [input.itemId, input.cartId])
    } else {
      await c.query(`UPDATE orders.cart_items SET qty = $3 WHERE id = $1 AND cart_id = $2`,
        [input.itemId, input.cartId, clampQty(input.qty)])
    }
    await touch(c, input.cartId)
    return (await getCart(input.cartId, c))!
  })
}

export async function removeItem(input: { cartId: string; itemId: string }): Promise<Cart> {
  return setItemQty({ ...input, qty: 0 })
}

/**
 * A guest cart becomes a signed-in one.
 *
 * This is the case the OTP-at-checkout decision creates, and the one that will bite in production if
 * it is not handled here: somebody fills a cart signed out, signs in to order, and already has an
 * active cart from another device. Two active carts would break the unique index, and picking one
 * silently would throw away items somebody chose.
 *
 * So they merge. The customer's existing cart survives — its id is the stable one — and the guest
 * cart's lines move into it before it is closed. The surviving cart is returned, because the caller
 * has to update the cookie and guessing would leave the browser pointed at an abandoned cart.
 */
export async function claimCart(input: { cartId: string; customerId: string }): Promise<Cart> {
  if (!isCartId(input.cartId)) {
    throw new CartError("no_cart", "Your cart has expired. Please start again.")
  }

  return withCart(input.cartId, async (c) => {
    const { rows: carts } = await c.query(
      `SELECT id, customer_id, brand, status FROM orders.carts WHERE id = $1`,
      [input.cartId]
    )
    if (!carts.length) throw new CartError("no_cart", "Your cart has expired. Please start again.")
    const cart = carts[0]

    if (cart.customer_id === input.customerId) return (await getCart(cart.id, c))!
    if (cart.customer_id) {
      /* Somebody else's cart. Refused rather than reassigned — a cart id in the wrong cookie must
         not become a way to read what another customer chose. */
      throw new CartError("not_your_cart", "Please start a new cart.")
    }

    const { rows: mine } = await c.query(
      `SELECT id FROM orders.carts
        WHERE customer_id = $1 AND brand = $2 AND status = 'active' AND id <> $3 LIMIT 1`,
      [input.customerId, cart.brand, cart.id]
    )

    if (!mine.length) {
      await c.query(
        `UPDATE orders.carts SET customer_id = $2, updated_at = now() WHERE id = $1`,
        [cart.id, input.customerId]
      )
      return (await getCart(cart.id, c))!
    }

    const target = mine[0].id

    /* Lines that exist in both become one line with the quantities added. */
    await c.query(
      `UPDATE orders.cart_items t
          SET qty = LEAST($3, t.qty + g.qty)
         FROM orders.cart_items g
        WHERE g.cart_id = $1 AND t.cart_id = $2
          AND g.kind = t.kind AND g.ref_id = t.ref_id`,
      [cart.id, target, MAX_QTY]
    )
    await c.query(
      `DELETE FROM orders.cart_items g
        WHERE g.cart_id = $1
          AND EXISTS (SELECT 1 FROM orders.cart_items t
                       WHERE t.cart_id = $2 AND t.kind = g.kind AND t.ref_id = g.ref_id)`,
      [cart.id, target]
    )
    await c.query(`UPDATE orders.cart_items SET cart_id = $2 WHERE cart_id = $1`, [cart.id, target])
    /* Offer codes (Phase 3) travel with the lines. Under a savepoint: before the migration the table
       does not exist, and that must never cost the sign-in. */
    await c.query("SAVEPOINT move_codes")
    try {
      await moveCartCodes(c, cart.id, target)
      await c.query("RELEASE SAVEPOINT move_codes")
    } catch {
      await c.query("ROLLBACK TO SAVEPOINT move_codes")
    }
    await c.query(
      `UPDATE orders.carts SET status = 'abandoned', updated_at = now() WHERE id = $1`, [cart.id])

    await touch(c, target)
    return (await getCart(target, c))!
  })
}

/**
 * A size made only for offers (a gift refill, a trial pack). Before the Offers migration the table
 * does not exist, which reads as "no" — today's behaviour. Runs inside the cart transaction, so a
 * failed read is caught under a savepoint and cannot abort it.
 */
async function promotionOnly(c: Client, variantId: string): Promise<boolean> {
  await c.query("SAVEPOINT promo_only")
  try {
    const { rows } = await c.query(
      `SELECT promotion_only FROM pranajiva.variant_controls WHERE variant_id = $1`,
      [variantId]
    )
    await c.query("RELEASE SAVEPOINT promo_only")
    return rows[0]?.promotion_only === true
  } catch {
    await c.query("ROLLBACK TO SAVEPOINT promo_only")
    return false
  }
}

function clampQty(qty: number): number {
  const n = Math.floor(Number(qty) || 0)
  return Math.max(1, Math.min(MAX_QTY, n))
}

async function touch(c: Client, cartId: string): Promise<void> {
  await c.query(`UPDATE orders.carts SET updated_at = now() WHERE id = $1`, [cartId])
}

/**
 * Attach what the wallet would allow on this cart.
 *
 * ── Why this is not part of read() ─────────────────────────────────────────────────────────────
 * read() runs inside withCart, which holds pg_advisory_xact_lock on the cart for the whole
 * transaction. The quote reads the wallet — a different pool — and doing that while holding a cart
 * lock means one customer's slow wallet read blocks every other write to their cart, for no reason:
 * the quote is never used to decide anything, only to describe. So it runs after the write is
 * committed and the lock released, at the route boundary.
 *
 * ── Why a failure here is silent ───────────────────────────────────────────────────────────────
 * Same rule as creditOn above. Losing the quote costs an explanation; failing the request costs the
 * cart. The screen falls back to not offering credit, which is recoverable — offering credit that
 * cannot be redeemed is not.
 */
export async function attachCreditQuote(cart: Cart): Promise<Cart> {
  if (!cart?.customerId) return { ...cart, credit: null }

  try {
    const quote = await quoteCartCredit({
      customerId: cart.customerId,
      cartId: cart.id,
      brand: cart.brand,
      pincode: cart.pincode,
      /* Measured against what they would actually pay, matching /store/cart/credit exactly. A quote
         computed against a different base than the apply would offer a number the apply refuses. */
      payablePaise: cart.subtotalPaise + cart.deliveryPaise - cart.discountPaise,
      /* Credit goes on what is actually paid for: never on a discount, never on a free gift. */
      redeemablePaise: cart.subtotalPaise - cart.discountPaise,
    })

    return {
      ...cart,
      credit: {
        balancePaise: quote.balancePaise,
        applicablePaise: quote.applicablePaise,
        appliedPaise: quote.appliedPaise,
        limitedBy: quote.limitedBy,
        capPercent: Math.round(quote.capBps / 100),
      },
    }
  } catch (error) {
    console.error(
      `[orders/cart] credit quote failed for ${cart.id}: ` +
        (error instanceof Error ? error.message : String(error))
    )
    return { ...cart, credit: null }
  }
}

/**
 * Attach the offers this cart qualifies for, nearly qualifies for, or was refused (with the reason).
 *
 * Same placement as the credit quote and for the same reason: it reads outside the cart lock, and it
 * never fails the cart — offersForCart returns "no offers" on any error. With the switch off, or for
 * CrossFriend, the cart is exactly what it was before offers existed.
 */
export async function attachOffers(cart: Cart, who?: { phone?: string | null }): Promise<Cart> {
  if (!cart || cart.brand !== "pranajiva") return cart
  const ev = await offersForCart({
    cartId: cart.id,
    brand: cart.brand,
    customerId: cart.customerId,
    phone: who?.phone ?? null,
    items: cart.items,
    deliveryPaise: cart.deliveryPaise,
  })
  if (!ev.applied.length && !ev.near.length && !ev.skipped.length && !ev.codes?.length) return { ...cart, offers: null }
  void recordCartDaily(cart.id, ev)
  return {
    ...withOfferTotals(cart, ev),
    offers: {
      applied: ev.applied,
      gifts: ev.gifts,
      choices: ev.choices,
      near: ev.near,
      skipped: ev.skipped,
      signature: ev.signature,
      ...(ev.codes?.length ? { codes: ev.codes } : {}),
    },
  }
}

/**
 * The cart's totals with an evaluation's money applied: each line's discount, the order discount,
 * delivery after any waiver, and what is left to pay. Used by the cart screen and by placement, so the
 * two can never disagree. Credit stays what the wallet holds; placement trims it if it no longer fits.
 */
export function withOfferTotals(
  cart: Cart,
  ev: { discountPaise: number; deliveryWaivedPaise: number; lineDiscounts: { lineId: string; discountPaise: number }[] }
): Cart {
  const per = new Map(ev.lineDiscounts.map((d) => [d.lineId, d.discountPaise]))
  const discountPaise = ev.discountPaise
  const deliveryWaivedPaise = Math.min(cart.deliveryPaise, ev.deliveryWaivedPaise)
  const deliveryPaise = cart.deliveryPaise - deliveryWaivedPaise
  return {
    ...cart,
    items: cart.items.map((i) => ({ ...i, discountPaise: per.get(i.id) ?? 0 })),
    discountPaise,
    deliveryPaise,
    deliveryWaivedPaise,
    payablePaise: Math.max(0, cart.subtotalPaise + deliveryPaise - discountPaise - cart.creditAppliedPaise),
  }
}
