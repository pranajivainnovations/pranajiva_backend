import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"
import { createHash } from "crypto"

import { getCart } from "../../../../services/orders/cart"
import { applyCode, OfferError, removeCode } from "../../../../services/offers/store"
import { fail, quoted } from "../route"

/**
 * POST   /store/cart/codes  { cart_id, code, source?: "typed" | "link", channel? } — add an offer code
 * DELETE /store/cart/codes?cart_id=…&code=…                                     — take it off again
 *
 * Adding only checks that the code belongs to a running code-only offer; what it gives (or why it
 * gives nothing yet) comes back in the cart's offers like any other offer. A wrong, ended or someone
 * else's code always gets the same answer, and failures are rate-limited per cart and per visitor.
 * A code never blocks the cart: one that stops working is reported and the cart carries on.
 */
async function cartFor(req: MedusaRequest, res: MedusaResponse, cartId: unknown) {
  if (typeof cartId !== "string" || !/^[0-9a-f-]{36}$/i.test(cartId)) {
    res.status(400).json({ error: "cart_id is required.", code: "cart_id_required" })
    return null
  }
  const cart = await getCart(cartId)
  if (!cart || cart.status !== "active") {
    res.status(400).json({ error: "Your cart has expired. Please start again.", code: "no_cart" })
    return null
  }
  const me = req.user?.customer_id ?? null
  if (cart.customerId && cart.customerId !== me) {
    res.status(403).json({ error: "Please start a new cart.", code: "not_your_cart" })
    return null
  }
  return cart
}

/** A visitor key that is not the address itself: one-way, never stored. */
function visitor(req: MedusaRequest): string | null {
  const ip = String(req.headers["x-forwarded-for"] ?? req.ip ?? "").split(",")[0].trim()
  return ip ? createHash("sha256").update(ip).digest("hex").slice(0, 24) : null
}

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const body = (req.body ?? {}) as { cart_id?: string; code?: string; source?: string; channel?: string }
  try {
    const cart = await cartFor(req, res, body.cart_id)
    if (!cart) return
    const { code } = await applyCode({
      cartId: cart.id,
      brand: cart.brand,
      code: body.code,
      source: body.source === "link" ? "link" : "typed",
      channel: body.channel,
      visitor: visitor(req),
    })
    res.status(200).json({ code, cart: await quoted(await getCart(cart.id)) })
  } catch (error) {
    if (error instanceof OfferError) {
      res.status(error.status).json({ error: error.message, code: error.code })
      return
    }
    fail(res, error, "[store/cart/codes POST]")
  }
}

export async function DELETE(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const q = { ...(req.query as Record<string, unknown>), ...((req.body ?? {}) as Record<string, unknown>) }
  try {
    const cart = await cartFor(req, res, q.cart_id)
    if (!cart) return
    await removeCode(cart.id, q.code)
    res.status(200).json({ cart: await quoted(await getCart(cart.id)) })
  } catch (error) {
    fail(res, error, "[store/cart/codes DELETE]")
  }
}
