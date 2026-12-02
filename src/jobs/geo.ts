import type { ScheduledJobArgs, ScheduledJobConfig } from "@medusajs/medusa"

import { runExtractions } from "../services/geo/intel/ai-extract"
import { autoAnalyse } from "../services/geo/intel/auto"
import { runGeo } from "../services/geo/runner"
import { dispatchDue } from "../services/geo/schedule/service"
import { isMissingSchema } from "../services/seo/db"

/**
 * GEO Intelligence: every minute, send the benchmark requests that are due — runs someone started
 * with "Run now", retries waiting out their backoff, and (Sprint 3) the weekly schedule's run when
 * its window is open. The schedule is off unless a person enabled it; with nothing due each of these
 * is one cheap query and no API call.
 */
export default async function geoRunner({ container }: ScheduledJobArgs): Promise<void> {
  const logger = container.resolve("logger")
  try {
    const events = await dispatchDue().catch((e) => {
      if (!isMissingSchema(e)) logger.error(`[geo] schedule: ${e instanceof Error ? e.message : e}`)
      return []
    })
    for (const e of events) if (e.outcome !== "waiting") logger.info(`[geo] schedule ${e.window} ${e.provider}: ${e.outcome}${e.reason ? ` — ${e.reason}` : ""}`)
    const r = await runGeo()
    if (r?.sent) logger.info(`[geo] ${r.sent} request(s) processed`)
    /* Optional AI extraction: only extractions a person approved are queued; nothing else is sent. */
    const x = await runExtractions()
    if (x.sent) logger.info(`[geo] ${x.sent} answer(s) sent for AI extraction`)
    /* Free rule-based analysis of observations that have just settled (no provider is called). */
    const auto = await autoAnalyse().catch((e) => {
      if (!isMissingSchema(e)) logger.error(`[geo] auto-analysis: ${e instanceof Error ? e.message : e}`)
      return []
    })
    for (const e of auto) (e.outcome === "failed" ? logger.error : logger.info).call(logger, `[geo] auto-analysis ${e.outcome}: ${e.detail}`)
  } catch (error) {
    if (!isMissingSchema(error)) logger.error(`[geo] ${error instanceof Error ? error.message : error}`)
  }
}

export const config: ScheduledJobConfig = {
  name: "geo-runner",
  schedule: "* * * * *",
  data: {},
}
