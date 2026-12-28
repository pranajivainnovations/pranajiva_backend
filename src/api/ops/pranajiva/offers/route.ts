import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { isValidOpsServiceKey, OPS_SERVICE_KEY_HEADER } from "../../../../services/baker-portal/ops-service-auth"
import {
  createDraft,
  getOfferSettings,
  marginCheck,
  publish,
  report,
  saveDraft,
  saveOfferSettings,
  setStatus,
  simulate,
} from "../../../../services/offers/admin"
import { validateRules, type OfferRules } from "../../../../services/offers/catalogue"
import { OfferError } from "../../../../services/offers/store"
import { PermissionError } from "../../../../services/ops-auth"
import { getOrdersDbPool } from "../../../../services/orders/db"

/**
 * POST /ops/pranajiva/offers — campaign writes and checks from OPS (Promotions & Offers).
 *
 * OPS reads campaigns straight from the database to display them; everything that changes one comes
 * here, so the permission checks and the audit log cannot be gone round. Every call names the person
 * (actorEmail), checked against OPS users and permissions in services/ops-auth.
 *
 * Actions: create, save, publish, pause, resume, end, margin, simulate, report, settings, save_settings.
 */
const ACTIONS = ["create", "save", "publish", "pause", "resume", "end", "margin", "simulate", "report", "settings", "save_settings"] as const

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
  const id = String(body.id ?? "")

  try {
    switch (action) {
      case "create":
        res.json(await createDraft({ actorEmail, ref: String(body.ref ?? ""), settings: body.settings ?? {}, rules: body.rules }))
        return
      case "save":
        await saveDraft({ actorEmail, id, settings: body.settings ?? {}, rules: body.rules })
        res.json({ ok: true })
        return
      case "publish":
        res.json(await publish({ actorEmail, id, overrideNote: body.overrideNote ?? null, acknowledgeHighDiscount: body.acknowledgeHighDiscount === true }))
        return
      case "pause":
      case "resume":
      case "end":
        await setStatus({ actorEmail, id, to: action === "pause" ? "paused" : action === "resume" ? "live" : "ended" })
        res.json({ ok: true })
        return
      case "margin": {
        const problems = validateRules(body.rules)
        if (problems.length) {
          res.json({ problems, margin: null })
          return
        }
        const ship = body.estShippingPaise === null || body.estShippingPaise === undefined ? null : Number(body.estShippingPaise)
        res.json({ problems: [], margin: await marginCheck(body.rules as OfferRules, ship, getOrdersDbPool()) })
        return
      }
      case "simulate":
        res.json(
          await simulate({
            id,
            items: Array.isArray(body.items) ? body.items : [],
            signedIn: Boolean(body.signedIn),
            paymentMethod: body.paymentMethod ?? null,
            deliveryPaise: body.deliveryPaise === null || body.deliveryPaise === undefined ? null : Number(body.deliveryPaise),
          })
        )
        return
      case "settings":
        res.json(await getOfferSettings())
        return
      case "save_settings":
        res.json(await saveOfferSettings({ actorEmail, highDiscountWarnBps: Number(body.highDiscountWarnBps) }))
        return
      case "report":
        res.json(await report(id))
        return
    }
  } catch (error) {
    if (error instanceof OfferError || error instanceof PermissionError) {
      res.status((error as any).status ?? 400).json({ error: error.message, code: (error as any).code })
      return
    }
    console.error(`[ops/pranajiva/offers ${action}]`, error instanceof Error ? error.message : error)
    res.status(500).json({ error: "That could not be saved. Nothing was changed." })
  }
}
