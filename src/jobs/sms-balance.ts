import type { ScheduledJobArgs, ScheduledJobConfig } from "@medusajs/medusa"

import { checkBalance } from "../services/messaging/otp-guard"

/** Reads the MSG91 balance every 30 minutes and warns the team when it is low. Sends no SMS. */
export default async function smsBalance({ container }: ScheduledJobArgs): Promise<void> {
  try {
    await checkBalance()
  } catch (error) {
    container.resolve("logger").error(`[sms-balance] check failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export const config: ScheduledJobConfig = {
  name: "sms-balance",
  schedule: "7,37 * * * *",
  data: {},
}
