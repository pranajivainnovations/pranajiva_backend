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

describe("API keys entered in OPS (no key in the server environment)", () => {
  const KEY = "sk-proj-geo-ops-entered-AbCdEfGh1234WXYZ"
  const realFetch = global.fetch
  type Ans = { status: number; error?: { code?: string; message?: string } }
  const answer = (a: Ans) => ({ ok: a.status >= 200 && a.status < 300, status: a.status, headers: { get: () => null }, json: async () => (a.error ? { error: a.error } : { data: [] }) })
  const INVALID: Ans = { status: 401, error: { code: "invalid_api_key", message: "Incorrect API key provided: sk-proj-***WXYZ." } }
  const NO_SCOPE_401: Ans = { status: 401, error: { message: "You have insufficient permissions for this operation. Missing scopes: api.model.read." } }
  const NO_SCOPE_403: Ans = { status: 403, error: { message: "Forbidden" } }
  const BAD_REQUEST: Ans = { status: 400, error: { code: "missing_required_parameter", message: "Missing required parameter: 'model'." } }
  /** models: GET /v1/models · probe: the empty POST /v1/responses · real runs answer normally. */
  const openai = (models: Ans, probe: Ans) =>
    (global.fetch = jest.fn(async (url: string, init: any) => {
      if (String(url).endsWith("/v1/models")) return answer(models)
      if (String(url).endsWith("/v1/responses") && init?.body === "{}") return answer(probe)
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ id: "resp_k", model: "gpt-4.1-mini", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5 } }),
      }
    }) as any)
  const save = (key = KEY) => call({ action: "key_save", provider: "openai", key, opsUserId: OPS_USER })
  const stored = async () => (await db().query(`SELECT COUNT(*)::int AS n FROM geo.provider_keys`)).rows[0].n
  beforeEach(() => {
    delete process.env.GEO_OPENAI_API_KEY
    delete process.env.OPENAI_API_KEY
    process.env.COOKIE_SECRET = "c".repeat(40)
  })
  afterEach(() => {
    global.fetch = realFetch
    delete process.env.GEO_OPENAI_API_KEY
    delete process.env.OPENAI_API_KEY
  })
  const { keyStatus, resolveKey } = require("../keys")

  it("without any key, OpenAI is unavailable — and the Cake Studio key is never used", async () => {
    process.env.OPENAI_API_KEY = "sk-cake-studio-key-not-for-geo-000000"
    await setGeo({ provider: "openai", model: "gpt-4.1-mini" })
    const plan = await planRun({ siteId: pj, keys: ["PJ-01"] })
    expect(plan.blockers.join(" ")).toMatch(/No OpenAI key for GEO/)
    expect(await resolveKey("openai")).toBeNull()
  })

  it("checks only with calls that cannot be billed: GET /v1/models and an empty POST /v1/responses", async () => {
    openai({ status: 200 }, BAD_REQUEST)
    await save()
    const calls = (global.fetch as jest.Mock).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0][0]).toBe("https://api.openai.com/v1/models")
    expect(calls[0][1].method).toBe("GET")
    expect(calls[1][0]).toBe("https://api.openai.com/v1/responses")
    expect(JSON.parse(calls[1][1].body)).toEqual({})
  })

  it("a full key that reaches the Responses API is ready; stored sealed, last four only", async () => {
    openai({ status: 200 }, BAD_REQUEST)
    const saved = await save()
    expect(saved.status).toBe(200)
    expect(saved.json).toMatchObject({ last4: "WXYZ", status: "ready", replaced: false, overriddenByEnv: false })
    expect(JSON.stringify(saved.json)).not.toContain(KEY)
    const { rows } = await db().query(`SELECT * FROM geo.provider_keys`)
    expect(rows[0]).toMatchObject({ provider: "openai", last4: "WXYZ", saved_by: OPS_USER, check_status: "ready" })
    expect(rows[0].sealed).toMatch(/^v1:/)
    expect(JSON.stringify(rows)).not.toContain(KEY)
  })

  it("401 invalid credential rejects the key and stores nothing", async () => {
    openai(INVALID, INVALID)
    expect((await save()).json.error).toMatch(/rejected this key \(authentication failed\)/)
    openai({ status: 200 }, INVALID)
    expect((await save()).json.error).toMatch(/authentication failed/)
    expect(await stored()).toBe(0)
  })

  it("a restricted key without List models (401 missing scopes, or 403) is NOT treated as invalid", async () => {
    openai(NO_SCOPE_401, BAD_REQUEST)
    expect((await save()).json).toMatchObject({ status: "restricted_ready" })
    openai(NO_SCOPE_403, BAD_REQUEST)
    expect((await save()).json).toMatchObject({ status: "restricted_ready", replaced: true })
    expect((await save()).json.note).toMatch(/does not need/)
    expect(await stored()).toBe(1)
  })

  it("a real key without Responses API permission is saved with a clear warning, not rejected", async () => {
    openai({ status: 200 }, { status: 401, error: { message: "You have insufficient permissions for this operation. Missing scopes: api.responses.write." } })
    const r = await save()
    expect(r.status).toBe(200)
    expect(r.json.status).toBe("no_responses_permission")
    expect(r.json.note).toMatch(/Responses API/)
    expect(r.json.note).toMatch(/“List models” is not needed/)
    openai(NO_SCOPE_403, NO_SCOPE_403)
    expect((await save()).json.status).toBe("no_responses_permission")
    const status = await call({ action: "key_status", opsUserId: OPS_USER })
    expect(status.json.keys.find((k: any) => k.provider === "openai")).toMatchObject({ source: "ops", checkStatus: "no_responses_permission" })
  })

  it("an unreachable OpenAI leaves the key saved but unchecked", async () => {
    global.fetch = jest.fn(async () => {
      throw new Error("ECONNRESET")
    }) as any
    expect((await save()).json).toMatchObject({ status: "unchecked" })
  })

  it("records who saved, replaced and removed each key — never the key", async () => {
    const OTHER = "22222222-2222-4222-8222-222222222222"
    openai({ status: 200 }, BAD_REQUEST)
    await save()
    await call({ action: "key_save", provider: "openai", key: "sk-proj-second-key-0000000000000QRST", opsUserId: OTHER })
    expect((await call({ action: "key_delete", provider: "openai", opsUserId: OPS_USER })).status).toBe(200)
    expect((await call({ action: "key_delete", provider: "openai", opsUserId: OPS_USER })).json.error).toMatch(/no key entered/)
    const { rows } = await db().query(`SELECT action, last4, actor, check_status FROM geo.provider_key_events ORDER BY at`)
    expect(rows).toEqual([
      { action: "saved", last4: "WXYZ", actor: OPS_USER, check_status: "ready" },
      { action: "replaced", last4: "QRST", actor: OTHER, check_status: "ready" },
      { action: "removed", last4: "QRST", actor: OPS_USER, check_status: null },
    ])
    const status = await call({ action: "key_status", opsUserId: OPS_USER })
    expect(status.json.events.map((e: any) => e.action)).toEqual(["removed", "replaced", "saved"])
    const { rows: all } = await db().query(`SELECT json_agg(e)::text AS t FROM geo.provider_key_events e`)
    expect(all[0].t).not.toContain(KEY)
    expect(all[0].t).not.toContain("sk-proj-second-key")
  })

  it("uses the OPS key for runs, and the server environment wins over it", async () => {
    openai({ status: 200 }, BAD_REQUEST)
    await save()
    await setGeo({ provider: "openai", model: "gpt-4.1-mini" })
    expect((await planRun({ siteId: pj, keys: ["PJ-01"] })).ok).toBe(true)
    await createRun({ siteId: pj, keys: ["PJ-01"], clientToken: token(), confirmedMaxCost: 9, by: "t" })
    await runGeo()
    const sent = (global.fetch as jest.Mock).mock.calls.find(([u, i]) => String(u).endsWith("/v1/responses") && i.body !== "{}")
    expect(sent[1].headers.Authorization).toBe(`Bearer ${KEY}`)
    const { rows: all } = await db().query(`SELECT (SELECT json_agg(u) FROM geo.runs u)::text || (SELECT json_agg(q) FROM geo.requests q)::text AS t`)
    expect(all[0].t).not.toContain(KEY)

    process.env.GEO_OPENAI_API_KEY = "sk-from-the-server-env-000000001111"
    expect(await resolveKey("openai")).toEqual({ key: "sk-from-the-server-env-000000001111", source: "env" })
    expect((await keyStatus()).find((s: any) => s.provider === "openai")).toMatchObject({ source: "env", last4: "1111" })
  })

  it("a stored key that can no longer be decrypted is reported, not used", async () => {
    openai({ status: 200 }, BAD_REQUEST)
    await save()
    process.env.COOKIE_SECRET = "d".repeat(40)
    expect(await resolveKey("openai")).toBeNull()
    expect((await keyStatus()).find((s: any) => s.provider === "openai")).toMatchObject({ source: "none", unreadable: true })
  })
})

describe("a person's brand verdict", () => {
  const PJ20 = async () => {
    const r = await createRun({ siteId: pj, keys: ["PJ-20", "PJ-01"], clientToken: token(), confirmedMaxCost: 9, by: "t" })
    await runGeo()
    const { rows } = await db().query(
      `SELECT r.id, r.brand_entity, r.brand_mentioned FROM geo.requests r JOIN geo.prompt_versions v ON v.id = r.prompt_version_id JOIN geo.prompts p ON p.id = v.prompt_id
        WHERE r.run_id = $1 AND p.key = 'PJ-20'`,
      [r.runId]
    )
    return { runId: r.runId, req: rows[0] }
  }

  it("overrules the automatic verdict, is recorded, and leaves the answer and the automatic verdict as they were", async () => {
    const { runId, req } = await PJ20()
    expect(req).toMatchObject({ brand_entity: "other", brand_mentioned: true })
    expect((await runMetrics(pj, runId)).nonBranded.mention.num).toBe(0)

    const r = await call({ action: "brand_review", siteId: pj, requestId: req.id, value: "brand", reason: "Testing", opsUserId: OPS_USER })
    expect(r.status).toBe(200)
    expect((await runMetrics(pj, runId)).nonBranded.mention.num).toBe(1)
    const { rows } = await db().query(`SELECT r.brand_entity, c.from_value, c.to_value, c.actor, c.reason FROM geo.requests r JOIN geo.corrections c ON c.request_id = r.id WHERE r.id = $1`, [req.id])
    expect(rows[0]).toEqual({ brand_entity: "other", from_value: "other", to_value: "brand", actor: OPS_USER, reason: "Testing" })
    await expect(db().query(`UPDATE geo.corrections SET to_value = 'other'`)).rejects.toThrow(/not allowed/)
    expect((await call({ action: "brand_review", siteId: pj, requestId: req.id, value: "brand", opsUserId: OPS_USER })).json.error).toMatch(/already/)
  })

  it("cannot be made on another site's answer", async () => {
    const { req } = await PJ20()
    expect((await call({ action: "brand_review", siteId: cf, requestId: req.id, value: "brand", opsUserId: OPS_USER })).json.error).toMatch(/not found/)
  })

  it("older answers without a verdict get one when their run is measured", async () => {
    const { runId, req } = await PJ20()
    await db().query(`UPDATE geo.requests SET brand_entity = NULL, extractor_version = NULL WHERE id = $1`, [req.id])
    await runMetrics(pj, runId)
    const { rows } = await db().query(`SELECT brand_entity, extractor_version FROM geo.requests WHERE id = $1`, [req.id])
    expect(rows[0]).toEqual({ brand_entity: "other", extractor_version: "entity-v1" })
  })
})
