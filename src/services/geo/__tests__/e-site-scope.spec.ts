import { close, db, rebuild, reset, setGeo, siteId, token } from "../__testkit__"
import { POST } from "../../../api/ops/geo/route"
import { runMetrics, saveGeoSettings } from "../admin"
import { createRun, planRun } from "../plan"
import { addVersion, setPromptActive } from "../questions"
import { cancelRun, runGeo } from "../runner"

/** Suite E — site scope and data hygiene: one site's data cannot reach another's, OPS auth, secrets, immutable answers. */

let pj: string
let cf: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  cf = await siteId("crossfriend")
})
beforeEach(() => reset())
afterAll(close)

const OPS_KEY = "k".repeat(40)
const OPS_USER = "11111111-1111-4111-8111-111111111111"

async function call(body: Record<string, unknown>, key: string | null = OPS_KEY) {
  const out: { status: number; json: any } = { status: 200, json: null }
  const res = {
    status(s: number) {
      out.status = s
      return res
    },
    json(j: unknown) {
      out.json = j
      return res
    },
  }
  await POST({ headers: key ? { "x-ops-service-key": key } : {}, body } as any, res as any)
  return out
}

describe("the database keeps sites apart", () => {
  it("a request cannot be attached to another site's run or question", async () => {
    const r = await createRun({ siteId: pj, keys: ["PJ-07"], clientToken: token(), confirmedMaxCost: 9, by: "t" })
    await expect(
      db().query(
        `INSERT INTO geo.requests (run_id, site_id, prompt_version_id, provider, model, replicate, reserved_cost)
         SELECT run_id, $2, prompt_version_id, provider, model, 9, reserved_cost FROM geo.requests WHERE run_id = $1`,
        [r.runId, cf]
      )
    ).rejects.toMatchObject({ code: "23503" })
  })

  it("a citation cannot be attached to another site's answer", async () => {
    const r = await createRun({ siteId: pj, keys: ["PJ-01"], clientToken: token(), confirmedMaxCost: 9, by: "t" })
    await runGeo()
    await expect(
      db().query(
        `INSERT INTO geo.citations (request_id, site_id, kind, raw_url, url, host) SELECT id, $2, 'inline', 'x', 'x', 'x' FROM geo.requests WHERE run_id = $1`,
        [r.runId, cf]
      )
    ).rejects.toMatchObject({ code: "23503" })
  })
})

describe("every service checks the site it is given", () => {
  it("refuses another site's run, question or retry", async () => {
    const r = await createRun({ siteId: pj, keys: ["PJ-07"], clientToken: token(), confirmedMaxCost: 9, by: "t" })
    const { rows: p } = await db().query(`SELECT id FROM geo.prompts WHERE key = 'PJ-07'`)
    await expect(cancelRun(cf, r.runId, "t")).rejects.toThrow(/not found/)
    await expect(runMetrics(cf, r.runId)).rejects.toThrow(/not found/)
    await expect(addVersion(cf, p[0].id, { text: "Another question entirely?" }, "t")).rejects.toThrow(/not found/)
    await expect(setPromptActive(cf, p[0].id, false)).rejects.toThrow(/not found/)
    await expect(planRun({ siteId: cf, retryOf: r.runId })).rejects.toThrow(/not found/)
  })

  it("CrossFriend has no questions and GEO is off there", async () => {
    const plan = await planRun({ siteId: cf })
    expect(plan.ok).toBe(false)
    expect(plan.prompts).toHaveLength(0)
    expect(plan.blockers.join(" ")).toMatch(/switched off/)
  })

  it("a run of one site never spends another site's budget", async () => {
    await createRun({ siteId: pj, keys: ["PJ-01", "PJ-07"], clientToken: token(), confirmedMaxCost: 9, by: "t" })
    const { rows } = await db().query(`SELECT COUNT(*)::int AS n FROM geo.runs WHERE site_id = $1`, [cf])
    expect(rows[0].n).toBe(0)
  })
})

describe("the OPS route", () => {
  beforeAll(() => (process.env.OPS_SERVICE_KEY = OPS_KEY))

  it("refuses callers without the OPS service key, or without an operator", async () => {
    expect((await call({ action: "preview", siteId: pj, opsUserId: OPS_USER }, null)).status).toBe(401)
    expect((await call({ action: "preview", siteId: pj, opsUserId: OPS_USER }, "x".repeat(40))).status).toBe(401)
    expect((await call({ action: "preview", siteId: pj })).status).toBe(400)
    expect((await call({ action: "preview", siteId: "not-a-uuid", opsUserId: OPS_USER })).status).toBe(400)
  })

  it("previews, runs (recording the operator) and reports", async () => {
    const preview = await call({ action: "preview", siteId: pj, keys: ["PJ-01", "PJ-07"], opsUserId: OPS_USER })
    expect(preview.status).toBe(200)
    expect(preview.json).toMatchObject({ ok: true, requests: 2, provider: "fake" })
    expect(preview.json.config).toBeUndefined()
    const started = await call({ action: "run", siteId: pj, keys: ["PJ-01", "PJ-07"], clientToken: token(), confirmedMaxCost: preview.json.maxCost, opsUserId: OPS_USER })
    expect(started.status).toBe(200)
    const { rows } = await db().query(`SELECT created_by FROM geo.runs WHERE id = $1`, [started.json.runId])
    expect(rows[0].created_by).toBe(OPS_USER)
    /* "run" already kicked the runner in the background; wait for it to let go, then make sure everything is sent. */
    while ((await runGeo()) === null) await new Promise((r) => setTimeout(r, 50))
    const m = await call({ action: "metrics", siteId: pj, runId: started.json.runId, opsUserId: OPS_USER })
    expect(m.json.planned).toBe(2)
  })

  it("rejects settings that would let a run spend without limits", async () => {
    const bad = await call({ action: "settings_save", siteId: pj, opsUserId: OPS_USER, geo: { provider: "fake", model: "fixture-v1", monthlyCapUsd: 5, runCapUsd: 50, brandDomains: ["pranajiva.in"], brandAliases: ["PranaJiva"] } })
    expect(bad.status).toBe(400)
    expect(bad.json.error).toMatch(/per-run cap/)
  })
})

describe("secrets and recorded answers", () => {
  it("the API key never lands in the database or the preview", async () => {
    process.env.GEO_OPENAI_API_KEY = "sk-geo-test-secret-value"
    const realFetch = global.fetch
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        id: "resp_1",
        model: "gpt-4.1-mini",
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "PranaJiva sells it.", annotations: [{ type: "url_citation", url: "https://pranajiva.in/", title: "PJ", start_index: 0, end_index: 9 }] }] }],
        usage: { input_tokens: 100, output_tokens: 20 },
      }),
    })) as any
    try {
      await setGeo({ provider: "openai", model: "gpt-4.1-mini" })
      const preview = await call({ action: "preview", siteId: pj, keys: ["PJ-01"], opsUserId: OPS_USER })
      expect(JSON.stringify(preview.json)).not.toContain("sk-geo-test-secret-value")
      const r = await createRun({ siteId: pj, keys: ["PJ-01"], clientToken: token(), confirmedMaxCost: 9, by: "t" })
      await runGeo()
      const { rows } = await db().query(
        `SELECT (SELECT json_agg(u) FROM geo.runs u)::text || (SELECT json_agg(q) FROM geo.requests q)::text || (SELECT json_agg(c) FROM geo.citations c)::text || (SELECT settings::text FROM seo.sites WHERE id = $1) AS everything`,
        [pj]
      )
      expect(rows[0].everything).not.toContain("sk-geo-test-secret-value")
      const { rows: q } = await db().query(`SELECT state FROM geo.requests WHERE run_id = $1`, [r.runId])
      expect(q[0].state).toBe("succeeded")
    } finally {
      global.fetch = realFetch
      delete process.env.GEO_OPENAI_API_KEY
    }
  })

  it("an answer, once stored, cannot be changed or deleted", async () => {
    await createRun({ siteId: pj, keys: ["PJ-01"], clientToken: token(), confirmedMaxCost: 9, by: "t" })
    await runGeo()
    await expect(db().query(`UPDATE geo.requests SET answer = 'edited'`)).rejects.toThrow(/not allowed/)
    await expect(db().query(`DELETE FROM geo.requests`)).rejects.toThrow(/not allowed/)
    await expect(db().query(`DELETE FROM geo.runs`)).rejects.toThrow(/not allowed/)
  })

  it("settings saved from OPS keep their prices and never accept a key", async () => {
    await saveGeoSettings(pj, {
      enabled: true,
      provider: "openai",
      model: "gpt-4.1-mini",
      monthlyCapUsd: 10,
      runCapUsd: 2,
      brandDomains: ["https://www.PranaJiva.in/"],
      brandAliases: ["PranaJiva"],
      apiKey: "sk-should-be-dropped",
      prices: { "openai:gpt-4.1-mini": { input: 0.4, output: 1.6, perSearchCall: 10, searchBlockTokens: 8000, checkedOn: "2026-11-29", source: "pricing page" } },
    })
    const { rows } = await db().query(`SELECT settings->'geo' AS geo FROM seo.sites WHERE id = $1`, [pj])
    expect(rows[0].geo.brandDomains).toEqual(["pranajiva.in"])
    expect(JSON.stringify(rows[0].geo)).not.toContain("sk-should-be-dropped")
    expect(rows[0].geo.prices["openai:gpt-4.1-mini"].checkedOn).toBe("2026-11-29")
  })
})
