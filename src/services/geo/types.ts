/**
 * GEO Intelligence — the shared vocabulary. A benchmark question is sent, unchanged and without
 * any brand context, to an AI engine's official API with web search on; the answer and every URL
 * it carries are stored as received, and the measurements are counted from them.
 */

export class GeoError extends Error {}

export type ProviderId = "openai" | "fake"
export type Mode = "api"

export type RunStatus = "queued" | "running" | "completed" | "partial" | "failed" | "cancelled" | "budget_blocked"
export type RequestState =
  | "queued"
  | "running"
  | "retry_wait"
  | "succeeded"
  | "partial"
  | "refused"
  | "failed"
  | "skipped"
  | "cancelled"
  | "uncertain"

/** Still holding its reservation: sent or about to be, or sent with no way to know if it was billed. */
export const OUTSTANDING: RequestState[] = ["queued", "running", "retry_wait"]
export const HELD_STATES: RequestState[] = [...OUTSTANDING, "uncertain"]

/** inline = cited in the answer · source = the search retrieved it (not a citation) · text_link = a bare link in the text. */
export type EvidenceKind = "inline" | "source" | "text_link"

export interface Evidence {
  url: string
  title?: string | null
  kind: EvidenceKind
  start?: number | null
  end?: number | null
}

/** A name that is not the brand (pranajiva.com, an Italian studio): its hosts, and words that mark a sentence as being about it. */
export interface UnrelatedEntity {
  name: string
  hosts: string[]
  cues: string[]
}

/** USD. Tokens per million, search calls per thousand — the way the price pages quote them. */
export interface Price {
  input: number
  output: number
  perSearchCall: number
  /** Search content billed as a fixed block of input tokens per call (OpenAI's mini models); 0 when it is in the usage already. */
  searchBlockTokens: number
  /**
   * The provider's reported input tokens already include the search content block, so it is not
   * added again. Unset (false) keeps the conservative original algorithm until a bill confirms it.
   */
  searchTokensInUsage?: boolean
  /** YYYY-MM-DD the price page was read. */
  checkedOn: string
  source: string
}

export interface Usage {
  inputTokens: number
  outputTokens: number
  searchCalls: number
}

export interface ProviderInput {
  prompt: string
  instructions: string
  model: string
  country: string
  maxOutputTokens: number
  maxSearchCalls: number
  timeoutMs: number
  /** run:promptVersion:provider:mode:replicate — what makes this request one logical request. */
  key: string
  /** The API key, resolved by keys.ts (server environment first, then OPS). Null for providers that need none. */
  apiKey: string | null
  /** required: the provider must search before answering; auto: it decides. */
  searchMode: "required" | "auto"
}

export type ProviderResult =
  | {
      ok: true
      status: "succeeded" | "partial" | "refused"
      answer: string
      actualModel: string | null
      requestId: string | null
      /** null: the provider does not say whether it searched. */
      searchObserved: boolean | null
      evidence: Evidence[]
      /** null: no usage reported — the reservation is kept as the cost. */
      usage: Usage | null
      note?: string
    }
  | {
      ok: false
      /**
       * transient — the provider answered with a retryable error (429, 5xx): not billed, retried.
       * never     — key, model or request is wrong: not billed, not retried.
       * uncertain — sent, then no answer (timeout, dropped connection): may have been billed, so the
       *             reservation stays held and nothing is retried without a person deciding to.
       */
      retry: "transient" | "never" | "uncertain"
      code: string
      message: string
      retryAfterMs?: number
      /** Everything else for this provider in the run would fail the same way (bad key, no credit). */
      stopProvider?: boolean
    }

export interface Provider {
  id: ProviderId
  mode: Mode
  /** Whether the provider marks which sources an answer cites (the citation-rate denominator). */
  citations: boolean
  /** Whether it needs an API key (keys.ts resolves it). */
  needsKey: boolean
  /** Why it cannot be used right now (no key, not allowed here), or null. */
  unavailable(apiKey: string | null): string | null
  call(input: ProviderInput): Promise<ProviderResult>
}

/** The exact configuration a run executes with, frozen on the run row. */
export interface RunConfig {
  provider: ProviderId
  mode: Mode
  model: string
  price: Price & { key: string }
  perRequestMax: number
  repeats: number | null
  country: string
  language: string
  maxOutputTokens: number
  maxSearchCalls: number
  maxInputTokens: number
  timeoutMs: number
  maxAttempts: number
  monthlyCapUsd: number
  runCapUsd: number
  brandDomains: string[]
  brandAliases: string[]
  /** Absent on runs made before Sprint 2; the site's current list is used for those. */
  unrelatedEntities?: UnrelatedEntity[]
  instruction: { version: string; text: string }
  citationsSupported: boolean
  /** Absent on runs made before 29 Nov 2026, which let the engine decide ("auto"). */
  searchMode?: "required" | "auto"
}

export interface PromptSnapshot {
  versionId: string
  promptId: string
  key: string
  version: number
  category: string
  branded: boolean
  text: string
  repeats: number
  /** Retry runs: the request being retried, and its replicate number. */
  retryOf?: string
  replicate?: number
}
