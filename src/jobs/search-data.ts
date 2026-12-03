import type { ScheduledJobArgs, ScheduledJobConfig } from "@medusajs/medusa"

import { isMissingSchema } from "../services/seo/db"
import { runGa4Imports } from "../services/seo/ga4"
import { runSearchImports } from "../services/seo/search-data"

/**
 * Search performance (Sprint 3D): once a day, read Google Search Console and Bing Webmaster data for
 * the sites where a person turned the import on. Read-only calls; nothing in Google or Bing changes.
 * 02:10 UTC (07:40 IST): after the 01:00 technical audit, before the 03:00–04:20 jobs.
 * Sprint 6A: then GA4 daily aggregates (analytics.readonly) for sites where a person turned it on.
 */
export default async function searchData({ container }: ScheduledJobArgs): Promise<void> {
  const logger = container.resolve("logger")
  try {
    for (const r of await runSearchImports()) (r.ok ? logger.info : logger.warn).call(logger, `[seo-search] ${r.source}: ${r.detail}`)
  } catch (error) {
    if (!isMissingSchema(error)) logger.error(`[seo-search] ${error instanceof Error ? error.message : error}`)
  }
  try {
    for (const r of await runGa4Imports()) (r.ok ? logger.info : logger.warn).call(logger, `[seo-ga4] ${r.siteId}: ${r.detail}`)
  } catch (error) {
    if (!isMissingSchema(error)) logger.error(`[seo-ga4] ${error instanceof Error ? error.message : error}`)
  }
}

export const config: ScheduledJobConfig = {
  name: "seo-search-data",
  schedule: "10 2 * * *",
  data: {},
}
