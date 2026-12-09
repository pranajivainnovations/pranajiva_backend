import type { ScheduledJobArgs, ScheduledJobConfig } from "@medusajs/medusa"

import { runAttentionSweep } from "../services/orders/attention"

/**
 * Orders that need a person: check open online payments with Razorpay, and text the owner about
 * orders that have waited past the escalation or critical time.
 *
 * Replaces, for PranaJiva, what close-unpaid-orders used to do by cancelling. This job changes no
 * order status. It is quiet by default: the two owner texts it can send are disabled rules until
 * somebody switches them on in OPS → Messaging, and each goes at most once per order per level.
 */
export default async function orderAttention({ container }: ScheduledJobArgs): Promise<void> {
  const logger = container.resolve("logger")
  try {
    const r = await runAttentionSweep()
    if (r.paid || r.texted) {
      logger.info(`[orders/attention] checked ${r.checked}, found ${r.paid} paid, texted ${r.texted}`)
    }
  } catch (error) {
    /* Caught, never rethrown: a scheduled job that throws can take the worker down. */
    logger.error(
      `[orders/attention] sweep failed: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

export const config: ScheduledJobConfig = {
  name: "order-attention",
  /* Off the five-minute marks the owner-alert retry uses, so the two never contend. */
  schedule: "2-59/5 * * * *",
  data: {},
}
