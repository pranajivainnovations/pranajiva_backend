/**
 * Phase 2 rewards (approved for development 28 Dec 2026): money off, set prices, bundles, free
 * delivery and tiers — the calculations, allocations, stacking and limits. Pure: no database.
 */
import { describeReward, validateRules, type OfferRules } from "../catalogue"
import {
  allocate,
  displayStatus,
  evaluateOffers,
  signatureOf,
  type CampaignForEval,
  type CartLineFacts,
  type EvalContext,
  type GiftInfo,
  type Usage,
} from "../evaluate"

const NOW = new Date("2026-12-28T10:00:00Z")

const camp = (over: Partial<CampaignForEval> & { rules: OfferRules }): CampaignForEval => ({
  id: "c1", ref: "offer-a", name: "Offer", title: "Offer", description: "", terms: "",
  status: "live", startsAt: null, endsAt: null, priority: 100, combinable: false, requireSignIn: false, prepaidOnly: false,
  totalLimit: null, perCustomerLimit: null, giftAllocation: null, discountBudgetPaise: null, versionId: "v1", version: 1,
  ...over,
})

const line = (id: string, variantId: string, qty: number, unit: number, extra: Partial<CartLineFacts> = {}): CartLineFacts => ({
  lineId: id, variantId, productId: null, productHandle: variantId, pillarIds: [], subgroupIds: [], qty, unitPricePaise: unit, ...extra,
})

const gifts = new Map<string, GiftInfo>([
  ["v_gift", { variantId: "v_gift", title: "Sample", productHandle: "sample", thumbnail: null, listUnitPaise: 9900 }],
])

const ctx = (over: Partial<EvalContext> = {}): EvalContext => ({
  now: NOW, signedIn: true, paymentMethod: null, usage: new Map<string, Usage>(), choices: new Map(), gifts, deliveryPaise: 0, ...over,
})

const sumLines = (ev: ReturnType<typeof evaluateOffers>) => ev.lineDiscounts.reduce((s, d) => s + d.discountPaise, 0)

const percent = (bps: number, extra: Record<string, unknown> = {}): OfferRules => ({
  conditions: [{ type: "product_in_cart", productHandles: ["oil", "oil2"], minQty: 1 }],
  reward: { type: "money_off", kind: "percent", percentBps: bps, scope: "qualifying", per: "order", maxPerOrder: null, capPaise: null, ...extra } as any,
})

describe("validateRules — Phase 2", () => {
  it("accepts each new reward type", () => {
    expect(validateRules(percent(1000))).toEqual([])
    expect(validateRules({ conditions: [{ type: "cart_value", minPaise: 99900 }], reward: { type: "free_delivery" } })).toEqual([])
    expect(validateRules({ conditions: [{ type: "product_in_cart", pillarIds: ["p"], minQty: 3 }], reward: { type: "set_price", pricePaise: 79900, maxPerOrder: null } })).toEqual([])
    expect(
      validateRules({
        conditions: [{ type: "bundle", slots: [{ label: "a cleanser", subgroupIds: ["s1"], qty: 1 }, { label: "an oil", subgroupIds: ["s2"], qty: 1 }] }],
        reward: { type: "money_off", kind: "fixed", amountPaise: 10000, scope: "qualifying", per: "qualifying_unit", maxPerOrder: 2, capPaise: null },
      })
    ).toEqual([])
    expect(
      validateRules({
        conditions: [{ type: "cart_value", minPaise: 50000 }],
        reward: {
          type: "tiered", mode: "highest", measure: "cart_value",
          tiers: [
            { min: 50000, reward: { type: "free_delivery" } },
            { min: 100000, reward: { type: "money_off", kind: "percent", percentBps: 1000, scope: "cart", per: "order", maxPerOrder: null, capPaise: 20000 } },
          ],
        },
      })
    ).toEqual([])
  })

  it("refuses what cannot be worked out, in plain words", () => {
    expect(validateRules(percent(9600)).join(" ")).toMatch(/at most 95%/)
    expect(validateRules({ conditions: [{ type: "cart_value", minPaise: 1 }], reward: { type: "set_price", pricePaise: 100, maxPerOrder: null } }).join(" ")).toMatch(/make sets from/)
    const circular = validateRules({
      conditions: [{ type: "cart_value", minPaise: 1 }],
      reward: { type: "tiered", mode: "highest", measure: "cart_value", tiers: [{ min: 100000, reward: { type: "free_delivery" } }, { min: 50000, reward: { type: "free_delivery" } }] },
    })
    expect(circular.join(" ")).toMatch(/each higher than the one before/)
    expect(validateRules({ conditions: [{ type: "bundle", slots: [{ qty: 1 }] }], reward: { type: "free_delivery" } }).join(" ")).toMatch(/Slot 1: choose which products/)
    expect(
      validateRules({ conditions: [{ type: "cart_value", minPaise: 1 }], reward: { type: "tiered", mode: "cumulative", measure: "qualifying_units", tiers: [{ min: 2, reward: { type: "free_delivery" } }] } }).join(" ")
    ).toMatch(/need a "Buys a product" condition/)
  })

  it("describes rewards conditionally, never as a product price", () => {
    expect(describeReward(percent(1000))).toBe("10% off")
    expect(describeReward({ conditions: [{ type: "product_in_cart", pillarIds: ["p"], minQty: 3 }], reward: { type: "set_price", pricePaise: 79900, maxPerOrder: null } })).toBe("Any 3 for ₹799")
  })
})

describe("allocate (largest remainder)", () => {
  it("adds up exactly, never exceeds a line, and is the same every time", () => {
    const parts = allocate(1000, [333, 333, 334])
    expect(parts.reduce((s, p) => s + p, 0)).toBe(1000)
    expect(allocate(1000, [333, 333, 334])).toEqual(parts)
    const odd = allocate(7, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1])
    expect(odd.reduce((s, p) => s + p, 0)).toBe(7)
    expect(odd.every((p) => p <= 1)).toBe(true)
    expect(allocate(500, [100, 200])).toEqual([100, 200])
    expect(allocate(0, [100])).toEqual([0])
  })
})

describe("money off", () => {
  const lines = [line("l1", "oil", 1, 33333), line("l2", "oil2", 2, 16667), line("l3", "soap", 1, 10000)]

  it("percent off the qualifying items only, rounded down to the paisa by default", () => {
    const ev = evaluateOffers(lines, [camp({ rules: percent(1000) })], ctx())
    // qualifying 33333 + 33334 = 66667; 10% = 6666.7 → 6666
    expect(ev.discountPaise).toBe(6666)
    expect(sumLines(ev)).toBe(ev.discountPaise)
    expect(ev.lineDiscounts.find((d) => d.lineId === "l3")).toBeUndefined()
  })

  it("rounds to a whole rupee only when the campaign says so", () => {
    expect(evaluateOffers(lines, [camp({ rules: percent(1000, { rounding: "rupee_down" }) })], ctx()).discountPaise).toBe(6600)
    expect(evaluateOffers(lines, [camp({ rules: percent(1000, { rounding: "rupee_up" }) })], ctx()).discountPaise).toBe(6700)
  })

  it("respects the cap", () => {
    expect(evaluateOffers(lines, [camp({ rules: percent(1000, { capPaise: 5000 }) })], ctx()).discountPaise).toBe(5000)
  })

  it("whole-cart scope and fixed amounts per qualifying set, up to the most per order", () => {
    const cart = evaluateOffers(lines, [camp({ rules: { ...percent(1000), reward: { ...(percent(1000).reward as any), scope: "cart" } } })], ctx())
    expect(cart.discountPaise).toBe(7666) // 76667 × 10%
    const fixed: OfferRules = {
      conditions: [{ type: "product_in_cart", productHandles: ["oil", "oil2"], minQty: 1 }],
      reward: { type: "money_off", kind: "fixed", amountPaise: 5000, scope: "qualifying", per: "qualifying_unit", maxPerOrder: 2, capPaise: null },
    }
    const ev = evaluateOffers(lines, [camp({ rules: fixed })], ctx())
    expect(ev.discountPaise).toBe(10000)
    expect(ev.applied[0].applications).toBe(2)
  })

  it("always leaves at least ₹1 of goods to pay, and no line below zero", () => {
    const big: OfferRules = {
      conditions: [{ type: "cart_value", minPaise: 100 }],
      reward: { type: "money_off", kind: "fixed", amountPaise: 1_000_000, scope: "cart", per: "order", maxPerOrder: null, capPaise: null },
    }
    const ev = evaluateOffers([line("l1", "a", 1, 29900)], [camp({ rules: big })], ctx())
    expect(ev.discountPaise).toBe(29800)
    expect(ev.lineDiscounts[0].discountPaise).toBeLessThanOrEqual(29900)
  })
})

describe("set price ('any 3 for ₹799')", () => {
  const rules = (matching?: "higher_priced_first" | "lower_priced_first"): OfferRules => ({
    conditions: [{ type: "product_in_cart", pillarIds: ["ritual"], minQty: 3 }],
    reward: { type: "set_price", pricePaise: 79900, maxPerOrder: null },
    ...(matching ? { matching } : {}),
  })
  const r = { pillarIds: ["ritual"] }
  const lines = [
    line("a", "a", 2, 39900, r),
    line("b", "b", 2, 29900, r),
    line("c", "c", 3, 24900, r),
  ] // 7 units → 2 sets, 1 left over

  it("makes complete sets, dearer units first by default, and says nothing about 'best saving'", () => {
    const ev = evaluateOffers(lines, [camp({ rules: rules() })], ctx())
    // set 1: 39900+39900+29900 = 109700 → 29800 off; set 2: 29900+24900+24900 = 79700 → no saving, skipped
    expect(ev.discountPaise).toBe(29800)
    expect(ev.applied[0].applications).toBe(1)
    expect(sumLines(ev)).toBe(29800)
  })

  it("cheaper units first when chosen", () => {
    const ev = evaluateOffers(lines, [camp({ rules: rules("lower_priced_first") })], ctx())
    // set 1: 24900×3 = 74700 → no saving; set 2: 29900+29900+39900 = 99700 → 19800
    expect(ev.discountPaise).toBe(19800)
  })

  it("never raises what is paid", () => {
    const cheap = [line("x", "x", 3, 10000, r)]
    const ev = evaluateOffers(cheap, [camp({ rules: rules() })], ctx())
    expect(ev.applied).toEqual([])
    expect(ev.discountPaise).toBe(0)
  })
})

describe("bundles", () => {
  const slots: OfferRules = {
    conditions: [{ type: "bundle", slots: [{ label: "a cleanser", subgroupIds: ["clean"], qty: 1 }, { label: "an oil", subgroupIds: ["oil"], qty: 1 }] }],
    reward: { type: "set_price", pricePaise: 49900, maxPerOrder: null },
  }

  it("fills the tighter slot first and never counts one unit twice", () => {
    // "both" sits in both groups; a lone cleanser and a lone oil would otherwise leave "both" double-counted.
    const lines = [
      line("both", "both", 1, 30000, { subgroupIds: ["clean", "oil"] }),
      line("cl", "cl", 1, 30000, { subgroupIds: ["clean"] }),
    ]
    const ev = evaluateOffers(lines, [camp({ rules: slots })], ctx())
    expect(ev.applied[0].applications).toBe(1) // one set: cl (cleanser) + both (oil)
    expect(ev.discountPaise).toBe(60000 - 49900)
  })

  it("says which slot is missing", () => {
    const ev = evaluateOffers([line("cl", "cl", 1, 30000, { subgroupIds: ["clean"] })], [camp({ rules: slots })], ctx())
    expect(ev.applied).toEqual([])
    expect(ev.near[0].message).toBe("Add an oil to complete this offer.")
  })

  it("gift per complete bundle", () => {
    const giftPerSet: OfferRules = { ...slots, reward: { type: "free_items", items: [{ variantId: "v_gift", qty: 1 }], choice: "all", per: "qualifying_unit", maxPerOrder: null } }
    const lines = [line("cl", "cl", 2, 30000, { subgroupIds: ["clean"] }), line("o", "o", 3, 30000, { subgroupIds: ["oil"] })]
    const ev = evaluateOffers(lines, [camp({ rules: giftPerSet })], ctx())
    expect(ev.gifts[0].qty).toBe(2)
  })
})

describe("free delivery", () => {
  const rules: OfferRules = { conditions: [{ type: "cart_value", minPaise: 50000 }], reward: { type: "free_delivery" } }
  const lines = [line("l1", "a", 2, 30000)]

  it("waives the delivery charge", () => {
    const ev = evaluateOffers(lines, [camp({ rules })], ctx({ deliveryPaise: 6000 }))
    expect(ev.deliveryWaivedPaise).toBe(6000)
    expect(ev.discountPaise).toBe(0)
    expect(ev.signature).toContain(":d6000")
  })

  it("does nothing while delivery is already free (today), and uses no redemption", () => {
    const ev = evaluateOffers(lines, [camp({ rules })], ctx({ deliveryPaise: 0 }))
    expect(ev.applied).toEqual([])
  })
})

describe("tiers", () => {
  const tiered = (mode: "highest" | "cumulative"): OfferRules => ({
    conditions: [{ type: "cart_value", minPaise: 50000 }],
    reward: {
      type: "tiered", mode, measure: "cart_value",
      tiers: [
        { min: 50000, reward: { type: "free_items", items: [{ variantId: "v_gift", qty: 1 }], choice: "all", per: "order", maxPerOrder: 1 } },
        { min: 100000, reward: { type: "money_off", kind: "percent", percentBps: 1000, scope: "cart", per: "order", maxPerOrder: null, capPaise: null } },
      ],
    },
  })

  it("highest only: the top tier reached", () => {
    const ev = evaluateOffers([line("l1", "a", 4, 30000)], [camp({ rules: tiered("highest") })], ctx())
    expect(ev.discountPaise).toBe(12000)
    expect(ev.gifts).toEqual([])
    expect(ev.applied[0].tiers).toEqual([1])
  })

  it("cumulative: every tier reached", () => {
    const ev = evaluateOffers([line("l1", "a", 4, 30000)], [camp({ rules: tiered("cumulative") })], ctx())
    expect(ev.discountPaise).toBe(12000)
    expect(ev.gifts[0].qty).toBe(1)
    expect(ev.applied[0].tiers).toEqual([0, 1])
  })

  it("says how far the next tier is", () => {
    const ev = evaluateOffers([line("l1", "a", 2, 30000)], [camp({ rules: tiered("highest") })], ctx())
    expect(ev.gifts[0].qty).toBe(1)
    expect(ev.near[0]).toMatchObject({ gapPaise: 40000, message: "Add ₹400 more for the next reward." })
  })

  it("thresholds are judged on goods after earlier offers' discounts — never on their own reward", () => {
    const first = camp({ id: "c0", ref: "a-first", priority: 10, combinable: true, rules: { conditions: [{ type: "cart_value", minPaise: 100 }], reward: { type: "money_off", kind: "fixed", amountPaise: 5000, scope: "cart", per: "order", maxPerOrder: null, capPaise: null } } })
    const tiers = camp({ id: "c1", ref: "b-tiers", priority: 20, combinable: true, rules: tiered("highest") })
    // ₹1,020 of goods; after ₹50 off it is ₹970 — below the ₹1,000 tier.
    const ev = evaluateOffers([line("l1", "a", 1, 102000)], [first, tiers], ctx())
    expect(ev.applied.map((a) => a.campaignId)).toEqual(["c0", "c1"])
    expect(ev.applied[1].tiers).toEqual([0])
    expect(ev.discountPaise).toBe(5000)
  })
})

describe("stacking", () => {
  const off = (id: string, ref: string, bps: number, over: Partial<CampaignForEval> = {}) =>
    camp({ id, ref, ...over, rules: { conditions: [{ type: "cart_value", minPaise: 100 }], reward: { type: "money_off", kind: "percent", percentBps: bps, scope: "cart", per: "order", maxPerOrder: null, capPaise: null } } })
  const lines = [line("l1", "a", 1, 100000)]

  it("one money-off per order unless both are combinable", () => {
    const ev = evaluateOffers(lines, [off("c1", "a-ten", 1000), off("c2", "b-five", 500)], ctx())
    expect(ev.applied.map((a) => a.campaignId)).toEqual(["c1"])
    expect(ev.skipped[0].reason).toMatch(/Not combined/)
  })

  it("at equal priority the better offer for the customer goes first", () => {
    const ev = evaluateOffers(lines, [off("c1", "a-five", 500), off("c2", "b-ten", 1000)], ctx())
    expect(ev.applied[0].campaignId).toBe("c2")
    expect(ev.discountPaise).toBe(10000)
  })

  it("priority still wins over value", () => {
    const ev = evaluateOffers(lines, [off("c1", "a-five", 500, { priority: 10 }), off("c2", "b-ten", 1000, { priority: 20 })], ctx())
    expect(ev.applied[0].campaignId).toBe("c1")
  })

  it("combinable offers stack, each on what is left, and lines still add up", () => {
    const ev = evaluateOffers(
      [line("l1", "a", 1, 33333), line("l2", "b", 3, 22222)],
      [off("c1", "a-ten", 1000, { combinable: true, priority: 1 }), off("c2", "b-five", 500, { combinable: true, priority: 2 })],
      ctx()
    )
    expect(ev.applied).toHaveLength(2)
    const goods = 33333 + 66666
    const first = Math.floor(goods / 10)
    const second = Math.floor((goods - first) / 20)
    expect(ev.discountPaise).toBe(first + second)
    expect(sumLines(ev)).toBe(ev.discountPaise)
    for (const a of ev.applied) expect(a.lineDiscounts.reduce((s, d) => s + d.discountPaise, 0)).toBe(a.discountPaise)
  })
})

describe("limits", () => {
  const rules = percent(1000)
  const lines = [line("l1", "oil", 1, 100000)]

  it("a discount budget is never exceeded: an offer that would overspend it is not given", () => {
    const usage = new Map<string, Usage>([["c1", { redemptions: 3, giftUnits: 0, discountPaise: 45000, mine: 0 }]])
    const ev = evaluateOffers(lines, [camp({ discountBudgetPaise: 50000, rules })], ctx({ usage }))
    expect(ev.applied).toEqual([])
    expect(ev.skipped[0].reason).toBe("This offer has run out.")
    const fits = evaluateOffers(lines, [camp({ discountBudgetPaise: 55000, rules })], ctx({ usage }))
    expect(fits.discountPaise).toBe(10000)
  })

  it("a spent budget shows the campaign as exhausted", () => {
    expect(displayStatus({ status: "live", startsAt: null, endsAt: null, totalLimit: null, giftAllocation: null, discountBudgetPaise: 1000 }, NOW, { redemptions: 1, giftUnits: 0, discountPaise: 1000 })).toBe("exhausted")
  })

  it("signature changes when the money changes", () => {
    const a = signatureOf([{ campaignId: "c", versionId: "v", gifts: [], discountPaise: 100 }])
    const b = signatureOf([{ campaignId: "c", versionId: "v", gifts: [], discountPaise: 101 }])
    expect(a).not.toBe(b)
    // Phase 1 signatures are unchanged when nothing is waived.
    expect(a).toBe("c@v::100")
  })
})
