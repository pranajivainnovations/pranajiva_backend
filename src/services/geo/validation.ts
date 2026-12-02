import { seoDb } from "../seo/db"
import { EXTRACTOR_VERSION } from "./intel/entities"
import { GENERATOR_VERSION, matchPages } from "./intel/opportunities"
import { resolvedSlots } from "./observations"
import { GeoError } from "./types"

/**
 * Sprint 3B — an independent accuracy check of the rules on FRESH answers. rules-v2 was tuned on the
 * two baselines, so its reported accuracy there is in-sample; this measures it on weekly answers it
 * has never seen.
 *
 *   set      a frozen sample: every non-branded answer of the chosen weekly runs, each name the
 *            current rules found in it (competitor, candidate or discovered), and the page the rules
 *            would target for each non-branded question. The rule versions are recorded and the
 *            sample cannot change afterwards.
 *   labels   a person's verdicts, append-only (the latest per item counts): a name is correct,
 *            garbled, ambiguous identity, irrelevant category or not an entity; a page is correct,
 *            the wrong page or should be a new page; a brand the rules missed is added to its answer.
 *            Raw answers are never touched, and an unverified name is not called fictional.
 *   close    freezes the labels. A closed set is the holdout for judging the NEXT rules version:
 *            close it before tuning, so the next version cannot be fitted to it.
 */

const MENTION = ["correct", "garbled", "ambiguous", "irrelevant", "not_entity"] as const
const PAGE = ["correct", "wrong_page", "should_be_new"] as const

export interface ValidationItem {
  key: string
  kind: "mention" | "page" | "answer"
  requestId?: string
  runId?: string
  provider?: string
  promptKey: string
  question?: string
  name?: string
  entityType?: string
  quote?: string | null
  target?: string | null
  confidence?: number | null
}

const UUID = /^[0-9a-f-]{36}$/i

export async function createValidationSet(siteId: string, input: { runIds?: unknown; name?: unknown }, by: string) {
  const runIds = Array.isArray(input.runIds) ? input.runIds.map(String).filter((r) => UUID.test(r)) : []
  if (!runIds.length) throw new GeoError("Choose the weekly runs to check.")
  const { rows: runs } = await seoDb().query(`SELECT id, purpose, config->>'provider' AS provider FROM geo.runs WHERE site_id = $1 AND id = ANY($2)`, [siteId, runIds])
  if (runs.length !== runIds.length) throw new GeoError("A chosen run was not found.")
  const notFresh = runs.filter((r) => r.purpose !== "weekly")
  if (notFresh.length)
    throw new GeoError(`The check needs fresh weekly answers; ${notFresh.map((r) => `${r.id.slice(0, 8)} (${r.purpose})`).join(", ")} ${notFresh.length === 1 ? "is" : "are"} not. The baselines were used to tune ${EXTRACTOR_VERSION}.`)
  /* The same logical observation every other view reads: each week's run with its retries resolved. */
  const resolved = await Promise.all(runIds.map((id) => resolvedSlots(siteId, id)))
  const familyIds = resolved.flatMap((r) => r.runIds)
  const { rows: analyses } = await seoDb().query(
    `SELECT DISTINCT ON (run_id) id, run_id FROM geo.analyses WHERE site_id = $1 AND run_id = ANY($2) AND extractor_version = $3 ORDER BY run_id, created_at DESC`,
    [siteId, familyIds, EXTRACTOR_VERSION]
  )
  const missing = familyIds.filter((r) => !analyses.some((a) => a.run_id === r))
  if (missing.length) throw new GeoError(`Analyse ${missing.map((r) => r.slice(0, 8)).join(", ")} with ${EXTRACTOR_VERSION} first (Competitors → Analyse stored answers).`)
  const { rows: answers } = await seoDb().query(
    `SELECT r.id, r.run_id, r.provider, p.key, v.text, p.category, LEFT(r.answer, 600) AS excerpt
       FROM geo.requests r JOIN geo.prompt_versions v ON v.id = r.prompt_version_id AND v.site_id = r.site_id JOIN geo.prompts p ON p.id = v.prompt_id AND p.site_id = v.site_id
      WHERE r.site_id = $1 AND r.id = ANY($2) AND NOT v.branded AND r.state IN ('succeeded', 'partial') AND COALESCE(LENGTH(r.answer), 0) > 0
      ORDER BY p.key, r.provider`,
    [siteId, resolved.flatMap((r) => r.answerIds)]
  )
  const { rows: ms } = await seoDb().query(
    `SELECT m.request_id, m.name, m.entity_type, m.quote FROM geo.mentions m WHERE m.site_id = $1 AND m.analysis_id = ANY($2) AND m.entity_type IN ('competitor', 'candidate', 'discovered')
      ORDER BY m.request_id, m.start_index NULLS LAST, m.name`,
    [siteId, analyses.map((a) => a.id)]
  )
  const { rows: pages } = await seoDb().query(`SELECT url, status, title, description, robots, in_sitemap, words FROM seo.pages WHERE site_id = $1`, [siteId])
  const items: ValidationItem[] = []
  for (const a of answers) {
    items.push({ key: `a:${a.id}`, kind: "answer", requestId: a.id, runId: a.run_id, provider: a.provider, promptKey: a.key, question: a.text, quote: a.excerpt })
    const seen = new Set<string>()
    for (const m of ms.filter((x) => x.request_id === a.id)) {
      const k = `m:${a.id}:${String(m.name).toLowerCase()}`
      if (seen.has(k)) continue
      seen.add(k)
      items.push({ key: k, kind: "mention", requestId: a.id, runId: a.run_id, provider: a.provider, promptKey: a.key, name: m.name, entityType: m.entity_type, quote: m.quote })
    }
  }
  const questions = new Map<string, { text: string; category: string }>()
  for (const a of answers) questions.set(a.key, { text: a.text, category: a.category })
  for (const [key, q] of [...questions.entries()].sort((x, y) => x[0].localeCompare(y[0], "en", { numeric: true }))) {
    const m = matchPages(q.text, pages.map((p) => ({ url: p.url, status: p.status, title: p.title, description: p.description, robots: p.robots, inSitemap: p.in_sitemap, words: p.words })), q.category)
    items.push({ key: `p:${key}`, kind: "page", promptKey: key, question: q.text, target: m.strong[0]?.url ?? null, confidence: m.strong[0]?.confidence ?? null })
  }
  const name = String(input.name ?? "").trim().slice(0, 120) || `Independent check of ${EXTRACTOR_VERSION} — ${new Date().toISOString().slice(0, 10)}`
  const { rows } = await seoDb().query(
    `INSERT INTO geo.validation_sets (site_id, name, run_ids, extractor_version, generator_version, items, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [siteId, name, runIds, EXTRACTOR_VERSION, GENERATOR_VERSION, JSON.stringify(items), by]
  )
  await seoDb().query(`INSERT INTO geo.review_log (site_id, object, object_id, action, after, actor) VALUES ($1, 'validation', $2, 'created', $3, $4)`, [
    siteId,
    rows[0].id,
    JSON.stringify({ runIds, items: items.length, extractor: EXTRACTOR_VERSION }),
    by,
  ])
  return { id: rows[0].id, items: items.length }
}

async function loadSet(siteId: string, setId: string) {
  if (!UUID.test(setId)) throw new GeoError("That check was not found.")
  const { rows } = await seoDb().query(`SELECT * FROM geo.validation_sets WHERE id = $1 AND site_id = $2`, [setId, siteId])
  if (!rows[0]) throw new GeoError("That check was not found.")
  return rows[0]
}

/** Record a person's verdict on one item (append-only; the latest counts). Missed brands are added to an answer item. */
export async function labelItem(
  siteId: string,
  setId: string,
  input: { itemKey?: unknown; verdict?: unknown; correctValue?: unknown; note?: unknown },
  by: string
) {
  const set = await loadSet(siteId, setId)
  if (set.closed_at) throw new GeoError("This check is closed; its labels are frozen.")
  const items = set.items as ValidationItem[]
  const itemKey = String(input.itemKey ?? "")
  const verdict = String(input.verdict ?? "")
  const value = String(input.correctValue ?? "").trim().slice(0, 300) || null
  const note = String(input.note ?? "").trim().slice(0, 1000) || null
  let key = itemKey
  const item = items.find((i) => i.key === itemKey)
  if (itemKey.startsWith("miss:")) {
    /* Withdrawing a missed brand added earlier. */
    if (verdict !== "withdrawn") throw new GeoError("A missed brand can only be withdrawn.")
  } else if (!item) throw new GeoError("That item is not in this check.")
  else if (item.kind === "mention") {
    if (!(MENTION as readonly string[]).includes(verdict)) throw new GeoError("Choose: correct, garbled, ambiguous, irrelevant or not an entity.")
  } else if (item.kind === "page") {
    if (!(PAGE as readonly string[]).includes(verdict)) throw new GeoError("Choose: correct, wrong page or should be a new page.")
    if (verdict === "wrong_page" && !value) throw new GeoError("Give the page that should have been chosen.")
  } else if (item.kind === "answer") {
    if (verdict !== "missed" || !value) throw new GeoError("Give the brand the rules missed in this answer.")
    key = `miss:${item.requestId}:${value.toLowerCase()}`
  }
  await seoDb().query(
    `INSERT INTO geo.validation_labels (set_id, site_id, item_key, verdict, correct_value, note, labelled_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [setId, siteId, key.slice(0, 200), verdict, value, note, by]
  )
  return { itemKey: key }
}

export async function closeSet(siteId: string, setId: string, by: string) {
  const set = await loadSet(siteId, setId)
  if (set.closed_at) return { closed: true }
  const report = await validationReport(siteId, setId)
  if (report.unlabelled.mentions || report.unlabelled.pages)
    throw new GeoError(`${report.unlabelled.mentions} name(s) and ${report.unlabelled.pages} page target(s) are not labelled yet.`)
  await seoDb().query(`UPDATE geo.validation_sets SET closed_by = $3, closed_at = NOW() WHERE id = $1 AND site_id = $2`, [setId, siteId, by])
  await seoDb().query(`INSERT INTO geo.review_log (site_id, object, object_id, action, after, actor) VALUES ($1, 'validation', $2, 'closed', $3, $4)`, [
    siteId,
    setId,
    JSON.stringify(report.summary),
    by,
  ])
  return { closed: true }
}

/** Precision, recall and page accuracy from the latest label per item, with counts and error categories. */
export async function validationReport(siteId: string, setId: string) {
  const set = await loadSet(siteId, setId)
  const items = set.items as ValidationItem[]
  const { rows: labels } = await seoDb().query(
    `SELECT DISTINCT ON (item_key) item_key, verdict, correct_value, note, labelled_by, labelled_at FROM geo.validation_labels WHERE set_id = $1 AND site_id = $2
      ORDER BY item_key, labelled_at DESC, id DESC`,
    [setId, siteId]
  )
  const latest = new Map<string, any>(labels.map((l) => [l.item_key, l]))
  const mentions = items.filter((i) => i.kind === "mention")
  const pages = items.filter((i) => i.kind === "page")
  const count = (list: ValidationItem[], verdicts: readonly string[]) => Object.fromEntries(verdicts.map((v) => [v, list.filter((i) => latest.get(i.key)?.verdict === v).length]))
  const m = count(mentions, MENTION)
  const p = count(pages, PAGE)
  const labelledM = mentions.filter((i) => latest.has(i.key)).length
  const labelledP = pages.filter((i) => latest.has(i.key)).length
  const missed = labels.filter((l) => l.item_key.startsWith("miss:") && l.verdict === "missed")
  const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null)
  const summary = {
    extractor: set.extractor_version,
    generator: set.generator_version,
    mentions: { labelled: labelledM, ...m, missed: missed.length },
    precision: { num: m.correct, den: labelledM, pct: pct(m.correct, labelledM) },
    recall: { num: m.correct, den: m.correct + missed.length, pct: pct(m.correct, m.correct + missed.length) },
    pages: { labelled: labelledP, ...p },
    pageAccuracy: { num: p.correct, den: labelledP, pct: pct(p.correct, labelledP) },
  }
  return {
    id: set.id,
    name: set.name,
    runIds: set.run_ids,
    closedAt: set.closed_at ? new Date(set.closed_at).toISOString() : null,
    createdAt: new Date(set.created_at).toISOString(),
    summary,
    unlabelled: { mentions: mentions.length - labelledM, pages: pages.length - labelledP },
    items: items.map((i) => ({ ...i, label: latest.get(i.key) ?? null })),
    missed: missed.map((l) => ({ key: l.item_key, name: l.correct_value, note: l.note, by: l.labelled_by, at: new Date(l.labelled_at).toISOString() })),
    /* Notes grouped by error category, for the adjudication record. */
    notes: labels.filter((l) => l.note && l.verdict !== "correct").map((l) => ({ itemKey: l.item_key, verdict: l.verdict, value: l.correct_value, note: l.note })),
  }
}

export async function listValidationSets(siteId: string) {
  const { rows } = await seoDb().query(
    `SELECT id, name, run_ids, extractor_version, created_at, closed_at, jsonb_array_length(items) AS items FROM geo.validation_sets WHERE site_id = $1 ORDER BY created_at DESC`,
    [siteId]
  )
  return rows.map((r) => ({ id: r.id, name: r.name, runIds: r.run_ids, extractor: r.extractor_version, items: r.items, createdAt: new Date(r.created_at).toISOString(), closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null }))
}
