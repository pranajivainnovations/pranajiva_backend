/**
 * Phase 3 (approved for development 28 Dec 2026): who an offer is for, codes and links, the Google
 * promotions mapping and the Instagram offer line. Pure: no database.
 */
import { describeAudience, validateRules, type OfferRules } from "../catalogue"
import {
  audienceRefusal,
  evaluateOffers,
  type CampaignForEval,
  type CartLineFacts,
  type CustomerFacts,
  type EvalContext,
  type Usage,
} from "../evaluate"
import { offerPageLink, offerWordingOutsideLink, shareLink, withOfferLink } from "../links"
import { describeForGoogle, type MerchantCampaign, type MerchantFacts } from "../merchant"

jest.mock("../../orders/db", () => ({ getOrdersDbPool: () => ({ query: jest.fn() }) }))
jest.mock("../../orders/cart", () => ({ deliveryFor: jest.fn(async () => 0) }))
// generateCode lives with the admin actions; its imports are mocked away above.
import { generateCode } from "../admin"

const NOW = new Date("2026-12-28T10:00:00Z")
const DAY = 86_400_000
const ago = (days: number) => new Date(NOW.getTime() - days * DAY)

const camp = (over: Partial<CampaignForEval> & { rules: OfferRules }): CampaignForEval => ({
  id: "c1", ref: "offer-a", name: "Offer", title: "Offer", description: "", terms: "",
  status: "live", startsAt: null, endsAt: null, priority: 100, combinable: false, requireSignIn: false, prepaidOnly: false,
  totalLimit: null, perCustomerLimit: null, giftAllocation: null, discountBudgetPaise: null, versionId: "v1", version: 1,
  ...over,
})
const line = (id: string, variantId: string, qty: number, unit: number): CartLineFacts => ({
  lineId: id, variantId, productId: null, productHandle: variantId, pillarIds: [], subgroupIds: [], qty, unitPricePaise: unit,
})
const ctx = (over: Partial<EvalContext> = {}): EvalContext => ({
  now: NOW, signedIn: true, paymentMethod: null, usage: new Map<string, Usage>(), choices: new Map(), gifts: new Map(), deliveryPaise: 0, ...over,
})
const tenOff: OfferRules = {
  conditions: [{ type: "product_in_cart", productHandles: ["oil"], minQty: 1 }],
  reward: { type: "money_off", kind: "percent", percentBps: 1000, scope: "qualifying", per: "order", maxPerOrder: null, capPaise: null },
}
const facts = (over: Partial<CustomerFacts> = {}): CustomerFacts => ({ orders: [], pendingOrders: 0, referred: false, paidFriends: 0, samplesDelivered: [], ...over })
const order = (daysAgo: number, payablePaise = 50000, handles: string[] = ["oil"]) => ({
  placedAt: ago(daysAgo),
  payablePaise,
  items: handles.map((h) => ({ variantId: `v_${h}`, productHandle: h, pillarIds: [], subgroupIds: [] })),
})

describe("audience rules — validation and wording", () => {
  it("an audience alone is a valid condition; empty conditions without one are not", () => {
    expect(validateRules({ conditions: [], reward: tenOff.reward, audience: [{ type: "first_order" }] })).toEqual([])
    expect(validateRules({ conditions: [], reward: tenOff.reward }).join(" ")).toMatch(/who the offer is for/)
  })

  it("refuses contradictions, duplicates and out-of-range numbers", () => {
    const bad = (audience: any) => validateRules({ ...tenOff, audience }).join(" ")
    expect(bad([{ type: "first_order" }, { type: "returning", minOrders: 1 }])).not.toBe("")
    expect(bad([{ type: "first_order" }, { type: "first_order" }])).not.toBe("")
    expect(bad([{ type: "returning", minOrders: 0 }])).not.toBe("")
    expect(bad([{ type: "referrer", minFriends: 51 }])).not.toBe("")
    expect(bad([{ type: "sample_delivered", withinDays: 400 }])).not.toBe("")
    expect(bad([{ type: "bought_product", minDays: 30, maxDays: 20, productHandles: ["oil"] }])).not.toBe("")
    expect(bad([{ type: "bought_product", minDays: 20, maxDays: 40 }])).not.toBe("")
    expect(bad([{ type: "returning", minOrders: 2, maxDaysSinceLast: 90 }])).toBe("")
  })

  it("describes the audience in plain words", () => {
    expect(describeAudience([{ type: "first_order" }])).toMatch(/first order/i)
    expect(describeAudience(undefined)).toBeFalsy()
  })
})

describe("audienceRefusal", () => {
  it("first order: any genuine or pending order refuses", () => {
    expect(audienceRefusal([{ type: "first_order" }], facts(), NOW)).toBeNull()
    expect(audienceRefusal([{ type: "first_order" }], facts({ orders: [order(10)] }), NOW)).toMatch(/first orders/)
    expect(audienceRefusal([{ type: "first_order" }], facts({ pendingOrders: 1 }), NOW)).toMatch(/first orders/)
  })

  it("returning: orders, spend and lapsed windows", () => {
    const two = facts({ orders: [order(200), order(120)] })
    expect(audienceRefusal([{ type: "returning", minOrders: 2 }], two, NOW)).toBeNull()
    expect(audienceRefusal([{ type: "returning", minOrders: 3 }], two, NOW)).toMatch(/returning/)
    expect(audienceRefusal([{ type: "returning", minOrders: 1, minSpendPaise: 200000 }], two, NOW)).toMatch(/returning/)
    expect(audienceRefusal([{ type: "returning", minOrders: 1, minDaysSinceLast: 90 }], two, NOW)).toBeNull()
    expect(audienceRefusal([{ type: "returning", minOrders: 1, minDaysSinceLast: 150 }], two, NOW)).toMatch(/not seen/)
    expect(audienceRefusal([{ type: "returning", minOrders: 1, maxDaysSinceLast: 60 }], two, NOW)).toMatch(/recent/)
  })

  it("referrals: the friend before their first order; the referrer after friends buy", () => {
    expect(audienceRefusal([{ type: "referred_friend" }], facts({ referred: true }), NOW)).toBeNull()
    expect(audienceRefusal([{ type: "referred_friend" }], facts({ referred: true, orders: [order(3)] }), NOW)).toMatch(/referral/)
    expect(audienceRefusal([{ type: "referred_friend" }], facts(), NOW)).toMatch(/referral/)
    expect(audienceRefusal([{ type: "referrer", minFriends: 2 }], facts({ paidFriends: 2 }), NOW)).toBeNull()
    expect(audienceRefusal([{ type: "referrer", minFriends: 2 }], facts({ paidFriends: 1 }), NOW)).toMatch(/referring/)
  })

  it("sample received: recent delivery and no purchase since", () => {
    expect(audienceRefusal([{ type: "sample_delivered", withinDays: 30 }], facts({ samplesDelivered: [ago(5)] }), NOW)).toBeNull()
    expect(audienceRefusal([{ type: "sample_delivered", withinDays: 30 }], facts({ samplesDelivered: [ago(40)] }), NOW)).toMatch(/sample/)
    expect(audienceRefusal([{ type: "sample_delivered", withinDays: 30 }], facts({ samplesDelivered: [ago(10)], orders: [order(2)] }), NOW)).toMatch(/after your sample/)
    /* An order before the sample arrived does not count against it. */
    expect(audienceRefusal([{ type: "sample_delivered", withinDays: 30 }], facts({ samplesDelivered: [ago(10)], orders: [order(60)] }), NOW)).toBeNull()
  })

  it("refill window: bought the product between minDays and maxDays ago", () => {
    const a = [{ type: "bought_product" as const, minDays: 25, maxDays: 60, productHandles: ["oil"] }]
    expect(audienceRefusal(a, facts({ orders: [order(30)] }), NOW)).toBeNull()
    expect(audienceRefusal(a, facts({ orders: [order(10)] }), NOW)).toMatch(/refill/)
    expect(audienceRefusal(a, facts({ orders: [order(30, 50000, ["soap"])] }), NOW)).toMatch(/refill/)
  })
})

describe("engine — codes and audiences", () => {
  const cart = [line("l1", "oil", 1, 40000)]

  it("a code-only offer is invisible without its code, applied with it, and tagged with the code", () => {
    const c = camp({ access: "code", rules: tenOff })
    const none = evaluateOffers(cart, [c], ctx())
    expect(none.applied).toEqual([])
    expect(none.near).toEqual([])
    const withCode = evaluateOffers(cart, [c], ctx({ codes: new Map([["c1", { codeId: "k1", code: "GLOW10", channel: "instagram" }]]) }))
    expect(withCode.discountPaise).toBe(4000)
    expect(withCode.applied[0]).toEqual(expect.objectContaining({ codeId: "k1", code: "GLOW10", channel: "instagram" }))
  })

  it("the signature is unchanged for offers without a code and changes when a code is used", () => {
    const plain = evaluateOffers(cart, [camp({ rules: tenOff })], ctx())
    const plainAgain = evaluateOffers(cart, [camp({ rules: tenOff, access: "automatic" })], ctx())
    expect(plain.signature).toBe(plainAgain.signature)
    expect(plain.signature).not.toMatch(/:c/)
    const coded = evaluateOffers(cart, [camp({ access: "code", rules: tenOff })], ctx({ codes: new Map([["c1", { codeId: "k1", code: "GLOW10", channel: null }]]) }))
    expect(coded.signature).toMatch(/:ck1/)
  })

  it("a guest is asked to sign in; an ineligible customer sees nothing for an automatic audience offer", () => {
    const c = camp({ rules: { ...tenOff, audience: [{ type: "first_order" }] } })
    const guest = evaluateOffers(cart, [c], ctx({ signedIn: false }))
    expect(guest.near[0]?.message).toBe("Sign in at checkout to check this offer.")
    const returning = evaluateOffers(cart, [c], ctx({ customer: facts({ orders: [order(10)] }) }))
    expect(returning.applied).toEqual([])
    expect(returning.near).toEqual([])
    expect(returning.skipped).toEqual([])
    const fresh = evaluateOffers(cart, [c], ctx({ customer: facts() }))
    expect(fresh.discountPaise).toBe(4000)
  })

  it("an ineligible customer holding a code is told why, and the cart carries on", () => {
    const c = camp({ access: "code", rules: { ...tenOff, audience: [{ type: "first_order" }] } })
    const ev = evaluateOffers(cart, [c], ctx({ customer: facts({ orders: [order(10)] }), codes: new Map([["c1", { codeId: "k1", code: "NEW10", channel: null }]]) }))
    expect(ev.applied).toEqual([])
    expect(ev.skipped[0]?.reason).toMatch(/first orders/)
  })

  it("missing customer facts refuse audience offers but never others", () => {
    const aud = camp({ id: "a", rules: { ...tenOff, audience: [{ type: "first_order" }] } })
    const open = camp({ id: "b", ref: "b", combinable: true, rules: { conditions: [{ type: "cart_value", minPaise: 100 }], reward: { type: "free_delivery" } } })
    const ev = evaluateOffers(cart, [aud, open], ctx({ customer: null, deliveryPaise: 5000 }))
    expect(ev.applied.map((a) => a.campaignId)).toEqual(["b"])
  })
})

describe("links", () => {
  it("code links carry the channel and the campaign tag", () => {
    expect(shareLink("glow-10", { channel: "Instagram", utmCampaign: "glow" })).toBe(
      "https://pranajiva.in/o/GLOW10?ch=instagram&utm_source=instagram&utm_medium=social&utm_campaign=glow"
    )
    expect(shareLink("GLOW10")).toBe("https://pranajiva.in/o/GLOW10")
    expect(shareLink("GLOW10", { channel: "bad channel!" })).toBe("https://pranajiva.in/o/GLOW10")
    expect(offerPageLink("winter-glow", { channel: "whatsapp" })).toBe("https://pranajiva.in/offers/winter-glow?utm_source=whatsapp&utm_medium=message")
  })

  it("{offer} is filled when running and its whole line is left out when not", () => {
    const dm = "Here is your guide: https://x.test/guide\nShop the winter offer: {offer}\nEnjoy!"
    expect(withOfferLink(dm, "https://pranajiva.in/o/GLOW10")).toBe("Here is your guide: https://x.test/guide\nShop the winter offer: https://pranajiva.in/o/GLOW10\nEnjoy!")
    expect(withOfferLink(dm, null)).toBe("Here is your guide: https://x.test/guide\nEnjoy!")
    expect(withOfferLink("{offer}", null)).toBe("")
    expect(withOfferLink("No offer here", null)).toBe("No offer here")
  })

  it("finds offer wording that sits outside the {offer} line (English, Hinglish, Hindi)", () => {
    const ok = "Namaste! Here is your guide: {link}\n15% off your first order with code GLOW10: {offer}\nEnjoy!"
    expect(offerWordingOutsideLink([ok])).toBeNull()
    expect(offerWordingOutsideLink(["Thanks for asking!", "Get 15% off today\n{offer}"])).toBe("Get 15% off today")
    expect(offerWordingOutsideLink(["Use code GLOW10 at checkout\n{offer}"])).toBe("Use code GLOW10 at checkout")
    expect(offerWordingOutsideLink(["FREE refill with every jar!\n{offer}"])).toBe("FREE refill with every jar!")
    expect(offerWordingOutsideLink(["Flat ₹100 off\n{offer}"])).toBe("Flat ₹100 off")
    expect(offerWordingOutsideLink(["Buy 2 get 1\n{offer}"])).toBe("Buy 2 get 1")
    expect(offerWordingOutsideLink(["Naye saal ka offer!\n{offer}"])).toBe("Naye saal ka offer!")
    expect(offerWordingOutsideLink(["नए साल पर 250 ग्राम रिफिल फ़्री\n{offer}"])).toBe("नए साल पर 250 ग्राम रिफिल फ़्री")
    expect(offerWordingOutsideLink(["यह ऑफर 1 जनवरी तक है\n{offer}"])).toBe("यह ऑफर 1 जनवरी तक है")
    // Ordinary wording is not mistaken for a promise.
    expect(offerWordingOutsideLink(["Feel free to ask anything.\nUbtan works best on damp skin.\n{offer}"])).toBeNull()
  })

  it("an offer that stops takes all of its wording with it", () => {
    const dm = "Namaste!\nNaye saal ka offer: free 250 g refill\nClaim it: {offer}\nOur guide: https://x.test/guide"
    expect(withOfferLink(dm, null)).toBe("Namaste!\nOur guide: https://x.test/guide")
    expect(withOfferLink(dm, "https://pranajiva.in/offers/x")).toContain("free 250 g refill")
  })

  it("generated codes avoid look-alike characters and keep the prefix", () => {
    for (let i = 0; i < 200; i++) {
      const k = generateCode("pj-", 10)
      expect(k).toMatch(/^PJ[A-Z0-9]{8}$/)
      expect(k.slice(2)).not.toMatch(/[01OIL]/)
    }
  })
})

describe("Google Merchant Center promotions", () => {
  const base: MerchantCampaign = {
    id: "c1", ref: "winter-oil", version: 2, name: "Winter oil", title: "10% off Tila Oil", terms: "One per order.",
    access: "automatic", requireSignIn: false, prepaidOnly: false,
    startsAt: new Date("2026-12-20T00:00:00Z"), endsAt: new Date("2027-01-20T00:00:00Z"), publishedAt: new Date("2026-12-19T00:00:00Z"),
  }
  const f = (over: Partial<MerchantFacts> = {}): MerchantFacts => ({
    skusFor: () => ["PJ-OIL-100", "PJ-OIL-200"],
    variant: (id) => (id === "v_gift" ? { sku: "PJ-SAMPLE", title: "Ubtan Sample", pricePaise: 9900 } : undefined),
    codes: [],
    deliveryAlwaysFree: true,
    ...over,
  })

  it("a simple percent-off on products is listed with the products' SKUs", () => {
    const { promotion, problems } = describeForGoogle(base, tenOff, f())
    expect(problems).toEqual([])
    expect(promotion).toEqual(
      expect.objectContaining({
        promotionId: "pj_winter-oil_v2", productApplicability: "SPECIFIC_PRODUCTS", offerType: "NO_CODE", percentOff: 10,
        itemIds: ["PJ-OIL-100", "PJ-OIL-200"], longTitle: "10% off Tila Oil", finePrint: "One per order.",
      })
    )
  })

  it("a spend threshold with money off is an all-products promotion with a minimum", () => {
    const { promotion } = describeForGoogle(base, {
      conditions: [{ type: "cart_value", minPaise: 99900 }],
      reward: { type: "money_off", kind: "fixed", amountPaise: 10000, scope: "cart", per: "order", maxPerOrder: null, capPaise: null },
    }, f())
    expect(promotion).toEqual(expect.objectContaining({ productApplicability: "ALL_PRODUCTS", minimumPurchaseAmount: "999.00 INR", moneyOffAmount: "100.00 INR" }))
  })

  it("a free gift names the item and its shop value", () => {
    const { promotion } = describeForGoogle(base, {
      conditions: [{ type: "product_in_cart", productHandles: ["oil"], minQty: 1 }],
      reward: { type: "free_items", items: [{ variantId: "v_gift", qty: 1 }], choice: "all", per: "order", maxPerOrder: 1 },
    }, f())
    expect(promotion).toEqual(expect.objectContaining({ freeGiftItemId: "PJ-SAMPLE", freeGiftDescription: "Free Ubtan Sample", freeGiftValue: "99.00 INR" }))
  })

  it("a code offer is listed only with exactly one public, unlimited code", () => {
    const code = { ...base, access: "code" as const }
    expect(describeForGoogle(code, tenOff, f()).problems.join(" ")).toMatch(/exactly one public/)
    expect(describeForGoogle(code, tenOff, f({ codes: [{ code: "ONE1", kind: "single_use", maxUses: 1, customerId: null, endsAt: null }] })).promotion).toBeNull()
    const ok = describeForGoogle(code, tenOff, f({ codes: [{ code: "GLOW10", kind: "public", maxUses: null, customerId: null, endsAt: null }] }))
    expect(ok.promotion).toEqual(expect.objectContaining({ offerType: "GENERIC_CODE", genericRedemptionCode: "GLOW10" }))
  })

  it("anything Google cannot express accurately stays off the feed, with the reason", () => {
    const why = (c: Partial<MerchantCampaign>, rules: OfferRules = tenOff, facts: Partial<MerchantFacts> = {}) =>
      describeForGoogle({ ...base, ...c }, rules, f(facts)).problems.join(" ")
    expect(why({}, { ...tenOff, audience: [{ type: "first_order" }] })).toMatch(/every shopper/)
    expect(why({ requireSignIn: true })).toMatch(/signing in/)
    expect(why({ prepaidOnly: true })).toMatch(/pays/)
    expect(why({ endsAt: null })).toMatch(/end date/)
    expect(why({ endsAt: new Date("2027-08-01T00:00:00Z") })).toMatch(/183 days/)
    expect(why({ title: "x".repeat(61) })).toMatch(/60/)
    expect(why({}, { conditions: [{ type: "cart_value", minPaise: 1 }], reward: { type: "free_delivery" } })).toMatch(/already free/)
    expect(why({}, { ...tenOff, reward: { ...(tenOff.reward as any), capPaise: 5000 } })).toMatch(/capped/)
    expect(why({}, { ...tenOff, reward: { ...(tenOff.reward as any), percentBps: 1250 } })).toMatch(/whole percentages/)
    expect(why({}, { conditions: [{ type: "product_in_cart", productHandles: ["oil"], minQty: 2 }], reward: { type: "set_price", pricePaise: 70000, maxPerOrder: null } })).toMatch(/set price/)
    expect(why({}, tenOff, { skusFor: () => [] })).toMatch(/SKU/)
  })
})
