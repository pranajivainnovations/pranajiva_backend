import type { ScheduledJobArgs, ScheduledJobConfig } from "@medusajs/medusa"

import { getBakerNetworkDbPool } from "../services/baker-network/db"
import { captureJoining } from "../services/customers/joining"
import { CLEAR_SCAN_KEYS_SQL } from "../services/customers/qr"

/**
 * Every hour, records how new customers joined (brand, first sign-in), so nothing depends on the 90-day sign-in log,
 * and clears QR visitor keys older than 35 days. Sends nothing.
 */
export default async function customerJoining({ container }: ScheduledJobArgs): Promise<void> {
  const db = getBakerNetworkDbPool()
  const log = (what: string, error: unknown) =>
    container.resolve("logger").error(`[customer-joining] ${what} failed: ${error instanceof Error ? error.message : String(error)}`)
  try {
    await captureJoining(db, "hourly")
  } catch (error) {
    log("capture", error)
  }
  try {
    await db.query(CLEAR_SCAN_KEYS_SQL)
  } catch (error) {
    log("QR key clean-up", error)
  }
}

export const config: ScheduledJobConfig = {
  name: "customer-joining",
  schedule: "21 * * * *",
  data: {},
}
