import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { isValidOpsServiceKey, OPS_SERVICE_KEY_HEADER } from "../../../../services/baker-portal/ops-service-auth"
import { PermissionError } from "../../../../services/ops-auth"
import {
  adjustStock,
  recordCounts,
  recordReturn,
  savePackaging,
  saveVariantControls,
  setSwitch,
  StockError,
} from "../../../../services/stock"

/**
 * POST /ops/pranajiva/stock — finished-goods stock writes from OPS (Phase 1A). Planning only: nothing
 * here can affect whether a customer can order.
 *
 * Actions: counts (bulk count + verify), adjust, return, controls (levels, costs, promotion-only,
 * pause), packaging, switch (Offers / Stock tracking on or off). Each checks the named person's
 * permission and is audited (services/stock, services/ops-auth).
 */
const ACTIONS = ["counts", "adjust", "return", "controls", "packaging", "switch"] as const

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!isValidOpsServiceKey(req.headers[OPS_SERVICE_KEY_HEADER] as string | undefined)) {
    res.status(401).json({ error: "Unauthorized." })
    return
  }
  const body = (req.body ?? {}) as Record<string, any>
  const action = String(body.action ?? "")
  if (!(ACTIONS as readonly string[]).includes(action)) {
    res.status(400).json({ error: `action must be one of ${ACTIONS.join(", ")}.` })
    return
  }
  const actorEmail = String(body.actorEmail ?? "")

  try {
    switch (action) {
      case "counts":
        res.json(await recordCounts({ actorEmail, countId: String(body.countId ?? ""), counts: Array.isArray(body.counts) ? body.counts : [], note: body.note ?? null }))
        return
      case "adjust":
        res.json(await adjustStock({ actorEmail, variantId: String(body.variantId ?? ""), delta: Number(body.delta), reason: String(body.reason ?? ""), requestId: String(body.requestId ?? "") }))
        return
      case "return":
        res.json(await recordReturn({
          actorEmail, orderId: String(body.orderId ?? ""), variantId: String(body.variantId ?? ""), qty: Number(body.qty),
          outcome: body.outcome, note: body.note ?? null, resolvesId: body.resolvesId ?? null,
        }))
        return
      case "controls":
        await saveVariantControls({ actorEmail, variantId: String(body.variantId ?? ""), ...pick(body.controls) })
        res.json({ ok: true })
        return
      case "packaging":
        await savePackaging({ actorEmail, variantId: String(body.variantId ?? ""), items: Array.isArray(body.items) ? body.items : [] })
        res.json({ ok: true })
        return
      case "switch":
        if (body.key !== "offers" && body.key !== "stock") throw new StockError("bad_switch", "Unknown switch.")
        await setSwitch({ actorEmail, key: body.key, enabled: body.enabled === true })
        res.json({ ok: true })
        return
    }
  } catch (error) {
    if (error instanceof StockError || error instanceof PermissionError) {
      res.status((error as any).status ?? 400).json({ error: error.message, code: (error as any).code })
      return
    }
    console.error(`[ops/pranajiva/stock ${action}]`, error instanceof Error ? error.message : error)
    res.status(500).json({ error: "That could not be saved. Nothing was changed." })
  }
}

/** Only the known settings, so a request cannot write anything else. */
function pick(c: any) {
  const v = (x: unknown) => (x === undefined ? undefined : x === null || x === "" ? null : Number(x))
  return {
    promotionOnly: typeof c?.promotionOnly === "boolean" ? c.promotionOnly : undefined,
    salePaused: typeof c?.salePaused === "boolean" ? c.salePaused : undefined,
    targetStock: v(c?.targetStock),
    lowStockThreshold: v(c?.lowStockThreshold),
    processingPaise: v(c?.processingPaise),
    overheadPaise: v(c?.overheadPaise),
    wastagePercent: v(c?.wastagePercent),
  }
}
