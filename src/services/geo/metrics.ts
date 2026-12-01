import { GeoError, type RequestState } from "./types"

/**
 * The numbers, counted straight from stored answers — no rollup table, no combined score. This is
 * the one implementation: the overview, the run page and Compare all call it.
 *
 *   coverage                usable answers / planned requests
 *   search coverage         usable answers where the engine searched / usable answers where that is
 *                           known; unknown is reported beside it, never folded in
 *   protocol mismatch       a required-search API answer that shows no search. Kept and shown, but
 *                           left out of the brand and citation rates: it is not the benchmark asked for
 *   mention rate            comparable answers whose effective verdict is "brand" (a person's
 *                           correction if any, else the automatic one) / comparable answers
 *   review · other · absent comparable answers still to review, naming something else, or not
 *                           naming the brand at all — each counted and shown, none folded into a rate
 *   citation rate           comparable answers citing an own domain inline / comparable answers whose
 *                           citations can be counted (an incomplete source list cannot)
 *
 * A failed, refused, cancelled, skipped or uncertain request is a coverage gap, never "not
 * mentioned". A rate with nothing to divide by is N/A (pct null), not 0%. Branded and non-branded
 * are always reported apart, and so is each question category. One set of numbers is one provider,
 * model and mode; API answers and consumer-app captures are never counted together.
 */

export const METRICS_VERSION = "metrics-v2"

export interface MetricRow {
  state: RequestState
  provider: string
  model: string
  mode: string
  branded: boolean
  category?: string
  hasAnswer: boolean
  brandMentioned: boolean | null
  /** The effective entity verdict (geo.effective_entity). */
  brandEntity: "brand" | "other" | "unclear" | null
  searchObserved: boolean | null
  citationsSupported: boolean | null
  citesOwn: boolean
  /** The run required search (API runs only). */
  searchRequired?: boolean
  /** Captured answers: in, elsewhere or unknown. */
  market?: string | null
}

export interface Rate {
  num: number
  den: number
  /** 0–100, one decimal; null when den is 0. */
  pct: number | null
}

export interface Block {
  mention: Rate
  citation: Rate
  review: number
  otherMeaning: number
  absent: number
}

export interface Metrics extends Block {
  version: string
  asOf: string
  planned: number
  usable: number
  coverage: Rate
  branded: Block
  nonBranded: Block
  /** Usable answers where the engine searched the web, of those where it is known. */
  search: Rate
  searchUnknown: number
  /** Required-search answers with no search shown: kept out of the brand and citation rates. */
  protocolMismatch: number
  /** Captured answers recorded or corrected as not for India. */
  marketElsewhere: number
  marketUnknown: number
  /** Requests that produced no usable answer, by state. */
  gaps: Partial<Record<RequestState, number>>
  byCategory: Record<string, { usable: number; search: Rate } & Block>
}

export const rate = (num: number, den: number): Rate => ({ num, den, pct: den > 0 ? Math.round((num / den) * 1000) / 10 : null })

export const isUsable = (r: Pick<MetricRow, "state" | "hasAnswer">) => (r.state === "succeeded" || r.state === "partial") && r.hasAnswer

export const isMismatch = (r: Pick<MetricRow, "mode" | "searchRequired" | "searchObserved">) =>
  r.mode === "api" && r.searchRequired === true && r.searchObserved !== true

function block(rows: MetricRow[]): Block & { comparable: MetricRow[] } {
  const comparable = rows.filter((r) => isUsable(r) && !isMismatch(r))
  const citable = comparable.filter((r) => r.citationsSupported === true)
  return {
    comparable,
    mention: rate(comparable.filter((r) => r.brandEntity === "brand").length, comparable.length),
    citation: rate(citable.filter((r) => r.citesOwn).length, citable.length),
    review: comparable.filter((r) => r.brandEntity === "unclear").length,
    otherMeaning: comparable.filter((r) => r.brandEntity === "other").length,
    absent: comparable.filter((r) => r.brandEntity == null).length,
  }
}

const strip = ({ comparable: _c, ...b }: Block & { comparable: MetricRow[] }): Block => b

const searchRate = (usable: MetricRow[]) =>
  rate(usable.filter((r) => r.searchObserved === true).length, usable.filter((r) => r.searchObserved !== null).length)

export function computeMetrics(rows: MetricRow[], planned = rows.length, asOf = new Date()): Metrics {
  /* API answers are one provider + model; a consumer app is one app whatever model label it showed. */
  const combos = new Set(rows.map((r) => (r.mode === "app" ? `${r.provider}|app` : `${r.provider}|${r.model}|${r.mode}`)))
  if (combos.size > 1) throw new GeoError("These answers come from more than one provider, model or mode (API vs consumer app); measure them separately.")
  const usable = rows.filter(isUsable)
  const gaps: Partial<Record<RequestState, number>> = {}
  for (const r of rows) if (!isUsable(r)) gaps[r.state] = (gaps[r.state] ?? 0) + 1
  const byCategory: Metrics["byCategory"] = {}
  for (const c of [...new Set(rows.map((r) => r.category ?? "uncategorised"))].sort()) {
    const inCat = rows.filter((r) => (r.category ?? "uncategorised") === c)
    const u = inCat.filter(isUsable)
    byCategory[c] = { usable: u.length, search: searchRate(u), ...strip(block(inCat)) }
  }
  const app = usable.filter((r) => r.mode === "app")
  return {
    version: METRICS_VERSION,
    asOf: asOf.toISOString(),
    planned,
    usable: usable.length,
    coverage: rate(usable.length, planned),
    ...strip(block(rows)),
    branded: strip(block(rows.filter((r) => r.branded))),
    nonBranded: strip(block(rows.filter((r) => !r.branded))),
    search: searchRate(usable),
    searchUnknown: usable.filter((r) => r.searchObserved === null).length,
    protocolMismatch: usable.filter(isMismatch).length,
    marketElsewhere: app.filter((r) => r.market === "elsewhere").length,
    marketUnknown: app.filter((r) => !r.market || r.market === "unknown").length,
    gaps,
    byCategory,
  }
}
