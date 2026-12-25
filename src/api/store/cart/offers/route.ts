import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { getCart } from "../../../../services/orders/cart"
import { OfferError, setGiftChoice } from "../../../../services/offers/store"
import { fail, quoted } from "../route"

/**
 * POST /store/cart/offers — the customer's pick of free gift, for an offer that gives a choice.
 *
 * Body: { cart_id, campaign_id, variant_id }. Only a gift the live offer actually lists is accepted;
 * the gift itself is still decided by the server when the order is placed. Returns the cart.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const body = (req.body ?? {}) as { cart_id?: string; campaign_id?: string; variant_id?: string }
  if (!body.cart_id || !body.campaign_id || !body.variant_id) {
    res.status(400).json({ error: "cart_id, campaign_id and variant_id are required.", code: "bad_request" })
    return
  }
  try {
    const cart = await getCart(body.cart_id)
    if (!cart || cart.status !== "active") {
      res.status(400).json({ error: "Your cart has expired. Please start again.", code: "no_cart" })
      return
    }
    const me = req.user?.customer_id ?? null
    if (cart.customerId && cart.customerId !== me) {
      res.status(403).json({ error: "Please start a new cart.", code: "not_your_cart" })
      return
    }
    if (!/^[0-9a-f-]{36}$/i.test(body.campaign_id)) {
      res.status(400).json({ error: "That gift is not one of this offer's choices.", code: "bad_choice" })
      return
    }
    await setGiftChoice(cart.id, body.campaign_id, body.variant_id)
    res.status(200).json({ cart: await quoted(await getCart(cart.id)) })
  } catch (error) {
    if (error instanceof OfferError) {
      res.status(error.status).json({ error: error.message, code: error.code })
      return
    }
    fail(res, error, "[store/cart/offers POST]")
  }
}
