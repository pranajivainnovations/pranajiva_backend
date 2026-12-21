import type { PoolClient } from "pg"

import { aiProvider } from "../seo/business"
import { getOrdersDbPool } from "./db"

/**
 * Sprint 8 Phase E — where an order came from. Owner rules, 12 Dec 2026:
 *
 *   Consent      captured only when the visitor had accepted analytics. Anything else is stored as
 *                `not_captured`, and the order still counts in every order and revenue total.
 *   Primary      the visit that placed the order. A direct return visit stays Direct.
 *   Assist       at most one qualifying earlier visit within 30 days (consent only), from a different
 *                source. Shown beside the primary totals, never added to them.
 *   Once         one row per order (primary key), so an order and its revenue are counted once.
 *   Optional     attribution never blocks an order: bad values are dropped, a failed write is rolled
 *                back to a savepoint and the order goes through.
 *   Retention    12 months per order, then rolled into orders.attribution_monthly (rollUpAttribution).
 *
 * Only the host of a referrer is kept (never the full URL), the landing path without its query string,
 * and UTM values in [a-z0-9._-]. No IP address, user agent, device data or visitor id.
 */

export const ATTRIBUTION_RULES_VERSION = "attr-v1"
export const ASSIST_WINDOW_DAYS = 30
export const RETENTION_MONTHS = 12

export type TouchClass = "ai" | "search" | "social" | "email" | "qr" | "campaign" | "referral" | "direct" | "internal"
export type Consent = "granted" | "declined" | "unset" | "unknown"

export interface Touch {
  host: string | null
  utmSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  /** utm_content: on printed QR codes, the parcel's random token (never anything about the person). */
  utmContent?: string | null
  landingPath: string | null
  landedAt: string | null
}

export interface Classified extends Touch {
  cls: TouchClass
  provider: string | null
}

const OWN_HOSTS = ["pranajiva.in", "www.pranajiva.in", "crossfriend.in", "www.crossfriend.in", "api.razorpay.com", "checkout.razorpay.com"]
const SEARCH_HOSTS = [/(^|\.)google\.[a-z.]{2,8}$/, /(^|\.)bing\.com$/, /(^|\.)duckduckgo\.com$/, /(^|\.)yahoo\.com$/, /(^|\.)yandex\.[a-z.]{2,8}$/, /(^|\.)ecosia\.org$/, /(^|\.)baidu\.com$/, /^search\.brave\.com$/]
const SOCIAL: Array<[RegExp, string]> = [
  [/(^|\.)instagram\.com$/, "Instagram"],
  [/(^|\.)facebook\.com$/, "Facebook"],
  [/(^|\.)youtube\.com$/, "YouTube"],
  [/^youtu\.be$/, "YouTube"],
  [/^(t\.co|x\.com|twitter\.com|mobile\.twitter\.com)$/, "X"],
  [/(^|\.)linkedin\.com$|^lnkd\.in$/, "LinkedIn"],
  [/(^|\.)pinterest\.[a-z.]{2,8}$|^pin\.it$/, "Pinterest"],
  [/^(wa\.me|web\.whatsapp\.com|api\.whatsapp\.com)$/, "WhatsApp"],
  [/(^|\.)reddit\.com$/, "Reddit"],
]
const SOCIAL_UTM: Record<string, string> = {
  instagram: "Instagram", ig: "Instagram", facebook: "Facebook", fb: "Facebook", youtube: "YouTube", whatsapp: "WhatsApp",
  twitter: "X", x: "X", linkedin: "LinkedIn", pinterest: "Pinterest", reddit: "Reddit",
}
const SEARCH_UTM: Record<string, string> = { google: "Google", bing: "Bing" }
const INTERNAL_UTM = ["pj_internal", "pj_measure_test"]
/** Printed QR codes: the Print Kit's product guides (print_kit) and a sample's full-size link (sample). */
const QR_UTM = ["print_kit", "sample"]

const UTM = /^[a-z0-9._-]{1,100}$/
const HOST = /^[a-z0-9.-]{1,253}$/
const PATH = /^\/[A-Za-z0-9\/_.~%-]{0,299}$/

function clean(v: unknown, re: RegExp, lower = true): string | null {
  if (typeof v !== "string") return null
  const s = lower ? v.trim().toLowerCase() : v.trim()
  return re.test(s) ? s : null
}

function cleanPath(v: unknown): string | null {
  if (typeof v !== "string") return null
  const p = v.split(/[?#]/)[0].trim()
  return PATH.test(p) ? p : null
}

/** Validates one touch from the browser. Anything out of shape becomes null; nothing throws. */
export function sanitizeTouch(raw: unknown, orderAt: Date): Touch | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  let host = clean(r.host, HOST)
  if (host?.startsWith("www.") && !OWN_HOSTS.includes(host)) host = host.slice(4)
  let landedAt: string | null = null
  if (typeof r.landedAt === "string") {
    const t = new Date(r.landedAt)
    const earliest = orderAt.getTime() - (ASSIST_WINDOW_DAYS + 1) * 864e5
    if (!Number.isNaN(t.getTime()) && t.getTime() >= earliest && t.getTime() <= orderAt.getTime() + 5 * 6e4) landedAt = t.toISOString()
  }
  return {
    host: host && !OWN_HOSTS.includes(host) ? host : null,
    utmSource: clean(r.utmSource, UTM),
    utmMedium: clean(r.utmMedium, UTM),
    utmCampaign: clean(r.utmCampaign, UTM),
    utmContent: clean(r.utmContent, UTM),
    landingPath: cleanPath(r.landingPath),
    landedAt,
  }
}

/** One touch → one class. Order: internal, AI, UTM-declared, referrer host, direct. */
export function classifyTouch(t: Touch): Classified {
  const src = t.utmSource
  const out = (cls: TouchClass, provider: string | null): Classified => ({ ...t, cls, provider })
  if (src && INTERNAL_UTM.includes(src)) return out("internal", null)
  const ai = aiProvider(t.host ?? "") ?? aiProvider(src ?? "")
  if (ai) return out("ai", ai)
  if (src) {
    if (QR_UTM.includes(src)) return out("qr", "Printed QR code")
    if (t.utmMedium === "email" || t.utmMedium === "newsletter") return out("email", src)
    if (SOCIAL_UTM[src]) return out("social", SOCIAL_UTM[src])
    if (SEARCH_UTM[src] && (t.utmMedium === "organic" || !t.utmMedium)) return out("search", SEARCH_UTM[src])
    return out("campaign", src)
  }
  if (t.host) {
    if (SEARCH_HOSTS.some((re) => re.test(t.host!))) return out("search", t.host.replace(/^www\./, "").split(".")[0].replace(/^./, (c) => c.toUpperCase()))
    const social = SOCIAL.find(([re]) => re.test(t.host!))
    if (social) return out("social", social[1])
    return out("referral", t.host)
  }
  return out("direct", null)
}

const sourceKey = (c: Classified) => `${c.cls}:${c.provider ?? c.host ?? c.utmSource ?? ""}`
const ASSISTABLE: TouchClass[] = ["ai", "search", "social", "email", "qr", "campaign", "referral"]

export interface AttributionRow {
  consent: Consent
  primary: Classified | null
  assist: Classified | null
  primaryClass: TouchClass | "unknown" | "not_captured"
  evidence: "captured" | "none"
  /** The first visit this browser noted with consent (up to 90 days back): first-touch, kept beside the primary. */
  first?: Classified | null
}

/**
 * The browser's payload → what is stored. `input` is untrusted: { consent, primary, earlier[] }.
 * Without consent nothing but the consent state is kept.
 */
export function buildAttribution(input: unknown, orderAt: Date): AttributionRow {
  const r = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  const consent: Consent = r.consent === "granted" || r.consent === "declined" || r.consent === "unset" ? r.consent : "unknown"
  if (consent !== "granted") return { consent, primary: null, assist: null, primaryClass: "not_captured", evidence: "none" }
  const first = firstTouch(r.first, orderAt)
  const p = sanitizeTouch(r.primary, orderAt)
  /* Consent given, but the visit's source cannot be known (accepted part-way through): Unknown, never Direct. */
  if (!p) return { consent, primary: null, assist: null, primaryClass: "unknown", evidence: "none", first }
  const primary = classifyTouch(p)
  const from = orderAt.getTime() - ASSIST_WINDOW_DAYS * 864e5
  const before = primary.landedAt ? new Date(primary.landedAt).getTime() : orderAt.getTime()
  const earlier = (Array.isArray(r.earlier) ? r.earlier.slice(0, 10) : [])
    .map((e) => sanitizeTouch(e, orderAt))
    .filter((e): e is Touch => Boolean(e?.landedAt))
    .filter((e) => {
      const t = new Date(e.landedAt!).getTime()
      return t >= from && t < before
    })
    .map(classifyTouch)
    .filter((e) => ASSISTABLE.includes(e.cls) && sourceKey(e) !== sourceKey(primary))
    .sort((a, b) => b.landedAt!.localeCompare(a.landedAt!))
  /* The most recent qualifying earlier visit: the one closest to the decision. */
  return { consent, primary, assist: primary.cls === "internal" ? null : earlier[0] ?? null, primaryClass: primary.cls, evidence: "captured", first }
}

export const FIRST_TOUCH_DAYS = 90

/** The first-touch visit: same checks as any touch, but it may be up to 90 days old. */
export function firstTouch(raw: unknown, at: Date): Classified | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const t = sanitizeTouch({ ...r, landedAt: undefined }, at)
  if (!t) return null
  if (typeof r.landedAt === "string") {
    const when = new Date(r.landedAt)
    if (!Number.isNaN(when.getTime()) && when.getTime() >= at.getTime() - (FIRST_TOUCH_DAYS + 1) * 864e5 && when.getTime() <= at.getTime() + 5 * 6e4) t.landedAt = when.toISOString()
  }
  return t.landedAt ? classifyTouch(t) : null
}

const COLS = (pfx: "primary" | "assist" | "first") =>
  [`${pfx}_provider`, `${pfx}_host`, `${pfx}_utm_source`, `${pfx}_utm_medium`, `${pfx}_utm_campaign`, `${pfx}_landing_path`, `${pfx}_landed_at`]
const VALS = (c: Classified | null) => (c ? [c.provider, c.host, c.utmSource, c.utmMedium, c.utmCampaign, c.landingPath, c.landedAt] : [null, null, null, null, null, null, null])

/**
 * Written inside the order's own transaction, behind a savepoint: if anything here fails the order is
 * still placed, with no attribution row (the report reads that as "not captured").
 */
export async function recordOrderAttribution(client: PoolClient | { query: PoolClient["query"] }, orderId: string, brand: string, orderAt: Date, input: unknown): Promise<AttributionRow | null> {
  await client.query("SAVEPOINT order_attribution")
  try {
    const a = buildAttribution(input, orderAt)
    const cols = ["order_id", "brand", "consent", "primary_class", ...COLS("primary"), "assist_class", ...COLS("assist"), "evidence", "rules_version", "set_by",
      "primary_utm_content", "assist_utm_content", "first_class", ...COLS("first"), "first_utm_content"]
    const vals = [orderId, brand, a.consent, a.primaryClass, ...VALS(a.primary), a.assist?.cls ?? null, ...VALS(a.assist), a.evidence, ATTRIBUTION_RULES_VERSION, "checkout",
      a.primary?.utmContent ?? null, a.assist?.utmContent ?? null, a.first?.cls ?? null, ...VALS(a.first ?? null), a.first?.utmContent ?? null]
    await client.query(
      `INSERT INTO orders.order_attribution (${cols.join(", ")}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(", ")}) ON CONFLICT (order_id) DO NOTHING`,
      vals
    )
    await client.query("RELEASE SAVEPOINT order_attribution")
    return a
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT order_attribution").catch(() => {})
    console.error(`[orders] attribution not recorded for ${orderId}: ${error instanceof Error ? error.message : error}`)
    return null
  }
}

export class AttributionError extends Error {}

/**
 * A reconstruction or manual note for an order placed before capture, or with nothing captured. Never
 * replaces a captured row. The note must say where the evidence is (e.g. an audit document): order-level
 * evidence only — daily referral counts corroborate traffic and are not evidence for a single order.
 */
export async function recordManualAttribution(
  input: { displayId: number; brand: string; evidence: "log_reconstruction" | "manual"; note: string; touch: unknown; orderAt?: string },
  by: string
): Promise<{ orderId: string; cls: string }> {
  const note = String(input.note ?? "").trim()
  if (note.length < 5) throw new AttributionError("Say where the evidence is.")
  if (input.evidence !== "log_reconstruction" && input.evidence !== "manual") throw new AttributionError("Evidence is log_reconstruction or manual.")
  const db = getOrdersDbPool()
  const { rows } = await db.query(`SELECT id, created_at FROM orders.orders WHERE display_id = $1 AND brand = $2`, [input.displayId, input.brand])
  if (!rows.length) throw new AttributionError("No such order.")
  const t = sanitizeTouch(input.touch, new Date(rows[0].created_at))
  if (!t) throw new AttributionError("The source given is not valid.")
  const c = classifyTouch(t)
  const vals = [rows[0].id, input.brand, "unknown", c.cls, ...VALS(c), input.evidence, note, ATTRIBUTION_RULES_VERSION, by]
  const res = await db.query(
    `INSERT INTO orders.order_attribution (order_id, brand, consent, primary_class, ${COLS("primary").join(", ")}, evidence, evidence_note, rules_version, set_by)
     VALUES (${vals.map((_, i) => `$${i + 1}`).join(", ")})
     ON CONFLICT (order_id) DO UPDATE SET consent = EXCLUDED.consent, primary_class = EXCLUDED.primary_class,
       primary_provider = EXCLUDED.primary_provider, primary_host = EXCLUDED.primary_host, primary_utm_source = EXCLUDED.primary_utm_source,
       primary_utm_medium = EXCLUDED.primary_utm_medium, primary_utm_campaign = EXCLUDED.primary_utm_campaign,
       primary_landing_path = EXCLUDED.primary_landing_path, primary_landed_at = EXCLUDED.primary_landed_at,
       evidence = EXCLUDED.evidence, evidence_note = EXCLUDED.evidence_note, rules_version = EXCLUDED.rules_version,
       set_by = EXCLUDED.set_by, set_at = NOW()
     WHERE orders.order_attribution.evidence <> 'captured' OR orders.order_attribution.primary_class = 'not_captured'`,
    vals
  )
  if (!res.rowCount) throw new AttributionError("This order already has a captured source; it is not replaced.")
  return { orderId: rows[0].id, cls: c.cls }
}

/**
 * Retention: per-order rows older than 12 months (by order time) become monthly totals, then are deleted.
 * Orders excluded as tests are deleted without being added to the totals.
 * One transaction, so a total is never added without its rows going (or the reverse).
 */
export async function rollUpAttribution(now = new Date(), months = RETENTION_MONTHS): Promise<{ rolled: number }> {
  const client = await getOrdersDbPool().connect()
  try {
    await client.query("BEGIN")
    const cutoff = new Date(now)
    cutoff.setMonth(cutoff.getMonth() - months)
    const { rows } = await client.query(
      `WITH old AS (
         SELECT a.*, o.created_at, o.payable_paise, o.status,
                EXISTS (SELECT 1 FROM seo.order_exclusions e WHERE e.order_id = a.order_id AND e.restored_at IS NULL) AS excluded,
                COALESCE((SELECT SUM(amount_paise) FROM orders.payment_entries p WHERE p.order_id = a.order_id AND p.kind = 'collection'), 0) AS col,
                COALESCE((SELECT SUM(amount_paise) FROM orders.payment_entries p WHERE p.order_id = a.order_id AND p.kind = 'refund'), 0) AS ref
           FROM orders.order_attribution a JOIN orders.orders o ON o.id = a.order_id
          WHERE o.created_at < $1
          FOR UPDATE OF a
       ), agg AS (
         INSERT INTO orders.attribution_monthly AS m (month, brand, primary_class, primary_provider, assist_class, assist_provider, orders, placed_paise, collected_paise, refunded_paise)
         SELECT date_trunc('month', created_at AT TIME ZONE 'Asia/Kolkata')::date, brand, primary_class, COALESCE(primary_provider, ''),
                COALESCE(assist_class, ''), COALESCE(assist_provider, ''),
                COUNT(*) FILTER (WHERE status <> 'cancelled'), COALESCE(SUM(payable_paise) FILTER (WHERE status <> 'cancelled'), 0), SUM(col), SUM(ref)
           FROM old WHERE NOT excluded GROUP BY 1, 2, 3, 4, 5, 6
         ON CONFLICT (month, brand, primary_class, primary_provider, assist_class, assist_provider) DO UPDATE
           SET orders = m.orders + EXCLUDED.orders, placed_paise = m.placed_paise + EXCLUDED.placed_paise,
               collected_paise = m.collected_paise + EXCLUDED.collected_paise, refunded_paise = m.refunded_paise + EXCLUDED.refunded_paise,
               rolled_up_at = NOW()
         RETURNING 1
       )
       DELETE FROM orders.order_attribution a USING old WHERE a.order_id = old.order_id RETURNING a.order_id`,
      [cutoff.toISOString()]
    )
    await client.query("COMMIT")
    return { rolled: rows.length }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/* ── Report: Business Impact → Orders by source ─────────────────────────────────────────────── */

const CLASS_LABEL: Record<string, string> = {
  ai: "AI assistant", search: "Search", social: "Social", email: "Email", qr: "Printed QR code", campaign: "Campaign link", referral: "Other website",
  direct: "Direct", internal: "Internal / test browser", unknown: "Unknown (consent, source not known)", not_captured: "Not captured",
}

interface Money { orders: number; placedPaise: number; collectedPaise: number; refundedPaise: number; netPaise: number; unknownCollection: number }
const zero = (): Money => ({ orders: 0, placedPaise: 0, collectedPaise: 0, refundedPaise: 0, netPaise: 0, unknownCollection: 0 })

/**
 * Genuine orders (not excluded as tests) placed in [from, to] IST days, each counted once under its
 * primary source. Placed value leaves cancelled orders out; money columns are the actual entries for
 * those orders, whenever the money moved. A paid order with no entry (from before entries existed)
 * counts in `unknownCollection`, never as collected.
 *
 * `variantIds` (Sprint 8 Phase F, Product Growth) narrows the view to orders that included any of
 * those sizes. The money columns stay whole-order: an order is not split between its products, so
 * the same order can appear under two products and product views must never be added together.
 */
export async function attributionView(brand: string, from: string, to: string, variantIds: string[] | null = null) {
  const { rows } = await getOrdersDbPool().query(
    `SELECT o.id, o.status, o.payment_status, o.payable_paise::bigint AS payable,
            EXISTS (SELECT 1 FROM seo.order_exclusions e WHERE e.order_id = o.id AND e.restored_at IS NULL) AS excluded,
            a.order_id IS NOT NULL AS has_row, a.consent, a.primary_class, a.primary_provider, a.primary_host, a.assist_class, a.assist_provider, a.assist_host, a.evidence,
            COALESCE((SELECT SUM(amount_paise) FROM orders.payment_entries p WHERE p.order_id = o.id AND p.kind = 'collection'), 0)::bigint AS col,
            COALESCE((SELECT SUM(amount_paise) FROM orders.payment_entries p WHERE p.order_id = o.id AND p.kind = 'refund'), 0)::bigint AS ref,
            EXISTS (SELECT 1 FROM orders.payment_entries p WHERE p.order_id = o.id) AS has_entries
       FROM orders.orders o
       LEFT JOIN orders.order_attribution a ON a.order_id = o.id
      WHERE o.brand = $1 AND (o.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date
        AND ($4::text[] IS NULL OR EXISTS (SELECT 1 FROM orders.order_items i WHERE i.order_id = o.id AND i.kind = 'catalogue' AND i.ref_id = ANY($4::text[])))`,
    [brand, from, to, variantIds]
  )
  const genuine = rows.filter((r) => !r.excluded)
  const bySource = new Map<string, { cls: string; label: string; provider: string | null } & Money>()
  const byAssist = new Map<string, { cls: string; label: string; provider: string | null; orders: number; placedPaise: number }>()
  const total = zero()
  let cancelled = 0
  const coverage = { captured: 0, noConsent: 0, consentNoSource: 0, noRecord: 0, reconstructed: 0 }
  for (const r of genuine) {
    const cls: string = r.has_row ? r.primary_class : "not_captured"
    const provider: string | null = r.has_row ? r.primary_provider ?? r.primary_host ?? null : null
    const key = `${cls}:${provider ?? ""}`
    if (!bySource.has(key)) bySource.set(key, { cls, label: CLASS_LABEL[cls] ?? cls, provider, ...zero() })
    const row = bySource.get(key)!
    const live = r.status !== "cancelled"
    if (!live) cancelled++
    const add = (m: Money) => {
      if (live) {
        m.orders++
        m.placedPaise += Number(r.payable)
      }
      m.collectedPaise += Number(r.col)
      m.refundedPaise += Number(r.ref)
      m.netPaise += Number(r.col) - Number(r.ref)
      if (!r.has_entries && (r.payment_status === "paid" || r.payment_status === "refunded")) m.unknownCollection++
    }
    add(row)
    add(total)
    if (!r.has_row) coverage.noRecord++
    else if (r.evidence === "log_reconstruction" || r.evidence === "manual") coverage.reconstructed++
    else if (r.consent !== "granted") coverage.noConsent++
    else if (r.primary_class === "not_captured" || r.primary_class === "unknown") coverage.consentNoSource++
    else coverage.captured++
    if (r.has_row && r.assist_class) {
      const ap = r.assist_provider ?? r.assist_host ?? null
      const ak = `${r.assist_class}:${ap ?? ""}`
      if (!byAssist.has(ak)) byAssist.set(ak, { cls: r.assist_class, label: CLASS_LABEL[r.assist_class] ?? r.assist_class, provider: ap, orders: 0, placedPaise: 0 })
      const a = byAssist.get(ak)!
      if (live) {
        a.orders++
        a.placedPaise += Number(r.payable)
      }
    }
  }
  const { rows: cap } = await getOrdersDbPool()
    .query(`SELECT MIN(set_at) AS since FROM orders.order_attribution WHERE brand = $1 AND evidence = 'captured'`, [brand])
    .catch(() => ({ rows: [{ since: null }] }))
  return {
    rulesVersion: ATTRIBUTION_RULES_VERSION,
    window: { from, to, timeZone: "Asia/Kolkata" },
    scope: variantIds ? { variantIds, note: "Whole-order totals for orders containing this product. An order with several products appears on each of their pages, so these totals overlap and must not be added together." } : null,
    total,
    cancelledOrders: cancelled,
    excludedTests: rows.length - genuine.length,
    bySource: [...bySource.values()].sort((a, b) => b.orders - a.orders || b.placedPaise - a.placedPaise),
    assists: [...byAssist.values()].sort((a, b) => b.orders - a.orders),
    coverage: { ...coverage, captureSince: cap[0]?.since ? new Date(cap[0].since).toISOString() : null },
    definitions: {
      once: "Each genuine order is counted once, under the visit that placed it. Assists are shown separately and never added to the totals.",
      placed: "Payable value of genuine orders placed in the window, cancelled orders left out.",
      collected: "Money actually recorded as collected for those orders (Razorpay confirmations and cash collections entered in OPS).",
      refunds: "Refunds recorded with their amount for those orders.",
      net: "Gross collected minus refunds.",
      unknown: "Paid before payment entries existed: the amount collected has no verified record and is not counted as collected.",
      notCaptured: "No analytics consent, no source sent, or placed before capture began. Still counted in every total.",
    },
  }
}
