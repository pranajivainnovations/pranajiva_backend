import type { ScheduledJobArgs, ScheduledJobConfig } from "@medusajs/medusa"

import { runExtractions } from "../services/geo/intel/ai-extract"
import { runGeo } from "../services/geo/runner"
import { isMissingSchema } from "../services/seo/db"

/**
 * GEO Intelligence: every minute, send the benchmark requests that are due — runs someone started
 * with "Run now" (and retries waiting out their backoff). There are no scheduled benchmark runs
 * yet (Sprint 3); with nothing queued this is one cheap query and no API call.
 */
export default async function geoRunner({ container }: ScheduledJobArgs): Promise<void> {
  const logger = container.resolve("logger")
  try {
    const r = await runGeo()
    if (r?.sent) logger.info(`[geo] ${r.sent} request(s) processed`)
    /* Optional AI extraction: only extractions a person approved are queued; nothing else is sent. */
    const x = await runExtractions()
    if (x.sent) logger.info(`[geo] ${x.sent} answer(s) sent for AI extraction`)
  } catch (error) {
    if (!isMissingSchema(error)) logger.error(`[geo] ${error instanceof Error ? error.message : error}`)
  }
}

export const config: ScheduledJobConfig = {
  name: "geo-runner",
  schedule: "* * * * *",
  data: {},
}
