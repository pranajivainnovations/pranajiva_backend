import type { Pool, PoolClient } from "pg"

import { CAPTURE_BRAND_FIRST_SEEN_SQL, CAPTURE_JOINING_SQL } from "./joining-sql"

export type JoiningRecordedBy = "backfill" | "hourly" | "before_log_purge"

/**
 * Copies how each customer joined into crm.customer_joining and crm.customer_brand_first_seen.
 * Idempotent; throws on failure so the caller can decide (the log purge refuses to delete then).
 */
export async function captureJoining(db: Pool | PoolClient, by: JoiningRecordedBy): Promise<{ joining: number; brands: number }> {
  const brands = await db.query(CAPTURE_BRAND_FIRST_SEEN_SQL, [by])
  const joining = await db.query(CAPTURE_JOINING_SQL, [by])
  return { joining: joining.rowCount ?? 0, brands: brands.rowCount ?? 0 }
}
