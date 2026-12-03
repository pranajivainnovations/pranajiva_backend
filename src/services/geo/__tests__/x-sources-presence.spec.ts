import { close, db, rebuild, reset, siteId, token } from "../__testkit__"
import { captureAnswer, startCapture } from "../capture"
import { analyse, approveSnapshot, generate, opportunitiesView, saveFact, setSourceLabel, sourcesView } from "../intel/service"
import { impliedAffiliation, isLookalike, suggestLabel } from "../intel/sources"
import { createRun, planRun } from "../plan"
import {
  addConnected,
  bucketOf,
  checkPresence,
  compareIdentity,
  correctPresence,
  createPresence,
  identityOf,
  importCsv,
  parseCsv,
  presenceDetail,
  presenceView,
  previewCsv,
  setPresenceStatus,
  updatePresence,
} from "../presence"
import { setProviderForTests } from "../providers"
import { OPENAI_CAPABILITIES } from "../providers/openai"
import { runGeo } from "../runner"
import { groupOf, questionValue, sourceDetail, sourceReview } from "../source-review"
import type { Evidence, Provider, ProviderResult } from "../types"
import { pagePostAsMedia } from "../../meta/automation"

/**
 * Suite X — Sprint 5A (citation-source intelligence) and 5B (external presence register). Stored
 * answers and manual entries only: nothing is fetched, no provider is paid, no account, listing or
 * page anywhere is changed, nobody is contacted.
 */

let pj: string
let cf: string
const BY = "77777777-7777-4777-8777-777777777777"

beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  cf = await siteId("crossfriend")
})
beforeEach(() => reset())
afterAll(close)

const Q: Record<string, string> = {
  "PJ-01": "What is Pranajiva?",
  "PJ-07": "Where can I buy reetha, shikakai and amla hair wash powder?",
  "PJ-17": "What is an Ayurvedic Abhyanga Snan routine?",
  "PJ-21": "Which companies offer corporate Ayurveda workshops in India?",
}
const A: Record<string, { answer: string; evidence: Evidence[] }> = {
  "PJ-01": {
    answer: "Pranajiva is a yoga studio in Brescia, Italy.",
    evidence: [
      { kind: "inline", url: "https://pranajiva.com/" },
      { kind: "inline", url: "https://www.google.com/maps/place/Pranajiva+Studio" },
    ],
  },
  "PJ-07": {
    answer: "Try Kama Ayurveda or look on Amazon. Healthline explains the herbs.",
    evidence: [
      /* The same page cited three times in one answer counts once. */
      { kind: "inline", url: "https://www.healthline.com/nutrition/shikakai" },
      { kind: "inline", url: "https://www.healthline.com/nutrition/shikakai?utm_source=chatgpt.com" },
      { kind: "inline", url: "https://www.healthline.com/nutrition/shikakai" },
      { kind: "inline", url: "https://www.amazon.in/dp/B0TESTASIN" },
      { kind: "inline", url: "https://www.kamaayurveda.com/hair" },
      { kind: "inline", url: "https://maps.app.goo.gl/abc123" },
      { kind: "source", url: "https://www.ayurvedaeducator.org/reetha" },
    ],
  },
  "PJ-17": {
    answer: "Abhyanga is a warm oil massage before a bath.",
    evidence: [
      { kind: "inline", url: "https://www.healthline.com/health/abhyanga" },
      { kind: "inline", url: "https://www.ayurvedaeducator.org/abhyanga" },
    ],
  },
  "PJ-21": { answer: "Workshops are offered by several wellness firms.", evidence: [{ kind: "inline", url: "https://www.ayurvedaeducator.org/corporate" }] },
}

function engine(): Provider {
  return {
    id: "fake",
    mode: "api",
    citations: true,
    capabilities: OPENAI_CAPABILITIES,
    needsKey: false,
    unavailable: () => null,
    call: async (input): Promise<ProviderResult> => {
      const key = Object.keys(Q).find((k) => input.prompt.includes(Q[k]))!
      return { ok: true, status: "succeeded", answer: A[key].answer, actualModel: "fixture-v1", requestId: `r-${key}`, searchObserved: true, evidence: A[key].evidence, usage: { inputTokens: 500, outputTokens: 200, searchCalls: 1 } }
    },
  }
}

async function baseline(window = "2026-12-01"): Promise<string> {
  setProviderForTests("fake", engine())
  const keys = Object.keys(Q)
  const plan = await planRun({ siteId: pj, keys })
  const run = await createRun({ siteId: pj, keys, clientToken: token(), confirmedMaxCost: plan.maxCost, by: BY })
  await runGeo()
  await db().query(`UPDATE geo.runs SET purpose = 'baseline', observation_window = $2 WHERE id = $1`, [run.runId, window])
  return run.runId
}

async function appSession() {
  const s = await startCapture(pj, { app: "chatgpt", keys: ["PJ-07"], note: "Logged out" }, BY)
  await captureAnswer(
    pj,
    s.runId,
    { key: "PJ-07", answer: "Kama Ayurveda sells it; see Healthline.", model: "GPT-5", observedAt: new Date(Date.now() - 60_000).toISOString(), searched: true, sources: "Healthline https://www.healthline.com/nutrition/shikakai\nKama https://www.kamaayurveda.com/hair" },
    BY
  )
  return s.runId
}

const citationFingerprint = async () =>
  (await db().query(`SELECT md5(string_agg(id::text || kind || url || host, ',' ORDER BY id)) AS h, COUNT(*)::int AS n FROM geo.citations`)).rows[0]

/* ── 5A ─────────────────────────────────────────────────────────────────────────────────────── */

describe("5A sources: honest counting", () => {
  it("counts distinct answers, keeps API and app apart, leaves navigation links out, and changes no stored citation", async () => {
    await baseline()
    await appSession()
    const before = await citationFingerprint()
    const s = await sourcesView(pj, null)
    const hl = s.hosts.find((h) => h.host === "healthline.com")!
    /* API: PJ-07 (three links to one page) and PJ-17 → 2 answers, 4 citations; the app answer is its own cohort. */
    expect(hl).toMatchObject({ citedAnswers: 2, citationOccurrences: 4, app: { citedAnswers: 1 } })
    expect(hl.pages.find((p) => p.key === "https://healthline.com/nutrition/shikakai")).toMatchObject({ citedAnswers: 1, occurrences: 3, appCitedAnswers: 1 })
    expect(s.cohorts.api.answers).toBe(4)
    expect(s.cohorts.app.answers).toBe(1)
    expect(s.answers).toBe(4)
    /* Navigation: Google Maps and maps.app.goo.gl are never sources. */
    expect(s.navigation.answers).toBe(2)
    expect(s.hosts.find((h) => h.host === "google.com")).toMatchObject({ citedAnswers: 0, navigationAnswers: 1 })
    expect(s.cohorts.api.labels.find((l) => l.label === "navigation")).toBeUndefined()
    /* Retrieved-only stays a set difference. */
    expect(s.hosts.find((h) => h.host === "ayurvedaeducator.org")).toMatchObject({ citedAnswers: 2, retrievedOnlyAnswers: 1 })
    /* First and last observation across designated runs. */
    expect(hl.firstCited).toBe("2026-12-01")
    expect(await citationFingerprint()).toEqual(before)
  })

  it("a Gemini redirect is a domain-only page, told apart by title, never guessed", async () => {
    A["PJ-17"].evidence.push({ kind: "inline", url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA", title: "Abhyanga guide", sourceDomain: "ayurvedaeducator.org" })
    try {
      await baseline()
      const host = (await sourcesView(pj, null)).hosts.find((h) => h.host === "ayurvedaeducator.org")!
      const page = host.pages.find((p) => p.domainOnly)!
      expect(page).toMatchObject({ href: null, key: "ayurvedaeducator.org · Abhyanga guide" })
    } finally {
      A["PJ-17"].evidence.pop()
    }
  })

  it("identity confusion: pranajiva.com is a same-name organisation, shown apart from competitors, never owned", async () => {
    await baseline()
    const s = await sourcesView(pj, null)
    const com = s.hosts.find((h) => h.host === "pranajiva.com")!
    expect(com).toMatchObject({ label: "name_clash", labelSet: false, affiliation: "unrelated", competitor: null, sameNameAs: "Pranajiva Studio (Italy)" })
    expect(s.identity.hosts.map((h) => h.host)).toEqual(["pranajiva.com"])
    expect(suggestLabel("pranajiva.com", ["pranajiva.in"], [])).toBe("unknown")
    expect(suggestLabel("pranajiva.com", ["pranajiva.in"], [], [], { unrelatedHosts: ["pranajiva.com"] })).toBe("name_clash")
    expect(isLookalike("prana-jiva-store.in", ["pranajiva.in"], ["PranaJiva"])).toBe(true)
    expect(isLookalike("shop.pranajiva.in", ["pranajiva.in"], ["PranaJiva"])).toBe(false)
    await expect(setSourceLabel(pj, "pranajiva.com", "owned", "x", BY)).rejects.toThrow(/own approved domains/)
    /* It never becomes an authority opportunity. */
    await analyse(pj, null, BY)
    await generate(pj, BY)
    const opps = (await opportunitiesView(pj)).opportunities
    const names = (o: { evidence: any }) => (o.evidence.sources ?? []).some((x: { host: string }) => x.host === "pranajiva.com")
    /* It stays evidence where it matters (the engine confusing PranaJiva with the studio)… */
    expect(opps.filter(names).map((o) => o.gapType)).toEqual(["recognition_gap"])
    /* …and is never an authority target. */
    expect(opps.some((o) => o.gapType === "authority_gap" && names(o))).toBe(false)
  })

  it("kind of website and who it belongs to are separate; independent needs a person; a change needs a reason and is kept", async () => {
    await baseline()
    expect(impliedAffiliation("marketplace")).toBe("commercial")
    expect(impliedAffiliation("editorial")).toBe("unknown")
    await expect(setSourceLabel(pj, "amazon.in", "marketplace", "x", BY, "independent")).rejects.toThrow(/never an independent/)
    await setSourceLabel(pj, "healthline.com", "editorial", "Health publisher", BY, "independent")
    await expect(setSourceLabel(pj, "healthline.com", "directory", "", BY)).rejects.toThrow(/why/)
    await setSourceLabel(pj, "healthline.com", "institution", "Medically reviewed health site", BY)
    const h = (await sourcesView(pj, null)).hosts.find((x) => x.host === "healthline.com")!
    expect(h).toMatchObject({ label: "institution", labelSet: true, affiliation: "independent", affiliationSet: true })
    const d = await sourceDetail(pj, "healthline.com")
    expect(d.labelHistory).toHaveLength(2)
    expect(d.labelHistory[1].after).toMatchObject({ label: "editorial", affiliation: "independent" })
    await expect(db().query(`DELETE FROM geo.review_log`)).rejects.toThrow()
  })
})

describe("5A review list", () => {
  it("ranks by frequency, relevance and business value; competitors and marketplaces stay in their own groups", async () => {
    await baseline()
    await appSession()
    await setSourceLabel(pj, "kamaayurveda.com", "competitor", "Ayurvedic brand", BY)
    await setSourceLabel(pj, "ayurvedaeducator.org", "editorial", "Educational site", BY)
    await analyse(pj, null, BY)
    const r = await sourceReview(pj)
    const groups = Object.fromEntries(r.groups.map((g) => [g.group, g.rows.map((x) => x.host)]))
    expect(groups.marketplace).toEqual(["amazon.in"])
    expect(groups.competitor).toEqual(["kamaayurveda.com"])
    expect(groups.independent).toEqual(expect.arrayContaining(["healthline.com", "ayurvedaeducator.org"]))
    /* Branded questions (PJ-01) are not "missing" evidence: pranajiva.com and Maps never appear. */
    expect(r.groups.flatMap((g) => g.rows).some((x) => x.host === "pranajiva.com" || x.host === "google.com")).toBe(false)
    /* A competitor is visible to learn from, never ranked as a target. */
    expect(r.groups.find((g) => g.group === "competitor")!.rows[0].score).toBe(0)
    expect(r.top.some((x) => x.host === "kamaayurveda.com")).toBe(false)
    const edu = r.groups.find((g) => g.group === "independent")!.rows.find((x) => x.host === "ayurvedaeducator.org")!
    /* PJ-07 and PJ-21 cite it (PJ-07 only as retrieved, so not counted), PJ-17 natively: 2 answers. */
    expect(edu).toMatchObject({ apiAnswers: 2, appAnswers: 0, questions: ["PJ-17", "PJ-21"] })
    expect(edu.parts).toEqual({ frequency: 2 * 2 + 2, relevance: 2, value: 2, route: 3 })
    const hl = r.groups.find((g) => g.group === "independent")!.rows.find((x) => x.host === "healthline.com")!
    expect(hl).toMatchObject({ apiAnswers: 2, appAnswers: 1 })
    expect(hl.parts.value).toBe(3) /* PJ-07: a buying question */
    expect(hl.putForward).toContain("Kama Ayurveda")
    expect(questionValue("PJ-21", "corporate")).toBe(2)
    expect(groupOf("name_clash")).toBeNull()
  })

  it("source detail links the register entry and the opportunity that names the website", async () => {
    await baseline()
    await analyse(pj, null, BY)
    await generate(pj, BY)
    await createPresence(pj, { url: "https://www.healthline.com/health/abhyanga", displayName: "Healthline — Abhyanga", channel: "publication", kind: "mention", affiliation: "independent" }, BY)
    const d = await sourceDetail(pj, "www.healthline.com")
    expect(d.presences.map((p) => p.displayName)).toEqual(["Healthline — Abhyanga"])
    expect(d.source!.citedAnswers).toBe(2)
  })
})

/* ── 5B ─────────────────────────────────────────────────────────────────────────────────────── */

describe("5B identities", () => {
  it("normalises addresses and platform ids so one account or listing is one entry", () => {
    expect(identityOf({ url: "https://www.instagram.com/PranaJiva.in/?hl=en" }).key).toBe("instagram:pranajiva.in")
    expect(identityOf({ url: "https://instagram.com/reel/ABC123/" }).key).toBe("instagram:post:ABC123")
    expect(identityOf({ url: "https://www.amazon.in/Herbal-Wash/dp/b0testasin/ref=sr_1" }).key).toBe("amazon:B0TESTASIN")
    expect(identityOf({ url: "https://www.flipkart.com/x/p/itmabc?pid=XYZ123" }).key).toBe("flipkart:xyz123")
    expect(identityOf({ url: "https://youtu.be/vid123" }).key).toBe("youtube:video:vid123")
    expect(identityOf({ url: "https://www.youtube.com/watch?v=vid123&t=4" }).key).toBe("youtube:video:vid123")
    expect(identityOf({ url: "https://www.linkedin.com/company/PranaJiva/" }).key).toBe("linkedin:company:pranajiva")
    expect(identityOf({ channel: "google_business", entityId: "CID12345" }).key).toBe("google_business:cid12345")
    expect(identityOf({ url: "https://blog.example.org/post?utm_source=x" }).key).toBe("url:https://blog.example.org/post")
    expect(() => identityOf({ url: "http://localhost:3000/x" })).toThrow(/Private|public/)
    expect(() => identityOf({ url: "javascript:alert(1)" })).toThrow()
  })

  it("prevents duplicates, holds look-alikes for review, records same-name organisations as unrelated", async () => {
    await createPresence(pj, { url: "https://www.amazon.in/dp/B0TESTASIN", displayName: "Herbal Hair Wash (Amazon)" }, BY)
    await expect(createPresence(pj, { url: "https://amazon.in/gp/product/B0TESTASIN?th=1", displayName: "Again" }, BY)).rejects.toThrow(/Already in the register/)
    const fake = await createPresence(pj, { url: "https://www.instagram.com/pranajiva_official_store/", displayName: "PranaJiva Official Store" }, BY)
    expect(fake).toMatchObject({ lookalike: true, status: "needs_review", affiliation: "unknown" })
    await expect(createPresence(pj, { url: "https://www.instagram.com/pranajiva.shop/", displayName: "PJ shop", affiliation: "owned" }, BY)).rejects.toThrow(/confirm it is PranaJiva/)
    const studio = await createPresence(pj, { url: "https://pranajiva.com/en", displayName: "Pranajiva Studio" }, BY)
    expect(studio).toMatchObject({ affiliation: "unrelated", sourceType: "name_clash", lookalike: true })
    await expect(createPresence(pj, { url: "https://pranajiva.com/lezioni", displayName: "x", affiliation: "owned", confirmOwned: true, note: "mine" }, BY)).rejects.toThrow(/another organisation/)
    const own = await createPresence(pj, { url: "https://pranajiva.in/", displayName: "PranaJiva", channel: "website", kind: "profile" }, BY)
    expect(own).toMatchObject({ affiliation: "owned", sourceType: "owned", lookalike: false })
  })

  it("keeps marketplace listings, official profiles, commercial and independent mentions apart; sponsored is never independent", async () => {
    const listing = await createPresence(pj, { url: "https://www.amazon.in/dp/B0TESTASIN", displayName: "Herbal Hair Wash" }, BY)
    expect(listing).toMatchObject({ kind: "listing", sourceType: "marketplace", affiliation: "commercial" })
    await expect(createPresence(pj, { url: "https://www.flipkart.com/p/itmx?pid=P1", displayName: "x", affiliation: "independent" }, BY)).rejects.toThrow(/never an independent/)
    const article = await createPresence(pj, { url: "https://www.vogue.in/beauty/ayurvedic-hair", displayName: "Vogue India — hair rituals", channel: "publication", affiliation: "independent", disclosure: "none", linksToSite: "yes" }, BY)
    const paid = await createPresence(pj, { url: "https://blog.example.org/pranajiva-review", displayName: "Blog review (gifted)", channel: "publication", affiliation: "independent", disclosure: "gifted" }, BY)
    const post = await createPresence(pj, { url: "https://www.instagram.com/someinfluencer/", displayName: "An influencer", kind: "profile" }, BY)
    expect(bucketOf(listing)).toBe("commercial")
    expect(bucketOf(article)).toBe("independent")
    expect(bucketOf(paid)).toBe("paid")
    expect(bucketOf(post)).toBe("unknown")
    const v = await presenceView(pj)
    expect(v.totals.byBucket).toMatchObject({ commercial: 1, independent: 1, paid: 1, unknown: 1, official: 0 })
    /* No connector in this database: nothing to offer, no failure, no invented zero. */
    expect(v.connectable).toEqual([])
    expect(v.checklist.find((c) => c.key === "amazon")).toMatchObject({ recorded: 1, verified: 0 })
    expect(v.checklist.find((c) => c.key === "youtube")).toMatchObject({ recorded: 0 })
  })

  it("connected Meta accounts are official by connection; a person adds them", async () => {
    await db().query(`CREATE SCHEMA IF NOT EXISTS meta`)
    await db().query(`CREATE TABLE IF NOT EXISTS meta.accounts (id UUID PRIMARY KEY, workspace_id TEXT, platform TEXT, external_id TEXT, username TEXT, display_name TEXT, status TEXT)`)
    await db().query(`TRUNCATE meta.accounts`)
    await db().query(`INSERT INTO meta.accounts VALUES ('11111111-1111-4111-8111-111111111111', 'pranajiva', 'instagram', '178', 'pranajiva.in', 'PranaJiva | Ayurveda', 'active'), ('11111111-1111-4111-8111-222222222222', 'pranajiva', 'facebook', '9001', NULL, 'Pranajiva.in', 'active')`)
    try {
      expect((await presenceView(pj)).connectable.map((c) => c.platform).sort()).toEqual(["facebook", "instagram"])
      const ig = await addConnected(pj, "11111111-1111-4111-8111-111111111111", BY)
      expect(ig).toMatchObject({ identityKey: "instagram:pranajiva.in", affiliation: "owned", lookalike: false, metaAccountId: "11111111-1111-4111-8111-111111111111" })
      /* The Page by its vanity address is the same connected Page — official, not a look-alike. */
      const fb = await createPresence(pj, { url: "https://www.facebook.com/Pranajiva.in", displayName: "Pranajiva.in" }, BY)
      expect(fb).toMatchObject({ identityKey: "facebook:id:9001", affiliation: "owned", lookalike: false })
      await expect(addConnected(pj, "11111111-1111-4111-8111-222222222222", BY)).rejects.toThrow(/Already in the register/)
      expect((await presenceView(pj)).connectable).toEqual([])
      /* CrossFriend sees none of it. */
      expect((await presenceView(cf)).entries).toEqual([])
      expect((await presenceView(cf)).connectable).toEqual([])
    } finally {
      await db().query(`DROP SCHEMA meta CASCADE`)
    }
  })
})

describe("5B checks, facts and status", () => {
  async function snapshot() {
    await saveFact(pj, { key: "product:pj-hair-01", type: "product", label: "Herbal Hair Wash Powder", value: "availability=in_stock; price=349.00", status: "verified", sourceNote: "feed" }, BY)
    return approveSnapshot(pj, "test", BY)
  }

  it("a marketplace price difference is a review item a person may record as channel variation; claims are never inferred", async () => {
    const v1 = await snapshot()
    const p = await createPresence(pj, { url: "https://www.amazon.in/dp/B0TESTASIN", displayName: "Herbal Hair Wash Powder" }, BY)
    const d = await checkPresence(
      pj,
      p.id,
      { access: "public", evidenceUrl: "https://www.amazon.in/dp/B0TESTASIN", excerpt: "Herbal Hair Wash Powder — ₹379. In stock. Sold by PranaJiva.", identity: { title: "Herbal Hair Wash Powder 100 g", price: "₹379", availability: "in_stock", seller: "PranaJiva", claims: "Certified organic, clinically proven" }, productFactKey: "product:pj-hair-01" },
      BY
    )
    const by = Object.fromEntries(d.comparison.map((c) => [c.field, c.result]))
    expect(by).toEqual({ title: "aligned", price: "review", availability: "aligned", seller: "aligned", claims: "review" })
    expect(d.observations[0]).toMatchObject({ kind: "check", factSnapshotVersion: v1.version })
    await expect(correctPresence(pj, p.id, { field: "price", result: "channel_variation", note: "" }, BY)).rejects.toThrow(/why/)
    await expect(correctPresence(pj, p.id, { field: "claims", result: "aligned", note: "says so" }, BY)).rejects.toThrow(/evidence/)
    const after = await correctPresence(pj, p.id, { field: "price", result: "channel_variation", note: "Marketplace fee included" }, BY)
    expect(after.comparison.find((c) => c.field === "price")!.result).toBe("channel_variation")
    /* A newer snapshot leaves the older check as it was. */
    await saveFact(pj, { key: "product:pj-hair-01", type: "product", label: "Herbal Hair Wash Powder", value: "availability=in_stock; price=379.00", status: "verified", sourceNote: "feed" }, BY)
    const v2 = await approveSnapshot(pj, "price change", BY)
    const later = await checkPresence(pj, p.id, { access: "public", excerpt: "₹379", identity: { price: "₹379" }, productFactKey: "product:pj-hair-01" }, BY)
    expect(later.observations[0]).toMatchObject({ factSnapshotVersion: v2.version })
    expect(later.comparison.find((c) => c.field === "price")!.result).toBe("aligned")
    expect(later.observations.find((o) => o.kind === "check" && o.factSnapshotVersion === v1.version)).toBeTruthy()
  })

  it("a blocked or login-only page stays unverified, never missing; verified needs a public check with evidence", async () => {
    const p = await createPresence(pj, { url: "https://www.linkedin.com/company/pranajiva/", displayName: "PranaJiva on LinkedIn" }, BY)
    await expect(setPresenceStatus(pj, p.id, { status: "verified" }, BY)).rejects.toThrow(/check of the public page first/)
    await checkPresence(pj, p.id, { access: "login", note: "LinkedIn asked to sign in" }, BY)
    await expect(setPresenceStatus(pj, p.id, { status: "verified" }, BY)).rejects.toThrow(/stays unverified/)
    await expect(setPresenceStatus(pj, p.id, { status: "unavailable", note: "gone?" }, BY)).rejects.toThrow(/not missing/)
    await expect(checkPresence(pj, p.id, { access: "public" }, BY)).rejects.toThrow(/what you saw/)
    await checkPresence(pj, p.id, { access: "public", evidenceUrl: "https://www.linkedin.com/company/pranajiva/", excerpt: "PranaJiva · Wellness · pranajiva.in" }, BY)
    /* Its name carries PranaJiva's but it is not a connected account: a look-alike until a person says what they confirmed. */
    expect(p).toMatchObject({ lookalike: true, status: "needs_review" })
    await expect(setPresenceStatus(pj, p.id, { status: "verified" }, BY)).rejects.toThrow(/look-alike/)
    const v = await setPresenceStatus(pj, p.id, { status: "verified", note: "Owner confirmed this is the company page" }, BY)
    expect(v.presence).toMatchObject({ status: "verified" })
    expect(v.presence.lastVerifiedAt).not.toBeNull()
    await checkPresence(pj, p.id, { access: "not_found", note: "404 today" }, BY)
    expect((await setPresenceStatus(pj, p.id, { status: "unavailable", note: "Page removed" }, BY)).presence.status).toBe("unavailable")
    /* The history is append-only. */
    await expect(db().query(`UPDATE geo.presence_observations SET note = 'x'`)).rejects.toThrow()
    await expect(db().query(`DELETE FROM geo.presence_observations`)).rejects.toThrow()
    const kinds = (await presenceDetail(pj, p.id)).observations.map((o) => o.kind)
    expect(kinds.filter((k) => k === "check")).toHaveLength(3)
    expect(kinds).toContain("created")
  })

  it("detail changes are recorded; who it belongs to cannot change without a reason; outside text stays plain text", async () => {
    const p = await createPresence(pj, { url: "https://wellness-weekly.example/ayurveda", displayName: "<script>alert(1)</script> Wellness Weekly", channel: "publication" }, BY)
    expect(p.displayName).toBe("<script>alert(1)</script> Wellness Weekly")
    await expect(updatePresence(pj, p.id, { affiliation: "independent" }, BY)).rejects.toThrow(/Say why/)
    const d = await updatePresence(pj, p.id, { affiliation: "independent", reason: "Editorial piece, no payment", topics: "PJ-17, ritual" }, BY)
    expect(d.presence).toMatchObject({ affiliation: "independent", topics: ["PJ-17", "ritual"] })
    expect(d.observations[0]).toMatchObject({ kind: "details", note: "Editorial piece, no payment" })
    expect(d.observations[0].changes.affiliation).toEqual({ from: "unknown", to: "independent" })
  })
})

describe("5B CSV import", () => {
  it("previews, refuses unknown columns, de-duplicates against the register and the file, and imports only after the same preview", async () => {
    await createPresence(pj, { url: "https://www.amazon.in/dp/B0TESTASIN", displayName: "Existing" }, BY)
    await expect(previewCsv(pj, "channel,url,display_name,secret\nx,y,z,w")).rejects.toThrow(/Unknown column/)
    const csv = [
      "channel,url,entity_id,display_name,affiliation,note",
      ",https://www.amazon.in/dp/B0TESTASIN,,Dup of register,,",
      ",https://www.flipkart.com/p/itmx?pid=P1,,Flipkart listing,,",
      ",https://flipkart.com/whatever?pid=p1,,Same listing again,,",
      'publication,https://news.example.com/a,,"Feature, with comma",independent,"Said ""hello"""',
      ",https://www.instagram.com/pranajiva_store/,,Look-alike,,",
      ",https://pranajiva.in/,,Website,owned,",
      ",not a url,,Broken,,",
    ].join("\n")
    expect(parseCsv(csv)[4][3]).toBe("Feature, with comma")
    const pv = await previewCsv(pj, csv)
    expect(pv.rows.map((r) => r.action)).toEqual(["duplicate", "add", "duplicate", "add", "add", "error", "error"])
    expect(pv.rows[4]).toMatchObject({ status: "needs_review" })
    expect(pv.rows[5].message).toMatch(/one at a time/)
    expect((await presenceView(pj)).entries).toHaveLength(1)
    await expect(importCsv(pj, `${csv}\n`, pv.digest, BY)).rejects.toThrow(/changed since the preview/)
    expect(await importCsv(pj, csv, pv.digest, BY)).toEqual({ added: 3, skipped: 4 })
    const entries = (await presenceView(pj)).entries
    expect(entries).toHaveLength(4)
    expect(entries.every((e) => e.status !== "verified")).toBe(true)
    /* Importing again adds nothing. */
    const again = await previewCsv(pj, csv)
    expect(again.counts.add).toBe(0)
  })
})

describe("Facebook Page posts", () => {
  it("map onto the shared posts table without inventing fields", () => {
    expect(pagePostAsMedia({ id: "9001_1", message: "Abhyanga reel", permalink_url: "https://www.facebook.com/reel/1", created_time: "2026-12-02T09:43:37+0000", status_type: "added_video" })).toEqual({
      id: "9001_1",
      caption: "Abhyanga reel",
      permalink: "https://www.facebook.com/reel/1",
      media_type: "VIDEO",
      media_product_type: "FACEBOOK",
      thumbnail_url: undefined,
      timestamp: "2026-12-02T09:43:37+0000",
    })
    expect(pagePostAsMedia({ id: "2" }).media_type).toBe("POST")
  })
})

describe("site isolation and cost", () => {
  it("CrossFriend sees nothing of PranaJiva's sources, review or register; nothing here makes a paid request", async () => {
    await baseline()
    await createPresence(pj, { url: "https://www.amazon.in/dp/B0TESTASIN", displayName: "Listing" }, BY)
    const requests = (await db().query(`SELECT COUNT(*)::int n FROM geo.requests`)).rows[0].n
    expect((await sourcesView(cf, null)).hosts).toEqual([])
    expect((await sourceReview(cf)).groups.every((g) => g.rows.length === 0)).toBe(true)
    expect((await presenceView(cf)).entries).toEqual([])
    const p = (await presenceView(pj)).entries[0]
    await expect(presenceDetail(cf, p.id)).rejects.toThrow(/not found/)
    await expect(checkPresence(cf, p.id, { access: "public", excerpt: "x" }, BY)).rejects.toThrow(/not found/)
    await sourceReview(pj)
    await sourceDetail(pj, "healthline.com")
    expect((await db().query(`SELECT COUNT(*)::int n FROM geo.requests`)).rows[0].n).toBe(requests)
  })
})
