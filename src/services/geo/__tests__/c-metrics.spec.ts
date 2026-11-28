import { close, makeDue, rebuild, reset, siteId, token } from "../__testkit__"
import { runMetrics } from "../admin"
import { computeMetrics, type MetricRow } from "../metrics"
import { createRun } from "../plan"
import { runGeo } from "../runner"

/** Suite C — metrics: exact numerators and denominators, N/A, the branded split, citation support, no mixing. */

const row = (over: Partial<MetricRow>): MetricRow => {
  const r: MetricRow = {
    state: "succeeded",
    provider: "openai",
    model: "gpt-4.1-mini",
    mode: "api",
    branded: false,
    hasAnswer: true,
    brandMentioned: false,
    brandEntity: null,
    searchObserved: true,
    citationsSupported: true,
    citesOwn: false,
    ...over,
  }
  if (!("brandEntity" in over)) r.brandEntity = r.brandMentioned ? "brand" : null
  return r
}

describe("computeMetrics", () => {
  /* 2 branded (both mention, one cites) · 6 non-branded usable (2 mention, 1 cites) · 1 failed · 1 refused · 1 uncertain · 1 partial without text */
  const rows: MetricRow[] = [
    row({ branded: true, brandMentioned: true, citesOwn: true }),
    row({ branded: true, brandMentioned: true }),
    row({ brandMentioned: true, citesOwn: true }),
    row({ brandMentioned: true }),
    row({}),
    row({}),
    row({ state: "partial" }),
    row({ citationsSupported: false }),
    row({ state: "failed", hasAnswer: false, brandMentioned: null }),
    row({ state: "refused", hasAnswer: false, brandMentioned: null }),
    row({ state: "uncertain", hasAnswer: false, brandMentioned: null }),
    row({ state: "partial", hasAnswer: false, brandMentioned: null }),
  ]

  it("counts exactly", () => {
    const m = computeMetrics(rows, 12)
    expect(m.usable).toBe(8)
    expect(m.coverage).toEqual({ num: 8, den: 12, pct: 66.7 })
    expect(m.mention).toEqual({ num: 4, den: 8, pct: 50 })
    /* one usable answer comes from a provider without citation marks: out of the citation denominator */
    expect(m.citation).toEqual({ num: 2, den: 7, pct: 28.6 })
    expect(m.branded.mention).toEqual({ num: 2, den: 2, pct: 100 })
    expect(m.branded.citation).toEqual({ num: 1, den: 2, pct: 50 })
    expect(m.nonBranded.mention).toEqual({ num: 2, den: 6, pct: 33.3 })
    expect(m.nonBranded.citation).toEqual({ num: 1, den: 5, pct: 20 })
    expect(m.gaps).toEqual({ failed: 1, refused: 1, uncertain: 1, partial: 1 })
  })

  it("counts only recognised brand mentions; other meanings and unclear ones are reported apart", () => {
    const m = computeMetrics(
      [
        row({ branded: true, brandMentioned: true, brandEntity: "other" }),
        row({ branded: true, brandMentioned: true, brandEntity: "brand" }),
        row({ brandMentioned: true, brandEntity: "unclear" }),
        row({ brandMentioned: true, brandEntity: "brand" }),
        row({}),
      ],
      5
    )
    expect(m.mention).toEqual({ num: 2, den: 5, pct: 40 })
    expect(m.review).toBe(1)
    expect(m.otherMeaning).toBe(1)
    expect(m.branded).toMatchObject({ mention: { num: 1, den: 2, pct: 50 }, otherMeaning: 1, review: 0 })
    expect(m.nonBranded).toMatchObject({ mention: { num: 1, den: 3, pct: 33.3 }, otherMeaning: 0, review: 1 })
  })

  it("reports search coverage separately, with unknowns apart", () => {
    const m = computeMetrics([row({ searchObserved: true }), row({ searchObserved: false }), row({ searchObserved: false }), row({ searchObserved: null }), row({ state: "failed", hasAnswer: false, searchObserved: null })], 5)
    expect(m.search).toEqual({ num: 1, den: 3, pct: 33.3 })
    expect(m.searchUnknown).toBe(1)
  })

  it("never turns a failure into 'not mentioned'", () => {
    const m = computeMetrics([row({ state: "failed", hasAnswer: false, brandMentioned: null }), row({ brandMentioned: true })], 2)
    expect(m.mention).toEqual({ num: 1, den: 1, pct: 100 })
  })

  it("is N/A, not 0%, with nothing to divide by", () => {
    const m = computeMetrics([row({ state: "failed", hasAnswer: false })], 1)
    expect(m.mention.pct).toBeNull()
    expect(m.citation.pct).toBeNull()
    expect(m.branded.mention).toEqual({ num: 0, den: 0, pct: null })
    expect(m.coverage).toEqual({ num: 0, den: 1, pct: 0 })
    expect(computeMetrics([], 0).coverage.pct).toBeNull()
  })

  it("refuses to mix providers, models or modes", () => {
    expect(() => computeMetrics([row({}), row({ model: "gpt-4o-mini" })])).toThrow(/more than one/)
    expect(() => computeMetrics([row({}), row({ provider: "fake" })])).toThrow(/more than one/)
  })
})

describe("a full fake run, counted from the database", () => {
  let site: string
  beforeAll(async () => {
    await rebuild()
    site = await siteId()
    await reset()
  })
  afterAll(close)

  it("matches what the fake provider is scripted to say", async () => {
    const run = await createRun({ siteId: site, clientToken: token(), confirmedMaxCost: 2, by: "t" })
    await runGeo()
    await makeDue()
    await runGeo()
    const m = await runMetrics(site, run.runId)
    expect(m.planned).toBe(25)
    /* PJ-12 (₹500) times out → uncertain; PJ-23 (corporate gifting) is refused; everything else answers. */
    expect(m.gaps).toEqual({ uncertain: 1, refused: 1 })
    expect(m.coverage).toEqual({ num: 23, den: 25, pct: 92 })
    /* Every branded question gets the brand answer, which cites pranajiva.in (www + tracking tag, normalised). */
    expect(m.branded.mention).toEqual({ num: 5, den: 5, pct: 100 })
    expect(m.branded.citation).toEqual({ num: 5, den: 5, pct: 100 })
    expect(m.nonBranded.mention.den).toBe(18)
    /* Non-branded answers that mention the brand are exactly those that cite it (fake variant 0). */
    expect(m.nonBranded.citation.num).toBe(m.nonBranded.mention.num)
    /* PJ-20 says "Pranajiva" — but as a Buddhist term: a keyword hit, not a mention. */
    expect(m.nonBranded.otherMeaning).toBe(1)
    expect(m.review).toBe(0)
    /* Search is required by default: every usable answer searched. */
    expect(m.search).toEqual({ num: 23, den: 23, pct: 100 })
  })

  it("with search left to the engine, an answer without search shows in search coverage", async () => {
    const { setGeo } = require("../__testkit__")
    await setGeo({ searchMode: "auto" })
    const run = await createRun({ siteId: site, keys: ["PJ-19", "PJ-01"], clientToken: token(), confirmedMaxCost: 2, by: "t" })
    await runGeo()
    await makeDue()
    await runGeo()
    const m = await runMetrics(site, run.runId)
    expect(m.search).toEqual({ num: 1, den: 2, pct: 50 })
    const { rows } = await require("../__testkit__").db().query(`SELECT config->>'searchMode' AS mode FROM geo.runs WHERE id = $1`, [run.runId])
    expect(rows[0].mode).toBe("auto")
  })
})
