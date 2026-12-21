import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { scan } from "../../../../services/customers/qr"

/**
 * A printed QR code was scanned. Called by the storefront's /k/<token>/<product> page on the server,
 * which passes on the visitor's address and browser name only so this can hash them (never stored).
 * Always answers with somewhere to go; a broken lookup sends the visitor to the shop, never an error.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const body = (req.body ?? {}) as { handle?: string; link?: string; ua?: string; method?: string }
  const forwarded = String(req.headers["x-forwarded-for"] ?? "")
  const ip = forwarded.split(",")[0].trim() || req.socket?.remoteAddress || ""
  const location = await scan({
    token: String(req.params.token ?? ""),
    handle: String(body.handle ?? ""),
    link: String(body.link ?? ""),
    ip,
    ua: String(body.ua ?? "").slice(0, 400),
    method: body.method === "HEAD" ? "HEAD" : "GET",
  })
  res.json({ location })
}
