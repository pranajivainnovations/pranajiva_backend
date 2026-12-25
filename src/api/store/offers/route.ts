import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { publicOffers } from "../../../services/offers/store"

/**
 * GET /store/offers — PranaJiva's live, visible offers (Offers switch on), with the product handles
 * each applies to and its free items. Public and read-only. Expired, paused, exhausted and draft
 * campaigns are never in it, so a page that renders from this cannot show a dead offer.
 *
 * ?handle=<product handle> narrows to the offers that product qualifies for.
 * An empty list is the answer whenever offers are off or anything fails — never an error page.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  try {
    const handle = typeof req.query.handle === "string" ? req.query.handle : null
    let offers = await publicOffers()
    if (handle) offers = offers.filter((o) => o.qualifyingHandles.includes(handle))
    res.setHeader("Cache-Control", "public, max-age=60")
    res.json({ offers })
  } catch (error) {
    console.error("[store/offers]", error instanceof Error ? error.message : error)
    res.json({ offers: [] })
  }
}
