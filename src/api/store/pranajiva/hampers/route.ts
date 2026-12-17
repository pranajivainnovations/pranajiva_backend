import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"
import type { EntityManager } from "typeorm"

import { hampersReady, publicHampers } from "../../../../services/pranajiva/hampers"

/**
 * GET /store/pranajiva/hampers — what is inside each published gift hamper, priced live, with the
 * "bought separately" saving only where OPS has approved it and every safeguard holds
 * (services/pranajiva/hampers.ts savingsFor). Public and read-only.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const manager: EntityManager = req.scope.resolve("manager")
  try {
    if (!(await hampersReady(manager))) {
      res.status(503).json({ error: "Hamper contents are not set up on this server yet." })
      return
    }
    res.setHeader("Cache-Control", "public, max-age=60")
    res.json({ hampers: await publicHampers(manager) })
  } catch (error) {
    console.error("[store/pranajiva/hampers]", error instanceof Error ? error.message : error)
    res.status(503).json({ error: "Hamper contents are unavailable right now." })
  }
}
