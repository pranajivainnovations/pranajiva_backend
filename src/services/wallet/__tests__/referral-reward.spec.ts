import { referralRewardPaise, validateParams } from "../reward-config"

/**
 * Refer & Earn: the reward arithmetic and the fixed-or-percentage rule. The database behaviour
 * (eligibility, holds, refunds, caps, concurrency) was rehearsed against a restored production copy;
 * this keeps the pure rules from drifting.
 */
const agreed = {
  reward_fixed_paise: 5000,
  min_order_paise: 49900,
  window_orders: 1,
  hold_days: 10,
  expiry_days: 90,
  monthly_cap_paise: 50000,
  annual_cap_paise: 600000,
}

describe("referral reward", () => {
  it("pays the fixed amount whatever the order value", () => {
    expect(referralRewardPaise(agreed, 49900)).toBe(5000)
    expect(referralRewardPaise(agreed, 300000)).toBe(5000)
  })

  it("pays a floored percentage up to the cap when no fixed amount is set", () => {
    const pct = { rate_bps: 1000, per_order_cap_paise: 7500 }
    expect(referralRewardPaise(pct, 49999)).toBe(4999)
    expect(referralRewardPaise(pct, 100000)).toBe(7500)
    expect(referralRewardPaise(pct, 0)).toBe(0)
  })

  it("accepts the agreed settings", () => {
    expect(validateParams("referral", agreed)).toEqual([])
  })

  it("refuses both a fixed amount and a rate, a rate without a cap, and neither when complete", () => {
    expect(validateParams("referral", { ...agreed, rate_bps: 1000, per_order_cap_paise: 5000 })).toContain(
      "Choose a fixed reward or a rate, not both."
    )
    const { reward_fixed_paise, ...noReward } = agreed
    expect(validateParams("referral", { ...noReward, rate_bps: 1000 })).toContain("A rate needs a cap per order.")
    expect(validateParams("referral", noReward)).toContain("Set a fixed reward or a rate.")
    /* A switched-off draft may be incomplete, like every mechanic. */
    expect(validateParams("referral", noReward, { requireAll: false })).toEqual([])
  })

  it("still refuses unknown keys and out-of-range values", () => {
    expect(validateParams("referral", { ...agreed, flat: 1 })).toContain('"flat" is not a referral setting.')
    expect(validateParams("referral", { ...agreed, expiry_days: 400 })).toContain("Credit expires in must be at most 365.")
  })
})
