import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { ConsentError, currentChoices, parseChoices, recordChoices } from "../../../../services/customers/consent"

/** The signed-in customer's own marketing permissions: read them, or change them (My account). */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const customerId = req.user?.customer_id
  if (!customerId) {
    res.status(401).json({ error: "Please sign in." })
    return
  }
  try {
    res.json({ choices: await currentChoices(customerId) })
  } catch (error) {
    console.error("[store/consent/me GET]", error)
    res.status(503).json({ error: "Your preferences cannot be shown right now." })
  }
}

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const customerId = req.user?.customer_id
  if (!customerId) {
    res.status(401).json({ error: "Please sign in." })
    return
  }
  try {
    const body = (req.body ?? {}) as { choices?: unknown; source?: string }
    const written = await recordChoices(customerId, body.source === "checkout" ? "checkout" : "account", parseChoices(body.choices))
    res.json({ saved: written, choices: await currentChoices(customerId) })
  } catch (error) {
    if (error instanceof ConsentError) {
      res.status(error.status).json({ error: error.message })
      return
    }
    console.error("[store/consent/me POST]", error)
    res.status(500).json({ error: "Your preferences were not saved. Please try again." })
  }
}
