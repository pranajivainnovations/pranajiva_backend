/**
 * The offers engine and catalogue rules, as pure functions — no database. The database half
 * (placement, limits, payment, cancel, stock, permissions) is offers-stock-db.spec.ts.
 */
import { validateRules, emptyRules, type FreeItemsReward, type OfferRules } from "../catalogue"
import { displayStatus, evaluateOffers, signatureOf, type CampaignForEval, type CartLineFacts, type GiftInfo, type Usage } from "../evaluate"
import { applyAvailability, type AvailabilityRules } from "../../stock/availability"

const NOW = new Date("2026-12-24T10:00:00Z")

const ubtanRules: OfferRules & { reward: FreeItemsReward } = {
  conditions: [{ type: "product_in_cart", variantIds: ["v_ub100"], minQty: 1 }],
  reward: { type: "free_items", items: [{ variantId: "v_ub250", qty: 1 }], choice: "all", per: "order", maxPerOrder: 1 },
}

const camp = (over: Partial<CampaignForEval> = {}): CampaignForEval => ({
  id: "c1", ref: "ubtan-refill", name: "Ubtan refill", title: "Free 250 g refill", description: "", terms: "One per order.",
  status: "live", startsAt: null, endsAt: null, priority: 100, combinable: false, requireSignIn: false, prepaidOnly: false,
  totalLimit: null, perCustomerLimit: null, giftAllocation: null, versionId: "ver1", version: 1, rules: ubtanRules,
  ...over,
})

const line = (variantId: string, qty: number, price = 29900, extra: Partial<CartLineFacts> = {}): CartLineFacts => ({
  lineId: `l-${variantId}`, variantId, productId: `p-${variantId}`, productHandle: `h-${variantId}`, pillarIds: [], subgroupIds: [], qty, unitPricePaise: price, ...extra,
})

const gifts = new Map<string, GiftInfo>([
  ["v_ub250", { variantId: "v_ub250", title: "Herbal Body Ubtan — 250 g Refill", productHandle: "herbal-body-ubtan", thumbnail: null, listUnitPaise: 59900 }],
  ["v_fp", { variantId: "v_fp", title: "Beetroot Face Pack — 100 g Jar", productHandle: "beetroot-face-pack", thumbnail: null, listUnitPaise: 29900 }],
])

const ctx = (over: { usage?: Map<string, Usage>; choices?: Map<string, string>; signedIn?: boolean; paymentMethod?: "cod" | "razorpay" | null; now?: Date } = {}) => ({
  now: over.now ?? NOW,
  signedIn: over.signedIn ?? false,
  paymentMethod: over.paymentMethod ?? null,
  usage: over.usage ?? new Map(),
  choices: over.choices ?? new Map(),
  gifts,
})

describe("validateRules", () => {
  it("accepts the first campaign's rules", () => {
    expect(validateRules(ubtanRules)).toEqual([])
  })
  it("explains what is missing in plain words", () => {
    expect(validateRules(emptyRules())).toEqual(expect.arrayContaining(["Choose which products qualify.", "Add at least one free item."]))
    expect(validateRules({ conditions: [], reward: { type: "nope" } })).toEqual(
      expect.arrayContaining(["Add at least one condition (a product to buy, a minimum spend, or who the offer is for).", "Choose a reward."])
    )
  })
  it("refuses per-unit gifts without a product condition, and duplicates", () => {
    const r = { conditions: [{ type: "cart_value", minPaise: 50000 }], reward: { ...ubtanRules.reward, per: "qualifying_unit", items: [{ variantId: "a", qty: 1 }, { variantId: "a", qty: 1 }] } }
    const problems = validateRules(r)
    expect(problems).toContain("A free item is listed twice.")
    expect(problems.some((p) => p.includes("qualifying set"))).toBe(true)
  })
})

describe("evaluateOffers", () => {
  it("gives one refill for the qualifying jar, at its list price, never counting the gift", () => {
    const ev = evaluateOffers([line("v_ub100", 1)], [camp()], ctx())
    expect(ev.applied).toHaveLength(1)
    expect(ev.gifts).toEqual([expect.objectContaining({ variantId: "v_ub250", qty: 1, listUnitPaise: 59900 })])
    expect(ev.applied[0].giftListPaise).toBe(59900)
    expect(ev.discountPaise).toBe(0)
    expect(ev.signature).toBe("c1@ver1:v_ub250x1:0")
  })

  it("one per order however many jars, unless per qualifying unit", () => {
    expect(evaluateOffers([line("v_ub100", 3)], [camp()], ctx()).gifts[0].qty).toBe(1)
    const perUnit = camp({ rules: { ...ubtanRules, reward: { ...ubtanRules.reward, per: "qualifying_unit", maxPerOrder: 2 } } })
    expect(evaluateOffers([line("v_ub100", 3)], [perUnit], ctx()).gifts[0].qty).toBe(2)
    const noCap = camp({ rules: { ...ubtanRules, reward: { ...ubtanRules.reward, per: "qualifying_unit", maxPerOrder: null } } })
    expect(evaluateOffers([line("v_ub100", 3)], [noCap], ctx()).gifts[0].qty).toBe(3)
  })

  it("removes the gift when the qualifying item is removed", () => {
    const ev = evaluateOffers([line("v_other", 1)], [camp()], ctx())
    expect(ev.applied).toEqual([])
    expect(ev.signature).toBe("")
  })

  it("says how many more are needed", () => {
    const two = camp({ rules: { ...ubtanRules, conditions: [{ type: "product_in_cart", variantIds: ["v_ub100"], minQty: 2 }] } })
    const ev = evaluateOffers([line("v_ub100", 1)], [two], ctx())
    expect(ev.near[0].message).toBe("Add 1 more to get this offer.")
    const spend = camp({ rules: { ...ubtanRules, conditions: [{ type: "cart_value", minPaise: 50000 }] } })
    expect(evaluateOffers([line("v_x", 1, 29900)], [spend], ctx()).near[0].message).toBe("Add ₹201 more to get this offer.")
  })

  it("matches by product, pillar and sub-group as well as size", () => {
    const byPillar = camp({ rules: { ...ubtanRules, conditions: [{ type: "product_in_cart", pillarIds: ["pil-1"], minQty: 1 }] } })
    expect(evaluateOffers([line("v_x", 1, 100, { pillarIds: ["pil-1"] })], [byPillar], ctx()).applied).toHaveLength(1)
    const byHandle = camp({ rules: { ...ubtanRules, conditions: [{ type: "product_in_cart", productHandles: ["herbal-body-ubtan"], minQty: 1 }] } })
    expect(evaluateOffers([line("v_x", 1, 100, { productHandle: "herbal-body-ubtan" })], [byHandle], ctx()).applied).toHaveLength(1)
  })

  it("expiry, schedule, pause and limits are derived, never stored", () => {
    expect(displayStatus(camp({ endsAt: new Date("2026-12-24T09:00:00Z") }), NOW)).toBe("expired")
    expect(displayStatus(camp({ startsAt: new Date("2026-12-25T00:00:00Z") }), NOW)).toBe("scheduled")
    expect(displayStatus(camp({ totalLimit: 5 }), NOW, { redemptions: 5, giftUnits: 5 })).toBe("exhausted")
    expect(displayStatus(camp({ status: "paused" }), NOW)).toBe("paused")
    expect(evaluateOffers([line("v_ub100", 1)], [camp({ endsAt: new Date("2026-12-24T09:59:59Z") })], ctx()).applied).toEqual([])
    expect(evaluateOffers([line("v_ub100", 1)], [camp({ status: "paused" })], ctx()).applied).toEqual([])
  })

  it("gift allocation is a campaign limit (never stock): fewer gifts, then 'run out'", () => {
    const perUnit = camp({ giftAllocation: 10, rules: { ...ubtanRules, reward: { ...ubtanRules.reward, per: "qualifying_unit", maxPerOrder: null } } })
    const usage = new Map([["c1", { redemptions: 8, giftUnits: 8, mine: null }]])
    expect(evaluateOffers([line("v_ub100", 5)], [perUnit], ctx({ usage })).gifts[0].qty).toBe(2)
    const none = new Map([["c1", { redemptions: 10, giftUnits: 10, mine: null }]])
    const ev = evaluateOffers([line("v_ub100", 1)], [camp({ giftAllocation: 10 })], ctx({ usage: none }))
    expect(ev.applied).toEqual([])
  })

  it("per-customer limit, sign-in and prepaid-only rules", () => {
    const usage = new Map([["c1", { redemptions: 3, giftUnits: 3, mine: 1 }]])
    expect(evaluateOffers([line("v_ub100", 1)], [camp({ perCustomerLimit: 1 })], ctx({ usage })).skipped[0].reason).toBe("You have already used this offer.")
    expect(evaluateOffers([line("v_ub100", 1)], [camp({ requireSignIn: true })], ctx()).near[0].message).toContain("Sign in")
    expect(evaluateOffers([line("v_ub100", 1)], [camp({ requireSignIn: true })], ctx({ signedIn: true })).applied).toHaveLength(1)
    expect(evaluateOffers([line("v_ub100", 1)], [camp({ prepaidOnly: true })], ctx({ paymentMethod: "cod" })).skipped[0].reason).toContain("prepaid")
    expect(evaluateOffers([line("v_ub100", 1)], [camp({ prepaidOnly: true })], ctx({ paymentMethod: "razorpay" })).applied).toHaveLength(1)
  })

  it("does not combine unless every applied campaign allows it", () => {
    const second = camp({ id: "c2", ref: "zz-face-pack", priority: 200, rules: { ...ubtanRules, reward: { ...ubtanRules.reward, items: [{ variantId: "v_fp", qty: 1 }] } } })
    const ev = evaluateOffers([line("v_ub100", 1)], [second, camp()], ctx())
    expect(ev.applied.map((a) => a.campaignId)).toEqual(["c1"])
    expect(ev.skipped[0].reason).toBe("Not combined with Free 250 g refill.")
    const both = evaluateOffers([line("v_ub100", 1)], [camp({ combinable: true }), { ...second, combinable: true }], ctx())
    expect(both.applied).toHaveLength(2)
  })

  it("customer's choice of one gift, defaulting to the first", () => {
    const choice = camp({ rules: { ...ubtanRules, reward: { ...ubtanRules.reward, choice: "one", items: [{ variantId: "v_ub250", qty: 1 }, { variantId: "v_fp", qty: 1 }] } } })
    expect(evaluateOffers([line("v_ub100", 1)], [choice], ctx()).gifts[0].variantId).toBe("v_ub250")
    const picked = evaluateOffers([line("v_ub100", 1)], [choice], ctx({ choices: new Map([["c1", "v_fp"]]) }))
    expect(picked.gifts[0].variantId).toBe("v_fp")
    expect(picked.choices[0].options).toHaveLength(2)
  })

  it("signature changes when what is given changes", () => {
    const a = signatureOf([{ campaignId: "c1", versionId: "v1", gifts: [{ variantId: "g", qty: 1 } as any], discountPaise: 0 }])
    const b = signatureOf([{ campaignId: "c1", versionId: "v2", gifts: [{ variantId: "g", qty: 1 } as any], discountPaise: 0 }])
    const c = signatureOf([{ campaignId: "c1", versionId: "v1", gifts: [{ variantId: "g", qty: 2 } as any], discountPaise: 0 }])
    expect(new Set([a, b, c]).size).toBe(3)
  })
})

describe("public availability (never 'sold out' for want of shelf stock)", () => {
  const product = {
    id: "pj1",
    variants: [
      { id: "a", manage_inventory: true, allow_backorder: false, inventory_quantity: 0 },
      { id: "b", manage_inventory: true, allow_backorder: false, inventory_quantity: 4 },
      { id: "promo", manage_inventory: true, allow_backorder: false, inventory_quantity: 50 },
    ],
  }
  const cake = { id: "cf1", variants: [{ id: "c", manage_inventory: true, allow_backorder: false, inventory_quantity: 0 }] }
  const rules = (over: Partial<AvailabilityRules>): AvailabilityRules => ({
    stockOn: false, pjProducts: new Set(["pj1"]), paused: new Set(), promotionOnly: new Set(), ...over,
  })

  it("changes nothing while stock tracking is off and nothing is paused or promotion-only", () => {
    const body = { products: [product, cake], count: 2 }
    expect(applyAvailability(body, rules({}))).toBe(body)
    expect(applyAvailability(body, null)).toBe(body)
  })
  it("with stock tracking on, every PranaJiva size is available and shows no count", () => {
    const out = applyAvailability({ products: [product, cake] }, rules({ stockOn: true }))
    expect(out.products[0].variants.every((v: any) => v.allow_backorder === true)).toBe(true)
    expect(out.products[1]).toBe(cake)
  })
  it("a paused size shows unavailable; a promotion-only size is not offered", () => {
    const out = applyAvailability({ product }, rules({ stockOn: true, paused: new Set(["b"]), promotionOnly: new Set(["promo"]) }))
    expect(out.product.variants.map((v: any) => v.id)).toEqual(["a", "b"])
    expect(out.product.variants[1]).toEqual(expect.objectContaining({ allow_backorder: false, inventory_quantity: 0 }))
  })
  it("a product with only promotion-only sizes is left out of lists", () => {
    const onlyPromo = { id: "pj1", variants: [{ id: "promo" }] }
    expect(applyAvailability({ products: [onlyPromo], count: 1 }, rules({ promotionOnly: new Set(["promo"]) }))).toEqual({ products: [], count: 0 })
  })
})
