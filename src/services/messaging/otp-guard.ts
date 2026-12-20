import { getBakerNetworkDbPool } from "../baker-network/db"
import { listOpenCampaigns } from "../support/sample-campaigns"
import { pushToTeam } from "./team-push"

/**
 * Keeping the SMS balance for customers (18 Dec 2026: a free-sample rush used it up, and 27 people
 * then could not sign in).
 *
 *   Sample codes   sent only while a sample can actually be claimed, within a daily allowance of
 *                  their own, and not while MSG91 is refusing texts for lack of balance.
 *   Other codes    account, checkout and CrossFriend sign-in never pass through the sample check,
 *                  so nothing here can refuse them.
 *   Alerts         balance out, balance low, an unusual number of codes, codes nobody enters, and the
 *                  sample allowance used up. Shown in OPS and pushed to the team once per alert.
 *
 * Alerts never throw and are never waited for. The sample check does the opposite: if it cannot be
 * made, no sample code is sent, because a free sample can wait and a text costs money.
 */

export type OtpPurpose = "login" | "sample"

/** Anything other than exactly "sample" is ordinary sign-in. */
export const otpPurpose = (v: unknown): OtpPurpose => (v === "sample" ? "sample" : "login")

export type AlertKind = "balance_empty" | "balance_low" | "unusual_volume" | "codes_not_used" | "sample_codes_used_up"

const TITLE: Record<AlertKind, string> = {
  balance_empty: "SMS balance has run out",
  balance_low: "SMS balance is low",
  unusual_volume: "Unusual number of sign-in codes",
  codes_not_used: "Sign-in codes may not be arriving",
  sample_codes_used_up: "Today's sample codes are used up",
}

const DEFAULTS = { sampleCodesPerDay: 40, unusualPerHour: 30, lowBalanceAt: 200 }

export const isBalanceError = (error: string | null | undefined): boolean => /insufficient\s+(balance|credit|fund)|low\s+balance/i.test(error ?? "")

async function settings(): Promise<typeof DEFAULTS> {
  try {
    const { rows } = await getBakerNetworkDbPool().query(
      `SELECT sample_codes_per_day, unusual_per_hour, low_balance_at FROM crossfriend.otp_guard_settings WHERE id`
    )
    if (!rows[0]) return DEFAULTS
    return {
      sampleCodesPerDay: Number(rows[0].sample_codes_per_day),
      unusualPerHour: Number(rows[0].unusual_per_hour),
      lowBalanceAt: Number(rows[0].low_balance_at),
    }
  } catch {
    return DEFAULTS
  }
}

/** Opens the alert, or adds to the open one. The team is told only when it opens. */
export async function raiseAlert(kind: AlertKind, detail: string, quietMinutes = 0): Promise<boolean> {
  try {
    const db = getBakerNetworkDbPool()
    const { rows } = await db.query(
      `INSERT INTO crossfriend.otp_alerts (kind, detail)
       SELECT $1::varchar, $2::text
        WHERE NOT EXISTS (SELECT 1 FROM crossfriend.otp_alerts
                           WHERE kind = $1 AND resolved_at > NOW() - make_interval(mins => $3::int))
       ON CONFLICT (kind) WHERE resolved_at IS NULL
       DO UPDATE SET occurrences = otp_alerts.occurrences + 1, last_seen_at = NOW(), detail = EXCLUDED.detail
       RETURNING (xmax = 0) AS opened`,
      [kind, detail, quietMinutes]
    )
    const opened = rows[0]?.opened === true
    if (opened) await pushToTeam(db, { title: TITLE[kind], body: detail, url: "/messaging#sms-alerts", tag: `sms-${kind}` })
    return opened
  } catch (error) {
    console.error(`[otp-guard] could not raise ${kind}`, error)
    return false
  }
}

export interface SampleGate {
  ok: boolean
  error?: string
}

const SAMPLES_GONE = "All the free samples available right now have been claimed, so we have not sent a code."
const SAMPLES_LATER = "We cannot send free-sample codes right now. Please try again tomorrow."

/** May the free-sample page text a code? Only ever asked for that page. */
export async function sampleCodeAllowed(): Promise<SampleGate> {
  try {
    if (!(await listOpenCampaigns()).length) return { ok: false, error: SAMPLES_GONE }
    const db = getBakerNetworkDbPool()
    const { sampleCodesPerDay } = await settings()
    const { rows } = await db.query(
      `SELECT (SELECT count(*)::int FROM crossfriend.otp_attempts
                WHERE purpose = 'sample' AND status <> 'send_failed'
                  AND requested_at >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') AS used,
              EXISTS (SELECT 1 FROM crossfriend.otp_alerts
                       WHERE kind = 'balance_empty' AND resolved_at IS NULL) AS refused`
    )
    if (rows[0].refused) return { ok: false, error: SAMPLES_LATER }
    if (rows[0].used >= sampleCodesPerDay) {
      void raiseAlert("sample_codes_used_up", `The sample page has sent its ${sampleCodesPerDay} codes for today. Account and checkout sign-in are not affected.`, 24 * 60)
      return { ok: false, error: SAMPLES_LATER }
    }
    return { ok: true }
  } catch (error) {
    console.error("[otp-guard] sample check failed, so no code was sent", error)
    return { ok: false, error: SAMPLES_LATER }
  }
}

/** After every attempt to send: is the balance gone, or is something unusual going on? */
export async function watchSend(sent: { ok: boolean; error?: string | null }): Promise<void> {
  try {
    if (!sent.ok && isBalanceError(sent.error)) {
      await raiseAlert("balance_empty", "MSG91 refused a sign-in code because the balance is too low. Customers cannot sign in until you top up.")
      return
    }
    const { unusualPerHour } = await settings()
    const { rows } = await getBakerNetworkDbPool().query(
      `SELECT count(*)::int AS n,
              count(*) FILTER (WHERE purpose = 'sample')::int AS sample,
              count(DISTINCT mobile)::int AS numbers
         FROM crossfriend.otp_attempts WHERE requested_at > NOW() - INTERVAL '60 minutes'`
    )
    const r = rows[0]
    if (r.n >= unusualPerHour) {
      await raiseAlert("unusual_volume", `${r.n} codes to ${r.numbers} numbers in the last hour, ${r.sample} of them from the sample page.`, 60)
    }
    /* A code gets ten minutes to be typed in before it counts as unused. */
    const { rows: recent } = await getBakerNetworkDbPool().query(
      `SELECT count(*)::int AS ripe, count(*) FILTER (WHERE status = 'verified')::int AS used
         FROM (SELECT status FROM crossfriend.otp_attempts
                WHERE status <> 'send_failed' AND requested_at BETWEEN NOW() - INTERVAL '24 hours' AND NOW() - INTERVAL '10 minutes'
                ORDER BY requested_at DESC LIMIT 8) t`
    )
    if (recent[0].ripe >= 8 && recent[0].used === 0) {
      await raiseAlert("codes_not_used", "None of the last 8 codes was entered. MSG91 may be accepting messages without delivering them. Check the balance and delivery report there.", 12 * 60)
    }
  } catch (error) {
    console.error("[otp-guard] watch failed (ignored)", error)
  }
}

/** A code sent after the trouble was last seen has been entered, so texts are arriving again. */
export async function watchVerified(mobile: string, flowKey: string): Promise<void> {
  try {
    await getBakerNetworkDbPool().query(
      `UPDATE crossfriend.otp_alerts a SET resolved_at = NOW(), resolved_by = 'automatic: a new code arrived'
        WHERE a.resolved_at IS NULL AND a.kind IN ('balance_empty', 'codes_not_used')
          AND EXISTS (SELECT 1 FROM crossfriend.otp_attempts t
                       WHERE t.mobile = $1 AND t.flow_key = $2 AND t.verified_at IS NOT NULL AND t.requested_at > a.last_seen_at)`,
      [mobile, flowKey]
    )
  } catch (error) {
    console.error("[otp-guard] could not clear alerts (ignored)", error)
  }
}

/** MSG91's own balance figure for transactional SMS, or null when it cannot be read. */
export async function fetchBalance(): Promise<number | null> {
  const key = process.env.MSG91_AUTH_KEY
  if (!key) return null
  try {
    const res = await fetch(`https://control.msg91.com/api/balance.php?authkey=${encodeURIComponent(key)}&type=4`, { signal: AbortSignal.timeout(10_000) })
    const text = (await res.text()).trim()
    return res.ok && /^\d+(\.\d+)?$/.test(text) ? Number(text) : null
  } catch {
    /* The error is not logged: it can carry the address, and the address carries the key. */
    return null
  }
}

/**
 * A reading is only ever a warning. Samples pause when MSG91 actually refuses a text, never because
 * of a number: it can answer 0 for an account whose credit is held elsewhere. So 0 and "could not
 * read" both count as unknown, and a real zero shows itself as a refusal within one message.
 */
export async function checkBalance(read: () => Promise<number | null> = fetchBalance): Promise<{ balance: number | null; trusted: boolean }> {
  const balance = await read()
  const trusted = balance !== null && balance > 0
  const db = getBakerNetworkDbPool()
  const { rows } = await db.query(
    `UPDATE crossfriend.otp_guard_settings
        SET balance = $1::numeric, balance_checked_at = NOW(), balance_trusted = $2
      WHERE id RETURNING low_balance_at`,
    [balance, trusted]
  )
  if (!trusted || !rows[0]) return { balance, trusted }
  if (balance < Number(rows[0].low_balance_at)) {
    await raiseAlert("balance_low", `MSG91 shows ${balance} left. Top up soon, or customers will not be able to sign in.`)
  } else {
    await db.query(
      `UPDATE crossfriend.otp_alerts SET resolved_at = NOW(), resolved_by = 'automatic: balance topped up'
        WHERE resolved_at IS NULL AND kind IN ('balance_low', 'balance_empty')`
    )
  }
  return { balance, trusted }
}
