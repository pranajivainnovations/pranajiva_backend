import type { Pool } from "pg"
import webpush from "web-push"

/**
 * A browser notification to the OPS team, from the backend.
 *
 * Same subscriptions and keys as OPS's own notifyTeam (crossfriend-ops/src/lib/push.ts). It exists
 * here because an SMS failure happens in the backend, and a text message cannot report that texts
 * have stopped. Never throws: an alert that cannot be delivered is still shown in OPS.
 */
export async function pushToTeam(pool: Pool, payload: { title: string; body: string; url: string; tag: string }): Promise<number> {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim()
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim()
  if (!publicKey || !privateKey) return 0
  try {
    webpush.setVapidDetails(process.env.VAPID_SUBJECT?.trim() || "mailto:ops@crossfriend.in", publicKey, privateKey)
    const { rows } = await pool.query(
      `SELECT id, endpoint, p256dh, auth FROM crossfriend.team_push_subscriptions WHERE failed_at IS NULL`
    )
    const sent = await Promise.allSettled(
      rows.map((r) =>
        webpush.sendNotification({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }, JSON.stringify(payload), {
          TTL: 60 * 60 * 12,
          timeout: 10_000,
        })
      )
    )
    return sent.filter((s) => s.status === "fulfilled").length
  } catch (error) {
    console.error("[team-push] could not notify", error)
    return 0
  }
}
