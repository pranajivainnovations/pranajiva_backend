import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"

import { isValidOpsServiceKey, OPS_SERVICE_KEY_HEADER } from "../../../services/baker-portal/ops-service-auth"
import { addReconciliation, backfillEntities, compareData, listReconciliations, reviewBrand, runCosts, runMetrics, saveGeoSettings } from "../../../services/geo/admin"
import { attachScreenshot, captureAnswer, captureNoAnswer, closeCapture, correctMarket, startCapture, voidCapture } from "../../../services/geo/capture"
import { deleteKey, keyEvents, keyStatus, saveKey } from "../../../services/geo/keys"
import { createRun, planRun, type RunPurpose } from "../../../services/geo/plan"
import { addPrompt, addVersion, setPromptActive } from "../../../services/geo/questions"
import { cancelRun, runGeo } from "../../../services/geo/runner"
import { sourceDetail, sourceReview } from "../../../services/geo/source-review"
import { distributionView, linkAsset, unlinkAsset } from "../../../services/geo/distribution"
import { addExternalStep, confirmExternal, externalProposals, externalSteps } from "../../../services/geo/external-work"
import { addReadinessItem, readinessHistory, readinessView, recordFindings, retireReadinessItem, updateReadinessItem } from "../../../services/geo/readiness"
import { addConnected, checkPresence, correctPresence, createPresence, exportCsv, importCsv, presenceDetail, presenceView, previewCsv, setPresenceStatus, updatePresence } from "../../../services/geo/presence"
import { listExtractions, previewExtraction, runExtractions, saveAiSettings, startExtraction } from "../../../services/geo/intel/ai-extract"
import {
  analyse,
  approveSnapshot,
  claimsView,
  competitorsView,
  decideDiscovered,
  decideOpportunity,
  factsView,
  generate,
  importCatalogue,
  opportunitiesView,
  coverageView,
  opportunityHistory,
  reviewClaim,
  saveCompetitor,
  saveFact,
  scopeRuns,
  setCompetitorStatus,
  setSourceLabel,
  sourcesView,
} from "../../../services/geo/intel/service"
import { designateRun, disableSchedule, enableSchedule, saveSchedule, scheduleView } from "../../../services/geo/schedule/service"
import { getTrendSnapshot, listTrendSnapshots, snapshotTrends, trendsView } from "../../../services/geo/trends"
import { closeSet, createValidationSet, labelItem, listValidationSets, validationReport } from "../../../services/geo/validation"
import { alertsView, saveAlertSettings, setAlertStatus } from "../../../services/geo/alerts"
import { listWeeklySnapshots, snapshotWeekly, weeklyReport } from "../../../services/geo/weekly"
import { createIntervention, interventionDetail, interventionsView, refreshBaseline, setStatus as setInterventionStatus, updateDetails, updateScope } from "../../../services/geo/interventions"
import { interventionProposals } from "../../../services/geo/intervention-proposals"
import { refsView, setRef } from "../../../services/geo/intervention-links"
import { verificationChecks } from "../../../services/geo/intervention-verify"
import { freezeEvaluation, impactView, WINDOWS } from "../../../services/geo/intervention-impact"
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
 *
 *   Stage 3 — intelligence on stored answers (rule-based; nothing is sent to a provider, nothing published):
 *   intel_scope     { siteId }                                       the baseline runs (largest run per engine / app)
 *   intel_analyse   { siteId, runIds? }                              analyse stored answers (idempotent per run, roster, snapshot)
 *   competitors     { siteId, runId? }                               roster, candidates, discovered names, share of voice
 *   competitor_save { siteId, id?, name, category?, domains?, aliases?, evidence? }
 *   competitor_status { siteId, competitorId, status, note }         to_verify | active (approval) | inactive | rejected
 *   discovered      { siteId, name, decision: candidate|reject, category?, note? }
 *   sources         { siteId, runId? }                               cited websites and pages, cited vs retrieved-only
 *   source_label    { siteId, host, label, affiliation?, note? }       kind of website + who it belongs to (a change needs a reason)
 *   source_review   { siteId }                                       5A: cited websites to review, ranked, in separate groups
 *   source_detail   { siteId, host }                                 one website: counts, history, labels over time, register, opportunities
 *
 *   External presence register (5B) — manual entry and review only; nothing is fetched, edited or sent:
 *   presences             { siteId }                                 entries, channel checklist, connected accounts not yet added
 *   presence              { siteId, presenceId }                     one entry with its checks, comparisons and AI citations
 *   presence_create       { siteId, channel?, url? | entityId, displayName, kind?, sourceType?, affiliation?, disclosure?, linksToSite?, topics?, productIds?, publishedOn?, note?, confirmOwned? }
 *   presence_connected    { siteId, accountId }                      add a connected Instagram account / Facebook Page as official
 *   presence_check        { siteId, presenceId, access, evidenceUrl?, excerpt?, checkedAt?, identity?, productFactKey?, linksToSite?, note? }
 *   presence_correct      { siteId, presenceId, field, result, note, evidenceUrl? }
 *   presence_status       { siteId, presenceId, status, note? }
 *   presence_update       { siteId, presenceId, …details, reason? }
 *   presence_csv_preview  { siteId, csv }                            validate and de-duplicate; adds nothing
 *   presence_csv_import   { siteId, csv, digest }                    add exactly the previewed rows, as proposed
 *   presence_csv_export   { siteId }
 *   distribution          { siteId }                                 5C: published content, its links, per-platform state, suggestions
 *   asset_link            { siteId, assetKind, assetKey, targetKind, targetKey, targetLabel?, handle?, note? }
 *   asset_unlink          { siteId, linkId, note? }                  the link is kept, stamped as removed
 *   external_proposals    { siteId }                                 5D: the Sprint 5 groups split for an owner to confirm
 *   external_confirm      { siteId, key, audience, signal, channel?, title?, plan?, opportunityIds?, ownerId?, targetDate?, priority? }
 *   external_steps        { siteId, interventionId }
 *   external_step         { siteId, interventionId, step, at?, organisation?, evidenceUrl?, presenceId?, dueOn?, note }
 *   readiness             { siteId }  — readiness & pending actions (derived statuses re-checked and changes recorded)
 *   readiness_history     { siteId, itemId }
 *   readiness_update      { siteId, itemId, ownerId?, dueOn?, nextAction?, boardTaskId?, note?, link?, priority?, status? (manual items), statusDetail?, changeNote? }
 *   readiness_add         { siteId, area, title, priority?, status?, statusDetail?, ownerId?, dueOn?, nextAction?, boardTaskId?, note?, link? }
 *   readiness_retire      { siteId, itemId, note }  — person-added items only
 *   readiness_findings    { siteId, family: "content_gaps", findings: [{ key, title, status, priority, detail, nextAction, link }] }
 *                         — the complete current set from OPS (Sprint 8 Phase C); advisory, nothing is sent
 *   facts           { siteId }                                       facts, snapshots
 *   fact_save       { siteId, key, type, label, value, status, scope?, keywords?, sourceUrl?, sourceNote?, asOf? }
 *   facts_import    { siteId }                                       products, prices, shipping from the site's own feed
 *   snapshot_approve { siteId, note? }                               freeze the facts (claims are judged against it)
 *   claims          { siteId, runId? }                               statements about the brand, with verdicts
 *   claim_review    { siteId, claimId, verdict, rationale, evidenceUrl? }
 *   opps_generate   { siteId }                                       recommended tasks from the latest analyses
 *   opps            { siteId }
 *   opp_decide      { siteId, opportunityId, status, note? }
 *   opp_history     { siteId, opportunityId }                        each week's evidence for one task
 *   coverage        { siteId }                                       per question: intent, searches, best page, coverage class
 *   weekly          { siteId }                                       the consolidated weekly report (live)
 *   weekly_freeze   { siteId, reason? }                              freeze it (later revisions need a reason)
 *   weekly_snapshots { siteId }
 *   alerts          { siteId }                                       alerts, settings, and a live preview while off
 *   alert_settings  { siteId, enabled?, thresholds? }
 *   alert_status    { siteId, alertId, status, note? }               acknowledge or resolve
 *   interventions          { siteId }                                     the improvements register (Sprint 4)
 *   intervention           { siteId, interventionId }                     one, with links, history and frozen evidence
 *   intervention_create    { siteId, title, actionType, priority, targets, opportunityIds, plan, expectedOutcome, ownerId, targetDate }
 *   intervention_details   { siteId, interventionId, title?, plan?, expectedOutcome?, ownerId?, targetDate?, priority?, note? }
 *   intervention_scope     { siteId, interventionId, actionType?, targets?, link?, unlink?, note? }  (reason needed once approved)
 *   intervention_status    { siteId, interventionId, status, note?, implementedAt?, changeSummary?, revision?, affectedUrls?, reopen?, rollback? }
 *   intervention_baseline  { siteId, interventionId, reason }               freeze a fresh baseline before the change
 *   intervention_proposals { siteId }                                    4A review queue (proposals only; nothing is created)
 *   intervention_refs      { siteId, interventionId }                    Research / CMS / Catalogue / Board / website links, live
 *   intervention_ref       { siteId, interventionId, kind, remove?, key?, … }  link or unlink one (checked against its source)
 *   intervention_checks    { siteId, interventionId }                    is the change on the live page (stored crawl data only)
 *   intervention_impact    { siteId, interventionId }                    7/14/28-day comparison, worked out now + frozen ones
 *   intervention_freeze    { siteId, interventionId, window, reason? }   freeze a window that is over (again only with a reason)
 *
 *   Optional paid AI extraction (off by default; its own caps, counted inside the monthly cap):
 *   ai_settings     { siteId, enabled, model, monthlyCapUsd, runCapUsd, maxOutputTokens }
 *   ai_preview      { siteId, runId }                                maximum cost and blockers; sends nothing
 *   ai_start        { siteId, runId, clientToken, confirmedMaxCost } reserve and queue (a person's approval)
 *   ai_list         { siteId }
 *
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
      /* Validated by planRun: exploration, smoke or weekly. "scheduled" is never taken from a request. */
      purpose: body.purpose ? (String(body.purpose) as RunPurpose) : null,
      observationWindow: body.observationWindow ? String(body.observationWindow) : null,
      allowDuplicate: body.allowDuplicate === true,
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
      case "intel_scope":
        res.json({ runs: await scopeRuns(id("siteId", "siteId")) })
        return
      case "intel_analyse": {
        const runIds = list(body.runIds)
        if (runIds?.some((r) => !UUID.test(r))) throw new GeoError("A run ID is not valid.")
        res.json(await analyse(id("siteId", "siteId"), runIds, opsUserId))
        return
      }
      case "competitors":
        res.json(await competitorsView(id("siteId", "siteId"), body.runId ? id("runId", "The run") : null))
        return
      case "competitor_save":
        if (body.id && !UUID.test(String(body.id))) throw new GeoError("The competitor is not valid.")
        res.json(await saveCompetitor(id("siteId", "siteId"), body, opsUserId))
        return
      case "competitor_status":
        await setCompetitorStatus(id("siteId", "siteId"), id("competitorId", "The competitor"), body.status, body.note, opsUserId)
        res.json({ ok: true })
        return
      case "discovered":
        res.json(await decideDiscovered(id("siteId", "siteId"), body, opsUserId))
        return
      case "sources":
        res.json(await sourcesView(id("siteId", "siteId"), body.runId ? id("runId", "The run") : null))
        return
      case "source_label":
        await setSourceLabel(id("siteId", "siteId"), body.host, body.label, body.note, opsUserId, body.affiliation)
        res.json({ ok: true })
        return
      case "source_review":
        res.json(await sourceReview(id("siteId", "siteId")))
        return
      case "source_detail":
        res.json(await sourceDetail(id("siteId", "siteId"), body.host))
        return
      case "presences":
        res.json(await presenceView(id("siteId", "siteId")))
        return
      case "presence":
        res.json(await presenceDetail(id("siteId", "siteId"), id("presenceId", "The entry")))
        return
      case "presence_create":
        res.json(await createPresence(id("siteId", "siteId"), body, opsUserId))
        return
      case "presence_connected":
        res.json(await addConnected(id("siteId", "siteId"), id("accountId", "The account"), opsUserId))
        return
      case "presence_check":
        res.json(await checkPresence(id("siteId", "siteId"), id("presenceId", "The entry"), body, opsUserId))
        return
      case "presence_correct":
        res.json(await correctPresence(id("siteId", "siteId"), id("presenceId", "The entry"), body, opsUserId))
        return
      case "presence_status":
        res.json(await setPresenceStatus(id("siteId", "siteId"), id("presenceId", "The entry"), body, opsUserId))
        return
      case "presence_update":
        res.json(await updatePresence(id("siteId", "siteId"), id("presenceId", "The entry"), body, opsUserId))
        return
      case "presence_csv_preview":
        res.json(await previewCsv(id("siteId", "siteId"), body.csv))
        return
      case "presence_csv_import":
        res.json(await importCsv(id("siteId", "siteId"), body.csv, body.digest, opsUserId))
        return
      case "presence_csv_export": {
        const v = await presenceView(id("siteId", "siteId"))
        res.json({ csv: exportCsv(v.entries) })
        return
      }
      case "distribution":
        res.json(await distributionView(id("siteId", "siteId")))
        return
      case "asset_link":
        res.json(await linkAsset(id("siteId", "siteId"), body, opsUserId))
        return
      case "asset_unlink":
        res.json(await unlinkAsset(id("siteId", "siteId"), body.linkId, body.note, opsUserId))
        return
      case "external_proposals":
        res.json(await externalProposals(id("siteId", "siteId")))
        return
      case "external_confirm":
        res.json(await confirmExternal(id("siteId", "siteId"), body, opsUserId))
        return
      case "external_steps":
        res.json(await externalSteps(id("siteId", "siteId"), id("interventionId", "The improvement")))
        return
      case "external_step":
        res.json(await addExternalStep(id("siteId", "siteId"), id("interventionId", "The improvement"), body, opsUserId))
        return
      case "readiness":
        res.json(await readinessView(id("siteId", "siteId")))
        return
      case "readiness_history":
        res.json({ events: await readinessHistory(id("siteId", "siteId"), id("itemId", "The item")) })
        return
      case "readiness_update":
        res.json(await updateReadinessItem(id("siteId", "siteId"), id("itemId", "The item"), body, opsUserId))
        return
      case "readiness_add":
        res.json(await addReadinessItem(id("siteId", "siteId"), body, opsUserId))
        return
      case "readiness_retire":
        res.json(await retireReadinessItem(id("siteId", "siteId"), id("itemId", "The item"), body.note, opsUserId))
        return
      case "readiness_findings":
        res.json(await recordFindings(id("siteId", "siteId"), body.family, body.findings, opsUserId))
        return
      case "facts":
        res.json(await factsView(id("siteId", "siteId")))
        return
      case "fact_save":
        res.json(await saveFact(id("siteId", "siteId"), body, opsUserId))
        return
      case "facts_import":
        res.json(await importCatalogue(id("siteId", "siteId"), opsUserId))
        return
      case "snapshot_approve":
        res.json(await approveSnapshot(id("siteId", "siteId"), body.note, opsUserId))
        return
      case "claims":
        res.json(await claimsView(id("siteId", "siteId"), body.runId ? id("runId", "The run") : null))
        return
      case "claim_review":
        await reviewClaim(id("siteId", "siteId"), id("claimId", "The claim"), body, opsUserId)
        res.json({ ok: true })
        return
      case "opps_generate":
        res.json(await generate(id("siteId", "siteId"), opsUserId))
        return
      case "opps":
        res.json(await opportunitiesView(id("siteId", "siteId")))
        return
      case "coverage":
        res.json(await coverageView(id("siteId", "siteId")))
        return
      case "weekly":
        res.json(await weeklyReport(id("siteId", "siteId")))
        return
      case "weekly_freeze":
        res.json(await snapshotWeekly(id("siteId", "siteId"), body.reason, opsUserId))
        return
      case "weekly_snapshots":
        res.json({ snapshots: await listWeeklySnapshots(id("siteId", "siteId")) })
        return
      case "interventions":
        res.json(await interventionsView(id("siteId", "siteId")))
        return
      case "intervention":
        res.json(await interventionDetail(id("siteId", "siteId"), id("interventionId", "The improvement")))
        return
      case "intervention_create":
        res.json(await createIntervention(id("siteId", "siteId"), body, opsUserId))
        return
      case "intervention_details":
        res.json(await updateDetails(id("siteId", "siteId"), id("interventionId", "The improvement"), body, opsUserId))
        return
      case "intervention_scope":
        res.json(await updateScope(id("siteId", "siteId"), id("interventionId", "The improvement"), body, opsUserId))
        return
      case "intervention_status":
        res.json(await setInterventionStatus(id("siteId", "siteId"), id("interventionId", "The improvement"), body, opsUserId))
        return
      case "intervention_baseline":
        res.json(await refreshBaseline(id("siteId", "siteId"), id("interventionId", "The improvement"), body.reason, opsUserId))
        return
      case "intervention_proposals":
        res.json(await interventionProposals(id("siteId", "siteId")))
        return
      case "intervention_refs":
        res.json(await refsView(id("siteId", "siteId"), id("interventionId", "The improvement")))
        return
      case "intervention_ref":
        res.json(await setRef(id("siteId", "siteId"), id("interventionId", "The improvement"), body, opsUserId))
        return
      case "intervention_checks":
        res.json(await verificationChecks(id("siteId", "siteId"), id("interventionId", "The improvement")))
        return
      case "intervention_impact":
        res.json(await impactView(id("siteId", "siteId"), id("interventionId", "The improvement")))
        return
      case "intervention_freeze": {
        const n = Number(body.window)
        if (!(WINDOWS as readonly number[]).includes(n)) throw new GeoError("Windows are 7, 14 and 28 days.")
        const sid = id("siteId", "siteId")
        const iid = id("interventionId", "The improvement")
        const view = await impactView(sid, iid)
        const w = view.windows.find((x) => x.window === n)
        if (!w?.live) throw new GeoError("The change is not live yet.")
        if (new Date().toISOString().slice(0, 10) < w.due) throw new GeoError(`The ${n}-day window is not over until ${w.due}.`)
        const reason = String(body.reason ?? "").trim().slice(0, 500)
        if (view.frozen.some((f) => f.milestone === `day${n}`) && !reason) throw new GeoError("It is already frozen; say why it is evaluated again (the first stays).")
        res.json(await freezeEvaluation(sid, iid, n, reason || "Frozen by hand", opsUserId))
        return
      }
      case "alerts":
        res.json(await alertsView(id("siteId", "siteId")))
        return
      case "alert_settings":
        res.json(await saveAlertSettings(id("siteId", "siteId"), body, opsUserId))
        return
      case "alert_status":
        await setAlertStatus(id("siteId", "siteId"), id("alertId", "The alert"), body.status, body.note, opsUserId)
        res.json({ ok: true })
        return
      case "opp_history":
        res.json({ history: await opportunityHistory(id("siteId", "siteId"), id("opportunityId", "The task")) })
        return
      case "opp_decide":
        await decideOpportunity(id("siteId", "siteId"), id("opportunityId", "The task"), body.status, body.note, opsUserId)
        res.json({ ok: true })
        return
      case "ai_settings":
        res.json(await saveAiSettings(id("siteId", "siteId"), body, opsUserId))
        return
      case "ai_preview":
        res.json(await previewExtraction(id("siteId", "siteId"), id("runId", "The run")))
        return
      case "ai_start": {
        const out = await startExtraction(id("siteId", "siteId"), id("runId", "The run"), String(body.clientToken ?? ""), Number(body.confirmedMaxCost), opsUserId)
        void runExtractions().catch((e) => console.error(`[ops/geo] extractor: ${e instanceof Error ? e.message : e}`))
        res.json(out)
        return
      }
      case "ai_list":
        res.json({ extractions: await listExtractions(id("siteId", "siteId")) })
        return
      /* ── Sprint 3A: weekly schedule (off by default) ── */
      case "schedule":
        res.json(await scheduleView(id("siteId", "siteId")))
        return
      case "schedule_save":
        res.json(await saveSchedule(id("siteId", "siteId"), body, opsUserId))
        return
      case "schedule_enable":
        res.json(await enableSchedule(id("siteId", "siteId"), { version: body.version, scopeHash: body.scopeHash }, opsUserId))
        return
      case "schedule_disable":
        res.json(await disableSchedule(id("siteId", "siteId"), body.reason, opsUserId))
        return
      case "run_purpose":
        res.json(await designateRun(id("siteId", "siteId"), id("runId", "The run"), { purpose: body.purpose, window: body.window, note: body.note }, opsUserId))
        return
      /* ── Sprint 3B: trends, frozen reports, independent accuracy checks ── */
      case "trends":
        res.json(await trendsView(id("siteId", "siteId")))
        return
      case "trend_snapshot":
        res.json(await snapshotTrends(id("siteId", "siteId"), body.reason, opsUserId))
        return
      case "trend_snapshots":
        res.json({ snapshots: await listTrendSnapshots(id("siteId", "siteId")) })
        return
      case "trend_snapshot_get":
        res.json(await getTrendSnapshot(id("siteId", "siteId"), id("snapshotId", "The report")))
        return
      case "validation_create":
        res.json(await createValidationSet(id("siteId", "siteId"), { runIds: body.runIds, name: body.name }, opsUserId))
        return
      case "validation_sets":
        res.json({ sets: await listValidationSets(id("siteId", "siteId")) })
        return
      case "validation_get":
        res.json(await validationReport(id("siteId", "siteId"), id("setId", "The check")))
        return
      case "validation_label":
        res.json(await labelItem(id("siteId", "siteId"), id("setId", "The check"), body, opsUserId))
        return
      case "validation_close":
        res.json(await closeSet(id("siteId", "siteId"), id("setId", "The check"), opsUserId))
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
