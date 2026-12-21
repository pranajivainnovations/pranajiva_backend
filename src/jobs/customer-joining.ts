import type { ScheduledJobArgs, ScheduledJobConfig } from "@medusajs/medusa"

import { getBakerNetworkDbPool } from "../services/baker-network/db"
import { captureJoining } from "../services/customers/joining"

/** Every hour, records how new customers joined (brand, first sign-in), so nothing depends on the 90-day sign-in log. Sends nothing. */
export default async function customerJoining({ container }: ScheduledJobArgs): Promise<void> {
  try {
    await captureJoining(getBakerNetworkDbPool(), "hourly")
  } catch (error) {
    container.resolve("logger").error(`[customer-joining] capture failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export const config: ScheduledJobConfig = {
  name: "customer-joining",
  schedule: "21 * * * *",
  data: {},
}
