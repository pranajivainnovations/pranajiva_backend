import type { Condition, OfferRules, ProductInCartCondition } from "./catalogue"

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
 * Merchandise subtotal from frozen line prices → (Phase 2: item and cart discounts) → gifts, judged
 * on the merchandise value after discounts and never counting towards any threshold themselves →
 * delivery → wallet credit → payable. Phase 1 has gifts only, so discountPaise is always 0.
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

export interface AppliedOffer {
  campaignId: string
  ref: string
  title: string
  terms: string
  endsAt: string | null
  versionId: string
  version: number
  applications: number
  gifts: GiftLine[]
  giftListPaise: number
  discountPaise: number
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
  /** What the customer was shown. Placement compares it, so a change is told before payment. */
  signature: string
}

export type DisplayStatus = "draft" | "scheduled" | "live" | "paused" | "expired" | "exhausted" | "ended"

/**
 * Draft, Live, Paused and Ended are stored. Scheduled, Expired and Exhausted are worked out here on
 * every read, so no timer job is needed and nothing can drift.
 */
export function displayStatus(
  c: Pick<CampaignForEval, "status" | "startsAt" | "endsAt" | "totalLimit" | "giftAllocation">,
  now: Date,
  usage?: Pick<Usage, "redemptions" | "giftUnits">
): DisplayStatus {
  if (c.status !== "live") return c.status
  if (c.startsAt && now < c.startsAt) return "scheduled"
  if (c.endsAt && now >= c.endsAt) return "expired"
  if (usage) {
    if (c.totalLimit !== null && usage.redemptions >= c.totalLimit) return "exhausted"
    if (c.giftAllocation !== null && usage.giftUnits >= c.giftAllocation) return "exhausted"
  }
  return "live"
}

function matches(cond: ProductInCartCondition, l: CartLineFacts): boolean {
  if (cond.variantIds?.includes(l.variantId)) return true
  if (l.productHandle && cond.productHandles?.includes(l.productHandle)) return true
  if (cond.pillarIds?.length && l.pillarIds.some((p) => cond.pillarIds!.includes(p))) return true
  if (cond.subgroupIds?.length && l.subgroupIds.some((s) => cond.subgroupIds!.includes(s))) return true
  return false
}

const rupees = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`

interface Judged {
  ok: boolean
  applications: number
  near: NearOffer | null
}

/** Whether the cart meets every condition, and how many times. */
function judge(c: CampaignForEval, lines: CartLineFacts[], merchPaise: number): Judged {
  let applications = Infinity
  let near: NearOffer | null = null
  let ok = true
  const base = { campaignId: c.id, ref: c.ref, title: c.title || c.name }

  for (const cond of c.rules.conditions as Condition[]) {
    if (cond.type === "product_in_cart") {
      const units = lines.filter((l) => matches(cond, l)).reduce((n, l) => n + l.qty, 0)
      const sets = Math.floor(units / cond.minQty)
      if (sets < 1) {
        ok = false
        if (units > 0) near = { ...base, message: `Add ${cond.minQty - units} more to get this offer.`, gapPaise: null, needQty: cond.minQty - units }
      }
      applications = Math.min(applications, c.rules.reward.per === "qualifying_unit" ? sets : 1)
    } else if (cond.type === "cart_value") {
      if (merchPaise < cond.minPaise) {
        ok = false
        const gap = cond.minPaise - merchPaise
        if (merchPaise > 0) near = { ...base, message: `Add ${rupees(gap)} more to get this offer.`, gapPaise: gap, needQty: null }
      }
      applications = Math.min(applications, 1)
    }
  }
  if (!Number.isFinite(applications)) applications = 1
  return { ok: ok && applications >= 1, applications: ok ? applications : 0, near: ok ? null : near }
}

/**
 * Evaluates the cart against the live campaigns.
 *
 * Priority decides order (lower number first, then reference). The first eligible campaign always
 * applies. A later one applies only if it and everything already applied are combinable; otherwise it
 * is skipped with the reason, so the cart can say why.
 */
export function evaluateOffers(lines: CartLineFacts[], campaigns: CampaignForEval[], ctx: EvalContext): Evaluation {
  const paidLines = lines.filter((l) => l.qty > 0)
  const merchPaise = paidLines.reduce((s, l) => s + l.qty * l.unitPricePaise, 0)
  const ordered = campaigns
    .slice()
    .sort((a, b) => a.priority - b.priority || a.ref.localeCompare(b.ref))

  const applied: AppliedOffer[] = []
  const choices: GiftChoice[] = []
  const near: NearOffer[] = []
  const skipped: SkippedOffer[] = []

  for (const c of ordered) {
    const title = c.title || c.name
    const usage = ctx.usage.get(c.id) ?? { redemptions: 0, giftUnits: 0, mine: null }
    const status = displayStatus(c, ctx.now, usage)
    if (status !== "live") continue
    if (!paidLines.length) continue

    const j = judge(c, paidLines, merchPaise)
    if (!j.ok) {
      if (j.near) near.push(j.near)
      continue
    }
    if (c.requireSignIn && !ctx.signedIn) {
      near.push({ campaignId: c.id, ref: c.ref, title, message: "Sign in at checkout to get this offer.", gapPaise: null, needQty: null })
      continue
    }
    if (c.prepaidOnly && ctx.paymentMethod === "cod") {
      skipped.push({ campaignId: c.id, title, reason: "This offer is for prepaid orders only." })
      continue
    }
    if (c.perCustomerLimit !== null && usage.mine !== null && usage.mine >= c.perCustomerLimit) {
      skipped.push({ campaignId: c.id, title, reason: "You have already used this offer." })
      continue
    }

    let applications = j.applications
    if (c.rules.reward.maxPerOrder) applications = Math.min(applications, c.rules.reward.maxPerOrder)

    const reward = c.rules.reward
    const options = reward.items.map((i) => ctx.gifts.get(i.variantId)).filter((g): g is GiftInfo => Boolean(g))
    if (!options.length) continue

    let chosenItems = reward.items.filter((i) => ctx.gifts.has(i.variantId))
    if (reward.choice === "one") {
      const pick = ctx.choices.get(c.id)
      const chosen = chosenItems.find((i) => i.variantId === pick) ?? chosenItems[0]
      chosenItems = [chosen]
      choices.push({ campaignId: c.id, title, chosen: chosen.variantId, options })
    }

    // The campaign's gift allocation is a limit, never stock: fewer applications if it is nearly used.
    const unitsPerApplication = chosenItems.reduce((n, i) => n + i.qty, 0)
    if (c.giftAllocation !== null) {
      const left = Math.max(0, c.giftAllocation - usage.giftUnits)
      applications = Math.min(applications, Math.floor(left / Math.max(1, unitsPerApplication)))
    }
    if (applications < 1) {
      skipped.push({ campaignId: c.id, title, reason: "This offer has run out." })
      if (reward.choice === "one") choices.pop()
      continue
    }

    if (applied.length && !(c.combinable && applied.every((a) => ordered.find((o) => o.id === a.campaignId)?.combinable))) {
      skipped.push({ campaignId: c.id, title, reason: `Not combined with ${applied[0].title}.` })
      if (reward.choice === "one") choices.pop()
      continue
    }

    const gifts: GiftLine[] = chosenItems.map((i) => {
      const g = ctx.gifts.get(i.variantId)!
      return { campaignId: c.id, variantId: i.variantId, qty: i.qty * applications, title: g.title, productHandle: g.productHandle, thumbnail: g.thumbnail, listUnitPaise: g.listUnitPaise }
    })
    applied.push({
      campaignId: c.id,
      ref: c.ref,
      title,
      terms: c.terms,
      endsAt: c.endsAt ? c.endsAt.toISOString() : null,
      versionId: c.versionId,
      version: c.version,
      applications,
      gifts,
      giftListPaise: gifts.reduce((s, g) => s + g.qty * g.listUnitPaise, 0),
      discountPaise: 0,
    })
  }

  const allGifts = applied.flatMap((a) => a.gifts)
  return {
    applied,
    gifts: allGifts,
    choices,
    near,
    skipped,
    discountPaise: 0,
    signature: signatureOf(applied),
  }
}

/** A stable description of what applies: campaign, version and gift quantities. */
export function signatureOf(applied: Pick<AppliedOffer, "campaignId" | "versionId" | "gifts" | "discountPaise">[]): string {
  return applied
    .map((a) => `${a.campaignId}@${a.versionId}:${a.gifts.map((g) => `${g.variantId}x${g.qty}`).sort().join(",")}:${a.discountPaise}`)
    .sort()
    .join("|")
}
