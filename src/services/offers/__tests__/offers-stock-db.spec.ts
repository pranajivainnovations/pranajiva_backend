/**
 * Offers (Phase 1) and stock (Phase 1A) against a throwaway Postgres, through the real migrations
 * and the real order pipeline (placeOrder, markOrderPaid, moveOrderStatus). Never a real database:
 *
 *   docker run -d --name pj-offers-test-pg -e POSTGRES_PASSWORD=pjtest -e POSTGRES_DB=pj_offers_test -p 55437:5432 postgres:16-alpine
 *   PJ_TEST_DATABASE_URL=postgres://postgres:pjtest@localhost:55437/pj_offers_test npx jest services/offers
 *
 * Razorpay, SMS, the wallet and attribution are replaced with stand-ins: nothing leaves the machine.
 */
import { Client } from "pg"

const url = process.env.PJ_TEST_DATABASE_URL
if (url) process.env.DATABASE_URL = url

let rzpSeq = 0
const paidAmounts = new Map<string, number>()
jest.mock("../../orders/razorpay", () => ({
  isConfigured: () => true,
  createRazorpayOrder: jest.fn(async () => ({ id: `order_test_${++rzpSeq}` })),
  verifyPaid: jest.fn(async (id: string) => ({ paid: true, status: "paid", amountPaise: paidAmounts.get(id) ?? 0 })),
}))
jest.mock("../../orders/notify", () => ({ notifyOrderStatusDetached: jest.fn() }))
jest.mock("../../orders/growth", () => ({ onOrderPaidDetached: jest.fn(), onOrderCancelledDetached: jest.fn() }))
jest.mock("../../orders/payments", () => ({ recordRazorpayCollection: jest.fn(async () => undefined) }))
jest.mock("../../orders/attribution", () => ({ recordOrderAttribution: jest.fn(async () => null) }))
jest.mock("../../orders/attention", () => ({
  checkOrderPayment: jest.fn(async () => ({ outcome: "unpaid", detail: "" })),
  addAttentionNote: jest.fn(async () => undefined),
}))
jest.mock("../../wallet/cart-credit", () => ({
  getCartCredit: jest.fn(async () => null),
  quoteCartCredit: jest.fn(async () => ({ balancePaise: 0, applicablePaise: 0, appliedPaise: 0, limitedBy: "nothing_to_apply", capBps: 0 })),
  releaseCartCredit: jest.fn(async () => undefined),
  applyCartCredit: jest.fn(async () => ({ applied: true, entryId: "e1", amountPaise: 0 })),
}))
/* PranaJiva offers cash on delivery; nothing else from the config matters here (delivery stays free). */
jest.mock("../../wallet/reward-config", () => ({ getEffectiveConfig: jest.fn(async () => ({ params: { cod_enabled: true } })) }))
jest.mock("../../pricing/pricing-engine", () => ({ evaluatePrice: jest.fn(), persistEvaluation: jest.fn() }))

import { CreateOrdersSchema1727000000000 } from "../../../migrations/1727000000000-CreateOrdersSchema"
import { OrderAttention1732400000000 } from "../../../migrations/1732400000000-OrderAttention"
import { ProductionPlanning1733800000000 } from "../../../migrations/1733800000000-ProductionPlanning"
import { OffersAndStock1733900000000 } from "../../../migrations/1733900000000-OffersAndStock"
import { OffersPhase21734000000000 } from "../../../migrations/1734000000000-OffersPhase2"
import { applyCartCredit, getCartCredit, releaseCartCredit } from "../../wallet/cart-credit"
import { getEffectiveConfig } from "../../wallet/reward-config"
import { PRANAJIVA_HOMEPAGE_HAMPERS_SQL } from "../../pranajiva/homepage-migration-sql"
import { getOrdersDbPool } from "../../orders/db"
import { addItem, attachOffers, CartError, getCart } from "../../orders/cart"
import { markOrderPaid, OrderError, placeOrder } from "../../orders/order"
import { moveOrderStatus } from "../../orders/ops"
import { createDraft, getOfferSettings, marginCheck, publish, report, saveDraft, saveOfferSettings, setStatus, simulate } from "../admin"
import { loadUsage, offersForCart, publicOfferByRef, publicOffers, releaseRedemptions } from "../store"
import { grantPermission, requirePermission, revokePermission } from "../../ops-auth"
import { adjustStock, recordCounts, recordDispatch, recordReturn, savePackaging, saveVariantControls, setSwitch } from "../../stock"
import { availabilityRules, forgetAvailabilityRules } from "../../stock/availability"

const dbDescribe = url ? describe : describe.skip
jest.setTimeout(60_000)

const OWNER = "owner@test.in"
const STAFF = "staff@test.in"
const GONE = "gone@test.in"

dbDescribe("offers and stock (throwaway Postgres)", () => {
  let c: Client
  const runner = { query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as any[])).rows } as any
  const q = async (sql: string, params?: unknown[]) => (await c.query(sql, params as any[])).rows
  let campaignId = ""
  let legacyOrderId = ""

  const newCart = async (customerId: string | null = null) => {
    const [r] = await q(`INSERT INTO orders.carts (customer_id, brand, status) VALUES ($1, 'pranajiva', 'active') RETURNING id`, [customerId])
    return r.id as string
  }
  const address = (phone = "9876543210") => ({ first_name: "Asha", address_1: "1 Main St", city: "Pune", postal_code: "411001", phone })
  const place = async (cartId: string, customerId: string, signature: string | null, method: "razorpay" | "cod" = "razorpay", phone?: string) => {
    const out = await placeOrder({ cartId, customerId, address: address(phone), paymentMethod: method, offerSignature: signature })
    if (out.order.razorpayOrderId) paidAmounts.set(out.order.razorpayOrderId, out.order.payablePaise)
    return out.order
  }
  const shownSignature = async (cartId: string, phone = "9876543210") => (await attachOffers((await getCart(cartId))!, { phone })).offers?.signature ?? ""
  const physical = async (variantId: string) => Number((await q(`SELECT inventory_quantity FROM product_variant WHERE id = $1`, [variantId]))[0].inventory_quantity)

  beforeAll(async () => {
    if (!/test/i.test(new URL(url as string).pathname)) throw new Error("The database name must contain 'test'.")
    c = new Client({ connectionString: url })
    await c.connect()
    await c.query(`
      DROP SCHEMA IF EXISTS orders, pranajiva, offers, ops_auth, baker_network CASCADE;
      DROP TABLE IF EXISTS product_variant_money_amount, money_amount, product_variant, product, product_collection, product_images, image CASCADE;
      CREATE TABLE product_collection (id varchar PRIMARY KEY, handle varchar, metadata jsonb, deleted_at timestamptz);
      CREATE TABLE product (id varchar PRIMARY KEY, handle varchar, title varchar, thumbnail varchar, status varchar, collection_id varchar, metadata jsonb, deleted_at timestamptz);
      CREATE TABLE product_variant (id varchar PRIMARY KEY, product_id varchar, title varchar, variant_rank int, created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now(), deleted_at timestamptz, manage_inventory boolean DEFAULT true, allow_backorder boolean DEFAULT false, inventory_quantity int DEFAULT 100);
      CREATE TABLE money_amount (id varchar PRIMARY KEY, currency_code varchar, amount int, region_id varchar, price_list_id varchar, deleted_at timestamptz);
      CREATE TABLE product_variant_money_amount (id varchar PRIMARY KEY, money_amount_id varchar, variant_id varchar, deleted_at timestamptz);
      CREATE TABLE image (id varchar PRIMARY KEY, url varchar, created_at timestamptz DEFAULT now(), deleted_at timestamptz);
      CREATE TABLE product_images (product_id varchar, image_id varchar);
      CREATE SCHEMA baker_network;
      CREATE TABLE baker_network.ops_users (email text, is_active boolean);
      INSERT INTO baker_network.ops_users VALUES ('${OWNER}', true), ('${STAFF}', true), ('${GONE}', false);
      INSERT INTO product_collection VALUES ('col_pj', 'glow-care', '{"brand":"pranajiva"}', NULL), ('col_cf', 'cakes', '{}', NULL);
    `)
    const products: [string, string, string, [string, string, number][]][] = [
      ["p_ub", "herbal-body-ubtan", "Herbal Body Ubtan", [["v_ub100", "100 g Jar", 29900], ["v_ub250", "250 g Refill", 59900]]],
      ["p_fp", "beetroot-face-pack", "Beetroot Face Pack", [["v_fp", "100 g Jar", 29900]]],
      ["p_h", "gift-hamper-test", "Gift Hamper", [["v_h", "Gift Box", 69900]]],
    ]
    for (const [pid, handle, title, variants] of products) {
      await q(`INSERT INTO product (id, handle, title, status, collection_id, metadata) VALUES ($1, $2, $3, 'published', 'col_pj', '{}')`, [pid, handle, title])
      for (const [vid, vt, price] of variants) {
        await q(`INSERT INTO product_variant (id, product_id, title) VALUES ($1, $2, $3)`, [vid, pid, vt])
        await q(`INSERT INTO money_amount VALUES ($1, 'inr', $2, NULL, NULL, NULL)`, [`m_${vid}`, price])
        await q(`INSERT INTO product_variant_money_amount VALUES ($1, $2, $3, NULL)`, [`x_${vid}`, `m_${vid}`, vid])
      }
    }
    /* Pack shots named by pack and size, as in the real catalogue: the refill must show its pouch, not the jar. */
    const IMG = "https://img.test/herbal-body-ubtan/"
    await q(`UPDATE product SET thumbnail = $1 WHERE id = 'p_ub'`, [IMG + "jar-100g-front.png"])
    for (const f of ["jar-100g-angle.png", "refill-250g-front.png", "jar-and-refill.png"]) {
      await q(`INSERT INTO image (id, url) VALUES ($1, $2)`, [`i_${f}`, IMG + f])
      await q(`INSERT INTO product_images VALUES ('p_ub', $1)`, [`i_${f}`])
    }
    await q(`INSERT INTO product (id, handle, title, status, collection_id, metadata) VALUES ('p_cake', 'choco', 'Cake', 'published', 'col_cf', '{}')`)
    await q(`INSERT INTO product_variant (id, product_id, title) VALUES ('v_cake', 'p_cake', '1 kg')`)

    await new CreateOrdersSchema1727000000000().up(runner)
    /* The orders half of AddOrderPaymentMethod (its other half alters wallet tables this test does not have). */
    await q(`ALTER TABLE orders.orders ADD COLUMN payment_method VARCHAR(16) NOT NULL DEFAULT 'razorpay',
               ADD CONSTRAINT orders_payment_method_ck CHECK (payment_method IN ('razorpay', 'cod')),
               ADD CONSTRAINT orders_cod_no_gateway_ck CHECK (payment_method <> 'cod' OR razorpay_order_id IS NULL)`)
    /* Only its tables (settings, attention, notes): its queue view and SMS rules need schemas this test does not have. */
    await new OrderAttention1732400000000().up({
      query: async (sql: string, params?: unknown[]) =>
        /VIEW|notify_rules/.test(sql) || !/attention_settings|order_attention/.test(sql) ? [] : runner.query(sql, params),
    } as any)
    await new ProductionPlanning1733800000000().up(runner)
    await c.query(PRANAJIVA_HOMEPAGE_HAMPERS_SQL)
    await q(`CREATE TABLE IF NOT EXISTS pranajiva.product_placements (product_id varchar, pillar_id uuid, subgroup_id uuid)`)
    await q(`INSERT INTO pranajiva.hamper_items (hamper_product_id, position, kind, variant_id, label, quantity)
             VALUES ('p_h', 0, 'variant', 'v_ub100', 'Ubtan', 1), ('p_h', 1, 'variant', 'v_fp', 'Face pack', 2), ('p_h', 2, 'accessory', NULL, 'Scoop', 1)`)

    /* An order written before the migration, under the old totals rule. */
    const cart = await newCart("cus_legacy")
    const [o] = await q(
      `INSERT INTO orders.orders (cart_id, customer_id, brand, subtotal_paise, delivery_paise, credit_applied_paise, payable_paise, address)
       VALUES ($1, 'cus_legacy', 'pranajiva', 29900, 0, 0, 29900, '{}') RETURNING id`, [cart])
    legacyOrderId = o.id
    await q(`INSERT INTO orders.order_items (order_id, kind, ref_id, title, qty, unit_price_paise) VALUES ($1, 'catalogue', 'v_ub100', 'Ubtan', 1, 29900)`, [legacyOrderId])

    await new OffersAndStock1733900000000().up(runner)
    await new OffersPhase21734000000000().up(runner)
    await q(`UPDATE orders.attention_settings SET payment_pending_minutes = 30 WHERE brand = 'pranajiva'`)
  })

  afterAll(async () => {
    await getOrdersDbPool().end().catch(() => {})
    await c?.end()
  })

  /* ── migration ─────────────────────────────────────────────────────────────────────────────── */

  it("is additive: old orders stay valid, both switches start off, stock untouched", async () => {
    const [o] = await q(`SELECT discount_paise, payable_paise FROM orders.orders WHERE id = $1`, [legacyOrderId])
    expect(o).toEqual({ discount_paise: 0, payable_paise: 29900 })
    const [i] = await q(`SELECT is_complimentary, discount_paise, list_unit_price_paise FROM orders.order_items WHERE order_id = $1`, [legacyOrderId])
    expect(i).toEqual({ is_complimentary: false, discount_paise: 0, list_unit_price_paise: null })
    expect(await q(`SELECT key, enabled FROM pranajiva.feature_switches ORDER BY key`)).toEqual([{ key: "offers", enabled: false }, { key: "stock", enabled: false }])
    expect(await physical("v_ub100")).toBe(100)
    await expect(q(`UPDATE orders.orders SET discount_paise = 1 WHERE id = $1`, [legacyOrderId])).rejects.toThrow(/orders_totals_ck/)
  })

  it("down() is refused once anything has been used, and works while unused", async () => {
    await c.query("BEGIN")
    try {
      await new OffersAndStock1733900000000().down(runner)
      expect((await q(`SELECT to_regclass('offers.campaigns') AS t`))[0].t).toBeNull()
    } finally {
      await c.query("ROLLBACK")
    }
    expect((await q(`SELECT to_regclass('offers.campaigns') AS t`))[0].t).toBe("offers.campaigns")
  })

  /* ── permissions ───────────────────────────────────────────────────────────────────────────── */

  it("permissions: first grant is self-only, then only holders grant; last manager cannot be removed", async () => {
    await expect(grantPermission({ actorEmail: STAFF, email: STAFF, permission: "offers.publish" })).rejects.toThrow()
    await expect(grantPermission({ actorEmail: STAFF, email: OWNER, permission: "permissions.manage" })).rejects.toThrow()
    await expect(grantPermission({ actorEmail: GONE, email: GONE, permission: "permissions.manage" })).rejects.toThrow()
    await grantPermission({ actorEmail: OWNER, email: OWNER, permission: "permissions.manage" })
    await expect(grantPermission({ actorEmail: STAFF, email: STAFF, permission: "permissions.manage" })).rejects.toThrow()
    for (const p of ["features.manage", "offers.publish", "offers.margin_override", "stock.adjust"] as const) {
      await grantPermission({ actorEmail: OWNER, email: OWNER, permission: p })
    }
    await expect(revokePermission({ actorEmail: OWNER, email: OWNER, permission: "permissions.manage" })).rejects.toThrow()
    await expect(requirePermission(STAFF, "stock.adjust")).rejects.toThrow(/Adjust stock/)
    await expect(requirePermission(GONE, "stock.adjust")).rejects.toThrow(/not active/)
    expect(await requirePermission(" Owner@Test.in ", "stock.adjust")).toBe(OWNER)
    const audits = await q(`SELECT action FROM ops_auth.audit_log WHERE action LIKE 'permission%'`)
    expect(audits.length).toBeGreaterThanOrEqual(5)
  })

  /* ── campaign lifecycle ────────────────────────────────────────────────────────────────────── */

  it("creates the first campaign as a draft; publishing needs the permission; nothing shows while off", async () => {
    const { id } = await createDraft({
      actorEmail: STAFF,
      ref: "ubtan-refill",
      settings: { name: "Ubtan refill", title: "Free 250 g Ubtan Refill", terms: "One per order.", combinable: false, estShippingPaise: 8000 },
      rules: {
        conditions: [{ type: "product_in_cart", variantIds: ["v_ub100"], minQty: 1 }],
        reward: { type: "free_items", items: [{ variantId: "v_ub250", qty: 1 }], choice: "all", per: "order", maxPerOrder: 1 },
      },
    })
    campaignId = id
    await expect(createDraft({ actorEmail: STAFF, ref: "ubtan-refill", settings: { name: "x" } })).rejects.toThrow(/already used/)
    await expect(publish({ actorEmail: STAFF, id })).rejects.toThrow(/Publish offers/)

    const result = await publish({ actorEmail: OWNER, id })
    expect(result.version).toBe(1)
    expect(result.margin.level).toBe("warning")
    expect(result.margin.messages.join(" ")).toMatch(/not known yet/)
    expect(result.margin.giftListPaise).toBe(59900)

    const cart = await newCart()
    await addItem({ cartId: cart, kind: "catalogue", refId: "v_ub100" })
    expect((await attachOffers((await getCart(cart))!)).offers).toBeNull()
    expect(await publicOffers()).toEqual([])
    expect(await publicOfferByRef("ubtan-refill")).toBeNull()
  })

  it("switching Offers on needs features.manage; then the cart shows the free refill at ₹0", async () => {
    await expect(setSwitch({ actorEmail: STAFF, key: "offers", enabled: true })).rejects.toThrow()
    await setSwitch({ actorEmail: OWNER, key: "offers", enabled: true })
    const cartId = await newCart()
    const cart = await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
    expect(cart.subtotalPaise).toBe(29900)
    const shown = await attachOffers(cart)
    expect(shown.payablePaise).toBe(29900)
    expect(shown.offers!.gifts).toEqual([expect.objectContaining({ variantId: "v_ub250", qty: 1, listUnitPaise: 59900, thumbnail: "https://img.test/herbal-body-ubtan/refill-250g-front.png" })])
    expect(cart.items[0].thumbnail).toBe("https://img.test/herbal-body-ubtan/jar-100g-front.png")
    expect(shown.items).toHaveLength(1)

    const pub = await publicOffers()
    expect(pub[0]).toEqual(expect.objectContaining({ ref: "ubtan-refill", qualifyingHandles: ["herbal-body-ubtan"] }))
    expect((await publicOfferByRef("ubtan-refill"))?.state).toBe("live")
    expect(await publicOfferByRef("nope")).toBeNull()

    const removed = await attachOffers((await getCart(cartId))!)
    await q(`DELETE FROM orders.cart_items WHERE cart_id = $1`, [cartId])
    expect(removed.offers).not.toBeNull()
    expect((await attachOffers((await getCart(cartId))!)).offers).toBeNull()
  })

  it("the simulator answers for draft rules without changing anything", async () => {
    const sim = await simulate({ id: campaignId, items: [{ variantId: "v_ub100", qty: 2 }] })
    expect(sim.evaluation!.gifts[0]).toEqual(expect.objectContaining({ variantId: "v_ub250", qty: 1 }))
    expect(sim.merchandisePaise).toBe(59800)
  })

  it("a promotion-only size cannot be bought on its own", async () => {
    await saveVariantControls({ actorEmail: OWNER, variantId: "v_fp", promotionOnly: true })
    const cartId = await newCart()
    await expect(addItem({ cartId, kind: "catalogue", refId: "v_fp" })).rejects.toBeInstanceOf(CartError)
    await saveVariantControls({ actorEmail: OWNER, variantId: "v_fp", promotionOnly: false })
    await expect(addItem({ cartId, kind: "catalogue", refId: "v_fp" })).resolves.toBeTruthy()
    await expect(saveVariantControls({ actorEmail: STAFF, variantId: "v_fp", promotionOnly: true })).rejects.toThrow()
    await expect(saveVariantControls({ actorEmail: OWNER, variantId: "v_cake", promotionOnly: true })).rejects.toThrow(/does not exist/)
  })

  /* ── placement and payment ─────────────────────────────────────────────────────────────────── */

  let paidOrderId = ""

  it("places a card order with the gift as a real ₹0 line, held until payment", async () => {
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
    const sig = await shownSignature(cartId)
    const order = await place(cartId, "cus_1", sig)
    paidOrderId = order.id
    expect(order.payablePaise).toBe(29900)

    const items = await q(
      `SELECT ref_id, qty, unit_price_paise, list_unit_price_paise, is_complimentary, offer_campaign_id::text, offer_redemption_id IS NOT NULL AS linked, cost_snapshot->>'known' AS known
         FROM orders.order_items WHERE order_id = $1 ORDER BY is_complimentary`, [order.id])
    expect(items).toEqual([
      { ref_id: "v_ub100", qty: 1, unit_price_paise: 29900, list_unit_price_paise: 29900, is_complimentary: false, offer_campaign_id: null, linked: false, known: "false" },
      { ref_id: "v_ub250", qty: 1, unit_price_paise: 0, list_unit_price_paise: 59900, is_complimentary: true, offer_campaign_id: campaignId, linked: true, known: "false" },
    ])
    const [r] = await q(`SELECT status, expires_at > now() + interval '25 minutes' AS long_enough, phone, gift_units, gift_list_paise, gift_cost_paise FROM offers.redemptions WHERE order_id = $1`, [order.id])
    expect(r).toEqual({ status: "held", long_enough: true, phone: "9876543210", gift_units: 1, gift_list_paise: 59900, gift_cost_paise: null })
    const [o] = await q(`SELECT subtotal_paise, discount_paise, payable_paise FROM orders.orders WHERE id = $1`, [order.id])
    expect(o).toEqual({ subtotal_paise: 29900, discount_paise: 0, payable_paise: 29900 })
  })

  it("payment confirms the redemption once; a repeat notification changes nothing", async () => {
    const [o] = await q(`SELECT razorpay_order_id FROM orders.orders WHERE id = $1`, [paidOrderId])
    expect((await markOrderPaid({ razorpayOrderId: o.razorpay_order_id })).changed).toBe(true)
    expect((await markOrderPaid({ razorpayOrderId: o.razorpay_order_id })).changed).toBe(false)
    const rows = await q(`SELECT status, expires_at FROM offers.redemptions WHERE order_id = $1`, [paidOrderId])
    expect(rows).toEqual([{ status: "confirmed", expires_at: null }])
  })

  it("an amount mismatch is not marked paid and the gift stays held", async () => {
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
    const order = await place(cartId, "cus_mismatch", await shownSignature(cartId, "9000000001"), "razorpay", "9000000001")
    paidAmounts.set(order.razorpayOrderId!, 100)
    expect((await markOrderPaid({ razorpayOrderId: order.razorpayOrderId! })).reason).toBe("amount_mismatch")
    expect((await q(`SELECT status FROM offers.redemptions WHERE order_id = $1`, [order.id]))[0].status).toBe("held")
  })

  it("a stale offer signature is refused before payment and the cart stays open; resubmitting places it", async () => {
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
    await expect(place(cartId, "cus_2", "something-else", "razorpay", "9000000002")).rejects.toMatchObject({ code: "offers_changed", status: 409 })
    expect((await getCart(cartId))!.status).toBe("active")
    const order = await place(cartId, "cus_2", await shownSignature(cartId, "9000000002"), "razorpay", "9000000002")
    expect(order.id).toBeTruthy()
  })

  it("an old storefront that sends no signature still orders, and still gets the gift", async () => {
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
    const order = await place(cartId, "cus_3", null, "cod", "9000000003")
    expect((await q(`SELECT status FROM offers.redemptions WHERE order_id = $1`, [order.id]))[0].status).toBe("confirmed")
  })

  /* ── limits and concurrency ────────────────────────────────────────────────────────────────── */

  it("two checkouts racing for the last gift: one gets it, the other is told before paying", async () => {
    const used = (await loadUsage(getOrdersDbPool() as any, [campaignId], { customerId: null, phone: null })).get(campaignId)!
    const settings = { name: "Ubtan refill", title: "Free 250 g Ubtan Refill", terms: "One per order.", estShippingPaise: 8000, giftAllocation: used.giftUnits + 1 }
    const [camp] = await q(`SELECT draft_rules FROM offers.campaigns WHERE id = $1`, [campaignId])
    await expect(saveDraft({ actorEmail: STAFF, id: campaignId, settings, rules: camp.draft_rules })).rejects.toThrow(/Publish offers/)
    await saveDraft({ actorEmail: OWNER, id: campaignId, settings, rules: camp.draft_rules })

    const a = await newCart(), b = await newCart()
    await addItem({ cartId: a, kind: "catalogue", refId: "v_ub100" })
    await addItem({ cartId: b, kind: "catalogue", refId: "v_ub100" })
    const sa = await shownSignature(a, "9111111111"), sb = await shownSignature(b, "9222222222")
    expect(sa).not.toBe("")
    const results = await Promise.allSettled([place(a, "cus_a", sa, "razorpay", "9111111111"), place(b, "cus_b", sb, "razorpay", "9222222222")])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult
    expect(lost.reason).toBeInstanceOf(OrderError)
    expect(lost.reason.code).toBe("offers_changed")

    const loser = results[0].status === "rejected" ? a : b
    const phone = loser === a ? "9111111111" : "9222222222"
    /* Used up: the offer is no longer shown at all, and the order still goes through without it. */
    const now = await attachOffers((await getCart(loser))!, { phone })
    expect(now.offers?.applied ?? []).toEqual([])
    expect((await publicOffers()).find((o) => o.ref === "ubtan-refill")).toBeUndefined()
    const order = await place(loser, loser === a ? "cus_a" : "cus_b", now.offers?.signature ?? "", "razorpay", phone)
    expect((await q(`SELECT count(*)::int AS n FROM orders.order_items WHERE order_id = $1 AND is_complimentary`, [order.id]))[0].n).toBe(0)
  })

  it("an expired hold stops counting; a late payment is still honoured", async () => {
    const [held] = await q(`SELECT r.order_id, o.razorpay_order_id FROM offers.redemptions r JOIN orders.orders o ON o.id = r.order_id
                             WHERE r.status = 'held' AND o.payment_status = 'awaiting' AND o.customer_id IN ('cus_a','cus_b') LIMIT 1`)
    const before = (await loadUsage(getOrdersDbPool() as any, [campaignId], { customerId: null, phone: null })).get(campaignId)!
    await q(`UPDATE offers.redemptions SET expires_at = now() - interval '1 minute' WHERE order_id = $1`, [held.order_id])
    const after = (await loadUsage(getOrdersDbPool() as any, [campaignId], { customerId: null, phone: null })).get(campaignId)!
    expect(after.giftUnits).toBe(before.giftUnits - 1)
    await markOrderPaid({ razorpayOrderId: held.razorpay_order_id })
    expect((await q(`SELECT status FROM offers.redemptions WHERE order_id = $1`, [held.order_id]))[0].status).toBe("confirmed")
  })

  it("per-customer limit counts by phone as well as account", async () => {
    await q(`UPDATE offers.campaigns SET gift_allocation = NULL, per_customer_limit = 1 WHERE id = $1`, [campaignId])
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
    const ev = await offersForCart({ cartId, brand: "pranajiva", customerId: "someone-new", phone: "9876543210", items: (await getCart(cartId))!.items })
    expect(ev.skipped[0].reason).toBe("You have already used this offer.")
    await q(`UPDATE offers.campaigns SET per_customer_limit = NULL WHERE id = $1`, [campaignId])
  })

  /* ── cancel ────────────────────────────────────────────────────────────────────────────────── */

  it("cancelling releases the gift (once), using the existing cancel list — not the new permissions", async () => {
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
    const order = await place(cartId, "cus_c", await shownSignature(cartId, "9333333333"), "razorpay", "9333333333")
    await expect(moveOrderStatus({ orderId: order.id, next: "cancelled", opsUserId: "u1", actorEmail: OWNER, note: "Customer asked" })).rejects.toThrow(/Nobody is authorised/)
    await q(`UPDATE orders.attention_settings SET cancel_allowed_emails = ARRAY[$1] WHERE brand = 'pranajiva'`, [STAFF])
    await moveOrderStatus({ orderId: order.id, next: "cancelled", opsUserId: "u1", actorEmail: STAFF, note: "Customer asked" })
    const [r] = await q(`SELECT status, release_reason FROM offers.redemptions WHERE order_id = $1`, [order.id])
    expect(r).toEqual({ status: "released", release_reason: "order cancelled" })
    expect(await releaseRedemptions(order.id, "again")).toBe(0)
    expect((await q(`SELECT count(*)::int AS n FROM orders.order_items WHERE order_id = $1 AND is_complimentary`, [order.id]))[0].n).toBe(1)
  })

  /* ── stock ─────────────────────────────────────────────────────────────────────────────────── */

  it("with Stock tracking off, dispatch moves nothing", async () => {
    const before = await physical("v_ub100")
    await moveOrderStatus({ orderId: paidOrderId, next: "out_for_delivery", opsUserId: "u1", actorEmail: OWNER })
    expect(await physical("v_ub100")).toBe(before)
    expect((await q(`SELECT count(*)::int AS n FROM pranajiva.stock_movements`))[0].n).toBe(0)
  })

  it("opening counts: bulk, verified, audited, idempotent; never negative", async () => {
    await expect(recordCounts({ actorEmail: STAFF, countId: "count-0001", counts: [{ variantId: "v_ub100", counted: 3 }] })).rejects.toThrow()
    await recordCounts({ actorEmail: OWNER, countId: "count-0001", counts: [{ variantId: "v_ub100", counted: 3 }, { variantId: "v_ub250", counted: 0 }, { variantId: "v_fp", counted: 10 }] })
    await recordCounts({ actorEmail: OWNER, countId: "count-0001", counts: [{ variantId: "v_ub100", counted: 3 }] })
    expect(await physical("v_ub100")).toBe(3)
    expect(await physical("v_ub250")).toBe(0)
    expect((await q(`SELECT stock_verified, verified_qty FROM pranajiva.variant_controls WHERE variant_id = 'v_ub100'`))[0]).toEqual({ stock_verified: true, verified_qty: 3 })
    await expect(recordCounts({ actorEmail: OWNER, countId: "count-0002", counts: [{ variantId: "v_ub100", counted: -1 }] })).rejects.toThrow()
    await expect(adjustStock({ actorEmail: OWNER, variantId: "v_ub100", delta: -4, reason: "Broken jars", requestId: "adj-00001" })).rejects.toThrow(/below zero/)
    expect((await adjustStock({ actorEmail: OWNER, variantId: "v_ub100", delta: 2, reason: "Found two", requestId: "adj-00002" })).physical).toBe(5)
    expect((await adjustStock({ actorEmail: OWNER, variantId: "v_ub100", delta: 2, reason: "Found two", requestId: "adj-00002" })).physical).toBe(5)
  })

  let dispatchedOrder = ""

  it("with Stock tracking on, dispatch takes paid lines and gifts once, and never goes below zero", async () => {
    await setSwitch({ actorEmail: OWNER, key: "stock", enabled: true })
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_ub100", qty: 2 })
    const order = await place(cartId, "cus_d", await shownSignature(cartId, "9444444444"), "cod", "9444444444")
    dispatchedOrder = order.id
    await moveOrderStatus({ orderId: order.id, next: "out_for_delivery", opsUserId: "u1", actorEmail: OWNER })
    expect(await physical("v_ub100")).toBe(3)
    expect(await physical("v_ub250")).toBe(0)
    const [gift] = await q(`SELECT delta, discrepancy FROM pranajiva.stock_movements WHERE reason = 'dispatch' AND variant_id = 'v_ub250'`)
    expect(gift).toEqual({ delta: 0, discrepancy: 1 })
    await recordDispatch(order.id, OWNER)
    expect((await q(`SELECT count(*)::int AS n FROM pranajiva.stock_movements WHERE reason = 'dispatch' AND source_id = $1`, [order.id]))[0].n).toBe(2)
  })

  it("a hamper's contents leave stock, not the hamper", async () => {
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_h" })
    const order = await place(cartId, "cus_h", "", "cod", "9555555555")
    const fpBefore = await physical("v_fp")
    await moveOrderStatus({ orderId: order.id, next: "out_for_delivery", opsUserId: "u1", actorEmail: OWNER })
    expect(await physical("v_fp")).toBe(fpBefore - 2)
    expect(await physical("v_ub100")).toBe(2)
    expect(await physical("v_h")).toBe(100)
  })

  it("returns: checked by a person, only restock adds, never more than went out, quarantine decided once", async () => {
    await expect(recordReturn({ actorEmail: OWNER, orderId: dispatchedOrder, variantId: "v_ub100", qty: 3, outcome: "restock" })).rejects.toThrow(/Only 2/)
    await recordReturn({ actorEmail: OWNER, orderId: dispatchedOrder, variantId: "v_ub100", qty: 1, outcome: "restock" })
    expect(await physical("v_ub100")).toBe(3)
    const { id } = await recordReturn({ actorEmail: OWNER, orderId: dispatchedOrder, variantId: "v_ub100", qty: 1, outcome: "quarantine" })
    expect(await physical("v_ub100")).toBe(3)
    await expect(recordReturn({ actorEmail: OWNER, orderId: dispatchedOrder, variantId: "v_ub100", qty: 1, outcome: "damaged" })).rejects.toThrow(/Only 0/)
    await recordReturn({ actorEmail: OWNER, orderId: dispatchedOrder, variantId: "v_ub100", qty: 1, outcome: "written_off", resolvesId: id })
    await expect(recordReturn({ actorEmail: OWNER, orderId: dispatchedOrder, variantId: "v_ub100", qty: 1, outcome: "restock", resolvesId: id })).rejects.toThrow(/already decided/)
    await expect(recordReturn({ actorEmail: OWNER, orderId: paidOrderId, variantId: "v_ub100", qty: 1, outcome: "restock" })).rejects.toThrow(/No dispatch/)
  })

  it("cancelling after dispatch puts nothing back by itself", async () => {
    const before = await physical("v_ub100")
    await moveOrderStatus({ orderId: dispatchedOrder, next: "cancelled", opsUserId: "u1", actorEmail: STAFF, note: "Refused at door" })
    expect(await physical("v_ub100")).toBe(before)
  })

  /* ── costs and margin ──────────────────────────────────────────────────────────────────────── */

  it("unit cost: recipe × pack size × prices, wastage, packaging, processing, overhead; unknown is named", async () => {
    const [m1] = await q(`INSERT INTO pranajiva.raw_materials (name, unit, unit_cost_paise) VALUES ('Chickpea flour', 'g', 0.2) RETURNING id`)
    const [m2] = await q(`INSERT INTO pranajiva.raw_materials (name, unit, unit_cost_paise) VALUES ('Turmeric', 'g', 1.5) RETURNING id`)
    const [jar] = await q(`INSERT INTO pranajiva.raw_materials (name, unit, unit_cost_paise) VALUES ('250 g pouch', 'pcs', NULL) RETURNING id`)
    await q(`INSERT INTO pranajiva.recipe_products (product_handle, loss_percent) VALUES ('herbal-body-ubtan', 10)`)
    await q(`INSERT INTO pranajiva.recipe_items VALUES ('herbal-body-ubtan', $1, 80), ('herbal-body-ubtan', $2, 20)`, [m1.id, m2.id])
    await savePackaging({ actorEmail: OWNER, variantId: "v_ub250", items: [{ rawMaterialId: jar.id, role: "primary", qtyPerUnit: 1 }] })
    await expect(savePackaging({ actorEmail: OWNER, variantId: "v_ub250", items: [{ rawMaterialId: m1.id, role: "primary", qtyPerUnit: 1 }] })).rejects.toThrow(/pieces/)

    let [est] = await q(`SELECT pranajiva.estimate_unit_cost('v_ub250') AS e`)
    expect(est.e.known).toBe(false)
    expect(est.e.missing).toEqual(expect.arrayContaining(["price of 250 g pouch", "wastage %", "processing", "overhead"]))
    expect(est.e.totalPaise).toBeNull()

    await q(`UPDATE pranajiva.raw_materials SET unit_cost_paise = 1200 WHERE id = $1`, [jar.id])
    await saveVariantControls({ actorEmail: OWNER, variantId: "v_ub250", wastagePercent: 5, processingPaise: 500, overheadPaise: 0 })
    ;[est] = await q(`SELECT pranajiva.estimate_unit_cost('v_ub250') AS e`)
    /* 250 g × 1.10 loss = 275 g: 220 g × 0.2 + 55 g × 1.5 = 44 + 82.5 = 126.5 → +5% = 132.825 → 133; + 1200 + 500 + 0 */
    expect(est.e).toEqual(expect.objectContaining({ known: true, totalPaise: 1833, packAmount: 250 }))
  })

  it("margin warning: negative margin needs the override permission and a reason", async () => {
    const rules = (await q(`SELECT draft_rules FROM offers.campaigns WHERE id = $1`, [campaignId]))[0].draft_rules
    await saveVariantControls({ actorEmail: OWNER, variantId: "v_ub100", wastagePercent: 0, processingPaise: 30000, overheadPaise: 0 })
    const [jar] = await q(`SELECT id FROM pranajiva.raw_materials WHERE name = '250 g pouch'`)
    await savePackaging({ actorEmail: OWNER, variantId: "v_ub100", items: [{ rawMaterialId: jar.id, role: "primary", qtyPerUnit: 1 }] })
    const m = await marginCheck(rules, 8000)
    expect(m.level).toBe("critical")
    expect(m.marginPaise).toBeLessThan(0)

    await grantPermission({ actorEmail: OWNER, email: STAFF, permission: "offers.publish" })
    await expect(publish({ actorEmail: STAFF, id: campaignId })).rejects.toMatchObject({ code: "margin_negative" })
    await expect(publish({ actorEmail: OWNER, id: campaignId })).rejects.toMatchObject({ code: "margin_reason" })
    const ok = await publish({ actorEmail: OWNER, id: campaignId, overrideNote: "Launch offer, accepted" })
    expect(ok.version).toBe(2)
    const [camp] = await q(`SELECT margin_override_by, margin_override_note FROM offers.campaigns WHERE id = $1`, [campaignId])
    expect(camp).toEqual({ margin_override_by: OWNER, margin_override_note: "Launch offer, accepted" })
    expect((await q(`SELECT count(*)::int AS n FROM ops_auth.audit_log WHERE action = 'offers.publish'`))[0].n).toBe(2)
  })

  it("a re-published version changes the signature, so a customer looking at the old one is told", async () => {
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
    const sig = await shownSignature(cartId, "9666666666")
    expect(sig).toContain("@")
    const [v] = await q(`SELECT live_version_id::text AS v FROM offers.campaigns WHERE id = $1`, [campaignId])
    expect(sig).toContain(v.v)
  })

  /* ── pause, end, report, switches ──────────────────────────────────────────────────────────── */

  it("pause hides the offer at once; resume brings it back; ended links say so", async () => {
    await setStatus({ actorEmail: OWNER, id: campaignId, to: "paused" })
    expect(await publicOffers()).toEqual([])
    expect((await publicOfferByRef("ubtan-refill"))?.state).toBe("ended")
    await setStatus({ actorEmail: OWNER, id: campaignId, to: "live" })
    expect(await publicOffers()).toHaveLength(1)
  })

  it("report: qualifying orders, gifts, held, cancelled, revenue", async () => {
    const r = await report(campaignId)
    expect(r.status).toBe("live")
    /* Paid card order, cash order, late-paid card order; the racing winner is still awaiting payment. */
    expect(r.qualifyingOrders).toBe(3)
    expect(r.pendingPayment).toBeGreaterThanOrEqual(1)
    expect(r.cancelledRedemptions).toBeGreaterThanOrEqual(1)
    expect(r.giftShopValuePaise).toBe(r.giftsRedeemed * 59900)
    expect(r.qualifyingRevenuePaise).toBeGreaterThan(0)
    expect(r.cartsEligible).toBeGreaterThan(0)
  })

  it("availability on the shop: stock on → never 'sold out' for want of shelf stock; pause works", async () => {
    forgetAvailabilityRules()
    let rules = (await availabilityRules())!
    expect(rules.stockOn).toBe(true)
    expect(rules.pjProducts.has("p_ub")).toBe(true)
    expect(rules.pjProducts.has("p_cake")).toBe(false)
    await saveVariantControls({ actorEmail: OWNER, variantId: "v_fp", salePaused: true })
    rules = (await availabilityRules())!
    expect(rules.paused.has("v_fp")).toBe(true)
    await saveVariantControls({ actorEmail: OWNER, variantId: "v_fp", salePaused: false })
  })

  it("switching Offers off: new carts get nothing, past orders and their gift lines are untouched", async () => {
    const before = await q(`SELECT id, status FROM offers.redemptions ORDER BY id`)
    const lines = await q(`SELECT count(*)::int AS n FROM orders.order_items WHERE is_complimentary`)
    await setSwitch({ actorEmail: OWNER, key: "offers", enabled: false })
    const cartId = await newCart()
    await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
    expect((await attachOffers((await getCart(cartId))!)).offers).toBeNull()
    const order = await place(cartId, "cus_off", "", "cod", "9777777777")
    expect((await q(`SELECT count(*)::int AS n FROM orders.order_items WHERE order_id = $1`, [order.id]))[0].n).toBe(1)
    expect(await q(`SELECT id, status FROM offers.redemptions ORDER BY id`)).toEqual(before)
    expect(await q(`SELECT count(*)::int AS n FROM orders.order_items WHERE is_complimentary`)).toEqual(lines)
    await setSwitch({ actorEmail: OWNER, key: "stock", enabled: false })
  })

  it("CrossFriend carts never see offers", async () => {
    const [r] = await q(`INSERT INTO orders.carts (brand, status) VALUES ('crossfriend', 'active') RETURNING id`)
    const ev = await offersForCart({ cartId: r.id, brand: "crossfriend", customerId: null, items: [{ id: "x", kind: "catalogue", refId: "v_ub100", qty: 1, unitPricePaise: 29900 }] })
    expect(ev.applied).toEqual([])
  })

  /* ── Phase 2: money off, budgets, wallet split, free delivery (development, 28 Dec 2026) ──────── */

  describe("Phase 2", () => {
    const credit = new Map<string, number>()
    let pctId = ""
    let ubtanRulesBefore: unknown = null

    const oilCart = async (qty: number, customerId: string | null = null) => {
      const cartId = await newCart(customerId)
      await addItem({ cartId, kind: "catalogue", refId: "v_oil", qty })
      return cartId
    }
    const lines = async (orderId: string) =>
      q(`SELECT qty, unit_price_paise, discount_paise, credit_paise, is_complimentary FROM orders.order_items WHERE order_id = $1 ORDER BY unit_price_paise DESC, id`, [orderId])
    const orderRow = async (orderId: string) =>
      (await q(`SELECT subtotal_paise, discount_paise, delivery_paise, delivery_waived_paise, credit_applied_paise, payable_paise FROM orders.orders WHERE id = $1`, [orderId]))[0]

    beforeAll(async () => {
      ;(getCartCredit as jest.Mock).mockImplementation(async (cartId: string) => (credit.has(cartId) ? { amountPaise: credit.get(cartId) } : null))
      await q(`INSERT INTO product (id, handle, title, status, collection_id, metadata) VALUES ('p_oil', 'tila-oil', 'Tila Oil', 'published', 'col_pj', '{}')`)
      for (const [vid, title, price] of [["v_oil", "100 mL", 40000], ["v_oil2", "200 mL", 70000]] as const) {
        await q(`INSERT INTO product_variant (id, product_id, title) VALUES ($1, 'p_oil', $2)`, [vid, title])
        await q(`INSERT INTO money_amount VALUES ($1, 'inr', $2, NULL, NULL, NULL)`, [`m_${vid}`, price])
        await q(`INSERT INTO product_variant_money_amount VALUES ($1, $2, $3, NULL)`, [`x_${vid}`, `m_${vid}`, vid])
      }
      ubtanRulesBefore = (await q(`SELECT draft_rules, live_version_id FROM offers.campaigns WHERE id = $1`, [campaignId]))[0]
      await setSwitch({ actorEmail: OWNER, key: "offers", enabled: true })
      /* The Ubtan offer is not combinable; pause it so these tests see only their own campaigns. */
      await setStatus({ actorEmail: OWNER, id: campaignId, to: "paused" })
    })

    afterAll(async () => {
      ;(getCartCredit as jest.Mock).mockImplementation(async () => null)
    })

    it("the migration is additive: old orders carry nothing new, the warning level starts at 30%", async () => {
      expect(await orderRow(legacyOrderId)).toEqual(expect.objectContaining({ discount_paise: 0, delivery_waived_paise: 0 }))
      expect((await lines(legacyOrderId))[0]).toEqual(expect.objectContaining({ discount_paise: 0, credit_paise: 0 }))
      expect(await getOfferSettings()).toEqual({ highDiscountWarnBps: 3000 })
      expect((await q(`SELECT seo_indexable, discount_budget_paise FROM offers.campaigns WHERE id = $1`, [campaignId]))[0]).toEqual({ seo_indexable: false, discount_budget_paise: null })
    })

    it("a high discount is a warning to confirm, never a block; the level is configurable", async () => {
      const { id } = await createDraft({
        actorEmail: STAFF,
        ref: "oil-forty",
        settings: { name: "Oil 40%", estShippingPaise: 8000 },
        rules: { conditions: [{ type: "product_in_cart", productHandles: ["tila-oil"], minQty: 1 }], reward: { type: "money_off", kind: "percent", percentBps: 4000, scope: "qualifying", per: "order", maxPerOrder: null, capPaise: null } },
      })
      const m = await marginCheck((await q(`SELECT draft_rules FROM offers.campaigns WHERE id = $1`, [id]))[0].draft_rules, 8000)
      expect(m.highDiscount).toBe(true)
      expect(m.discountPaise).toBe(16000)
      expect(m.messages[0]).toMatch(/40\.0% off .* 30% warning level/)
      await expect(publish({ actorEmail: OWNER, id })).rejects.toMatchObject({ code: "high_discount" })
      await expect(saveOfferSettings({ actorEmail: GONE, highDiscountWarnBps: 5000 })).rejects.toThrow()
      await saveOfferSettings({ actorEmail: OWNER, highDiscountWarnBps: 5000 })
      const draft = (await q(`SELECT draft_rules FROM offers.campaigns WHERE id = $1`, [id]))[0].draft_rules
      expect((await marginCheck(draft, 8000)).highDiscount).toBe(false)
      await saveOfferSettings({ actorEmail: OWNER, highDiscountWarnBps: 3000 })
      const ok = await publish({ actorEmail: OWNER, id, acknowledgeHighDiscount: true })
      expect(ok.version).toBe(1)
      await setStatus({ actorEmail: OWNER, id, to: "ended" })
    })

    it("10% off oils: the cart shows the discount per line, and public wording stays conditional", async () => {
      const { id } = await createDraft({
        actorEmail: STAFF,
        ref: "oil-ten",
        settings: { name: "Oil 10%", title: "10% off Tila Oil", estShippingPaise: 8000, discountBudgetPaise: 16000, seoIndexable: true },
        rules: { conditions: [{ type: "product_in_cart", productHandles: ["tila-oil"], minQty: 2 }], reward: { type: "money_off", kind: "percent", percentBps: 1000, scope: "qualifying", per: "order", maxPerOrder: null, capPaise: null } },
      })
      pctId = id
      await publish({ actorEmail: OWNER, id })

      const cartId = await oilCart(2)
      await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
      const shown = await attachOffers((await getCart(cartId))!)
      expect(shown.discountPaise).toBe(8000)
      expect(shown.payablePaise).toBe(80000 + 29900 - 8000)
      expect(shown.items.find((i) => i.refId === "v_oil")!.discountPaise).toBe(8000)
      expect(shown.items.find((i) => i.refId === "v_ub100")!.discountPaise).toBe(0)

      const pub = (await publicOffers()).find((o) => o.ref === "oil-ten")!
      expect(pub).toEqual(expect.objectContaining({ indexable: true, qualifyingHandles: ["tila-oil"] }))
      expect(pub.reward).toEqual(expect.objectContaining({ type: "money_off", summary: "10% off" }))
    })

    it("placement records the discount on the order and each line, and splits wallet credit exactly", async () => {
      const cartId = await oilCart(2, "cus_p2a")
      await addItem({ cartId, kind: "catalogue", refId: "v_ub100" })
      credit.set(cartId, 10001)
      const order = await place(cartId, "cus_p2a", await shownSignature(cartId, "9100000001"), "cod", "9100000001")
      const o = await orderRow(order.id)
      expect(o).toEqual({ subtotal_paise: 109900, discount_paise: 8000, delivery_paise: 0, delivery_waived_paise: 0, credit_applied_paise: 10001, payable_paise: 109900 - 8000 - 10001 })
      const ls = await lines(order.id)
      expect(ls.reduce((s: number, l: any) => s + l.discount_paise, 0)).toBe(8000)
      expect(ls.reduce((s: number, l: any) => s + l.credit_paise, 0)).toBe(10001)
      /* Refund split: money + wallet per line add back to exactly what was paid. */
      const money = ls.reduce((s: number, l: any) => s + l.qty * l.unit_price_paise - l.discount_paise - l.credit_paise, 0)
      expect(money + o.delivery_paise).toBe(o.payable_paise)
      for (const l of ls) expect(l.discount_paise + l.credit_paise).toBeLessThanOrEqual(l.qty * l.unit_price_paise)
      const [r] = await q(`SELECT discount_paise, status, snapshot FROM offers.redemptions WHERE order_id = $1`, [order.id])
      expect(r.discount_paise).toBe(8000)
      expect(r.status).toBe("confirmed")
      expect(r.snapshot.lineDiscounts).toHaveLength(1)
    })

    it("credit that no longer fits after a discount is re-fitted and the customer is told before paying", async () => {
      const cartId = await oilCart(2, "cus_p2b")
      credit.set(cartId, 75000) // goods ₹800, after 10% off only ₹720 can be covered
      ;(applyCartCredit as jest.Mock).mockClear()
      ;(releaseCartCredit as jest.Mock).mockClear()
      await expect(place(cartId, "cus_p2b", null, "cod", "9100000002")).rejects.toMatchObject({ code: "credit_changed", status: 409 })
      expect(releaseCartCredit).toHaveBeenCalledWith(expect.objectContaining({ cartId }))
      expect(applyCartCredit).toHaveBeenCalledWith(expect.objectContaining({ cartId, payablePaise: 72000, redeemablePaise: 72000 }))
      expect((await q(`SELECT status FROM orders.carts WHERE id = $1`, [cartId]))[0].status).toBe("active")
      expect(await q(`SELECT 1 FROM orders.orders WHERE cart_id = $1`, [cartId])).toEqual([])
      credit.delete(cartId)
    })

    it("budget: held and confirmed money count; a race for the last of it never overspends", async () => {
      const settings = (budget: number) => ({ name: "Oil 10%", title: "10% off Tila Oil", estShippingPaise: 8000, discountBudgetPaise: budget, seoIndexable: true })
      const rules = (await q(`SELECT draft_rules FROM offers.campaigns WHERE id = $1`, [pctId]))[0].draft_rules
      /* ₹150 budget, ₹80 used by the order above: one more ₹80 discount would overspend. */
      await saveDraft({ actorEmail: OWNER, id: pctId, settings: settings(15000), rules })
      const a = await oilCart(2, "cus_p2c")
      const shown = await attachOffers((await getCart(a))!)
      expect(shown.discountPaise).toBe(0)
      expect(shown.offers!.skipped[0].reason).toBe("This offer has run out.")

      /* ₹160 budget, ₹80 used: room for exactly one more ₹80, though two carts are both shown it. */
      await saveDraft({ actorEmail: OWNER, id: pctId, settings: settings(16000), rules })
      const b = await oilCart(2, "cus_p2d")
      const c2 = await oilCart(2, "cus_p2e")
      const [sb, sc] = [await shownSignature(b, "9100000004"), await shownSignature(c2, "9100000005")]
      expect(sb).toContain(":8000")
      expect(sc).toContain(":8000")
      const results = await Promise.allSettled([place(b, "cus_p2d", sb, "razorpay", "9100000004"), place(c2, "cus_p2e", sc, "razorpay", "9100000005")])
      const won = results.filter((r) => r.status === "fulfilled")
      const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[]
      expect(won).toHaveLength(1)
      expect(lost).toHaveLength(1)
      expect(lost[0].reason).toMatchObject({ code: "offers_changed" })
      const used = (await loadUsage(getOrdersDbPool() as any, [pctId], { customerId: null, phone: null })).get(pctId)!
      expect(used.discountPaise).toBe(16000)
      /* The purchase still completes, without the offer, once the customer sees the new total. */
      const loser = results[0].status === "rejected" ? b : c2
      const order = await place(loser, loser === b ? "cus_p2d" : "cus_p2e", null, "cod", loser === b ? "9100000004" : "9100000005")
      expect((await orderRow(order.id)).discount_paise).toBe(0)
    })

    it("a cancelled order gives its discount back to the budget", async () => {
      const before = (await loadUsage(getOrdersDbPool() as any, [pctId], { customerId: null, phone: null })).get(pctId)!.discountPaise!
      const [r] = await q(`SELECT order_id::text FROM offers.redemptions WHERE campaign_id = $1 AND status <> 'released' ORDER BY created_at LIMIT 1`, [pctId])
      await releaseRedemptions(r.order_id, "test cancel")
      const after = (await loadUsage(getOrdersDbPool() as any, [pctId], { customerId: null, phone: null })).get(pctId)!.discountPaise!
      expect(after).toBe(before - 8000)
    })

    it("free delivery waives a delivery charge and records what was waived; nothing changes while delivery is free", async () => {
      const fulfilment = { params: { cod_enabled: true, delivery_flat_paise: 5000, delivery_free_above_paise: 0 } }
      ;(getEffectiveConfig as jest.Mock).mockImplementation(async (_b: string, _p: string | null, kind: string) => (kind === "fulfilment" ? fulfilment : { params: { cod_enabled: true } }))
      try {
        const { id } = await createDraft({
          actorEmail: STAFF,
          ref: "free-delivery-500",
          settings: { name: "Free delivery over ₹500", estShippingPaise: 8000, combinable: true, priority: 50 },
          rules: { conditions: [{ type: "cart_value", minPaise: 50000 }], reward: { type: "free_delivery" } },
        })
        await publish({ actorEmail: OWNER, id })
        const cartId = await newCart("cus_p2f")
        await addItem({ cartId, kind: "catalogue", refId: "v_oil2" })
        const shown = await attachOffers((await getCart(cartId))!)
        expect(shown.deliveryPaise).toBe(0)
        expect(shown.deliveryWaivedPaise).toBe(5000)
        expect(shown.payablePaise).toBe(70000)
        const order = await place(cartId, "cus_p2f", shown.offers!.signature, "cod", "9100000006")
        expect(await orderRow(order.id)).toEqual(expect.objectContaining({ delivery_paise: 0, delivery_waived_paise: 5000, payable_paise: 70000 }))
        expect((await q(`SELECT delivery_waived_paise FROM offers.redemptions WHERE order_id = $1`, [order.id]))[0].delivery_waived_paise).toBe(5000)
        const sim = await simulate({ id, items: [{ variantId: "v_oil2", qty: 1 }] })
        expect(sim.totals).toEqual(expect.objectContaining({ deliveryPaise: 0, deliveryWaivedPaise: 5000, payablePaise: 70000 }))
        await setStatus({ actorEmail: OWNER, id, to: "ended" })
      } finally {
        ;(getEffectiveConfig as jest.Mock).mockImplementation(async () => ({ params: { cod_enabled: true } }))
      }
      /* Delivery free again (today's setting): a free-delivery offer gives nothing and counts nothing. */
      const cartId = await newCart()
      await addItem({ cartId, kind: "catalogue", refId: "v_oil2" })
      expect((await getCart(cartId))!.deliveryPaise).toBe(0)
    })

    it("report shows money given, held and the budget left", async () => {
      const r = await report(pctId)
      expect(r.discountBudgetPaise).toBe(16000)
      expect(r.discountGivenPaise + r.discountReservedPaise).toBe(8000) // one confirmed was cancelled, one held
      expect(r.discountBudgetRemainingPaise).toBe(8000)
    })

    it("history is immutable: re-publishing new rules never rewrites a placed order", async () => {
      const [first] = await q(`SELECT order_id::text, snapshot FROM offers.redemptions WHERE campaign_id = $1 ORDER BY created_at LIMIT 1`, [pctId])
      const before = await lines(first.order_id)
      const rules = (await q(`SELECT draft_rules FROM offers.campaigns WHERE id = $1`, [pctId]))[0].draft_rules
      await saveDraft({ actorEmail: OWNER, id: pctId, settings: { name: "Oil 10%", estShippingPaise: 8000, discountBudgetPaise: 24000 }, rules: { ...rules, reward: { ...rules.reward, percentBps: 2000 } } })
      await publish({ actorEmail: OWNER, id: pctId })
      expect(await lines(first.order_id)).toEqual(before)
      const [again] = await q(`SELECT snapshot FROM offers.redemptions WHERE order_id = $1::uuid AND campaign_id = $2`, [first.order_id, pctId])
      expect(again.snapshot).toEqual(first.snapshot)
      await setStatus({ actorEmail: OWNER, id: pctId, to: "ended" })
    })

    it("the Ubtan draft settings and rules are untouched by Phase 2", async () => {
      expect((await q(`SELECT draft_rules, live_version_id FROM offers.campaigns WHERE id = $1`, [campaignId]))[0]).toEqual(ubtanRulesBefore)
      await setStatus({ actorEmail: OWNER, id: campaignId, to: "live" })
      await setSwitch({ actorEmail: OWNER, key: "offers", enabled: false })
    })
  })

  it("down() refuses now that offers and stock have been used", async () => {
    await expect(new OffersAndStock1733900000000().down(runner)).rejects.toThrow(/switch them off/)
  })
})
