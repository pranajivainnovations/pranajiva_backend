import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import {
  isValidOpsServiceKey,
  OPS_SERVICE_KEY_HEADER,
} from "../../../../services/baker-portal/ops-service-auth"
import { PaymentEntryError, recordCollection, recordRefund } from "../../../../services/orders/payments"

/**
 * POST /ops/orders/payment — record money that actually moved on an order (Sprint 8 Phase E).
 *
 *   { kind: "collection", orderId, amountPaise, occurredOn, method?, note?, clientToken, opsUserId, actorEmail }
 *   { kind: "refund", orderId, amountPaise, occurredOn, method?, reference?, reason, clientToken, opsUserId, actorEmail }
 *
 * A repeated request with the same clientToken (or Razorpay refund id) records once and answers
 * `duplicate: true`.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!isValidOpsServiceKey(req.headers[OPS_SERVICE_KEY_HEADER] as string | undefined)) {
    res.status(401).json({ error: "Unauthorized." })
    return
  }
  const body = (req.body ?? {}) as Record<string, any>
  if (!body.orderId || !body.opsUserId) {
    res.status(400).json({ error: "orderId and opsUserId are required." })
    return
  }
  /* Named fields only: nothing else in the body (a clock, say) reaches the service. */
  const common = {
    orderId: String(body.orderId),
    opsUserId: String(body.opsUserId),
    actorEmail: typeof body.actorEmail === "string" ? body.actorEmail : null,
    amountPaise: body.amountPaise,
    occurredOn: body.occurredOn,
    method: body.method,
    clientToken: body.clientToken,
  }
  try {
    if (body.kind === "collection") {
      res.status(200).json(await recordCollection({ ...common, note: body.note }))
      return
    }
    if (body.kind === "refund") {
      res.status(200).json(await recordRefund({ ...common, reference: body.reference, reason: body.reason }))
      return
    }
    res.status(400).json({ error: "kind is collection or refund." })
  } catch (error) {
    if (error instanceof PaymentEntryError) {
      res.status(error.status).json({ error: error.message, code: error.code })
      return
    }
    console.error("[ops/orders/payment] failed", error)
    res.status(500).json({ error: "Could not record that payment." })
  }
}
