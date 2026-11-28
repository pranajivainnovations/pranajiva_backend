import { GeoError, type RequestState } from "./types"

/**
 * The numbers, counted straight from stored answers — no rollup table, no combined score.
 *
 *   coverage                usable answers / planned requests
 *   search coverage         usable answers where the engine searched / usable answers where it is known
 *   mention rate            usable answers recognised as naming the brand (entity verdict "brand",
 *                           or a person's correction) / usable answers — a keyword hit read as
 *                           another meaning does not count, an unclear one is "needs review"
 *   citation rate           usable answers citing an own domain inline / usable answers whose
 *                           provider marks citations at all
 *   non-branded visibility  the mention rate over questions that do not name the brand
 *
 * A failed, refused, cancelled, skipped or uncertain request is a coverage gap, never a "not
 * mentioned". A rate with nothing to divide by is N/A (pct null), not 0%. Branded and non-branded
 * are always reported apart. One set of numbers is one provider, model and mode — mixing them is
 * refused, because their answers are not comparable. API answers and answers captured from a
 * consumer app are never counted together.
 */

export interface MetricRow {
  state: RequestState
  provider: string
  model: string
  mode: string
  branded: boolean
  hasAnswer: boolean
  brandMentioned: boolean | null
  /** The effective entity verdict: a person's correction if any, else the automatic one. */
  brandEntity: "brand" | "other" | "unclear" | null
  searchObserved: boolean | null
  citationsSupported: boolean | null
  citesOwn: boolean
}

export interface Rate {
  num: number
  den: number
  /** 0–100, one decimal; null when den is 0. */
  pct: number | null
}

export interface Metrics {
  planned: number
  usable: number
  coverage: Rate
  mention: Rate
  citation: Rate
  branded: { mention: Rate; citation: Rate; review: number; otherMeaning: number }
  nonBranded: { mention: Rate; citation: Rate; review: number; otherMeaning: number }
  /** Usable answers where the engine searched the web, of those where it is known. */
  search: Rate
  searchUnknown: number
  /** Usable answers whose brand verdict is "unclear": not counted as mentions until reviewed. */
  review: number
  /** Usable answers where the name appears but means something else. */
  otherMeaning: number
  /** Requests that produced no usable answer, by state. */
  gaps: Partial<Record<RequestState, number>>
}

export const rate = (num: number, den: number): Rate => ({ num, den, pct: den > 0 ? Math.round((num / den) * 1000) / 10 : null })

export const isUsable = (r: Pick<MetricRow, "state" | "hasAnswer">) => (r.state === "succeeded" || r.state === "partial") && r.hasAnswer

function block(rows: MetricRow[]) {
  const usable = rows.filter(isUsable)
  const citable = usable.filter((r) => r.citationsSupported === true)
  return {
    usable,
    mention: rate(usable.filter((r) => r.brandEntity === "brand").length, usable.length),
    citation: rate(citable.filter((r) => r.citesOwn).length, citable.length),
    review: usable.filter((r) => r.brandEntity === "unclear").length,
    otherMeaning: usable.filter((r) => r.brandEntity === "other").length,
  }
}

export function computeMetrics(rows: MetricRow[], planned = rows.length): Metrics {
  /* API answers are one provider + model; a consumer app is one app whatever model label it showed. */
  const combos = new Set(rows.map((r) => (r.mode === "app" ? `${r.provider}|app` : `${r.provider}|${r.model}|${r.mode}`)))
  if (combos.size > 1) throw new GeoError("These answers come from more than one provider, model or mode (API vs consumer app); measure them separately.")
  const all = block(rows)
  const gaps: Partial<Record<RequestState, number>> = {}
  for (const r of rows) if (!isUsable(r)) gaps[r.state] = (gaps[r.state] ?? 0) + 1
  const b = block(rows.filter((r) => r.branded))
  const nb = block(rows.filter((r) => !r.branded))
  return {
    planned,
    usable: all.usable.length,
    coverage: rate(all.usable.length, planned),
    mention: all.mention,
    citation: all.citation,
    branded: { mention: b.mention, citation: b.citation, review: b.review, otherMeaning: b.otherMeaning },
    nonBranded: { mention: nb.mention, citation: nb.citation, review: nb.review, otherMeaning: nb.otherMeaning },
    search: rate(all.usable.filter((r) => r.searchObserved === true).length, all.usable.filter((r) => r.searchObserved !== null).length),
    searchUnknown: all.usable.filter((r) => r.searchObserved === null).length,
    review: all.review,
    otherMeaning: all.otherMeaning,
    gaps,
  }
}
