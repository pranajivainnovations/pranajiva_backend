import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import {
  isValidOpsServiceKey,
  OPS_SERVICE_KEY_HEADER,
} from "../../../../services/baker-portal/ops-service-auth"
import { checkOrderPayment } from "../../../../services/orders/attention"

/**
 * POST /ops/orders/check-payment — ask Razorpay what happened to an order's online payment.
 *
 * The step OPS takes before asking a customer to pay again or cancelling: if the money already
 * arrived, the order is marked paid here (through markOrderPaid, the same reconciliation the
 * webhook uses) instead of the customer being asked twice. Records the result in the order's
 * follow-up history. Changes no order status otherwise.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!isValidOpsServiceKey(req.headers[OPS_SERVICE_KEY_HEADER] as string | undefined)) {
    res.status(401).json({ error: "Unauthorized." })
    return
  }
  const body = (req.body ?? {}) as { orderId?: string; opsUserId?: string }
  if (!body.orderId || !body.opsUserId) {
    res.status(400).json({ error: "orderId and opsUserId are required." })
    return
  }
  try {
    const result = await checkOrderPayment({ orderId: body.orderId, actor: body.opsUserId })
    res.status(200).json(result)
  } catch (error) {
    console.error("[ops/orders/check-payment] failed", error)
    res.status(500).json({ error: "Could not check that payment." })
  }
}
