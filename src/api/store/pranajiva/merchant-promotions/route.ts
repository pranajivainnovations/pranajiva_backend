import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { merchantPromotions } from "../../../../services/offers/merchant"

/**
 * GET /store/pranajiva/merchant-promotions — the promotions PranaJiva lists on Google, for the
 * storefront's /feeds/google-promotions.xml. Only campaigns ticked "List on Google" in OPS that are
 * live (or scheduled), not exhausted, and that Google can be told about accurately. Public facts only:
 * no campaign names, limits or reasons. An empty list whenever anything fails.
 */
export async function GET(_req: MedusaRequest, res: MedusaResponse): Promise<void> {
  try {
    const { promotions } = await merchantPromotions()
    res.setHeader("Cache-Control", "public, max-age=300")
    res.json({ promotions })
  } catch (error) {
    console.error("[store/pranajiva/merchant-promotions]", error instanceof Error ? error.message : error)
    res.json({ promotions: [] })
  }
}
