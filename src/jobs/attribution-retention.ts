import type { ScheduledJobArgs, ScheduledJobConfig } from "@medusajs/medusa"

import { rollUpAttribution } from "../services/orders/attribution"

/**
 * Order attribution is kept 12 months per order (owner decision, Sprint 8 Phase E), then only the
 * monthly totals remain (orders.attribution_monthly). The order record itself is untouched: it keeps
 * its own retention schedule. Finds nothing until December 2027.
 */
export default async function attributionRetention({ container }: ScheduledJobArgs): Promise<void> {
  const logger = container.resolve("logger")
  try {
    const { rolled } = await rollUpAttribution()
    if (rolled > 0) logger.info(`[attribution] ${rolled} order source row(s) older than 12 months rolled into monthly totals`)
  } catch (error) {
    /* Never rethrown: a failed sweep must not take the job worker down. */
    logger.error(`[attribution] retention sweep failed: ${error instanceof Error ? error.message : error}`)
  }
}

export const config: ScheduledJobConfig = {
  name: "attribution-retention",
  /* Daily 04:40, away from the board purge and the hourly order sweeps. */
  schedule: "40 4 * * *",
  data: {},
}
