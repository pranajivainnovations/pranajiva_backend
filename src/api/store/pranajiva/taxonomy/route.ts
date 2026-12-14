import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"
import type { EntityManager } from "typeorm"

import { publicTaxonomy, taxonomyReady } from "../../../../services/pranajiva/taxonomy"

/**
 * GET /store/pranajiva/taxonomy — the pillars, sub-groups and product placements pranajiva.in
 * renders from (switch-over, 14 Dec 2026). Public and read-only: active shelves and published
 * products only, all of which are already on the public pages.
 *
 * 503 when the tables are missing or the read fails: the storefront then keeps its last good copy.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const manager: EntityManager = req.scope.resolve("manager")
  try {
    if (!(await taxonomyReady(manager))) {
      res.status(503).json({ error: "The taxonomy is not set up on this server yet." })
      return
    }
    res.setHeader("Cache-Control", "public, max-age=60")
    res.json(await publicTaxonomy(manager))
  } catch (error) {
    console.error("[store/pranajiva/taxonomy]", error instanceof Error ? error.message : error)
    res.status(503).json({ error: "The taxonomy is unavailable right now." })
  }
}
