import type { Evidence, Provider, ProviderCapabilities, ProviderResult } from "../types"

/**
 * Gemini API (generateContent) with Grounding with Google Search. Facts below are from the official
 * docs read on 1 Dec 2026 (ai.google.dev → aistudio.google.com/docs/google-search, /docs/pricing,
 * /docs/models, /api-reference/generate-content). Its own key — GEO_GEMINI_API_KEY on the server, or
 * the one entered in OPS — never another feature's key.
 *
 *   request   POST v1beta/models/{model}:generateContent, header x-goog-api-key;
 *             systemInstruction = the neutral instruction, contents = the question, unchanged;
 *             tools [{google_search: {}}]; toolConfig.retrievalConfig {latLng, languageCode} — the
 *             only location controls documented (there is no country setting);
 *             generationConfig.maxOutputTokens
 *   response  candidates[0].content.parts[].text; groundingMetadata: webSearchQueries,
 *             groundingChunks[].web {uri, title}, groundingSupports[] {segment {startIndex,
 *             endIndex, partIndex} in BYTES, groundingChunkIndices}; usageMetadata
 *
 * What it cannot do, and how GEO treats that (also stated on every run as its capabilities):
 *   - search cannot be forced: runs record search as observed, never "required"
 *   - no cap on searches per answer, and "generateContent responses do not return the total billed
 *     search query count" (Gemini 3+ bills per query): the price must carry an assumed maximum,
 *     which the reservation uses and each answer is charged at until a bill says otherwise
 *   - chunk URIs are vertexaisearch.cloud.google.com redirect links with the source domain as the
 *     title: the domain identifies the source, the redirect is kept and never followed
 *   - webSearchQueries lists only queries linked to cited sources ("not a billing count"), so an
 *     answer with no grounding metadata has an unknown search status, not "did not search"
 *
 * No model fallback: an unknown or retired model fails; GEO never substitutes another.
 */

export const GEMINI_CAPABILITIES: ProviderCapabilities = {
  searchForcing: false,
  searchCeilingEnforced: false,
  searchCountReported: false,
  location: "approximate: coordinates and language only (no country setting)",
  citationIdentity: "domain",
  docs: "aistudio.google.com/docs/google-search · /docs/pricing · /api-reference/generate-content",
  checkedOn: "2026-12-01",
}

const BASE = "https://generativelanguage.googleapis.com/v1beta/models"
const NO_KEY = "No Gemini key for GEO: enter it in GEO → Settings, or set GEO_GEMINI_API_KEY on the server."

/** Where "the searcher" is said to be, per market: there is no country field, only coordinates. */
const MARKET_POINT: Record<string, { latitude: number; longitude: number }> = {
  IN: { latitude: 28.6139, longitude: 77.209 }, // New Delhi
}

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i

/** UTF-8 byte offset → JS string index (Gemini segments count bytes). */
export function byteToIndex(text: string, byte: number): number {
  let bytes = 0
  let i = 0
  for (const ch of text) {
    if (bytes >= byte) return i
    const cp = ch.codePointAt(0) ?? 0
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    i += ch.length
  }
  return i
}

export function geminiRequestBody(input: { prompt: string; instructions: string; country: string; language?: string; maxOutputTokens: number }) {
  const point = MARKET_POINT[input.country]
  return {
    systemInstruction: { parts: [{ text: input.instructions }] },
    contents: [{ role: "user", parts: [{ text: input.prompt }] }],
    tools: [{ google_search: {} }],
    toolConfig: { retrievalConfig: { languageCode: `${input.language ?? "en"}-${input.country}`, ...(point ? { latLng: point } : {}) } },
    generationConfig: { maxOutputTokens: input.maxOutputTokens },
  }
}

function classify(status: number, body: any, retryAfter: string | null): ProviderResult {
  const err = body?.error ?? {}
  const reason = String((err.details ?? []).find((d: any) => d?.reason)?.reason ?? err.status ?? `http_${status}`)
  const code = reason.slice(0, 40)
  const message = String(err.message ?? `HTTP ${status}`).slice(0, 500)
  const retryInfo = (err.details ?? []).find((d: any) => String(d?.["@type"] ?? "").endsWith("RetryInfo"))?.retryDelay
  const seconds = retryAfter && /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) : retryInfo && /^\d+(\.\d+)?s$/.test(retryInfo) ? Number(retryInfo.slice(0, -1)) : null
  const after = seconds != null ? Math.round(seconds * 1000) : undefined
  if (/API_KEY_INVALID|API_KEY_EXPIRED/.test(reason) || status === 401)
    return { ok: false, retry: "never", code, message: "The GEO Gemini key was rejected.", stopProvider: true }
  if (status === 403)
    return { ok: false, retry: "never", code, message: `Gemini refused this key's access (${message}). Check the key's project has the Generative Language API enabled.`, stopProvider: true }
  if (status === 429 && /billing|credit|prepay|quota.*exceeded.*limit:\s*0/i.test(message))
    return { ok: false, retry: "never", code, message: "The GEO Gemini project has no billing or no quota for this model.", stopProvider: true }
  if (status === 429 || status >= 500) return { ok: false, retry: "transient", code, message, retryAfterMs: after }
  if (status === 404) return { ok: false, retry: "never", code, message: `Gemini does not offer this model (${message}). GEO never switches to another model.`, stopProvider: true }
  return { ok: false, retry: "never", code, message }
}

const REFUSED = /^(SAFETY|RECITATION|BLOCKLIST|PROHIBITED_CONTENT|SPII|IMAGE_SAFETY|LANGUAGE)$/

/** Pure: a generateContent response body → answer and evidence. Exported for the fixtures. */
export function parseGeminiResponse(json: any): ProviderResult {
  if (json?.error) return classify(Number(json.error.code) || 500, json, null)
  if (!json || typeof json !== "object" || (!Array.isArray(json.candidates) && !json.promptFeedback))
    return { ok: false, retry: "uncertain", code: "bad_body", message: "Gemini's answer was not in the documented shape." }
  const usage = json.usageMetadata
  const tokens =
    usage && typeof usage.promptTokenCount === "number"
      ? {
          /* Tool-use prompt tokens are counted as input, thinking tokens as output (billed at the output rate). */
          inputTokens: usage.promptTokenCount + (usage.toolUsePromptTokenCount ?? 0),
          outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
        }
      : null
  const blocked = json.promptFeedback?.blockReason
  const cand = json.candidates?.[0]
  if (blocked || !cand)
    return {
      ok: true,
      status: "refused",
      answer: "",
      actualModel: json.modelVersion ? String(json.modelVersion) : null,
      requestId: json.responseId ? String(json.responseId) : null,
      searchObserved: null,
      evidence: [],
      usage: tokens ? { ...tokens, searchCalls: 0, searchCallsReported: false } : null,
      note: blocked ? `Blocked: ${blocked}` : "No answer candidate.",
    }

  const parts: any[] = Array.isArray(cand.content?.parts) ? cand.content.parts : []
  const texts = parts.map((p) => (typeof p?.text === "string" && !p.thought ? p.text : ""))
  const starts: number[] = []
  let answer = ""
  for (const t of texts) {
    starts.push(answer.length)
    answer += t
  }

  const gm = cand.groundingMetadata
  const chunks: any[] = Array.isArray(gm?.groundingChunks) ? gm.groundingChunks : []
  const queries: string[] = Array.isArray(gm?.webSearchQueries) ? gm.webSearchQueries.filter((q: unknown) => typeof q === "string" && q.trim()) : []
  const chunkEvidence = (c: any): Pick<Evidence, "url" | "title" | "sourceDomain"> | null => {
    const uri = c?.web?.uri
    if (typeof uri !== "string" || !/^https?:\/\//i.test(uri)) return null
    const title = typeof c.web.title === "string" ? c.web.title.trim() : null
    return { url: uri, title, sourceDomain: title && DOMAIN.test(title) ? title.toLowerCase() : null }
  }
  const evidence: Evidence[] = []
  const cited = new Set<number>()
  for (const s of Array.isArray(gm?.groundingSupports) ? gm.groundingSupports : []) {
    const seg = s?.segment ?? {}
    const pi = Number.isInteger(seg.partIndex) ? seg.partIndex : 0
    const text = texts[pi] ?? ""
    const start = typeof seg.startIndex === "number" ? starts[pi] + byteToIndex(text, seg.startIndex) : null
    const end = typeof seg.endIndex === "number" ? starts[pi] + byteToIndex(text, seg.endIndex) : null
    for (const idx of Array.isArray(s?.groundingChunkIndices) ? s.groundingChunkIndices : []) {
      const e = chunkEvidence(chunks[idx])
      if (!e) continue
      cited.add(idx)
      evidence.push({ kind: "inline", ...e, start, end })
    }
  }
  chunks.forEach((c, i) => {
    if (cited.has(i)) return
    const e = chunkEvidence(c)
    if (e) evidence.push({ kind: "source", ...e })
  })

  const reason = String(cand.finishReason ?? "")
  const status = REFUSED.test(reason) && !answer.trim() ? "refused" : reason === "MAX_TOKENS" ? "partial" : "succeeded"
  return {
    ok: true,
    status,
    answer,
    actualModel: json.modelVersion ? String(json.modelVersion) : null,
    requestId: json.responseId ? String(json.responseId) : null,
    /* Metadata only lists searches tied to cited sources: none shown is "unknown", not "no". */
    searchObserved: queries.length > 0 || chunks.length > 0 ? true : null,
    evidence,
    usage: tokens ? { ...tokens, searchCalls: queries.length, searchCallsReported: false } : null,
    note: reason && reason !== "STOP" ? `Finished: ${reason}` : undefined,
    /* groundingMetadata.webSearchQueries as reported (empty strings dropped); absent = not reported. */
    searchQueries: Array.isArray(gm?.webSearchQueries) ? queries.map((q) => ({ query: q.trim().slice(0, 500), field: "groundingMetadata.webSearchQueries" })) : undefined,
  }
}

export const geminiProvider: Provider = {
  id: "gemini",
  mode: "api",
  citations: true,
  capabilities: GEMINI_CAPABILITIES,
  needsKey: true,
  unavailable(apiKey) {
    return apiKey ? null : NO_KEY
  },
  async call(input) {
    const key = input.apiKey
    if (!key) return { ok: false, retry: "never", code: "no_key", message: NO_KEY, stopProvider: true }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(input.model)) return { ok: false, retry: "never", code: "bad_model", message: "The model name is not valid.", stopProvider: true }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), input.timeoutMs)
    let res: Response
    try {
      res = await fetch(`${BASE}/${encodeURIComponent(input.model)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(geminiRequestBody(input)),
        signal: controller.signal,
      })
    } catch (e: any) {
      clearTimeout(timer)
      const cause = String(e?.cause?.code ?? "")
      if (/^(ENOTFOUND|ECONNREFUSED|EAI_AGAIN)$/.test(cause)) return { ok: false, retry: "transient", code: cause.toLowerCase(), message: "Could not reach Gemini." }
      return {
        ok: false,
        retry: "uncertain",
        code: e?.name === "AbortError" ? "timeout" : "network",
        message: e?.name === "AbortError" ? "No answer within the time limit." : "The connection dropped before an answer arrived.",
      }
    }
    let json: any = null
    try {
      json = await res.json()
    } catch {
      clearTimeout(timer)
      return res.ok ? { ok: false, retry: "uncertain", code: "bad_body", message: "The answer could not be read." } : classify(res.status, null, res.headers.get("retry-after"))
    }
    clearTimeout(timer)
    if (!res.ok) return classify(res.status, json, res.headers.get("retry-after"))
    return parseGeminiResponse(json)
  },
}
