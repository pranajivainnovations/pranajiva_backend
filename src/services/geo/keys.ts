import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "crypto"

import { seoDb } from "../seo/db"
import { GeoError } from "./types"

/**
 * The GEO provider API keys.
 *
 * The server environment (GEO_OPENAI_API_KEY …) always wins. When it has no key for a provider,
 * a key entered in OPS → GEO → Settings is used instead — the interim route for an owner who has a
 * key but no access to the server's .env yet.
 *
 * An OPS-entered key is stored sealed (geo.provider_keys.sealed): AES-256-GCM, the scheme of
 * ai-video/secret-box.ts and meta/token-box.ts, under its own HKDF label so nothing else sealed
 * from the same root secret can open it, nor the reverse. Only its last four characters are ever
 * shown again. It never appears in settings, runs, logs or exports. GEO_KEY_SECRET overrides the
 * root; setting it later makes stored keys unreadable, and OPS asks for them again.
 *
 * Keys are per provider, not per site: one GEO project per provider, with its own spend limit.
 */

export const KEY_PROVIDERS = {
  openai: { label: "OpenAI", env: "GEO_OPENAI_API_KEY", prefixes: ["sk-"], usable: true },
  /* Google AI Studio has issued "AQ." auth keys by default since 28 May 2026; older standard keys start "AIza". */
  gemini: { label: "Google Gemini", env: "GEO_GEMINI_API_KEY", prefixes: ["AIza", "AQ."], usable: true },
  anthropic: { label: "Anthropic Claude", env: "GEO_ANTHROPIC_API_KEY", prefixes: ["sk-ant-"], usable: false },
  perplexity: { label: "Perplexity", env: "GEO_PERPLEXITY_API_KEY", prefixes: ["pplx-"], usable: false },
} as const
export type KeyProvider = keyof typeof KEY_PROVIDERS

const LABEL = "geo.provider_keys.v1"
const PREFIX = "v1"

function boxKey(label: string = LABEL): Buffer {
  const root = process.env.GEO_KEY_SECRET || process.env.COOKIE_SECRET || process.env.JWT_SECRET
  if (!root || root.length < 16) throw new GeoError("The server has no secret to encrypt keys with (COOKIE_SECRET or JWT_SECRET).")
  return Buffer.from(hkdfSync("sha256", root, label, label, 32))
}

/** label: each kind of secret is sealed under its own HKDF label, so one cannot open another. */
export function sealKey(plaintext: string, label: string = LABEL): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", boxKey(label), iv)
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return [PREFIX, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(":")
}

export function openKey(sealed: string, label: string = LABEL): string | null {
  const parts = String(sealed ?? "").split(":")
  if (parts.length !== 4 || parts[0] !== PREFIX) return null
  try {
    const d = createDecipheriv("aes-256-gcm", boxKey(label), Buffer.from(parts[1], "base64url"))
    d.setAuthTag(Buffer.from(parts[2], "base64url"))
    return Buffer.concat([d.update(Buffer.from(parts[3], "base64url")), d.final()]).toString("utf8")
  } catch {
    return null
  }
}

const last4 = (k: string) => (k.length >= 20 ? k.slice(-4) : "")
const isProvider = (p: string): p is KeyProvider => Object.prototype.hasOwnProperty.call(KEY_PROVIDERS, p)

/** The key to use for a provider: the environment first, then the one entered in OPS. */
export async function resolveKey(provider: string): Promise<{ key: string; source: "env" | "ops" } | null> {
  if (!isProvider(provider)) return null
  const env = process.env[KEY_PROVIDERS[provider].env]
  if (env) return { key: env, source: "env" }
  const { rows } = await seoDb().query(`SELECT sealed FROM geo.provider_keys WHERE provider = $1`, [provider])
  const key = rows[0] ? openKey(rows[0].sealed) : null
  return key ? { key, source: "ops" } : null
}

export interface KeyStatus {
  provider: KeyProvider
  label: string
  env: string
  usable: boolean
  /** Which key is in use: the server's, the one entered in OPS, or none. */
  source: "env" | "ops" | "none"
  last4: string
  savedAt: string | null
  savedBy: string | null
  /** An OPS key that can no longer be decrypted (the root secret changed): enter it again. */
  unreadable: boolean
  /** What the save-time check found for the OPS key (keys entered on the server are not checked). */
  checkStatus: string | null
  checkNote: string | null
}

export async function keyStatus(): Promise<KeyStatus[]> {
  const { rows } = await seoDb().query(`SELECT provider, sealed, last4, saved_by, saved_at, check_status, check_note FROM geo.provider_keys`)
  return (Object.keys(KEY_PROVIDERS) as KeyProvider[]).map((p) => {
    const meta = KEY_PROVIDERS[p]
    const env = process.env[meta.env]
    const row = rows.find((r) => r.provider === p)
    const unreadable = !!row && !openKey(row.sealed)
    const base = {
      provider: p,
      label: meta.label,
      env: meta.env,
      usable: meta.usable,
      savedAt: row?.saved_at?.toISOString?.() ?? null,
      savedBy: row?.saved_by ?? null,
      unreadable,
      checkStatus: row?.check_status ?? null,
      checkNote: row?.check_note ?? null,
    }
    if (env) return { ...base, source: "env" as const, last4: last4(env) }
    if (row && !unreadable) return { ...base, source: "ops" as const, last4: row.last4 }
    return { ...base, source: "none" as const, last4: "" }
  })
}

/**
 * What a save-time check can find. Nothing here can be billed: GET /v1/models is free, and the
 * Responses probe is an empty request — no model, no input — which OpenAI can only refuse.
 *
 *   ready                    the key authenticates and can reach the Responses API
 *   restricted_ready         a restricted key without "List models" — not needed by GEO — that can
 *                            reach the Responses API
 *   no_responses_permission  a real key that lacks Responses API permission: saved, with a warning,
 *                            because permissions are edited on the key itself in OpenAI
 *   unchecked                OpenAI could not be reached, or answered something unexpected
 *
 * OpenAI documents a missing permission as 401 — the same status as a wrong key — so the two are
 * told apart by the error itself: "invalid_api_key" / "Incorrect API key" rejects the key; "insufficient
 * permissions" / "missing scopes", or any 403, means the key is real but restricted. An unexplained
 * 401 is treated as authentication failing.
 */
export type CheckStatus = "ready" | "restricted_ready" | "no_responses_permission" | "unchecked"

type Probe = { kind: "ok" | "invalid" | "permission" | "bad_request" | "other"; detail: string }

async function probe(url: string, key: string, init: { method?: string; body?: string } = {}): Promise<Probe> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    const res = await fetch(url, {
      method: init.method ?? "GET",
      headers: { Authorization: `Bearer ${key}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
      body: init.body,
      signal: controller.signal,
    })
    let body: any = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    const code = String(body?.error?.code ?? body?.error?.type ?? "")
    const message = String(body?.error?.message ?? "")
    const detail = `${res.status}${code ? ` ${code}` : ""}`
    if (res.ok) return { kind: "ok", detail }
    if (/insufficient.?permission|missing.?scope|insufficient_permissions/i.test(`${code} ${message}`) || res.status === 403) return { kind: "permission", detail }
    if (res.status === 401) return { kind: "invalid", detail }
    if (res.status === 400 || res.status === 422) return { kind: "bad_request", detail }
    return { kind: "other", detail }
  } catch {
    return { kind: "other", detail: "no answer" }
  } finally {
    clearTimeout(timer)
  }
}

const RESPONSES_PERMISSION =
  "This key is real but cannot use the Responses API, which GEO needs. In OpenAI → API keys, edit this key and set “Responses API” to Write " +
  "(on some dashboards requests are granted under “Model capabilities”); permission changes can take a few minutes. “List models” is not needed."

async function checkKey(provider: KeyProvider, key: string): Promise<{ status: CheckStatus; note: string }> {
  /* Google documents no check that is known to be free, so none is made: the key is proved by the first approved smoke test. */
  if (provider === "gemini")
    return { status: "unchecked", note: "Saved, not yet validated: Google offers no free way to test a key, so validation is pending until the approved smoke test." }
  if (provider !== "openai") return { status: "unchecked", note: "This provider's key is checked when its connection arrives (stage 4)." }
  const models = await probe("https://api.openai.com/v1/models", key)
  if (models.kind === "invalid") throw new GeoError("OpenAI rejected this key (authentication failed). Check it was copied in full.")
  /* Empty body on purpose: with no model and no input there is nothing to generate or bill. */
  const responses = await probe("https://api.openai.com/v1/responses", key, { method: "POST", body: "{}" })
  if (responses.kind === "invalid") throw new GeoError("OpenAI rejected this key (authentication failed). Check it was copied in full.")
  if (responses.kind === "permission") return { status: "no_responses_permission", note: RESPONSES_PERMISSION }
  if (responses.kind === "bad_request" || responses.kind === "ok") {
    return models.kind === "permission"
      ? { status: "restricted_ready", note: "Restricted key: it cannot list models, which GEO does not need, and it reaches the Responses API." }
      : { status: "ready", note: "OpenAI accepted the key and it reaches the Responses API." }
  }
  return { status: "unchecked", note: `Could not confirm the key (models: ${models.detail}; responses: ${responses.detail}). The first run will show whether it works.` }
}

async function logEvent(provider: KeyProvider, action: "saved" | "replaced" | "removed", last: string, status: CheckStatus | null, actor: string) {
  await seoDb().query(`INSERT INTO geo.provider_key_events (provider, action, last4, check_status, actor) VALUES ($1, $2, $3, $4, $5)`, [
    provider,
    action,
    last,
    status,
    actor,
  ])
}

export async function saveKey(
  provider: string,
  raw: unknown,
  by: string
): Promise<{ last4: string; status: CheckStatus; note: string; replaced: boolean; overriddenByEnv: boolean }> {
  if (!isProvider(provider)) throw new GeoError("Choose a provider.")
  const key = String(raw ?? "").trim()
  const meta = KEY_PROVIDERS[provider]
  if (key.length < 20 || key.length > 300 || /\s/.test(key)) throw new GeoError("That does not look like an API key.")
  const prefixes: readonly string[] = meta.prefixes
  if (!prefixes.some((p) => key.startsWith(p)))
    throw new GeoError(`${meta.label} keys start with ${prefixes.map((p) => `“${p}”`).join(" or ")}. Check the whole key was copied, with nothing before it.`)
  const check = await checkKey(provider, key)
  const { rows } = await seoDb().query(
    `INSERT INTO geo.provider_keys (provider, sealed, last4, saved_by, saved_at, check_status, check_note, checked_at)
     VALUES ($1, $2, $3, $4, NOW(), $5, $6, NOW())
     ON CONFLICT (provider) DO UPDATE SET sealed = EXCLUDED.sealed, last4 = EXCLUDED.last4, saved_by = EXCLUDED.saved_by, saved_at = NOW(),
       check_status = EXCLUDED.check_status, check_note = EXCLUDED.check_note, checked_at = NOW()
     RETURNING (xmax <> 0) AS replaced`,
    [provider, sealKey(key), last4(key), by, check.status, check.note]
  )
  const replaced = Boolean(rows[0]?.replaced)
  await logEvent(provider, replaced ? "replaced" : "saved", last4(key), check.status, by)
  return { last4: last4(key), status: check.status, note: check.note, replaced, overriddenByEnv: Boolean(process.env[meta.env]) }
}

export async function deleteKey(provider: string, by: string): Promise<void> {
  if (!isProvider(provider)) throw new GeoError("Choose a provider.")
  const { rows } = await seoDb().query(`DELETE FROM geo.provider_keys WHERE provider = $1 RETURNING last4`, [provider])
  if (!rows[0]) throw new GeoError("There is no key entered in OPS for this provider.")
  await logEvent(provider, "removed", rows[0].last4, null, by)
}

export interface KeyEvent {
  provider: string
  action: "saved" | "replaced" | "removed"
  last4: string
  checkStatus: string | null
  actor: string
  at: string
}

export async function keyEvents(limit = 20): Promise<KeyEvent[]> {
  const { rows } = await seoDb().query(`SELECT provider, action, last4, check_status, actor, at FROM geo.provider_key_events ORDER BY at DESC LIMIT $1`, [limit])
  return rows.map((r) => ({ provider: r.provider, action: r.action, last4: r.last4, checkStatus: r.check_status, actor: r.actor, at: r.at.toISOString() }))
}
