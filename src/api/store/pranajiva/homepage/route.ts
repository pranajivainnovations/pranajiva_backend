import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"
import type { EntityManager } from "typeorm"

import { homepageReady, publicHomepage } from "../../../../services/pranajiva/homepage"

/**
 * GET /store/pranajiva/homepage — the published homepage document (OPS → Homepage, Phase 2B).
 * GET /store/pranajiva/homepage?version=<uuid>&token=<preview token> — one exact version, for the
 * draft preview page. Without a valid, unexpired token only the published version is returned.
 *
 * Public and read-only. 404 when nothing is published yet (the storefront then uses its approved
 * defaults); 503 when the tables are missing or the read fails (it keeps its last good copy).
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const manager: EntityManager = req.scope.resolve("manager")
  const version = typeof req.query.version === "string" ? req.query.version : null
  const token = typeof req.query.token === "string" ? req.query.token.slice(0, 64) : null
  try {
    if (!(await homepageReady(manager))) {
      res.status(503).json({ error: "Homepage management is not set up on this server yet." })
      return
    }
    const page = await publicHomepage(manager, version, token)
    if (!page) {
      res.status(404).json({ error: version ? "No such homepage version." : "No homepage has been published yet." })
      return
    }
    /* A preview must show the latest save at once; the published page may be cached briefly. */
    res.setHeader("Cache-Control", version ? "no-store" : "public, max-age=60")
    if (version) res.setHeader("X-Robots-Tag", "noindex")
    res.json(page)
  } catch (error) {
    console.error("[store/pranajiva/homepage]", error instanceof Error ? error.message : error)
    res.status(503).json({ error: "The homepage settings are unavailable right now." })
  }
}
