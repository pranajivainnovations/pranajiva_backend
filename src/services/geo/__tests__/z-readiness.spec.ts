import { close, db, rebuild, reset, siteId } from "../__testkit__"
import { addReconciliation } from "../admin"
import { createPresence } from "../presence"
import { addReadinessItem, CHECKLIST, readinessDigest, readinessHistory, readinessView, recordFindings, retireReadinessItem, updateReadinessItem } from "../readiness"
import { weeklyReport, WEEKLY_VERSION } from "../weekly"

/**
 * Suite Z — GEO Readiness & Pending Actions. Reads what the system already holds; nothing is fetched,
 * paid for, sent or published. Statuses that come from a source cannot be set by hand; every change
 * and edit is kept.
 */

let pj: string
let cf: string
const BY = "77777777-7777-4777-8777-777777777777"
const OWNER = "66666666-6666-4666-8666-666666666666"
const FORMER = "66666666-6666-4666-8666-000000000000"
const TASK = "55555555-5555-4555-8555-555555555555"
const NOTE = "55555555-5555-4555-8555-000000000000"
const IG = "11111111-1111-4111-8111-111111111111"

beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  cf = await siteId("crossfriend")
  await db().query(`CREATE SCHEMA IF NOT EXISTS baker_network; CREATE SCHEMA IF NOT EXISTS crossfriend; CREATE SCHEMA IF NOT EXISTS meta`)
  await db().query(`CREATE TABLE IF NOT EXISTS baker_network.ops_users (id UUID PRIMARY KEY, name TEXT, email TEXT, is_active BOOLEAN NOT NULL DEFAULT TRUE)`)
  await db().query(`INSERT INTO baker_network.ops_users (id, name, is_active) VALUES ($1, 'Nikhil', TRUE), ($2, 'Former', FALSE) ON CONFLICT DO NOTHING`, [OWNER, FORMER])
  await db().query(
    `CREATE TABLE IF NOT EXISTS crossfriend.team_messages (id UUID PRIMARY KEY, body TEXT, is_task BOOLEAN, is_done BOOLEAN DEFAULT FALSE, assignee_id UUID, due_on DATE, done_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW(), deleted_at TIMESTAMPTZ)`
  )
  await db().query(`INSERT INTO crossfriend.team_messages (id, body, is_task, due_on) VALUES ($1, 'Send the Gemini invoice', TRUE, '2026-12-10'), ($2, 'Hello team', FALSE, NULL) ON CONFLICT DO NOTHING`, [TASK, NOTE])
  await db().query(`CREATE TABLE IF NOT EXISTS meta.accounts (id UUID PRIMARY KEY, workspace_id TEXT, platform TEXT, external_id TEXT, username TEXT, display_name TEXT, status TEXT)`)
  await db().query(
    `CREATE TABLE IF NOT EXISTS meta.media (account_id UUID, external_id TEXT, caption TEXT, permalink TEXT, media_type TEXT, product_type TEXT, thumbnail_url TEXT, posted_at TIMESTAMPTZ, notes TEXT, fetched_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (account_id, external_id))`
  )
})
beforeEach(async () => {
  await reset()
  await db().query(`TRUNCATE meta.accounts, meta.media`)
})
afterAll(close)

const item = async (key: string, site = pj) => (await readinessView(site)).items.find((i) => i.key === key)!
const requests = async () => (await db().query(`SELECT COUNT(*)::int AS n FROM geo.requests`)).rows[0].n as number

describe("Readiness", () => {
  it("builds the whole checklist once, works statuses out from the sources, and calls nothing", async () => {
    const before = await requests()
    const v = await readinessView(pj)
    expect(v.total).toBe(CHECKLIST.length)
    const by = Object.fromEntries(v.items.map((i) => [i.key, i]))
    expect(by.gemini_billing).toMatchObject({ source: "derived", status: "pending", area: "GEO", priority: 1, link: "geo/settings" })
    expect(by.first_openai_run.status).toBe("pending")
    expect(by.accuracy_validation).toMatchObject({ status: "blocked", statusDetail: "Awaiting the first weekly run" })
    expect(by.alert_thresholds.status).toBe("pending")
    expect(by.google_business).toMatchObject({ status: "pending", statusDetail: "Pending video verification (owner)" })
    expect(by.amazon_listing).toMatchObject({ status: "pending", area: "Amazon" })
    expect(by.facebook_analytics).toMatchObject({ source: "manual", status: "deferred", priority: 2 })
    expect(by.ga4).toMatchObject({ source: "derived", status: "pending", statusDetail: "No GA4 property ID is saved" }) /* 6E: worked out from GA4, no longer set by hand */
    expect(by.sprint7).toMatchObject({ source: "manual", status: "deferred" })
    expect(by.independent_mentions.status).toBe("pending")
    expect(by.instagram_connection.status).toBe("pending")
    /* Every item shows a next action, by default from the checklist. */
    expect(v.items.every((i) => i.nextAction && i.nextActionIsDefault)).toBe(true)
    expect(v.summary.blocked + v.summary.pending + v.summary.deferred + v.summary.completed + v.summary.scheduled + v.summary.in_progress).toBe(v.total)
    /* A second look records nothing new; the other site's list is its own. */
    await readinessView(pj)
    const ev = (await db().query(`SELECT kind, COUNT(*)::int n FROM geo.readiness_events WHERE site_id = $1 GROUP BY kind`, [pj])).rows
    expect(ev).toEqual([{ kind: "created", n: CHECKLIST.length }])
    expect((await readinessView(cf)).total).toBe(CHECKLIST.length)
    expect(await requests()).toBe(before)
  })

  it("records a status that changes at its source, once, with before and after", async () => {
    await readinessView(pj)
    await addReconciliation(pj, { provider: "gemini", periodStart: "2026-12-01", periodEnd: "2026-12-01", amountUsd: "0.12", provenance: "Google billing export" }, BY)
    await createPresence(pj, { channel: "amazon", url: "https://www.amazon.in/stores/PranaJiva/page/ABC", displayName: "PranaJiva on Amazon" }, BY)
    await db().query(`INSERT INTO meta.accounts VALUES ($1, 'pranajiva', 'instagram', '178', 'pranajiva.in', 'PranaJiva', 'active')`, [IG])
    await db().query(
      `INSERT INTO meta.media (account_id, external_id, caption) VALUES ($1, 'a', 'अभ्यंग स्नान'), ($1, 'b', 'नीम के फायदे'), ($1, 'c', 'Abhyanga in English')`,
      [IG]
    )
    await db().query(`INSERT INTO geo.asset_links (site_id, asset_kind, asset_key, asset_label, target_kind, target_key, target_label, linked_by) VALUES ($1, 'meta_media', $2, 'x', 'question', 'PJ-17', 'PJ-17', $3)`, [
      pj,
      `${IG}:a`,
      BY,
    ])
    const v = await readinessView(pj)
    const by = Object.fromEntries(v.items.map((i) => [i.key, i]))
    expect(by.gemini_billing).toMatchObject({ status: "completed" })
    expect(by.amazon_listing).toMatchObject({ status: "pending", statusDetail: "1 entry in the register, not verified yet" })
    expect(by.instagram_connection.status).toBe("completed")
    expect(by.hindi_mapping).toMatchObject({ status: "pending", statusDetail: "1 of 2 Hindi posts linked to a topic" })
    const h = await readinessHistory(pj, by.gemini_billing.id)
    expect(h[0]).toMatchObject({ kind: "status", before: { status: "pending" }, after: { status: "completed" }, actor: "system:readiness" })
    await readinessView(pj)
    expect((await readinessHistory(pj, by.gemini_billing.id)).filter((e) => e.kind === "status")).toHaveLength(1)
    /* Completed items do not appear as new unresolved in the weekly digest. */
    const d = await readinessDigest(pj)
    expect(d.newUnresolved.some((i) => i.title === "Gemini billing reconciliation")).toBe(false)
    expect(d.newUnresolved.some((i) => i.title === "Business Profile video verification")).toBe(true)
  })

  it("people add owner, due date, next action and a Board task; derived statuses cannot be set by hand; history is kept", async () => {
    const g = await item("gemini_billing")
    await expect(updateReadinessItem(pj, g.id, { status: "completed" }, BY)).rejects.toThrow(/worked out from its source/)
    await expect(updateReadinessItem(pj, g.id, { ownerId: FORMER }, BY)).rejects.toThrow(/not an active OPS user/)
    await expect(updateReadinessItem(pj, g.id, { boardTaskId: NOTE }, BY)).rejects.toThrow(/not a task/)
    await expect(updateReadinessItem(pj, g.id, { link: "https://evil.example/" }, BY)).rejects.toThrow(/OPS screen/)
    await updateReadinessItem(pj, g.id, { ownerId: OWNER, dueOn: "2026-12-01", nextAction: "Ask the owner for the invoice", boardTaskId: TASK }, BY)
    const after = await item("gemini_billing")
    expect(after).toMatchObject({ owner: { id: OWNER, name: "Nikhil" }, dueOn: "2026-12-01", nextAction: "Ask the owner for the invoice", nextActionIsDefault: false, board: { id: TASK, body: "Send the Gemini invoice", done: false } })
    expect(after.overdue).toBe(true)
    await expect(updateReadinessItem(pj, g.id, { ownerId: OWNER }, BY)).rejects.toThrow(/Nothing changed/)
    const h = await readinessHistory(pj, g.id)
    expect(h[0]).toMatchObject({ kind: "details", before: { owner_id: null, due_on: null }, after: { owner_id: OWNER, due_on: "2026-12-01", board_task_id: TASK }, actor: BY })
    /* History cannot be rewritten. */
    await expect(db().query(`UPDATE geo.readiness_events SET actor = 'x' WHERE item_id = $1`, [g.id])).rejects.toThrow()
    await expect(db().query(`DELETE FROM geo.readiness_events WHERE item_id = $1`, [g.id])).rejects.toThrow()
    expect((await readinessDigest(pj)).overdue.map((i) => i.title)).toEqual(["Gemini billing reconciliation"])
  })

  it("manual items: a person sets the status (with a reason for blocked or deferred), adds new ones and retires only their own", async () => {
    const fb = await item("facebook_analytics")
    await expect(updateReadinessItem(pj, fb.id, { status: "blocked" }, BY)).rejects.toThrow(/Say why/)
    await updateReadinessItem(pj, fb.id, { status: "pending", changeNote: "Insights permission granted" }, BY)
    expect((await item("facebook_analytics")).status).toBe("pending")
    expect((await readinessHistory(pj, fb.id))[0]).toMatchObject({ kind: "status", before: { status: "deferred" }, after: { status: "pending" }, note: "Insights permission granted" })
    await expect(retireReadinessItem(pj, fb.id, "not needed", BY)).rejects.toThrow(/kept/)

    await expect(addReadinessItem(pj, { area: "Nykaa", title: "Brand store", status: "deferred" }, BY)).rejects.toThrow(/Say why/)
    const n = await addReadinessItem(pj, { area: "Nykaa", title: "Brand store application", priority: 2, ownerId: OWNER, link: "geo/sources/presence", boardTaskId: TASK }, BY)
    const v = await readinessView(pj)
    expect(v.items.find((i) => i.id === n.id)).toMatchObject({ source: "manual", status: "pending", area: "Nykaa", priority: 2, owner: { name: "Nikhil" } })
    expect(v.areas).toContain("Nykaa")
    await expect(retireReadinessItem(pj, n.id, "", BY)).rejects.toThrow(/Say why/)
    await retireReadinessItem(pj, n.id, "Nykaa dropped from the plan", BY)
    expect((await readinessView(pj)).items.some((i) => i.id === n.id)).toBe(false)
    expect((await readinessHistory(pj, n.id)).map((e) => e.kind)).toEqual(["retired", "created"])
  })

  it("the weekly report carries the readiness summary and new unresolved dependencies", async () => {
    const w = await weeklyReport(pj)
    expect(WEEKLY_VERSION).toBe("weekly-v5")
    expect(w.version).toBe("weekly-v5")
    expect(w.readiness.total).toBe(CHECKLIST.length)
    expect(w.readiness.newUnresolved.length).toBe(w.readiness.summary.pending + w.readiness.summary.blocked)
    expect(w.readiness.newUnresolved.every((i) => i.status === "pending" || i.status === "blocked")).toBe(true)
  })

  it("findings from another screen (content gaps): created, re-reported, resolved and found again — advisory, history kept", async () => {
    const turmeric = {
      key: "content_gap:guide:turmeric",
      title: "Missing guide: Turmeric",
      status: "pending",
      priority: 1,
      detail: "2 products: A (“Turmeric Powder”), B (“Turmeric Powder”). Existing content: none found.",
      nextAction: "Write — a Turmeric guide, then draft the links in OPS → Ingredient links.",
      link: "/pranajiva/ingredient-links",
    }
    const held = { ...turmeric, key: "content_gap:pages:multani-mitti", title: "Live links: Multani Mitti guide", status: "deferred", detail: "Held until its review." }
    const unknownCrawl = { ...turmeric, key: "content_gap:crawl", title: "Live links could not be checked", status: "unknown", detail: "No crawl evidence yet." }

    /* Refused: the wrong site, an unknown family, a key outside the family, a status a finder may not report. */
    await expect(recordFindings(cf, "content_gaps", [turmeric], BY)).rejects.toThrow(/pranajiva site/)
    await expect(recordFindings(pj, "everything", [turmeric], BY)).rejects.toThrow(/Unknown kind/)
    await expect(recordFindings(pj, "content_gaps", [{ ...turmeric, key: "gemini_billing" }], BY)).rejects.toThrow(/start with content_gap:/)
    await expect(recordFindings(pj, "content_gaps", [{ ...turmeric, status: "completed" }], BY)).rejects.toThrow(/pending, deferred or unknown/)
    await expect(recordFindings(pj, "content_gaps", [turmeric, turmeric], BY)).rejects.toThrow(/twice/)
    await expect(recordFindings(pj, "content_gaps", [{ ...turmeric, link: "https://evil.example" }], BY)).rejects.toThrow(/OPS screen/)

    expect(await recordFindings(pj, "content_gaps", [turmeric, held, unknownCrawl], BY)).toEqual({ created: 3, changed: 0, resolved: 0, unchanged: 0 })
    let v = await readinessView(pj)
    expect(v.total).toBe(CHECKLIST.length + 3)
    expect(v.summary.unknown).toBe(1)
    const t = v.items.find((i) => i.key === turmeric.key)!
    expect(t).toMatchObject({ source: "derived", area: "Content", status: "pending", statusDetail: turmeric.detail, nextAction: turmeric.nextAction, nextActionIsDefault: true, link: "/pranajiva/ingredient-links" })
    expect(v.items.find((i) => i.key === held.key)).toMatchObject({ status: "deferred" })
    expect(v.items.find((i) => i.key === unknownCrawl.key)).toMatchObject({ status: "unknown" })

    /* Advisory: people cannot set the status, but their details stay and win over the suggestion. */
    await expect(updateReadinessItem(pj, t.id, { status: "completed" }, BY)).rejects.toThrow(/worked out from its source/)
    await updateReadinessItem(pj, t.id, { ownerId: OWNER, nextAction: "Ask the writer for a draft by Friday", priority: 0 }, BY)
    /* A person can never record 'unknown' by hand either. */
    await expect(addReadinessItem(pj, { area: "Content", title: "x", status: "unknown" }, BY)).rejects.toThrow(/Choose a status/)

    /* Same set again: nothing recorded. Counts move: kept current quietly. */
    expect(await recordFindings(pj, "content_gaps", [turmeric, held, unknownCrawl], BY)).toMatchObject({ created: 0, changed: 0, resolved: 0 })
    const moved = { ...turmeric, detail: "3 products: A, B, C. Existing content: none found." }
    await recordFindings(pj, "content_gaps", [moved, held, unknownCrawl], BY)
    v = await readinessView(pj)
    expect(v.items.find((i) => i.key === turmeric.key)).toMatchObject({ statusDetail: moved.detail, nextAction: "Ask the writer for a draft by Friday", nextActionIsDefault: false, owner: { name: "Nikhil" }, priority: 0 })
    expect((await readinessHistory(pj, t.id)).filter((e) => e.kind === "status")).toHaveLength(0)

    /* The crawl arrives: the unknown one is no longer reported → completed. Turmeric resolved, then found again. */
    expect(await recordFindings(pj, "content_gaps", [moved, held], BY)).toMatchObject({ resolved: 1 })
    expect(await recordFindings(pj, "content_gaps", [held], BY)).toMatchObject({ resolved: 1 })
    expect((await item(turmeric.key)).status).toBe("completed")
    expect((await item(turmeric.key)).statusDetail).toBe("No longer found")
    expect(await recordFindings(pj, "content_gaps", [moved, held], BY)).toMatchObject({ changed: 1 })
    expect((await item(turmeric.key)).status).toBe("pending")
    const hist = await readinessHistory(pj, t.id)
    expect(hist.filter((e) => e.kind === "status").map((e) => [e.before?.status, e.after?.status])).toEqual([
      ["completed", "pending"],
      ["pending", "completed"],
    ])
    expect(hist.every((e) => e.kind !== "status" || e.actor === "system:content-gaps")).toBe(true)

    /* The checklist items are never touched by a finder. */
    expect((await readinessView(pj)).items.filter((i) => !i.key.startsWith("content_gap:")).length).toBe(CHECKLIST.length)
  })
})
