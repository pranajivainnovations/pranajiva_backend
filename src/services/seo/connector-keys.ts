import { openKey, sealKey } from "../geo/keys"
import { seoDb, SeoError } from "./db"

/**
 * Sprint 3D — the secrets of read-only search reporting connectors (Bing Webmaster API).
 *
 * Same pattern as the GEO provider keys (services/geo/keys.ts): the server environment wins when
 * set (SEO_BING_WEBMASTER_API_KEY); otherwise a key entered in OPS → SEO Health → Settings is used.
 * Entered keys are sealed with AES-256-GCM under their own HKDF label, so a GEO key and a connector
 * key can never open each other. Only the last four characters are shown again. The key is sent to
 * Bing only as the API requires it, never logged, never returned by any read.
 *
 * Google Search Console needs no key here: it reuses the existing read-only service account.
 */


export const CONNECTORS = {
  bing_webmaster: { label: "Bing Webmaster Tools API", env: "SEO_BING_WEBMASTER_API_KEY" },
} as const
export type Connector = keyof typeof CONNECTORS

const LABEL = "seo.connector_keys.v1"
const isConnector = (c: string): c is Connector => Object.prototype.hasOwnProperty.call(CONNECTORS, c)
const last4 = (k: string) => (k.length >= 20 ? k.slice(-4) : "")

/** The key to use: the environment first, then the one entered in OPS. Server-side only. */
export async function resolveConnectorKey(siteId: string, connector: string): Promise<{ key: string; source: "env" | "ops" } | null> {
  if (!isConnector(connector)) return null
  const env = process.env[CONNECTORS[connector].env]
  if (env) return { key: env, source: "env" }
  const { rows } = await seoDb().query(`SELECT sealed FROM seo.connector_keys WHERE site_id = $1 AND connector = $2`, [siteId, connector])
  const key = rows[0] ? openKey(rows[0].sealed, LABEL) : null
  return key ? { key, source: "ops" } : null
}

export type ConnectorCheck = "ready" | "site_not_verified" | "unchecked"

/**
 * Free, read-only: Bing's list of the account's sites (GetUserSites). Tells a wrong key apart, and
 * whether this site is on the account and verified. Nothing is changed in Bing.
 */
export async function checkBingKey(key: string, baseUrl: string, fetcher: typeof fetch = fetch): Promise<{ status: ConnectorCheck; note: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    const res = await fetcher(`https://ssl.bing.com/webmaster/api.svc/json/GetUserSites?apikey=${encodeURIComponent(key)}`, { signal: controller.signal })
    let body: any = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    const code = String(body?.ErrorCode ?? body?.d?.ErrorCode ?? "")
    if (res.status === 401 || res.status === 403 || /InvalidApiKey|NotAuthorized/i.test(code)) throw new SeoError("Bing rejected this key. Check it was copied in full from Bing Webmaster Tools → Settings → API access.")
    const sites: Array<{ Url?: string; IsVerified?: boolean }> = Array.isArray(body?.d) ? body.d : []
    if (!res.ok || !Array.isArray(body?.d)) return { status: "unchecked", note: `Saved. Bing could not be asked to confirm it (${res.status}); the first import will show whether it works.` }
    const host = new URL(baseUrl).hostname.replace(/^www\./, "")
    const site = sites.find((s) => {
      try {
        return new URL(String(s.Url)).hostname.replace(/^www\./, "") === host
      } catch {
        return false
      }
    })
    if (!site) return { status: "site_not_verified", note: `Bing accepted the key, but ${host} is not among the account's ${sites.length} site(s). Add and verify it in Bing Webmaster Tools.` }
    if (site.IsVerified === false) return { status: "site_not_verified", note: `Bing accepted the key; ${host} is on the account but not verified yet.` }
    return { status: "ready", note: `Bing accepted the key and ${host} is a verified site on that account.` }
  } catch (e) {
    if (e instanceof SeoError) throw e
    return { status: "unchecked", note: "Saved. Bing did not answer, so the key is not confirmed yet; the first import will show whether it works." }
  } finally {
    clearTimeout(timer)
  }
}

export async function connectorKeyStatus(siteId: string) {
  const { rows } = await seoDb().query(`SELECT connector, sealed, last4, check_status, check_note, saved_by, saved_at FROM seo.connector_keys WHERE site_id = $1`, [siteId])
  const { rows: events } = await seoDb().query(
    `SELECT connector, action, last4, check_status, actor, at FROM seo.connector_key_events WHERE site_id = $1 ORDER BY at DESC LIMIT 20`,
    [siteId]
  )
  return {
    keys: (Object.keys(CONNECTORS) as Connector[]).map((c) => {
      const row = rows.find((r) => r.connector === c)
      const env = process.env[CONNECTORS[c].env]
      const unreadable = !!row && !openKey(row.sealed, LABEL)
      return {
        connector: c,
        label: CONNECTORS[c].label,
        env: CONNECTORS[c].env,
        source: env ? ("env" as const) : row && !unreadable ? ("ops" as const) : ("none" as const),
        last4: env ? last4(env) : row && !unreadable ? row.last4 : "",
        unreadable,
        checkStatus: row?.check_status ?? null,
        checkNote: row?.check_note ?? null,
        savedBy: row?.saved_by ?? null,
        savedAt: row?.saved_at ? new Date(row.saved_at).toISOString() : null,
      }
    }),
    events: events.map((e) => ({ connector: e.connector, action: e.action, last4: e.last4, checkStatus: e.check_status, actor: e.actor, at: new Date(e.at).toISOString() })),
  }
}

export async function saveConnectorKey(siteId: string, connector: unknown, raw: unknown, by: string, fetcher: typeof fetch = fetch) {
  const c = String(connector ?? "")
  if (!isConnector(c)) throw new SeoError("Unknown connection.")
  const key = String(raw ?? "").trim()
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(key)) throw new SeoError("That does not look like a Bing Webmaster API key (letters and digits, copied in full).")
  const { rows: site } = await seoDb().query(`SELECT base_url FROM seo.sites WHERE id = $1`, [siteId])
  if (!site[0]) throw new SeoError("That site was not found.")
  const check = await checkBingKey(key, site[0].base_url, fetcher)
  const { rows: before } = await seoDb().query(`SELECT 1 FROM seo.connector_keys WHERE site_id = $1 AND connector = $2`, [siteId, c])
  await seoDb().query(
    `INSERT INTO seo.connector_keys (site_id, connector, sealed, last4, check_status, check_note, saved_by, saved_at) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (site_id, connector) DO UPDATE SET sealed = EXCLUDED.sealed, last4 = EXCLUDED.last4, check_status = EXCLUDED.check_status, check_note = EXCLUDED.check_note,
       saved_by = EXCLUDED.saved_by, saved_at = NOW()`,
    [siteId, c, sealKey(key, LABEL), last4(key), check.status, check.note, by]
  )
  await seoDb().query(`INSERT INTO seo.connector_key_events (site_id, connector, action, last4, check_status, actor) VALUES ($1, $2, $3, $4, $5, $6)`, [
    siteId,
    c,
    before[0] ? "replaced" : "saved",
    last4(key),
    check.status,
    by,
  ])
  return { last4: last4(key), status: check.status, note: check.note, replaced: Boolean(before[0]), overriddenByEnv: Boolean(process.env[CONNECTORS[c].env]) }
}

export async function removeConnectorKey(siteId: string, connector: unknown, by: string) {
  const c = String(connector ?? "")
  if (!isConnector(c)) throw new SeoError("Unknown connection.")
  const { rows } = await seoDb().query(`DELETE FROM seo.connector_keys WHERE site_id = $1 AND connector = $2 RETURNING last4`, [siteId, c])
  if (!rows[0]) throw new SeoError("No key is saved for that connection.")
  await seoDb().query(`INSERT INTO seo.connector_key_events (site_id, connector, action, last4, actor) VALUES ($1, $2, 'removed', $3, $4)`, [siteId, c, rows[0].last4, by])
}
