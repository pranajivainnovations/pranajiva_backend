import { addressFingerprint } from "./address"
import { getWalletDbPool } from "./db"
import { grantCredit, type Brand } from "./ledger"
import { evaluateMechanic } from "./limiters"
import { getEffectiveConfig, referralRewardPaise } from "./reward-config"

/**
 * Paying a referrer — GS-5.2.
 *
 * ── Why this is a sweep and not an event ───────────────────────────────────────────────────────
 * The reward is owed a week after delivery, and "a week after delivery" is not something that
 * happens; it is a date arriving. There is no event to subscribe to. So the shape of this mechanic is
 * a job that asks "what has come due" rather than a handler that reacts, and everything here is
 * written to be run repeatedly, out of order, and after a missed night, because a scheduled job is
 * the least trustworthy part of any system.
 *
 * ── Why the hold exists at all ─────────────────────────────────────────────────────────────────
 * Paying on delivery would mean paying on orders that are about to be returned, and credit that has
 * already been spent cannot be taken back without taking it from a customer who did nothing wrong.
 * Waiting out the return window costs the referrer a few days of patience and costs us nothing.
 *
 * ── What "order value" means here, and why it is not the whole total ───────────────────────────
 * Commission is paid on the cake, not on the courier. Delivery is close to a pass-through cost, so
 * five percent of it is five percent of money that was never ours — and it would mean a referrer
 * earns more from a distant delivery than a nearby one, which is not a behaviour worth paying for.
 * The value is supplied by the caller (see OrderValueResolver) because Medusa computes an order's
 * total from its line items rather than storing one, and only the application layer can ask it.
 *
 * ── What this does not do ──────────────────────────────────────────────────────────────────────
 * The per-address and per-customer earning caps are GS-5.3. This enforces the payout rules and the
 * OPS switch, budget and grant cap that every mechanic goes through; it does not yet bound what one
 * very energetic referrer can accumulate. The delivery address is stamped on every entry so that
 * when those caps arrive they have history to work from — a cap added later against data that was
 * never recorded would start from zero and forgive everything that came before it.
 */

/**
 * Refer & Earn (Dec 2026) — what changed and why, in one place.
 *
 *  - Only a paid order pays. Delivery and payment are separate since Sprint 8: a cash order can be
 *    delivered and never collected, and a refunded order stays "delivered". Both are refused here.
 *  - Only orders placed after the referral was recorded count, and the rank is taken over every order
 *    the friend placed with that brand (cancelled and failed-payment orders aside), in the order they
 *    were placed. So "first order" means first order: an existing customer who somehow holds a
 *    referral can never earn their referrer anything, and a small first order is not replaced by a
 *    later, bigger one.
 *  - The minimum is measured on the goods at shop price (before offer discounts, without delivery,
 *    free gifts being ₹0 lines), less anything refunded. The reward itself is fixed or a percentage.
 *  - Credit can expire, and a reward can be flagged for review without being refused.
 *  - One sweep at a time (a session advisory lock), so two runs cannot both pass a monthly cap.
 */
const MECHANIC = "referral" as const

/** The widest window any configuration can ask for, from the field catalogue's own maximum. */
const MAX_WINDOW_ORDERS = 10

/** How far back a run will look. Far past the longest hold (60 days) plus a broken-job allowance. */
const LOOKBACK_DAYS = 120

/** Any constant will do; every sweep must use the same one. */
const SWEEP_LOCK = 4919302

/**
 * What an order is worth for referral purposes, read fresh at the moment of paying.
 *
 * `qualifyingPaise` is what the minimum is measured against; `valuePaise` is what a percentage reward
 * is a percentage of; `paid` is whether the money is in (and not since refunded in full). Injected so
 * this engine stays testable without Medusa, which only the job can reach.
 */
export interface OrderValue {
  valuePaise: number
  qualifyingPaise: number
  paid: boolean
}

export type OrderValueResolver = (orderId: string) => Promise<OrderValue | null>

export interface DuePayout {
  /** Who gets paid. */
  referrerCustomerId: string
  /** Whose order earned it. */
  refereeCustomerId: string
  orderId: string
  /** Which of the friend's orders with this brand this is, by when it was placed — 1 for their first. */
  orderRank: number
  deliveredAt: Date
  pincode: string | null
  brand: Brand
  addressHash: string | null
}

export type PayoutOutcome =
  | { paid: true; entryId: string; amountPaise: number; valuePaise: number; warnings: string[] }
  | { paid: false; reason: PayoutRefusal; explanation: string }

export type PayoutRefusal =
  | "outside_window"
  | "still_on_hold"
  | "mechanic_unavailable"
  | "no_order_value"
  | "not_paid"
  | "below_minimum"
  | "rounds_to_nothing"
  | "already_paid"
  /* GS-5.3 — the three that bound one person rather than one offer. */
  | "address_cap_reached"
  | "monthly_cap_reached"
  | "annual_cap_reached"

export type PayoutDecision =
  | { owed: false; reason: PayoutRefusal; explanation: string }
  | {
      owed: true
      amountPaise: number
      valuePaise: number
      configVersion: number
      expiresAt: Date | null
      /** Paid, but worth a person's look. Written on the ledger entry as "Review: …". */
      warnings: string[]
    }

/** Narrowing guards: this project compiles without strictNullChecks, so `if (!d.owed)` does not narrow. */
export function isNotOwed(
  decision: PayoutDecision
): decision is Extract<PayoutDecision, { owed: false }> {
  return decision.owed === false
}

export function isUnpaid(
  outcome: PayoutOutcome
): outcome is Extract<PayoutOutcome, { paid: false }> {
  return outcome.paid === false
}

/**
 * Everything that might be owed, oldest delivery first.
 *
 * Legacy Medusa orders are still read: they are real deliveries that real referrers were promised
 * commission on. That pipeline is closed, so only its delivered orders are known; its brand comes from
 * the sales channel, falling back to the brand of the referral when the channel says neither.
 */
export async function findDuePayouts(params: {
  at?: Date
  limit?: number
}): Promise<DuePayout[]> {
  const at = params.at ?? new Date()
  const limit = params.limit ?? 500

  const { rows } = await getWalletDbPool().query(
    `WITH legacy_delivered AS (
       SELECT bo.order_id, MAX(bo.delivered_at) AS delivered_at
         FROM baker_network.baker_orders bo
        GROUP BY bo.order_id
       HAVING COUNT(*) FILTER (
                WHERE bo.status <> 'rejected' AND bo.delivered_at IS NULL
              ) = 0
          AND COUNT(*) FILTER (WHERE bo.delivered_at IS NOT NULL) > 0
     ),
     all_orders AS (
       SELECT o.id            AS order_id,
              o.customer_id   AS referee,
              d.delivered_at,
              o.created_at,
              a.address_1, a.address_2, a.city, a.postal_code,
              LOWER(sc.name)  AS channel,
              (o.payment_status::text = 'captured') AS paid,
              TRUE            AS delivered
         FROM legacy_delivered d
         JOIN public."order" o        ON o.id = d.order_id
         LEFT JOIN public.address a   ON a.id = o.shipping_address_id
         LEFT JOIN public.sales_channel sc ON sc.id = o.sales_channel_id
        WHERE o.canceled_at IS NULL
          AND o.customer_id IN (SELECT customer_id FROM wallet.referrals)
       UNION ALL
       SELECT oo.id::text     AS order_id,
              oo.customer_id  AS referee,
              CASE WHEN oo.status = 'delivered' THEN COALESCE((
                SELECT MAX(e.at) FROM orders.order_events e
                 WHERE e.order_id = oo.id AND e.status = 'delivered'
              ), oo.updated_at) END AS delivered_at,
              oo.created_at,
              oo.address->>'address_1' AS address_1,
              oo.address->>'address_2' AS address_2,
              oo.address->>'city'      AS city,
              oo.address->>'postal_code' AS postal_code,
              oo.brand        AS channel,
              (oo.payment_status = 'paid') AS paid,
              (oo.status = 'delivered')    AS delivered
         FROM orders.orders oo
        WHERE oo.status <> 'cancelled'
          AND oo.payment_status <> 'failed'
          AND oo.customer_id IN (SELECT customer_id FROM wallet.referrals)
     ),
     mine AS (
       SELECT k.*,
              r.referred_by_customer_id AS referrer,
              r.brand                   AS referral_brand,
              r.created_at              AS referred_at,
              CASE WHEN k.channel IN ('pranajiva', 'crossfriend') THEN k.channel ELSE r.brand END AS order_brand
         FROM all_orders k
         JOIN wallet.referrals r ON r.customer_id = k.referee
     ),
     ranked AS (
       SELECT m.*,
              ROW_NUMBER() OVER (PARTITION BY m.referee ORDER BY m.created_at, m.order_id) AS order_rank
         FROM mine m
        WHERE m.order_brand = m.referral_brand
     )
     SELECT k.*
       FROM ranked k
      WHERE k.order_rank <= $1
        AND k.delivered
        AND k.paid
        AND k.created_at >= k.referred_at
        AND k.delivered_at <= $2
        AND k.delivered_at >= $2::timestamptz - ($3 || ' days')::interval
        AND NOT EXISTS (
          SELECT 1 FROM wallet.entries e
           WHERE e.customer_id = k.referrer
             AND e.entry_type  = 'referral_earn'
             AND e.order_id    = k.order_id
        )
      ORDER BY k.delivered_at, k.order_id
      LIMIT $4`,
    [MAX_WINDOW_ORDERS, at, String(LOOKBACK_DAYS), limit]
  )

  return rows.map((r) => ({
    referrerCustomerId: r.referrer,
    refereeCustomerId: r.referee,
    orderId: r.order_id,
    orderRank: Number(r.order_rank),
    deliveredAt: r.delivered_at,
    pincode: r.postal_code ?? null,
    brand: r.order_brand as Brand,
    addressHash: addressFingerprint({
      line1: r.address_1,
      line2: r.address_2,
      city: r.city,
      postalCode: r.postal_code,
    }),
  }))
}

/**
 * What one referrer has already earned, and from how many addresses — GS-5.3.
 *
 * ── Why these are counted rather than stored on a column ───────────────────────────────────────
 * A running total is a number that can drift from the entries it claims to summarise, and the moment
 * it does, the cap is either refusing honest referrers or waving through the ring it exists to stop.
 * The ledger is the only record, so the caps are read from it — three indexed counts, on a path that
 * runs nightly rather than per request.
 *
 * ── Why reversals are excluded ─────────────────────────────────────────────────────────────────
 * A reward taken back because the order was refunded never happened, and counting it against a
 * customer's annual cap would punish them for somebody else's cancellation. The same NOT EXISTS the
 * rest of the ledger uses.
 */
async function earningsSoFar(params: {
  referrerCustomerId: string
  brand: Brand
  addressHash: string | null
  at: Date
}): Promise<{ monthPaise: number; yearPaise: number; addressRewards: number }> {
  const { rows } = await getWalletDbPool().query(
    `WITH live AS (
       SELECT e.amount_paise, e.created_at, e.address_hash
         FROM wallet.entries e
        WHERE e.customer_id = $1
          AND e.brand = $2
          AND e.entry_type = 'referral_earn'
          AND NOT EXISTS (
            SELECT 1 FROM wallet.entries r
             WHERE r.entry_type = 'reversal' AND r.source_entry_id = e.id
          )
     )
     SELECT
       COALESCE(SUM(amount_paise) FILTER (
         WHERE created_at >= $3::timestamptz - INTERVAL '30 days'), 0)::bigint AS month_paise,
       COALESCE(SUM(amount_paise) FILTER (
         WHERE created_at >= $3::timestamptz - INTERVAL '365 days'), 0)::bigint AS year_paise,
       COUNT(*) FILTER (
         WHERE $4::text IS NOT NULL AND address_hash = $4)::int AS address_rewards
       FROM live`,
    [params.referrerCustomerId, params.brand, params.at, params.addressHash]
  )

  return {
    monthPaise: Number(rows[0].month_paise),
    yearPaise: Number(rows[0].year_paise),
    addressRewards: rows[0].address_rewards as number,
  }
}


/**
 * Whether the friend's delivery address is one the referrer has had their own orders sent to.
 *
 * Not a refusal: a parent referring a grown child, or flatmates, are genuine. It is the cheapest
 * pattern of a self-referral, so it is always marked for a person to look at.
 */
async function sharesReferrerAddress(referrerCustomerId: string, addressHash: string | null): Promise<boolean> {
  if (!addressHash) return false
  const { rows } = await getWalletDbPool().query(
    `SELECT oo.address->>'address_1' AS address_1, oo.address->>'address_2' AS address_2,
            oo.address->>'city' AS city, oo.address->>'postal_code' AS postal_code
       FROM orders.orders oo
      WHERE oo.customer_id = $1
     UNION
     SELECT a.address_1, a.address_2, a.city, a.postal_code
       FROM public."order" o JOIN public.address a ON a.id = o.shipping_address_id
      WHERE o.customer_id = $1`,
    [referrerCustomerId]
  )
  return rows.some(
    (r) =>
      addressFingerprint({ line1: r.address_1, line2: r.address_2, city: r.city, postalCode: r.postal_code }) ===
      addressHash
  )
}

const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`

/**
 * What one candidate is worth, and whether it is owed yet. Writes nothing, so it can be shown in a
 * preview or a test without a row appearing anywhere.
 */
export async function evaluatePayout(
  due: DuePayout,
  value: OrderValue | null,
  at: Date = new Date()
): Promise<PayoutDecision> {
  const config = await getEffectiveConfig(due.brand, due.pincode, MECHANIC)
  const params = config?.params ?? {}
  const windowOrders = Number(params.window_orders ?? 0)
  const holdDays = Number(params.hold_days ?? 0)

  if (!windowOrders || due.orderRank > windowOrders) {
    return {
      owed: false,
      reason: "outside_window",
      explanation:
        `This was order ${due.orderRank} for the customer, and only the first ` +
        `${windowOrders || 0} earn the referrer anything.`,
    }
  }

  const dueAt = new Date(due.deliveredAt.getTime() + holdDays * 86_400_000)
  if (dueAt > at) {
    return {
      owed: false,
      reason: "still_on_hold",
      explanation:
        `Delivered ${due.deliveredAt.toISOString().slice(0, 10)}; the ${holdDays}-day return ` +
        `window closes ${dueAt.toISOString().slice(0, 10)}.`,
    }
  }

  /* The switch, the budget, the dates and the grant cap — the evaluator every mechanic goes through.
     The order was delivered, so the supply readiness question has been answered. */
  const verdict = await evaluateMechanic({
    brand: due.brand,
    pincode: due.pincode,
    mechanic: MECHANIC,
    at,
    supplyAlreadyProven: true,
  })
  if (!verdict.allowed || !verdict.config) {
    return {
      owed: false,
      reason: "mechanic_unavailable",
      explanation: verdict.explanation ?? "Referral is not running here.",
    }
  }

  if (!value || !Number.isFinite(value.valuePaise) || !Number.isFinite(value.qualifyingPaise)) {
    return {
      owed: false,
      reason: "no_order_value",
      explanation: "Could not read what this order was worth, so nothing is paid on it.",
    }
  }

  /* Re-read at the moment of paying: a refund can land between the candidate query and now. */
  if (!value.paid) {
    return {
      owed: false,
      reason: "not_paid",
      explanation: "The order has not been paid in full, or has been refunded.",
    }
  }

  const minPaise = Number(params.min_order_paise ?? 0)
  if (minPaise > 0 && value.qualifyingPaise < minPaise) {
    return {
      owed: false,
      reason: "below_minimum",
      explanation:
        `The friend's goods came to ${rupees(value.qualifyingPaise)} before discounts and after refunds; ` +
        `the minimum is ${rupees(minPaise)}.`,
    }
  }

  const amountPaise = referralRewardPaise(params, value.valuePaise)
  if (amountPaise <= 0) {
    return {
      owed: false,
      reason: "rounds_to_nothing",
      explanation: `The reward on ${rupees(value.valuePaise)} comes to nothing.`,
    }
  }

  /**
   * The caps that bound a person rather than an offer. A reward that would breach one is refused
   * outright, not trimmed: a part-payment matches no rate the referrer was told.
   */
  const addressCap = params.max_per_address
  const addressWarnAt = params.address_warn_at
  const monthlyCap = params.monthly_cap_paise
  const annualCap = params.annual_cap_paise
  const warnings: string[] = []

  if (addressCap != null || addressWarnAt != null || monthlyCap != null || annualCap != null) {
    const earned = await earningsSoFar({
      referrerCustomerId: due.referrerCustomerId,
      brand: due.brand,
      addressHash: due.addressHash,
      at,
    })

    if (addressCap != null && due.addressHash && earned.addressRewards >= Number(addressCap)) {
      return {
        owed: false,
        reason: "address_cap_reached",
        explanation:
          `This referrer has already earned ${earned.addressRewards} reward(s) from deliveries to ` +
          `this address, and the limit is ${addressCap}.`,
      }
    }
    if (monthlyCap != null && earned.monthPaise + amountPaise > Number(monthlyCap)) {
      return {
        owed: false,
        reason: "monthly_cap_reached",
        explanation:
          `${rupees(earned.monthPaise)} earned in the last 30 days; another ` +
          `${rupees(amountPaise)} would pass the ${rupees(Number(monthlyCap))} monthly limit.`,
      }
    }
    if (annualCap != null && earned.yearPaise + amountPaise > Number(annualCap)) {
      return {
        owed: false,
        reason: "annual_cap_reached",
        explanation:
          `${rupees(earned.yearPaise)} earned in the last year; another ` +
          `${rupees(amountPaise)} would pass the ${rupees(Number(annualCap))} annual limit.`,
      }
    }
    if (addressWarnAt != null && due.addressHash && earned.addressRewards + 1 >= Number(addressWarnAt)) {
      warnings.push(`reward ${earned.addressRewards + 1} this referrer has earned from one delivery address.`)
    }
  }

  if (await sharesReferrerAddress(due.referrerCustomerId, due.addressHash)) {
    warnings.push("the friend's delivery address is one the referrer has ordered to.")
  }

  const expiryDays = Number(params.expiry_days ?? 0)
  return {
    owed: true,
    amountPaise,
    valuePaise: value.valuePaise,
    configVersion: verdict.config.version,
    expiresAt: expiryDays > 0 ? new Date(at.getTime() + expiryDays * 86_400_000) : null,
    warnings,
  }
}

/**
 * Pays one candidate.
 *
 * A second payment cannot happen: the unique index on (customer_id, entry_type, order_id) makes a
 * second insert for the same referrer and order do nothing, whoever runs it and whenever.
 */
export async function payReferral(
  due: DuePayout,
  value: OrderValue | null,
  at: Date = new Date()
): Promise<PayoutOutcome> {
  const decision = await evaluatePayout(due, value, at)
  if (isNotOwed(decision)) {
    return { paid: false, reason: decision.reason, explanation: decision.explanation }
  }

  const entry = await grantCredit({
    customerId: due.referrerCustomerId,
    entryType: "referral_earn",
    amountPaise: decision.amountPaise,
    brand: due.brand,
    pincode: due.pincode,
    orderId: due.orderId,
    configVersion: decision.configVersion,
    addressHash: due.addressHash,
    expiresAt: decision.expiresAt,
    reason: decision.warnings.length ? `Review: ${decision.warnings.join(" Also: ")}` : null,
  })

  if (!entry) {
    return {
      paid: false,
      reason: "already_paid",
      explanation: "A referral reward for this order already exists.",
    }
  }

  return {
    paid: true,
    entryId: entry.id,
    amountPaise: decision.amountPaise,
    valuePaise: decision.valuePaise,
    warnings: decision.warnings,
  }
}

export interface SweepResult {
  considered: number
  paid: number
  paidPaise: number
  /** Counted by reason, so a night where nothing paid still says why. */
  skipped: Record<string, number>
  /** Rewards paid but marked for review. */
  flagged: number
  failures: number
  /** True when another sweep held the lock and this one did nothing. */
  alreadyRunning?: boolean
}

/**
 * One pass over everything that has come due.
 *
 * One failure does not stop the sweep; a candidate that failed is still a candidate tomorrow, because
 * nothing about it has been written. Only one sweep runs at a time: the caps and the budget are read
 * and then written, and two overlapping runs could each pass a check that together they break.
 */
export async function sweepReferralPayouts(params: {
  resolveOrderValue: OrderValueResolver
  at?: Date
  limit?: number
}): Promise<SweepResult> {
  const at = params.at ?? new Date()
  const result: SweepResult = { considered: 0, paid: 0, paidPaise: 0, skipped: {}, flagged: 0, failures: 0 }

  const lock = await getWalletDbPool().connect()
  try {
    const { rows } = await lock.query(`SELECT pg_try_advisory_lock($1) AS got`, [SWEEP_LOCK])
    if (!rows[0]?.got) return { ...result, alreadyRunning: true }
    try {
      const due = await findDuePayouts({ at, limit: params.limit })
      result.considered = due.length
      for (const candidate of due) {
        try {
          const value = await params.resolveOrderValue(candidate.orderId)
          const outcome = await payReferral(candidate, value, at)
          if (isUnpaid(outcome)) {
            result.skipped[outcome.reason] = (result.skipped[outcome.reason] ?? 0) + 1
          } else {
            result.paid += 1
            result.paidPaise += outcome.amountPaise
            if (outcome.warnings.length) result.flagged += 1
          }
        } catch (error) {
          result.failures += 1
          console.error(
            `[wallet] referral payout failed for order ${candidate.orderId}: ` +
              `${error instanceof Error ? error.message : error}`
          )
        }
      }
    } finally {
      await lock.query(`SELECT pg_advisory_unlock($1)`, [SWEEP_LOCK]).catch(() => {})
    }
  } finally {
    lock.release()
  }
  return result
}
