import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { publicOfferByRef } from "../../../../services/offers/store"

/**
 * GET /store/offers/:ref — one campaign's shareable page. Live: the offer. Ended or not yet started:
 * { state, offer: { ref, title } } so the page can say so instead of a broken link. Draft or unknown:
 * 404. Read-only.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  try {
    const found = await publicOfferByRef(String(req.params.ref ?? ""))
    if (!found) {
      res.status(404).json({ error: "No such offer." })
      return
    }
    res.setHeader("Cache-Control", "public, max-age=60")
    res.json(found)
  } catch (error) {
    console.error("[store/offers/:ref]", error instanceof Error ? error.message : error)
    res.status(404).json({ error: "No such offer." })
  }
}
