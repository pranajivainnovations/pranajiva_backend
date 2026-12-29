import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { linkTarget } from "../../../../../services/offers/store"

/**
 * GET /store/offers/link/<code> — where a shared pranajiva.in/o/<code> link should land: the one
 * product the offer is for, the shop, or /offers when the code is unknown or its offer is not
 * running. It never says whether a code exists, and never errors: a dead link still lands somewhere.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  try {
    res.setHeader("Cache-Control", "no-store")
    res.json(await linkTarget((req.params as Record<string, string>).code))
  } catch {
    res.json({ path: "/offers" })
  }
}
