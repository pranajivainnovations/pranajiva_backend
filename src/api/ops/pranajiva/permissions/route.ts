import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { isValidOpsServiceKey, OPS_SERVICE_KEY_HEADER } from "../../../../services/baker-portal/ops-service-auth"
import { grantPermission, PERMISSIONS, PermissionError, revokePermission, type Permission } from "../../../../services/ops-auth"

/**
 * POST /ops/pranajiva/permissions — grant or revoke an OPS permission (Settings → Permissions).
 * Body: { action: "grant" | "revoke", actorEmail, email, permission }. Rules in services/ops-auth.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!isValidOpsServiceKey(req.headers[OPS_SERVICE_KEY_HEADER] as string | undefined)) {
    res.status(401).json({ error: "Unauthorized." })
    return
  }
  const body = (req.body ?? {}) as Record<string, any>
  const permission = String(body.permission ?? "") as Permission
  if (!PERMISSIONS.some((p) => p.key === permission)) {
    res.status(400).json({ error: "Unknown permission." })
    return
  }
  const input = { actorEmail: String(body.actorEmail ?? ""), email: String(body.email ?? ""), permission }
  try {
    if (body.action === "grant") await grantPermission(input)
    else if (body.action === "revoke") await revokePermission(input)
    else {
      res.status(400).json({ error: "action must be grant or revoke." })
      return
    }
    res.json({ ok: true })
  } catch (error) {
    if (error instanceof PermissionError) {
      res.status(error.status).json({ error: error.message, code: error.code })
      return
    }
    console.error("[ops/pranajiva/permissions]", error instanceof Error ? error.message : error)
    res.status(500).json({ error: "That could not be saved. Nothing was changed." })
  }
}
