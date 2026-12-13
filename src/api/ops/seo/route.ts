import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { isValidOpsServiceKey, OPS_SERVICE_KEY_HEADER } from "../../../services/baker-portal/ops-service-auth"
import { connectorKeyStatus, removeConnectorKey, saveConnectorKey } from "../../../services/seo/connector-keys"
import { ingestCrawlerBatch } from "../../../services/seo/crawlers"
import { isMissingSchema, SeoError } from "../../../services/seo/db"
import { freshnessView } from "../../../services/seo/freshness"
import { setSearchSource, syncSource } from "../../../services/seo/search-data"
import { auditGa4, ga4Settings, ga4Status, importGa4Csv, latestAudit, REPORTS as GA4_REPORTS, saveGa4Settings, setGa4Enabled, syncGa4 } from "../../../services/seo/ga4"
import { acquisitionView, conversionsView, excludeOrder, exclusionsView, reconciliationView, restoreOrder } from "../../../services/seo/business"
import { AttributionError, attributionView, recordManualAttribution } from "../../../services/orders/attribution"
import { addAlias, addWatch, archiveWatch, clustersView, competitorGaps, contentMap, decayView, discover, importDemand, internalLinks, keywordHistory, overlapView, performanceView, removeAlias, retireCluster, reviewCandidate, saveCluster, updateWatch, watchlistView } from "../../../services/seo/keywords"
import { queueContentChange, queueLinkChange, retryNow, scanNow, submitNow } from "../../../services/seo/indexnow"
import { muteFinding, saveSite, setSiteEnabled, startRun, unmuteFinding } from "../../../services/seo/monitor"

/**
 * POST /ops/seo — every write the OPS SEO Health screens make. OPS reads the `seo` tables itself.
 *
 *   run           { siteId }                     check a site now (runs in the background)
 *   site_save     { site: {...} }                add a site, or edit one (with site.id)
 *   site_enabled  { siteId, enabled }            include / leave out of the daily run
 *   mute          { siteId, fingerprint, note }  accept a finding; kept, not scored
 *   unmute        { siteId, fingerprint }
 *   indexnow_submit { siteId, urls[] }          check and send these pages to IndexNow now
 *   indexnow_retry  { siteId, urls?[] }         failed/skipped pages (all, or these) back in the queue, sent now
 *   indexnow_content { site, items[{path,reason}] } the OPS CMS published/unpublished/deleted Knowledge pages
 *   indexnow_scan   { siteId }                  compare the sitemap now instead of at the half-hour, then send
 *   connector_keys  { siteId }                  which reporting connectors have a key (last four only; never the key)
 *   connector_key_save   { siteId, connector, key }  seal and store a key after a free read-only check
 *   connector_key_delete { siteId, connector }
 *   search_source   { siteId, source, enabled } turn the daily Google/Bing import on or off
 *   search_sync     { siteId, source }          import now (read-only calls)
 *   crawler_ingest  { site, collector, batch, stats }  daily crawler aggregates from ops/crawler-collector (no opsUserId)
 *   ga4_status      { siteId }                  settings, connection state, last audit (read-only)
 *   ga4_settings_save { siteId, settings }      property / stream / measurement IDs (a property change turns the import off)
 *   ga4_enabled     { siteId, enabled }         daily GA4 import on/off (on needs a passing access check)
 *   ga4_audit       { siteId }                  read-only access / stream / event check, kept
 *   ga4_sync        { siteId }                  import now (read-only Data API calls)
 *   ga4_csv         { siteId, report, csv, note } dated manual file when the API is unavailable
 *   acquisition     { siteId, days }            6B channels, AI Assistant, sources, landing pages
 *   conversions     { siteId, days }            6C event counts, corporate enquiries
 *   reconciliation  { siteId, days }            6C GA4 purchases beside OPS orders
 *   order_exclusions { siteId }                 the test orders a person excluded (with restores)
 *   order_exclude   { siteId, displayId, reason } mark one order as a test (never automatic)
 *   order_restore   { siteId, exclusionId, note } count it again (recorded, nothing deleted)
 *   kw_performance  { siteId, engine, days, state, intent, language, branded, topic, watchlistOnly }  6F queries (one engine)
 *   kw_watchlist    { siteId, archived }        watched phrases with 7/28/90-day Google and Bing figures
 *   kw_watch_add / kw_watch_update / kw_watch_archive { siteId, ... }  follow, edit, archive (never deleted)
 *   kw_alias_add / kw_alias_remove { siteId, ... }  a person links or unlinks a variant
 *   kw_history      { siteId, object, id }      append-only change history
 *   kw_discover     { siteId, seed, topic, language, intent, days }  on-demand candidates (free, review-only)
 *   kw_review       { siteId, key, phrase, source, decision, note, targetUrl, actionType }  watch / reject / defer / propose
 *   kw_demand_import { siteId, source, note, periodFrom, periodTo, region, csv }  owner-supplied research rows
 *   kw_content_map / kw_clusters / kw_links / kw_decay / kw_overlap / kw_competitor_gaps { siteId, engine? }
 *   kw_cluster_save / kw_cluster_retire { siteId, ... }  human-confirmed groups
 */

const UUID = /^[0-9a-f-]{36}$/i

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!isValidOpsServiceKey(req.headers[OPS_SERVICE_KEY_HEADER] as string | undefined)) {
    res.status(401).json({ error: "Unauthorized." })
    return
  }
  const body = (req.body ?? {}) as Record<string, any>
  const opsUserId = String(body.opsUserId ?? "")
  /* The crawler collector is a server process, not a person: it alone sends no opsUserId (the service key is still required). */
  if (body.action !== "crawler_ingest" && !UUID.test(opsUserId)) {
    res.status(400).json({ error: "opsUserId is required." })
    return
  }
  const siteId = () => {
    const v = String(body.siteId ?? "")
    if (!UUID.test(v)) throw new SeoError("siteId is missing.")
    return v
  }

  try {
    switch (body.action) {
      case "run":
        res.json(await startRun(siteId(), "manual", opsUserId))
        return
      case "site_save":
        res.json(await saveSite((body.site ?? {}) as Record<string, unknown>, opsUserId))
        return
      case "site_enabled":
        await setSiteEnabled(siteId(), Boolean(body.enabled))
        res.json({ ok: true })
        return
      case "mute":
        await muteFinding(siteId(), String(body.fingerprint ?? ""), String(body.note ?? ""), opsUserId)
        res.json({ ok: true })
        return
      case "unmute":
        await unmuteFinding(siteId(), String(body.fingerprint ?? ""))
        res.json({ ok: true })
        return
      case "indexnow_submit":
        res.json(await submitNow(siteId(), Array.isArray(body.urls) ? body.urls.map(String) : [], opsUserId))
        return
      case "indexnow_retry":
        res.json(await retryNow(siteId(), Array.isArray(body.urls) && body.urls.length ? body.urls.map(String) : null, opsUserId))
        return
      case "indexnow_content":
        res.json(await queueContentChange(String(body.site ?? ""), Array.isArray(body.items) ? body.items : []))
        return
      case "indexnow_links":
        /* Approved ingredient-link changes from OPS (Sprint 8 Phase B): product pages and guides. */
        res.json(await queueLinkChange(String(body.site ?? ""), Array.isArray(body.items) ? body.items : []))
        return
      case "indexnow_scan":
        res.json(await scanNow(siteId(), opsUserId))
        return
      case "connector_keys":
        res.json(await connectorKeyStatus(siteId()))
        return
      case "connector_key_save":
        res.json(await saveConnectorKey(siteId(), body.connector, body.key, opsUserId))
        return
      case "freshness":
        res.json(await freshnessView(siteId()))
        return
      case "crawler_ingest":
        res.json(await ingestCrawlerBatch(body.site, body.collector, body.batch, body.stats))
        return
      case "search_source":
        res.json(await setSearchSource(siteId(), body.source, body.enabled, opsUserId))
        return
      case "search_sync":
        res.json(await syncSource(siteId(), body.source === "bing" ? "bing" : "google", "manual", opsUserId))
        return
      case "ga4_status": {
        const id = siteId()
        const s = await ga4Settings(id)
        res.json({ settings: { propertyId: s.propertyId, streamId: s.streamId, measurementId: s.measurementId, enabled: s.enabled, timeZone: s.timeZone, currency: s.currency, verifiedAt: s.verifiedAt }, status: await ga4Status(id), audit: await latestAudit(id), reports: Object.entries(GA4_REPORTS).map(([key, d]) => ({ key, columns: [...d.dims, ...d.metrics].join(","), note: d.note })) })
        return
      }
      case "ga4_settings_save":
        res.json(await saveGa4Settings(siteId(), (body.settings ?? {}) as Record<string, unknown>, opsUserId))
        return
      case "ga4_enabled":
        res.json(await setGa4Enabled(siteId(), body.enabled, opsUserId))
        return
      case "ga4_audit":
        res.json(await auditGa4(siteId(), opsUserId))
        return
      case "ga4_sync":
        res.json(await syncGa4(siteId(), "manual", opsUserId))
        return
      case "ga4_csv":
        res.json(await importGa4Csv(siteId(), { report: body.report, csv: body.csv, note: body.note }, opsUserId))
        return
      case "acquisition":
        res.json(await acquisitionView(siteId(), Number(body.days ?? 28)))
        return
      case "conversions":
        res.json(await conversionsView(siteId(), Number(body.days ?? 28)))
        return
      case "reconciliation":
        res.json(await reconciliationView(siteId(), Number(body.days ?? 28)))
        return
      case "attribution": {
        /* Orders by source (Sprint 8 Phase E): complete IST days ending yesterday. */
        const days = [7, 28, 90].includes(Number(body.days)) ? Number(body.days) : 28
        const today = new Date(Date.now() + 5.5 * 36e5)
        const to = new Date(today.getTime() - 864e5).toISOString().slice(0, 10)
        const from = new Date(today.getTime() - days * 864e5).toISOString().slice(0, 10)
        /* Optional product scope (Phase F): that product's variant ids, as OPS lists them. */
        const raw = body.variantIds
        if (raw !== undefined && (!Array.isArray(raw) || raw.length === 0 || raw.length > 50 || !raw.every((v) => typeof v === "string" && /^variant_[A-Za-z0-9]{6,40}$/.test(v))))
          throw new SeoError("variantIds must be 1–50 variant ids")
        res.json(await attributionView((await ga4Settings(siteId())).slug, from, to, raw === undefined ? null : (raw as string[])))
        return
      }
      case "order_attribution_record":
        try {
          res.json(await recordManualAttribution({ brand: (await ga4Settings(siteId())).slug, displayId: Number(body.displayId), evidence: body.evidence, note: body.note, touch: body.touch }, opsUserId))
        } catch (e) {
          if (e instanceof AttributionError) throw new SeoError(e.message)
          throw e
        }
        return
      case "order_exclusions":
        res.json(await exclusionsView(siteId()))
        return
      case "order_exclude":
        res.json(await excludeOrder(siteId(), { displayId: body.displayId, reason: body.reason }, opsUserId))
        return
      case "order_restore":
        res.json(await restoreOrder(siteId(), String(body.exclusionId ?? ""), body.note, opsUserId))
        return
      case "kw_performance":
        res.json(await performanceView(siteId(), { engine: body.engine, days: Number(body.days ?? 28), state: body.state, intent: body.intent, language: body.language, branded: body.branded, topic: body.topic, watchlistOnly: body.watchlistOnly === true }))
        return
      case "kw_watchlist":
        res.json(await watchlistView(siteId(), body.archived === true))
        return
      case "kw_watch_add":
        res.json(await addWatch(siteId(), (body.watch ?? {}) as Record<string, unknown>, opsUserId))
        return
      case "kw_watch_update":
        res.json(await updateWatch(siteId(), String(body.id ?? ""), (body.watch ?? {}) as Record<string, unknown>, opsUserId))
        return
      case "kw_watch_archive":
        res.json(await archiveWatch(siteId(), String(body.id ?? ""), body.note, opsUserId))
        return
      case "kw_alias_add":
        res.json(await addAlias(siteId(), String(body.watchId ?? ""), body.phrase, opsUserId))
        return
      case "kw_alias_remove":
        res.json(await removeAlias(siteId(), String(body.id ?? ""), opsUserId))
        return
      case "kw_history":
        res.json(await keywordHistory(siteId(), String(body.object ?? ""), String(body.id ?? "")))
        return
      case "kw_discover":
        res.json(await discover(siteId(), { seed: body.seed, topic: body.topic, language: body.language, intent: body.intent, days: Number(body.days ?? 28), max: Number(body.max ?? 60) }))
        return
      case "kw_review":
        res.json(await reviewCandidate(siteId(), body as Record<string, unknown>, opsUserId))
        return
      case "kw_demand_import":
        res.json(await importDemand(siteId(), body as Record<string, unknown>, opsUserId))
        return
      case "kw_content_map":
        res.json(await contentMap(siteId()))
        return
      case "kw_clusters":
        res.json(await clustersView(siteId()))
        return
      case "kw_cluster_save":
        res.json(await saveCluster(siteId(), (body.cluster ?? {}) as Record<string, unknown>, opsUserId))
        return
      case "kw_cluster_retire":
        res.json(await retireCluster(siteId(), String(body.id ?? ""), body.note, opsUserId))
        return
      case "kw_links":
        res.json(await internalLinks(siteId()))
        return
      case "kw_decay":
        res.json(await decayView(siteId(), body.engine === "bing" ? "bing" : "google"))
        return
      case "kw_overlap":
        res.json(await overlapView(siteId(), body.engine === "bing" ? "bing" : "google"))
        return
      case "kw_competitor_gaps":
        res.json(await competitorGaps(siteId()))
        return
      case "connector_key_delete":
        await removeConnectorKey(siteId(), body.connector, opsUserId)
        res.json({ ok: true })
        return
      default:
        res.status(400).json({ error: "Unknown action." })
    }
  } catch (e) {
    if (e instanceof SeoError) {
      res.status(400).json({ error: e.message })
      return
    }
    if (isMissingSchema(e)) {
      res.status(503).json({ error: String(body.action).startsWith("indexnow") ? "The IndexNow tables are not installed yet (backend migration 1729900000000-IndexNow)." : String(body.action).startsWith("kw_") ? "The keyword tables are not installed yet (backend migration 1732100000000-KeywordIntel)." : /^(ga4|acquisition|conversions|reconciliation|order_)/.test(String(body.action)) ? "The GA4 tables are not installed yet (backend migration 1732000000000-Ga4Import)." : "The SEO monitor tables are not installed yet (backend migration 1729700000000-SeoMonitor)." })
      return
    }
    console.error(`[ops/seo] ${body.action}: ${e instanceof Error ? e.message : e}`)
    res.status(500).json({ error: "Something went wrong on the server." })
  }
}
