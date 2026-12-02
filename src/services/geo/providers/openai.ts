import type { Evidence, Provider, ProviderCapabilities, ProviderResult } from "../types"

/**
 * OpenAI Responses API with the built-in web_search tool (developers.openai.com/api/docs/guides/
 * tools-web-search, read 29 Nov 2026). Its own key — GEO_OPENAI_API_KEY on the server, or the one
 * entered in OPS (keys.ts) — never the Cake Studio or Instagram key, so GEO spend can sit in its own
 * OpenAI project with its own limit.
 *
 *   request   instructions + the question as input; tools [{type:"web_search", user_location}];
 *             include web_search_call.action.sources (what was retrieved, kept apart from what
 *             is cited); max_output_tokens and max_tool_calls bound the cost; store:false
 *   response  output[] holds web_search_call items (did it search, how many times, sources) and
 *             a message whose output_text carries url_citation annotations (url, title, offsets)
 *
 * No idempotency header is documented for this endpoint, so a request that times out after being
 * sent is reported "uncertain" and is not repeated automatically.
 */

export const OPENAI_CAPABILITIES: ProviderCapabilities = {
  searchForcing: true,
  searchCeilingEnforced: true,
  searchCountReported: true,
  location: "approximate country (user_location)",
  citationIdentity: "url",
  docs: "developers.openai.com/api/docs/guides/tools-web-search",
  checkedOn: "2026-11-29",
}

const URL_RESPONSES = "https://api.openai.com/v1/responses"
const NO_KEY = "No OpenAI key for GEO: enter it in GEO → Settings, or set GEO_OPENAI_API_KEY on the server."

function classify(status: number, body: any, retryAfter: string | null): ProviderResult {
  const code = String(body?.error?.code ?? body?.error?.type ?? `http_${status}`)
  const message = String(body?.error?.message ?? `HTTP ${status}`).slice(0, 500)
  const after = retryAfter && /^\d+(\.\d+)?$/.test(retryAfter) ? Math.round(Number(retryAfter) * 1000) : undefined
  if (status === 401 || status === 403) return { ok: false, retry: "never", code, message: "The GEO OpenAI key was rejected.", stopProvider: true }
  if (status === 429 && /insufficient_quota|billing/i.test(code + message))
    return { ok: false, retry: "never", code, message: "The GEO OpenAI project has no credit or hit its spend limit.", stopProvider: true }
  if (status === 429 || status >= 500) return { ok: false, retry: "transient", code, message, retryAfterMs: after }
  if (status === 404 || /model/i.test(code)) return { ok: false, retry: "never", code, message, stopProvider: true }
  return { ok: false, retry: "never", code, message }
}

/** Pure: an OpenAI response body → answer and evidence. Exported for the fixtures. */
export function parseOpenAiResponse(json: any): ProviderResult {
  if (json?.error) return { ok: false, retry: "never", code: String(json.error.code ?? "error"), message: String(json.error.message ?? "Error") }
  const output: any[] = Array.isArray(json?.output) ? json.output : []
  const searches = output.filter((o) => o?.type === "web_search_call")
  const evidence: Evidence[] = []
  let answer = ""
  let refused = false
  for (const item of output) {
    if (item?.type === "web_search_call") {
      for (const s of item?.action?.sources ?? []) if (s?.url) evidence.push({ kind: "source", url: String(s.url), title: s.title ? String(s.title) : null })
      continue
    }
    if (item?.type !== "message") continue
    for (const part of item.content ?? []) {
      if (part?.type === "refusal") {
        refused = true
        continue
      }
      if (part?.type !== "output_text" || typeof part.text !== "string") continue
      const offset = answer.length
      for (const a of part.annotations ?? []) {
        if (a?.type !== "url_citation" || !a.url) continue
        evidence.push({
          kind: "inline",
          url: String(a.url),
          title: a.title ? String(a.title) : null,
          start: typeof a.start_index === "number" ? offset + a.start_index : null,
          end: typeof a.end_index === "number" ? offset + a.end_index : null,
        })
      }
      answer += part.text
    }
  }
  const u = json?.usage
  const usage =
    u && typeof u.input_tokens === "number" && typeof u.output_tokens === "number"
      ? { inputTokens: u.input_tokens, outputTokens: u.output_tokens, searchCalls: searches.length }
      : null
  const status = refused && !answer ? "refused" : json?.status === "incomplete" ? "partial" : "succeeded"
  /* What it searched for, as reported: action.queries (current), else action.query (deprecated). The
     docs say this is usually, not always, filled — so a search with neither field is "not reported". */
  const searchQueries: Array<{ query: string; field: string }> = []
  let reported = searches.length === 0
  for (const s of searches) {
    const a = s?.action
    if (a?.type && a.type !== "search") continue
    if (Array.isArray(a?.queries)) {
      reported = true
      for (const q of a.queries) if (typeof q === "string" && q.trim()) searchQueries.push({ query: q.trim().slice(0, 500), field: "web_search_call.action.queries" })
    } else if (typeof a?.query === "string") {
      reported = true
      if (a.query.trim()) searchQueries.push({ query: a.query.trim().slice(0, 500), field: "web_search_call.action.query" })
    }
  }
  return {
    ok: true,
    status,
    answer,
    actualModel: json?.model ? String(json.model) : null,
    requestId: json?.id ? String(json.id) : null,
    searchObserved: searches.length > 0,
    evidence,
    usage,
    note: json?.status === "incomplete" ? `Incomplete: ${json?.incomplete_details?.reason ?? "unknown"}` : undefined,
    searchQueries: reported || searchQueries.length ? searchQueries : undefined,
  }
}

export const openAiProvider: Provider = {
  id: "openai",
  mode: "api",
  citations: true,
  capabilities: OPENAI_CAPABILITIES,
  needsKey: true,
  unavailable(apiKey) {
    return apiKey ? null : NO_KEY
  },
  async call(input) {
    const key = input.apiKey
    if (!key) return { ok: false, retry: "never", code: "no_key", message: NO_KEY, stopProvider: true }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), input.timeoutMs)
    let res: Response
    try {
      res = await fetch(URL_RESPONSES, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: input.model,
          instructions: input.instructions,
          input: input.prompt,
          tools: [{ type: "web_search", user_location: { type: "approximate", country: input.country } }],
          /* "required" makes the model call a tool — the only tool offered is web search. */
          tool_choice: input.searchMode === "required" ? "required" : "auto",
          include: ["web_search_call.action.sources"],
          max_output_tokens: input.maxOutputTokens,
          max_tool_calls: input.maxSearchCalls,
          store: false,
        }),
        signal: controller.signal,
      })
    } catch (e: any) {
      clearTimeout(timer)
      /* Refused before anything was sent (no DNS, no connection): safe to try again. Otherwise it may have been billed. */
      const cause = String(e?.cause?.code ?? "")
      if (/^(ENOTFOUND|ECONNREFUSED|EAI_AGAIN)$/.test(cause)) return { ok: false, retry: "transient", code: cause.toLowerCase(), message: "Could not reach OpenAI." }
      return { ok: false, retry: "uncertain", code: e?.name === "AbortError" ? "timeout" : "network", message: e?.name === "AbortError" ? "No answer within the time limit." : "The connection dropped before an answer arrived." }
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
    return parseOpenAiResponse(json)
  },
}
