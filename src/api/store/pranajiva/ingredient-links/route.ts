import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"
import type { EntityManager } from "typeorm"

import { linksReady, publicLinkSet } from "../../../../services/pranajiva/ingredient-links"

/**
 * GET /store/pranajiva/ingredient-links — the approved product ↔ ingredient-guide links the
 * storefront renders (Sprint 8 Phase B). Public: handles, guide slugs, listed ingredient names and,
 * for a variant exception, the sizes it applies to — all already on the public pages. No ids of
 * people, no drafts.
 *
 * 503 when the table is missing (the release went out ahead of its migration): the storefront then
 * keeps rendering its cutover snapshot, which is the same links, rather than rendering none.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const manager: EntityManager = req.scope.resolve("manager")
  try {
    if (!(await linksReady(manager))) {
      res.status(503).json({ error: "Ingredient links are not set up on this server yet." })
      return
    }
    res.setHeader("Cache-Control", "public, max-age=60")
    res.json(await publicLinkSet(manager))
  } catch (error) {
    console.error("[store/pranajiva/ingredient-links]", error instanceof Error ? error.message : error)
    res.status(503).json({ error: "Ingredient links are unavailable right now." })
  }
}
