import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { isValidOpsServiceKey, OPS_SERVICE_KEY_HEADER } from "../../../services/baker-portal/ops-service-auth"
import { addReconciliation, backfillEntities, compareData, listReconciliations, reviewBrand, runCosts, runMetrics, saveGeoSettings } from "../../../services/geo/admin"
import { attachScreenshot, captureAnswer, captureNoAnswer, closeCapture, correctMarket, startCapture, voidCapture } from "../../../services/geo/capture"
import { deleteKey, keyEvents, keyStatus, saveKey } from "../../../services/geo/keys"
import { createRun, planRun } from "../../../services/geo/plan"
import { addPrompt, addVersion, setPromptActive } from "../../../services/geo/questions"
import { cancelRun, runGeo } from "../../../services/geo/runner"
import { GeoError } from "../../../services/geo/types"
import { isMissingSchema } from "../../../services/seo/db"

/**
 * POST /ops/geo — every write (and the computed reads) of OPS → Search & AI → GEO. OPS reads the
 * `geo` tables itself. Same service key and operator ID as /ops/seo; every action is scoped to the
 * site it names.
 *
 *   settings_save   { siteId, geo }                                  settings.geo of that site
 *   prompt_add      { siteId, key, category, text, branded }         a new question (version 1)
 *   prompt_version  { siteId, promptId, text, branded?, repeats? }   new wording → version n+1
 *   prompt_toggle   { siteId, promptId, active }
 *   preview         { siteId, keys?, repeats?, retryOf?, requestIds?, provider?, model? }   requests, maximum cost, budget, blockers, warnings
 *   run             { …preview, clientToken, confirmedMaxCost }      reserve and queue; starts sending at once
 *   cancel          { siteId, runId }                                stop what has not been sent
 *   metrics         { siteId, runId }                                the run's numbers, from its answers
 *   brand_review    { siteId, requestId, value: brand|other, reason? } a person's verdict on one answer (kept; latest counts)
 *   backfill        { siteId, runId }                                give older answers the current brand verdict
 *   capture_start   { siteId, app, keys?, note? }                    a capture session for a consumer app (nothing sent, nothing spent)
 *   capture_save    { siteId, runId, key, answer, model?, observedAt?, searched?, sourcesStatus?, market?, sources?, note? }
 *   capture_none    { siteId, runId, key, reason, observedAt?, model? }   the app gave no usable answer (a coverage gap)
 *   market_correct  { siteId, requestId, value: in|elsewhere|unknown, reason }   a person's correction of a capture's market
 *   costs           { siteId, runId }                                reserved, held, recorded and provisional cost
 *   compare         { siteId }                                       latest run per engine and app, side by side (read-only)
 *   recon_add       { siteId, provider, periodStart, periodEnd, periodTz?: UTC|Asia/Kolkata, amountUsd (text, full precision), searchCalls?, provenance, note? }
 *   recon_list      { siteId }                                       provider figures beside what OPS recorded
 *   capture_attach  { siteId, requestId, key, contentType, bytes, sha256 }   record a screenshot OPS stored privately
 *   capture_void    { siteId, requestId, reason }                    void a mistaken capture (kept, recorded)
 *   capture_close   { siteId, runId }
 *   key_status      {}                                               per provider: server key, OPS key or none (last 4 only),
 *                                                                    plus who saved / replaced / removed keys and when
 *   key_save        { provider, key }                                check (free calls only), store sealed, log who
 *   key_delete      { provider }                                     remove the OPS key, log who
 *
 * A key sent to key_save is never logged, echoed or returned — only its last four characters.
 */

const UUID = /^[0-9a-f-]{36}$/i

const list = (v: unknown) => (Array.isArray(v) ? v.map(String).filter(Boolean) : null)

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!isValidOpsServiceKey(req.headers[OPS_SERVICE_KEY_HEADER] as string | undefined)) {
    res.status(401).json({ error: "Unauthorized." })
    return
  }
  const body = (req.body ?? {}) as Record<string, any>
  const opsUserId = String(body.opsUserId ?? "")
  if (!UUID.test(opsUserId)) {
    res.status(400).json({ error: "opsUserId is required." })
    return
  }
  const id = (field: string, label: string) => {
    const v = String(body[field] ?? "")
    if (!UUID.test(v)) throw new GeoError(`${label} is missing.`)
    return v
  }
  const planInput = () => {
    const requestIds = list(body.requestIds)
    if (requestIds?.some((r) => !UUID.test(r))) throw new GeoError("A request ID is not valid.")
    return {
      siteId: id("siteId", "siteId"),
      keys: list(body.keys),
      repeats: body.repeats == null || body.repeats === "" ? null : Number(body.repeats),
      retryOf: body.retryOf ? id("retryOf", "The run to retry") : null,
      requestIds,
      provider: body.provider ? String(body.provider) : null,
      model: body.model ? String(body.model) : null,
    }
  }

  try {
    switch (body.action) {
      case "settings_save":
        await saveGeoSettings(id("siteId", "siteId"), body.geo)
        res.json({ ok: true })
        return
      case "prompt_add":
        res.json(await addPrompt(id("siteId", "siteId"), body, opsUserId))
        return
      case "prompt_version":
        res.json(await addVersion(id("siteId", "siteId"), id("promptId", "The question"), body, opsUserId))
        return
      case "prompt_toggle":
        await setPromptActive(id("siteId", "siteId"), id("promptId", "The question"), Boolean(body.active))
        res.json({ ok: true })
        return
      case "preview": {
        const plan = await planRun(planInput())
        const { config, ...shown } = plan
        res.json({ ...shown, instruction: config?.instruction ?? null })
        return
      }
      case "run": {
        const out = await createRun({ ...planInput(), clientToken: String(body.clientToken ?? ""), confirmedMaxCost: Number(body.confirmedMaxCost), by: opsUserId })
        void runGeo().catch((e) => console.error(`[ops/geo] runner: ${e instanceof Error ? e.message : e}`))
        res.json(out)
        return
      }
      case "cancel":
        res.json(await cancelRun(id("siteId", "siteId"), id("runId", "The run"), opsUserId))
        return
      case "brand_review":
        await reviewBrand(id("siteId", "siteId"), id("requestId", "The answer"), body.value, body.reason, opsUserId)
        res.json({ ok: true })
        return
      case "backfill":
        res.json({ updated: await backfillEntities(id("siteId", "siteId"), id("runId", "The run")) })
        return
      case "metrics":
        res.json(await runMetrics(id("siteId", "siteId"), id("runId", "The run")))
        return
      case "capture_start":
        res.json(await startCapture(id("siteId", "siteId"), body, opsUserId))
        return
      case "capture_save":
        res.json(await captureAnswer(id("siteId", "siteId"), id("runId", "The capture session"), body, opsUserId))
        return
      case "capture_attach":
        res.json(await attachScreenshot(id("siteId", "siteId"), id("requestId", "The answer"), body, opsUserId))
        return
      case "capture_void":
        await voidCapture(id("siteId", "siteId"), id("requestId", "The answer"), body.reason, opsUserId)
        res.json({ ok: true })
        return
      case "capture_none":
        res.json(await captureNoAnswer(id("siteId", "siteId"), id("runId", "The capture session"), body, opsUserId))
        return
      case "market_correct":
        await correctMarket(id("siteId", "siteId"), id("requestId", "The answer"), body.value, body.reason, opsUserId)
        res.json({ ok: true })
        return
      case "costs":
        res.json(await runCosts(id("siteId", "siteId"), id("runId", "The run")))
        return
      case "compare":
        res.json(await compareData(id("siteId", "siteId")))
        return
      case "recon_add":
        res.json(await addReconciliation(id("siteId", "siteId"), body, opsUserId))
        return
      case "recon_list":
        res.json({ entries: await listReconciliations(id("siteId", "siteId")) })
        return
      case "capture_close":
        res.json(await closeCapture(id("siteId", "siteId"), id("runId", "The capture session")))
        return
      case "key_status":
        res.json({ keys: await keyStatus(), events: await keyEvents() })
        return
      case "key_save":
        res.json(await saveKey(String(body.provider ?? ""), body.key, opsUserId))
        return
      case "key_delete":
        await deleteKey(String(body.provider ?? ""), opsUserId)
        res.json({ ok: true })
        return
      default:
        res.status(400).json({ error: "Unknown action." })
    }
  } catch (e) {
    if (e instanceof GeoError) {
      res.status(400).json({ error: e.message })
      return
    }
    if (isMissingSchema(e)) {
      res.status(503).json({ error: "The GEO tables are not installed yet (backend migration 1730000000000-GeoEngine)." })
      return
    }
    /* The message only — never the body, which may carry an API key. */
    console.error(`[ops/geo] ${body.action}: ${e instanceof Error ? e.message : e}`)
    res.status(500).json({ error: "Something went wrong on the server." })
  }
}
