import { normalizeDomain } from "./settings"
import type { Evidence, EvidenceKind } from "./types"

/**
 * Turning an answer into evidence, without guessing:
 *
 *   - URLs are compared after tidying (lower-case host, no "www.", no tracking parameters, no
 *     fragment); the URL exactly as received is kept too. Meaningful parameters (?variant=) stay.
 *   - A URL is the site's own only when its host IS one of the approved domains. Not "contains",
 *     not "ends with": pranajiva.in.example.com and pranajiva-in.com are someone else.
 *   - Only an inline citation is a citation. What the search retrieved but the answer does not
 *     cite is kept as a "source"; a bare link typed into the text is a "text_link".
 *   - The brand is found as a whole word (PranaJivan is not PranaJiva), once per answer.
 *
 * Nothing here fetches a URL from an answer — they are data, never instructions.
 */

const TRACKING = /^(utm_[a-z_]+|gclid|fbclid|msclkid|srsltid|mc_cid|mc_eid|_hsenc|_hsmi)$/i

export function normalizeUrl(raw: string): { url: string; host: string } | null {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null
  const host = normalizeDomain(u.hostname)
  if (!host) return null
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k))
  params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : ""
  const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : ""
  return { url: `https://${host}${path}${query}`, host }
}

export function isOwnedHost(host: string, domains: string[]): boolean {
  const h = normalizeDomain(host)
  return domains.some((d) => normalizeDomain(d) === h)
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** First whole-word occurrence of any alias (case-insensitive; spaces in an alias match any spacing). */
export function findBrand(text: string, aliases: string[]): { alias: string; start: number; end: number } | null {
  if (!text || !aliases.length) return null
  const t = text.normalize("NFKC")
  let best: { alias: string; start: number; end: number } | null = null
  for (const alias of aliases) {
    const a = alias.normalize("NFKC").trim()
    if (!a) continue
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${a.split(/\s+/).map(escape).join("\\s*")}(?![\\p{L}\\p{N}])`, "iu")
    const m = re.exec(t)
    if (m && (!best || m.index < best.start)) best = { alias, start: m.index, end: m.index + m[0].length }
  }
  return best
}

const LINK = /https?:\/\/[^\s<>"'()[\]{}]+/g

export function textLinks(text: string): string[] {
  return (text.match(LINK) ?? []).map((l) => l.replace(/[.,;:!?*_]+$/, ""))
}

export interface CitationRow {
  kind: EvidenceKind
  rawUrl: string
  url: string
  host: string
  title: string | null
  start: number | null
  end: number | null
  owned: boolean
}

/** Every URL of an answer, classified. Unparseable URLs are dropped (they cannot be compared). */
export function buildCitations(answer: string, evidence: Evidence[], domains: string[]): CitationRow[] {
  const out: CitationRow[] = []
  const seen = new Set<string>()
  const add = (kind: EvidenceKind, raw: string, title: string | null, start: number | null, end: number | null, dedupe: boolean) => {
    const n = normalizeUrl(raw)
    if (!n) return
    const k = `${kind}|${n.url}`
    if (dedupe && seen.has(k)) return
    seen.add(k)
    out.push({ kind, rawUrl: raw, url: n.url, host: n.host, title, start, end, owned: isOwnedHost(n.host, domains) })
  }
  for (const e of evidence) if (e.kind === "inline") add("inline", e.url, e.title ?? null, e.start ?? null, e.end ?? null, false)
  for (const e of evidence) if (e.kind === "source") add("source", e.url, e.title ?? null, null, null, true)
  const cited = new Set(out.filter((c) => c.kind === "inline").map((c) => c.url))
  for (const link of textLinks(answer)) {
    const n = normalizeUrl(link)
    if (n && !cited.has(n.url)) add("text_link", link, null, null, null, true)
  }
  return out
}

/** The one thing the citation rate counts: an inline citation to one of the site's own domains. */
export const citesOwn = (rows: Array<Pick<CitationRow, "kind" | "owned">>) => rows.some((c) => c.kind === "inline" && c.owned)
