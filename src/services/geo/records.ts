import type { Pool, PoolClient } from "pg"

import type { BrandEntity, BrandSignals } from "./evidence"
import { ENTITY_VERSION } from "./evidence"
import { COST_ALGORITHMS, meteredCost, toMicros } from "./settings"
import type { Price, Usage } from "./types"

/**
 * The history rows that sit beside an answer. Both are append-only (a trigger refuses changes):
 *
 *   geo.entity_verdicts  one automatic brand verdict per answer and extractor version
 *   geo.cost_revisions   one cost per answer and costing algorithm
 *
 * Writing either twice is a no-op (ON CONFLICT DO NOTHING), so re-running the analysis of stored
 * answers is idempotent and never sends anything to a provider.
 */

type Db = Pick<Pool | PoolClient, "query">

export async function recordVerdict(
  db: Db,
  requestId: string,
  siteId: string,
  verdict: { entity: BrandEntity | null; signals: BrandSignals },
  version = ENTITY_VERSION
): Promise<void> {
  await db.query(
    `INSERT INTO geo.entity_verdicts (request_id, site_id, extractor_version, entity, signals) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (request_id, extractor_version) DO NOTHING`,
    [requestId, siteId, version, verdict.entity, JSON.stringify(verdict.signals)]
  )
}

/**
 * cost-v1 as recorded, and cost-v2 as a provisional alternative, from the same stored usage and the
 * price frozen on the run. When the price already says searchTokensInUsage, v2 is what was recorded.
 */
export async function recordCosts(db: Db, requestId: string, siteId: string, usage: Usage, price: Price): Promise<void> {
  const recorded = price.searchTokensInUsage ? COST_ALGORITHMS.v2 : COST_ALGORITHMS.v1
  for (const algorithm of [COST_ALGORITHMS.v1, COST_ALGORITHMS.v2]) {
    const amount = toMicros(meteredCost(usage, price, algorithm))
    await db.query(
      `INSERT INTO geo.cost_revisions (request_id, site_id, algorithm, amount_micros, status, basis) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (request_id, algorithm) DO NOTHING`,
      [
        requestId,
        siteId,
        algorithm,
        amount,
        algorithm === recorded ? "recorded" : "provisional",
        JSON.stringify({ usage, price, note: algorithm === COST_ALGORITHMS.v1 ? "Reported input tokens + fixed search block per call." : "Reported input tokens only (search block assumed included)." }),
      ]
    )
  }
}
