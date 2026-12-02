import { close, db, rebuild, siteId } from "../__testkit__"
import { connectorKeyStatus, removeConnectorKey, resolveConnectorKey, saveConnectorKey } from "../../seo/connector-keys"
import { openKey } from "../keys"

/**
 * Suite P — Sprint 3D: the Bing Webmaster API key, sealed like the GEO provider keys. Bing is never
 * contacted: the save-time check runs against a fake fetch.
 */

let pj: string
beforeAll(async () => {
  await rebuild()
  pj = await siteId("pranajiva")
  process.env.COOKIE_SECRET = process.env.COOKIE_SECRET || "test-cookie-secret-0123456789"
})
afterAll(close)
beforeEach(async () => {
  await db().query(`DELETE FROM seo.connector_keys`)
  delete process.env.SEO_BING_WEBMASTER_API_KEY
})

const BY = "66666666-6666-4666-8666-666666666666"
const KEY = "0123456789abcdef0123456789abWXYZ"
const sites = (list: unknown, status = 200) =>
  (async () => ({ status, ok: status >= 200 && status < 300, json: async () => list })) as unknown as typeof fetch

it("seals the key, shows only its last four, and records who saved it", async () => {
  const r = await saveConnectorKey(pj, "bing_webmaster", KEY, BY, sites({ d: [{ Url: "https://pranajiva.in/", IsVerified: true }] }))
  expect(r).toMatchObject({ last4: "WXYZ", status: "ready", replaced: false })
  const { rows } = await db().query(`SELECT sealed::text AS s, last4 FROM seo.connector_keys`)
  expect(rows[0].s).not.toContain(KEY)
  expect(rows[0].last4).toBe("WXYZ")
  /* A GEO key can never be opened as a connector key, or the reverse: separate HKDF labels. */
  expect(openKey(rows[0].s)).toBeNull()
  expect((await resolveConnectorKey(pj, "bing_webmaster"))).toEqual({ key: KEY, source: "ops" })
  const st = await connectorKeyStatus(pj)
  expect(JSON.stringify(st)).not.toContain(KEY)
  expect(st.keys[0]).toMatchObject({ connector: "bing_webmaster", source: "ops", last4: "WXYZ", checkStatus: "ready" })
  expect(st.events[0]).toMatchObject({ action: "saved", last4: "WXYZ", actor: BY })
})

it("a key Bing rejects is not stored; a site missing from the account is saved with a warning", async () => {
  await expect(saveConnectorKey(pj, "bing_webmaster", KEY, BY, sites({ ErrorCode: 14, Message: "InvalidApiKey" }, 401))).rejects.toThrow(/rejected/)
  expect((await db().query(`SELECT COUNT(*)::int AS n FROM seo.connector_keys`)).rows[0].n).toBe(0)
  const r = await saveConnectorKey(pj, "bing_webmaster", KEY, BY, sites({ d: [{ Url: "https://other.example/", IsVerified: true }] }))
  expect(r.status).toBe("site_not_verified")
  await expect(saveConnectorKey(pj, "bing_webmaster", "short", BY, sites({ d: [] }))).rejects.toThrow(/does not look like/)
})

it("the server's own key wins; removing is logged; the event log cannot be edited", async () => {
  await saveConnectorKey(pj, "bing_webmaster", KEY, BY, sites({ d: [] }))
  process.env.SEO_BING_WEBMASTER_API_KEY = "server-key-000000000000000000ABCD"
  expect(await resolveConnectorKey(pj, "bing_webmaster")).toEqual({ key: "server-key-000000000000000000ABCD", source: "env" })
  delete process.env.SEO_BING_WEBMASTER_API_KEY
  await removeConnectorKey(pj, "bing_webmaster", BY)
  expect(await resolveConnectorKey(pj, "bing_webmaster")).toBeNull()
  expect((await connectorKeyStatus(pj)).events.map((e) => e.action).slice(0, 2)).toEqual(["removed", "saved"])
  await expect(db().query(`DELETE FROM seo.connector_key_events`)).rejects.toThrow()
})
