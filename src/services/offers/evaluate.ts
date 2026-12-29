import type {
  Audience,
  BundleCondition,
  Condition,
  FreeItemsReward,
  Matching,
  MoneyOffReward,
  ProductGroup,
  OfferRules,
  SetPriceReward,
  TieredReward,
} from "./catalogue"

/**
 * The offers engine: one pure function that every surface asks — the cart, order placement, the OPS
 * cart simulator and the storefront offer messages. It reads nothing and writes nothing; callers load
 * the live campaigns and the cart, and decide what to do with the answer.
 *
 * ── Stock never enters here (owner decision, 24 Dec 2026) ───────────────────────────────────────
 * A gift is never withheld because it has not been made yet. Only the campaign's own rules and
 * limits decide; a shortage becomes production demand in OPS.
 *
 * ── Order of operations ────────────────────────────────────────────────────────────────────────
 * Goods subtotal from frozen line prices → offers in order, each judged on the goods value left after
 * the item discounts of offers applied before it (never on its own reward, never counting gifts) →
 * delivery (an offer may waive it) → wallet credit (on goods after discounts) → payable.
 *
 * ── Money (Phase 2, owner decisions 28 Dec 2026) ───────────────────────────────────────────────
 * Integer paise throughout. A percentage is rounded down to the paisa unless the campaign says to
 * round to a whole rupee. Every discount is split across the lines it came from by the largest-
 * remainder method, so the line discounts always add up exactly to the order discount, and no line
 * ever goes below zero. At least ₹1 of goods is always left to pay.
 *
 * ── Which offers apply ─────────────────────────────────────────────────────────────────────────
 * Priority first (lower number first). Among offers of the same priority, the one worth more to the
 * customer on this cart goes first, then the reference. The first eligible offer always applies; a
 * later one applies only if it and everything already applied are combinable. So by default there is
 * one money-off per order, and offers combine only when each one is set to combine.
 */

export interface CampaignForEval {
  id: string
  ref: string
  name: string
  title: string
  description: string
  terms: string
  status: "draft" | "live" | "paused" | "ended"
  startsAt: Date | null
  endsAt: Date | null
  priority: number
  combinable: boolean
  requireSignIn: boolean
  prepaidOnly: boolean
  totalLimit: number | null
  perCustomerLimit: number | null
  giftAllocation: number | null
  /** Most money this campaign may take off across all orders; null = no budget. */
  discountBudgetPaise?: number | null
  /**
   * Phase 3. "automatic" (absent = automatic): applies to every cart that meets the rules, as every
   * Phase 1 and 2 offer does. "code": applies only to a cart holding a valid code for it, typed in
   * the bag or arriving through a shared /o/CODE link (a link is a code in a URL).
   */
  access?: "automatic" | "code"
  versionId: string
  version: number
  rules: OfferRules
}

export interface CartLineFacts {
  lineId: string
  variantId: string
  productId: string | null
  productHandle: string | null
  pillarIds: string[]
  subgroupIds: string[]
  qty: number
  unitPricePaise: number
}

export interface GiftInfo {
  variantId: string
  title: string
  productHandle: string | null
  thumbnail: string | null
  listUnitPaise: number
}

export interface Usage {
  /** Active redemptions (confirmed, or held and not expired). */
  redemptions: number
  giftUnits: number
  /** Money taken off by active redemptions. */
  discountPaise?: number
  /** This customer's (by customer id or phone) active redemptions; null when unknown. */
  mine: number | null
}

export interface EvalContext {
  now: Date
  signedIn: boolean
  /** Known only at placement. */
  paymentMethod: "cod" | "razorpay" | null
  usage: Map<string, Usage>
  choices: Map<string, string>
  gifts: Map<string, GiftInfo>
  /** The delivery charge before offers. 0 while delivery is free. */
  deliveryPaise?: number
  /** Phase 3: valid codes the cart holds, by campaign. Absent = none. */
  codes?: Map<string, { codeId: string; code: string; channel?: string | null }>
  /** Phase 3: the signed-in customer's PranaJiva history, for audience rules. Null for a guest. */
  customer?: CustomerFacts | null
}

/** One genuine PranaJiva order, as the audience rules see it. */
export interface FactOrder {
  placedAt: Date
  payablePaise: number
  items: { variantId: string; productHandle: string | null; pillarIds: string[]; subgroupIds: string[] }[]
}

/** Read-only facts about the signed-in customer (store.ts loads them; nothing here reads the DB). */
export interface CustomerFacts {
  /** Genuine orders (paid, not cancelled, not a test), oldest first, by this customer or this mobile. */
  orders: FactOrder[]
  /** Orders placed and still waiting for payment (not cancelled, not a test). */
  pendingOrders: number
  /** Joined through someone's referral. */
  referred: boolean
  /** People this customer referred who have placed a genuine PranaJiva order. */
  paidFriends: number
  /** When each of their free samples was delivered. */
  samplesDelivered: Date[]
}

export interface GiftLine {
  campaignId: string
  variantId: string
  qty: number
  title: string
  productHandle: string | null
  thumbnail: string | null
  listUnitPaise: number
}

export interface LineDiscount {
  lineId: string
  discountPaise: number
}

export interface AppliedOffer {
  campaignId: string
  ref: string
  title: string
  terms: string
  endsAt: string | null
  versionId: string
  version: number
  rewardType: OfferRules["reward"]["type"]
  applications: number
  gifts: GiftLine[]
  giftListPaise: number
  discountPaise: number
  /** How this offer's discount is split across the cart lines; adds up to discountPaise. */
  lineDiscounts: LineDiscount[]
  deliveryWaivedPaise: number
  /** Tiered offers: the tiers given (0-based). */
  tiers?: number[]
  /** Phase 3: the code that unlocked this offer, when it needed one. */
  codeId?: string
  code?: string
  /** The channel the code's link was opened from (instagram, whatsapp, …), when known. */
  channel?: string | null
}

export interface GiftChoice {
  campaignId: string
  title: string
  chosen: string
  options: GiftInfo[]
}

export interface NearOffer {
  campaignId: string
  ref: string
  title: string
  message: string
  gapPaise: number | null
  needQty: number | null
}

export interface SkippedOffer {
  campaignId: string
  title: string
  reason: string
}

export interface Evaluation {
  applied: AppliedOffer[]
  gifts: GiftLine[]
  choices: GiftChoice[]
  near: NearOffer[]
  skipped: SkippedOffer[]
  discountPaise: number
  /** Every offer's line discounts added together, one entry per discounted line. */
  lineDiscounts: LineDiscount[]
  deliveryWaivedPaise: number
  /** What the customer was shown. Placement compares it, so a change is told before payment. */
  signature: string
  /** Phase 3: each code the cart holds and what happened to it, in plain words. */
  codes?: CodeState[]
}

export interface CodeState {
  code: string
  /** The offer the code belongs to, so the bag shows its reason once (on the code, not again below). */
  campaignId: string
  title: string | null
  /** applied = it is giving its offer; waiting = it will once the cart or sign-in allows; inactive = it cannot be used. */
  status: "applied" | "waiting" | "inactive"
  message: string
}

export type DisplayStatus = "draft" | "scheduled" | "live" | "paused" | "expired" | "exhausted" | "ended"

/**
 * Draft, Live, Paused and Ended are stored. Scheduled, Expired and Exhausted are worked out here on
 * every read, so no timer job is needed and nothing can drift.
 */
export function displayStatus(
  c: Pick<CampaignForEval, "status" | "startsAt" | "endsAt" | "totalLimit" | "giftAllocation"> & { discountBudgetPaise?: number | null },
  now: Date,
  usage?: Pick<Usage, "redemptions" | "giftUnits" | "discountPaise">
): DisplayStatus {
  if (c.status !== "live") return c.status
  if (c.startsAt && now < c.startsAt) return "scheduled"
  if (c.endsAt && now >= c.endsAt) return "expired"
  if (usage) {
    if (c.totalLimit !== null && usage.redemptions >= c.totalLimit) return "exhausted"
    if (c.giftAllocation !== null && usage.giftUnits >= c.giftAllocation) return "exhausted"
    if (c.discountBudgetPaise != null && (usage.discountPaise ?? 0) >= c.discountBudgetPaise) return "exhausted"
  }
  return "live"
}

function inGroup(g: ProductGroup, l: CartLineFacts): boolean {
  if (g.variantIds?.includes(l.variantId)) return true
  if (l.productHandle && g.productHandles?.includes(l.productHandle)) return true
  if (g.pillarIds?.length && l.pillarIds.some((p) => g.pillarIds!.includes(p))) return true
  if (g.subgroupIds?.length && l.subgroupIds.some((s) => g.subgroupIds!.includes(s))) return true
  return false
}

const rupees = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`

/**
 * Splits `total` across `weights` in proportion, in whole paise, by the largest-remainder method.
 * The parts add up to exactly `total` (which must not exceed the sum of weights), none exceeds its
 * weight, and ties go to the earlier entry, so the split is always the same for the same input.
 */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0)
  if (total <= 0 || sum <= 0) return weights.map(() => 0)
  const t = Math.min(total, sum)
  const parts = weights.map((w) => Math.floor((t * w) / sum))
  let left = t - parts.reduce((s, p) => s + p, 0)
  const order = weights
    .map((w, i) => ({ i, r: (t * w) % sum }))
    .filter((x) => weights[x.i] > parts[x.i])
    .sort((a, b) => b.r - a.r || a.i - b.i)
  for (const x of order) {
    if (left <= 0) break
    parts[x.i] += 1
    left -= 1
  }
  return parts
}

// ── Units: a line of qty n is n units; its remaining value is shared out in whole paise ──────────

interface Unit {
  line: number
  k: number
  value: number
}

const unitKey = (u: Unit) => `${u.line}:${u.k}`

function unitsOf(idxs: number[], lines: CartLineFacts[], rem: number[]): Unit[] {
  const out: Unit[] = []
  for (const i of idxs) {
    const q = lines[i].qty
    const base = Math.floor(rem[i] / q)
    const extra = rem[i] - base * q
    for (let k = 0; k < q; k++) out.push({ line: i, k, value: base + (k < extra ? 1 : 0) })
  }
  return out
}

function byMatching(units: Unit[], matching: Matching, lines: CartLineFacts[]): Unit[] {
  return units
    .slice()
    .sort(
      (a, b) =>
        (matching === "lower_priced_first" ? a.value - b.value : b.value - a.value) ||
        lines[a.line].lineId.localeCompare(lines[b.line].lineId) ||
        a.k - b.k
    )
}

function idxsIn(g: ProductGroup, lines: CartLineFacts[]): number[] {
  return lines.map((l, i) => (inGroup(g, l) ? i : -1)).filter((i) => i >= 0)
}

/**
 * Fills bundle sets one at a time. In each set the slot with the fewest spare units is filled first,
 * each slot takes units in the campaign's matching order, and no unit is used twice — in one set or
 * across sets. Stops at the first set that cannot be completed.
 */
function formBundles(
  cond: BundleCondition,
  lines: CartLineFacts[],
  rem: number[],
  matching: Matching
): { sets: Unit[][]; short: { slot: number; missing: number } | null; anyMatch: boolean } {
  const all = unitsOf(
    lines.map((_, i) => i).filter((i) => cond.slots.some((s) => inGroup(s, lines[i]))),
    lines,
    rem
  )
  const used = new Set<string>()
  const sets: Unit[][] = []
  let short: { slot: number; missing: number } | null = null
  while (true) {
    const avail = cond.slots.map((s) =>
      byMatching(all.filter((u) => !used.has(unitKey(u)) && inGroup(s, lines[u.line])), matching, lines)
    )
    const slotOrder = cond.slots
      .map((s, i) => ({ i, slack: avail[i].length - s.qty }))
      .sort((a, b) => a.slack - b.slack || a.i - b.i)
      .map((x) => x.i)
    const taken = new Set<string>()
    const picked: Unit[] = []
    let failed: { slot: number; missing: number } | null = null
    for (const si of slotOrder) {
      const need = cond.slots[si].qty
      const got = avail[si].filter((u) => !taken.has(unitKey(u))).slice(0, need)
      if (got.length < need) {
        failed = { slot: si, missing: need - got.length }
        break
      }
      got.forEach((u) => taken.add(unitKey(u)))
      picked.push(...got)
    }
    if (failed) {
      if (!sets.length) short = failed
      break
    }
    picked.forEach((u) => used.add(unitKey(u)))
    sets.push(picked)
  }
  return { sets, short, anyMatch: all.length > 0 }
}

// ── Judging the conditions ──────────────────────────────────────────────────────────────────────

interface Judged {
  ok: boolean
  /** Complete sets from "Buys a product" / "Buys a bundle"; Infinity when there is none. */
  sets: number
  /** Units that met a product or bundle condition; null when there is none. */
  qualifying: Unit[] | null
  /** Bundle sets, when the condition is a bundle. */
  bundleSets: Unit[][] | null
  near: NearOffer | null
}

function judge(c: CampaignForEval, lines: CartLineFacts[], rem: number[]): Judged {
  const goods = rem.reduce((s, v) => s + v, 0)
  const matching = c.rules.matching ?? "higher_priced_first"
  let sets = Infinity
  let ok = true
  let near: NearOffer | null = null
  let qualifying: Unit[] | null = null
  let bundleSets: Unit[][] | null = null
  const base = { campaignId: c.id, ref: c.ref, title: c.title || c.name }

  for (const cond of c.rules.conditions as Condition[]) {
    if (cond.type === "product_in_cart") {
      const idxs = idxsIn(cond, lines)
      const units = idxs.reduce((n, i) => n + lines[i].qty, 0)
      const s = Math.floor(units / cond.minQty)
      if (s < 1) {
        ok = false
        if (units > 0) near = { ...base, message: `Add ${cond.minQty - units} more to get this offer.`, gapPaise: null, needQty: cond.minQty - units }
      }
      sets = Math.min(sets, s)
      qualifying = unitsOf(idxs, lines, rem)
    } else if (cond.type === "cart_value") {
      if (goods < cond.minPaise) {
        ok = false
        const gap = cond.minPaise - goods
        if (goods > 0) near = { ...base, message: `Add ${rupees(gap)} more to get this offer.`, gapPaise: gap, needQty: null }
      }
    } else if (cond.type === "bundle") {
      const r = formBundles(cond, lines, rem, matching)
      if (!r.sets.length) {
        ok = false
        if (r.anyMatch && r.short) {
          const slot = cond.slots[r.short.slot]
          const what = slot.label ? `${r.short.missing > 1 ? `${r.short.missing} × ` : ""}${slot.label}` : `${r.short.missing} more`
          near = { ...base, message: `Add ${what} to complete this offer.`, gapPaise: null, needQty: r.short.missing }
        }
      }
      sets = Math.min(sets, r.sets.length)
      bundleSets = r.sets
      qualifying = r.sets.flat()
    }
  }
  return { ok: ok && sets >= 1, sets, qualifying, bundleSets, near: ok ? null : near }
}

// ── Rewards ─────────────────────────────────────────────────────────────────────────────────────

interface Outcome {
  applications: number
  gifts: GiftLine[]
  choice: GiftChoice | null
  /** Discount per line index. */
  lineDisc: number[]
  deliveryWaived: number
  tiers?: number[]
  /** Set when the offer cannot be given; the reason is shown. */
  ranOut?: boolean
}

const cap = (n: number | null | undefined) => (n === null || n === undefined ? Infinity : n)

function giftsOf(
  c: CampaignForEval,
  w: FreeItemsReward,
  applications: number,
  ctx: EvalContext,
  giftUnitsLeft: number
): { gifts: GiftLine[]; choice: GiftChoice | null; applications: number } | null {
  const title = c.title || c.name
  const options = w.items.map((i) => ctx.gifts.get(i.variantId)).filter((g): g is GiftInfo => Boolean(g))
  if (!options.length) return null
  let items = w.items.filter((i) => ctx.gifts.has(i.variantId))
  let choice: GiftChoice | null = null
  if (w.choice === "one") {
    const pick = ctx.choices.get(c.id)
    const chosen = items.find((i) => i.variantId === pick) ?? items[0]
    items = [chosen]
    choice = { campaignId: c.id, title, chosen: chosen.variantId, options }
  }
  // The campaign's gift allocation is a limit, never stock: fewer applications if it is nearly used.
  const perApplication = items.reduce((n, i) => n + i.qty, 0)
  const n = Math.min(applications, Math.floor(giftUnitsLeft / Math.max(1, perApplication)))
  const gifts = items.map((i) => {
    const g = ctx.gifts.get(i.variantId)!
    return { campaignId: c.id, variantId: i.variantId, qty: i.qty * n, title: g.title, productHandle: g.productHandle, thumbnail: g.thumbnail, listUnitPaise: g.listUnitPaise }
  })
  return { gifts, choice, applications: n }
}

/** Money off, split across the lines it applies to. Mutates nothing; returns the per-line discount. */
function moneyOff(w: MoneyOffReward, j: Judged, lines: CartLineFacts[], rem: number[]): number[] {
  const pool = rem.map(() => 0)
  if (w.scope === "cart" || !j.qualifying) rem.forEach((v, i) => (pool[i] = v))
  else for (const u of j.qualifying) pool[u.line] += u.value
  const base = pool.reduce((s, v) => s + v, 0)
  if (base <= 0) return pool.map(() => 0)

  let amount: number
  if (w.kind === "percent") {
    const exact = base * (w.percentBps ?? 0) // in paise × 10000
    if (w.rounding === "rupee_down") amount = Math.floor(exact / 1_000_000) * 100
    else if (w.rounding === "rupee_up") amount = Math.ceil(exact / 1_000_000) * 100
    else amount = Math.floor(exact / 10_000)
  } else {
    const times = w.per === "qualifying_unit" ? Math.min(Number.isFinite(j.sets) ? j.sets : 1, cap(w.maxPerOrder)) : 1
    amount = (w.amountPaise ?? 0) * times
  }
  amount = Math.min(amount, cap(w.capPaise), base)
  return allocate(amount, pool)
}

/** A fixed price per complete set; a set that would not be cheaper is left alone. */
function setPrice(
  w: SetPriceReward,
  c: CampaignForEval,
  j: Judged,
  lines: CartLineFacts[],
  rem: number[]
): { lineDisc: number[]; sets: number } {
  const matching = c.rules.matching ?? "higher_priced_first"
  let sets: Unit[][]
  if (j.bundleSets) sets = j.bundleSets
  else {
    const cond = c.rules.conditions.find((x) => x.type === "product_in_cart")
    if (!cond || cond.type !== "product_in_cart") return { lineDisc: rem.map(() => 0), sets: 0 }
    const ordered = byMatching(j.qualifying ?? [], matching, lines)
    sets = []
    for (let s = 0; s + cond.minQty <= ordered.length; s += cond.minQty) sets.push(ordered.slice(s, s + cond.minQty))
  }
  sets = sets.slice(0, Math.min(sets.length, cap(w.maxPerOrder)))
  const lineDisc = rem.map(() => 0)
  let given = 0
  for (const set of sets) {
    const value = set.reduce((s, u) => s + u.value, 0)
    const saving = value - w.pricePaise
    if (saving <= 0) continue
    const parts = allocate(saving, set.map((u) => u.value))
    set.forEach((u, i) => (lineDisc[u.line] += parts[i]))
    given++
  }
  return { lineDisc, sets: given }
}

const sub = (rem: number[], d: number[]) => rem.map((v, i) => v - d[i])
const add = (a: number[], b: number[]) => a.map((v, i) => v + b[i])
const total = (d: number[]) => d.reduce((s, v) => s + v, 0)

function tiered(
  w: TieredReward,
  c: CampaignForEval,
  j: Judged,
  lines: CartLineFacts[],
  rem: number[],
  ctx: EvalContext,
  deliveryLeft: number,
  giftUnitsLeft: number
): { outcome: Outcome | null; near: NearOffer | null } {
  const title = c.title || c.name
  let measure: number
  if (w.measure === "cart_value") measure = rem.reduce((s, v) => s + v, 0)
  else measure = (j.qualifying ?? []).length
  const reached = w.tiers.map((t, i) => ({ t, i })).filter((x) => x.t.min <= measure)
  const next = w.tiers.find((t) => t.min > measure)
  let near: NearOffer | null = null
  if (next && measure > 0) {
    const gap = next.min - measure
    near =
      w.measure === "cart_value"
        ? { campaignId: c.id, ref: c.ref, title, message: `Add ${rupees(gap)} more for the next reward.`, gapPaise: gap, needQty: null }
        : { campaignId: c.id, ref: c.ref, title, message: `Add ${gap} more for the next reward.`, gapPaise: null, needQty: gap }
  }
  if (!reached.length) return { outcome: null, near }
  const chosen = w.mode === "highest" ? [reached[reached.length - 1]] : reached

  let local = rem.slice()
  let lineDisc = rem.map(() => 0)
  let deliveryWaived = 0
  let giftsLeft = giftUnitsLeft
  const gifts: GiftLine[] = []
  const given: number[] = []
  for (const { t, i } of chosen) {
    const r = t.reward
    if (r.type === "free_items") {
      const g = giftsOf(c, r, 1, ctx, giftsLeft)
      if (!g || g.applications < 1) continue
      gifts.push(...g.gifts)
      giftsLeft -= g.gifts.reduce((n, x) => n + x.qty, 0)
      given.push(i)
    } else if (r.type === "money_off") {
      const d = moneyOff(r, { ...j, qualifying: j.qualifying ? unitsOf([...new Set(j.qualifying.map((u) => u.line))], lines, local).filter((u) => j.qualifying!.some((q) => unitKey(q) === unitKey(u))) : null }, lines, local)
      if (total(d) <= 0) continue
      lineDisc = add(lineDisc, d)
      local = sub(local, d)
      given.push(i)
    } else if (r.type === "free_delivery") {
      if (deliveryLeft - deliveryWaived <= 0) continue
      deliveryWaived = deliveryLeft
      given.push(i)
    }
  }
  if (!given.length) return { outcome: null, near }
  return { outcome: { applications: 1, gifts, choice: null, lineDisc, deliveryWaived, tiers: given }, near }
}

const DAY_MS = 86_400_000

/**
 * Why this customer is not in the offer's audience, or null when they are. Pure: the facts were
 * loaded by the caller. A guest has no facts and is handled before this is called.
 */
export function audienceRefusal(list: Audience[] | undefined, f: CustomerFacts, now: Date): string | null {
  if (!list?.length) return null
  const daysAgo = (d: Date) => (now.getTime() - d.getTime()) / DAY_MS
  for (const a of list) {
    if (a.type === "first_order") {
      if (f.orders.length || f.pendingOrders) return "This offer is for first orders only."
    } else if (a.type === "returning") {
      const spent = f.orders.reduce((n, o) => n + o.payablePaise, 0)
      const last = f.orders.at(-1)
      if (f.orders.length < a.minOrders) return "This offer is for returning customers."
      if (a.minSpendPaise && spent < a.minSpendPaise) return "This offer is for returning customers."
      if (a.minDaysSinceLast != null && (!last || daysAgo(last.placedAt) < a.minDaysSinceLast)) return "This offer is for customers we have not seen for a while."
      if (a.maxDaysSinceLast != null && (!last || daysAgo(last.placedAt) > a.maxDaysSinceLast)) return "This offer is for recent customers."
    } else if (a.type === "referred_friend") {
      if (!f.referred || f.orders.length || f.pendingOrders) return "This offer is for friends joining through a referral, on their first order."
    } else if (a.type === "referrer") {
      if (f.paidFriends < a.minFriends) return "This offer is a thank-you for referring friends who have bought."
    } else if (a.type === "sample_delivered") {
      const recent = f.samplesDelivered.filter((d) => daysAgo(d) >= 0 && daysAgo(d) <= a.withinDays)
      const latest = recent.length ? Math.max(...recent.map((d) => d.getTime())) : null
      if (latest === null) return "This offer is for customers who recently received a sample."
      if (f.orders.some((o) => o.placedAt.getTime() > latest)) return "This offer is for your first order after your sample."
    } else if (a.type === "bought_product") {
      const ok = f.orders.some((o) => {
        const d = daysAgo(o.placedAt)
        return d >= a.minDays && d <= a.maxDays && o.items.some((it) => inGroup(a, { lineId: "", variantId: it.variantId, productId: null, productHandle: it.productHandle, pillarIds: it.pillarIds, subgroupIds: it.subgroupIds, qty: 1, unitPricePaise: 0 }))
      })
      if (!ok) return "This offer is for customers due a refill of a product they bought."
    }
  }
  return null
}

type Run =
  | { kind: "applied"; outcome: Outcome; near: NearOffer | null }
  | { kind: "near"; near: NearOffer }
  | { kind: "skipped"; reason: string }
  | { kind: "none" }

/** One campaign against the cart as it stands (after earlier offers' discounts). Pure. */
function runCampaign(
  c: CampaignForEval,
  lines: CartLineFacts[],
  rem: number[],
  ctx: EvalContext,
  deliveryLeft: number
): Run {
  const title = c.title || c.name
  const usage = ctx.usage.get(c.id) ?? { redemptions: 0, giftUnits: 0, discountPaise: 0, mine: null }
  if (displayStatus(c, ctx.now, usage) !== "live") return { kind: "none" }
  if (!lines.length) return { kind: "none" }
  // Phase 3: a code-only offer is invisible to carts without its code.
  const held = c.access === "code" ? ctx.codes?.get(c.id) : undefined
  if (c.access === "code" && !held) return { kind: "none" }

  const j = judge(c, lines, rem)
  const w = c.rules.reward
  // Tiers are judged by their own thresholds; the campaign's conditions still have to be met first.
  if (!j.ok) return j.near ? { kind: "near", near: j.near } : { kind: "none" }
  const audience = c.rules.audience
  if ((c.requireSignIn || audience?.length) && !ctx.signedIn) {
    return { kind: "near", near: { campaignId: c.id, ref: c.ref, title, message: audience?.length ? "Sign in at checkout to check this offer." : "Sign in at checkout to get this offer.", gapPaise: null, needQty: null } }
  }
  if (audience?.length) {
    const refusal = ctx.customer ? audienceRefusal(audience, ctx.customer, ctx.now) : "We could not check this offer for your account."
    // An automatic offer for someone else stays out of sight; a code they hold says why it did not apply.
    if (refusal) return held ? { kind: "skipped", reason: refusal } : { kind: "none" }
  }
  if (c.prepaidOnly && ctx.paymentMethod === "cod") return { kind: "skipped", reason: "This offer is for prepaid orders only." }
  if (c.perCustomerLimit !== null && usage.mine !== null && usage.mine >= c.perCustomerLimit) {
    return { kind: "skipped", reason: "You have already used this offer." }
  }

  const giftUnitsLeft = c.giftAllocation !== null ? Math.max(0, c.giftAllocation - usage.giftUnits) : Infinity
  const none = rem.map(() => 0)

  if (w.type === "free_items") {
    let applications = w.per === "qualifying_unit" ? (Number.isFinite(j.sets) ? j.sets : 1) : 1
    if (w.maxPerOrder) applications = Math.min(applications, w.maxPerOrder)
    const g = giftsOf(c, w, applications, ctx, giftUnitsLeft)
    if (!g) return { kind: "none" }
    if (g.applications < 1) return { kind: "skipped", reason: "This offer has run out." }
    return { kind: "applied", outcome: { applications: g.applications, gifts: g.gifts, choice: g.choice, lineDisc: none, deliveryWaived: 0 }, near: null }
  }
  if (w.type === "money_off") {
    const d = moneyOff(w, j, lines, rem)
    if (total(d) <= 0) return { kind: "none" }
    const applications = w.kind === "fixed" && w.per === "qualifying_unit" ? Math.min(Number.isFinite(j.sets) ? j.sets : 1, cap(w.maxPerOrder)) : 1
    return { kind: "applied", outcome: { applications, gifts: [], choice: null, lineDisc: d, deliveryWaived: 0 }, near: null }
  }
  if (w.type === "set_price") {
    const r = setPrice(w, c, j, lines, rem)
    if (r.sets < 1) return { kind: "none" }
    return { kind: "applied", outcome: { applications: r.sets, gifts: [], choice: null, lineDisc: r.lineDisc, deliveryWaived: 0 }, near: null }
  }
  if (w.type === "free_delivery") {
    if (deliveryLeft <= 0) return { kind: "none" }
    return { kind: "applied", outcome: { applications: 1, gifts: [], choice: null, lineDisc: none, deliveryWaived: deliveryLeft }, near: null }
  }
  if (w.type === "tiered") {
    const t = tiered(w, c, j, lines, rem, ctx, deliveryLeft, giftUnitsLeft)
    if (!t.outcome) return t.near ? { kind: "near", near: t.near } : { kind: "none" }
    return { kind: "applied", outcome: t.outcome, near: t.near }
  }
  return { kind: "none" }
}

const benefitOf = (o: Outcome) => total(o.lineDisc) + o.gifts.reduce((s, g) => s + g.qty * g.listUnitPaise, 0) + o.deliveryWaived

/**
 * Evaluates the cart against the live campaigns.
 *
 * Priority decides order (lower number first); among equal priorities the offer worth more to the
 * customer on this cart goes first, then the reference. The first eligible campaign always applies. A
 * later one applies only if it and everything already applied are combinable; otherwise it is skipped
 * with the reason, so the cart can say why.
 */
export function evaluateOffers(lines: CartLineFacts[], campaigns: CampaignForEval[], ctx: EvalContext): Evaluation {
  const paidLines = lines.filter((l) => l.qty > 0)
  const goods = paidLines.reduce((s, l) => s + l.qty * l.unitPricePaise, 0)
  const delivery = Math.max(0, ctx.deliveryPaise ?? 0)
  const fresh = paidLines.map((l) => l.qty * l.unitPricePaise)

  // What each offer is worth on its own, for ordering offers of the same priority.
  const worth = new Map<string, number>()
  for (const c of campaigns) {
    const r = runCampaign(c, paidLines, fresh, ctx, delivery)
    worth.set(c.id, r.kind === "applied" ? benefitOf(r.outcome) : 0)
  }
  const ordered = campaigns
    .slice()
    .sort((a, b) => a.priority - b.priority || (worth.get(b.id) ?? 0) - (worth.get(a.id) ?? 0) || a.ref.localeCompare(b.ref))

  const applied: AppliedOffer[] = []
  const choices: GiftChoice[] = []
  const near: NearOffer[] = []
  const skipped: SkippedOffer[] = []
  let rem = fresh.slice()
  let discountSoFar = 0
  let deliveryWaived = 0

  for (const c of ordered) {
    const title = c.title || c.name
    const r = runCampaign(c, paidLines, rem, ctx, delivery - deliveryWaived)
    if (r.kind === "none") continue
    if (r.kind === "near") {
      near.push(r.near)
      continue
    }
    if (r.kind === "skipped") {
      skipped.push({ campaignId: c.id, title, reason: r.reason })
      continue
    }
    const o = r.outcome
    if (r.near) near.push(r.near)

    // At least ₹1 of goods is always left to pay.
    let lineDisc = o.lineDisc
    const room = Math.max(0, goods - 100 - discountSoFar)
    if (total(lineDisc) > room) lineDisc = allocate(room, lineDisc)
    const discount = total(lineDisc)
    if (discount <= 0 && !o.gifts.length && o.deliveryWaived <= 0) continue

    const usage = ctx.usage.get(c.id)
    if (c.discountBudgetPaise != null && discount > 0 && (usage?.discountPaise ?? 0) + discount > c.discountBudgetPaise) {
      skipped.push({ campaignId: c.id, title, reason: "This offer has run out." })
      continue
    }

    if (applied.length && !(c.combinable && applied.every((a) => ordered.find((x) => x.id === a.campaignId)?.combinable))) {
      skipped.push({ campaignId: c.id, title, reason: `Not combined with ${applied[0].title}.` })
      continue
    }

    if (o.choice) choices.push(o.choice)
    rem = sub(rem, lineDisc)
    discountSoFar += discount
    deliveryWaived += o.deliveryWaived
    applied.push({
      campaignId: c.id,
      ref: c.ref,
      title,
      terms: c.terms,
      endsAt: c.endsAt ? c.endsAt.toISOString() : null,
      versionId: c.versionId,
      version: c.version,
      rewardType: c.rules.reward.type,
      applications: o.applications,
      gifts: o.gifts,
      giftListPaise: o.gifts.reduce((s, g) => s + g.qty * g.listUnitPaise, 0),
      discountPaise: discount,
      lineDiscounts: lineDisc.map((d, i) => ({ lineId: paidLines[i].lineId, discountPaise: d })).filter((x) => x.discountPaise > 0),
      deliveryWaivedPaise: o.deliveryWaived,
      ...(o.tiers ? { tiers: o.tiers } : {}),
      ...(ctx.codes?.get(c.id) && c.access === "code"
        ? { codeId: ctx.codes.get(c.id)!.codeId, code: ctx.codes.get(c.id)!.code, channel: ctx.codes.get(c.id)!.channel ?? null }
        : {}),
    })
  }

  const totals = fresh.map((v, i) => v - rem[i])
  return {
    applied,
    gifts: applied.flatMap((a) => a.gifts),
    choices,
    near,
    skipped,
    discountPaise: discountSoFar,
    lineDiscounts: totals.map((d, i) => ({ lineId: paidLines[i].lineId, discountPaise: d })).filter((x) => x.discountPaise > 0),
    deliveryWaivedPaise: deliveryWaived,
    signature: signatureOf(applied),
  }
}

/** A stable description of what applies: campaign, version, gift quantities, discount and delivery. */
export function signatureOf(
  applied: (Pick<AppliedOffer, "campaignId" | "versionId" | "gifts" | "discountPaise"> & { deliveryWaivedPaise?: number; codeId?: string })[]
): string {
  return applied
    .map(
      (a) =>
        `${a.campaignId}@${a.versionId}:${a.gifts.map((g) => `${g.variantId}x${g.qty}`).sort().join(",")}:${a.discountPaise}` +
        (a.deliveryWaivedPaise ? `:d${a.deliveryWaivedPaise}` : "") +
        (a.codeId ? `:c${a.codeId}` : "")
    )
    .sort()
    .join("|")
}
