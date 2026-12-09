import type { ScheduledJobArgs, ScheduledJobConfig } from "@medusajs/medusa"

import { retryOpsNewOrderAlerts } from "../services/orders/notify"

/**
 * Retries the owner's new-order SMS when the first attempt failed.
 *
 * Every five minutes, at most three attempts per order, only for orders from the last six hours and
 * only since the alert was switched on — so it does nothing at all while the rule is off, and
 * switching it on never reaches back to old orders. See retryOpsNewOrderAlerts.
 */
export default async function retryOwnerAlerts({ container }: ScheduledJobArgs): Promise<void> {
  const logger = container.resolve("logger")
  try {
    const r = await retryOpsNewOrderAlerts()
    if (r.retried > 0) {
      logger.info(`[orders/notify] owner alert retries: ${r.retried} tried, ${r.sent} sent`)
    }
  } catch (error) {
    /* Caught, never rethrown: a scheduled job that throws can take the worker down with it. */
    logger.error(
      `[orders/notify] owner alert retry failed: ${error instanceof Error ? error.message : error}`
    )
  }
}

export const config: ScheduledJobConfig = {
  name: "retry-owner-alerts",
  schedule: "*/5 * * * *",
  data: {},
}
