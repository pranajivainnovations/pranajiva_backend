import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { liveWording } from "../../../services/customers/consent"

/**
 * The permission wording the owner has approved for a brand, English and Hindi. Empty until approved,
 * and the storefront shows no permission box at all while it is empty.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  try {
    res.json({ wording: await liveWording(String(req.query.brand ?? "")) })
  } catch (error) {
    console.error("[store/consent GET]", error)
    res.json({ wording: [] })
  }
}
