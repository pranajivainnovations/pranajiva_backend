import { findAllBrand } from "../evidence"

/**
 * Statements an answer makes about PranaJiva, checked against an approved fact snapshot. Rules only.
 *
 * Verdicts, and what each needs:
 *   conflict      an approved (verified) fact in the snapshot says otherwise — the fact is named
 *   consistent    an approved fact says the same
 *   needs_review  anything else: no approved fact, a fact still needing evidence, a price that may
 *                 have changed, any health or regulatory wording. Never "false" by default.
 *
 * Never judged automatically: clinical efficacy, safety or regulatory status. Those are always
 * "needs review", high severity. A claim is never treated as current fact because a model said it.
 *
 * Which sentences: in an answer to a branded question whose effective verdict is "brand", every
 * sentence (the answer is about PranaJiva); otherwise only sentences that name PranaJiva.
 */

export interface Fact {
  key: string
  type: string
  label: string
  value: string
  scope: string | null
  keywords: string[]
  status: "verified" | "needs_evidence" | "retired"
  asOf: string | null
  sourceUrl?: string | null
}

export interface ClaimRow {
  claimType: "history" | "founding" | "certification" | "availability" | "price" | "health" | "location" | "person" | "shipping" | "composition"
  quote: string
  start: number
  end: number
  normalized: string
  factKey: string | null
  factValue: string | null
  verdict: "consistent" | "conflict" | "needs_review"
  reason: string
  severity: "high" | "medium" | "low"
}

const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20 }

interface Sentence {
  text: string
  start: number
}

/** Words ending in a full stop that do not end a sentence ("Rs. 299", "Dr. Rao", "e.g. neem"). */
const ABBREVIATION = /(?:^|[\s(])(?:rs|dr|mr|mrs|ms|st|no|vs|etc|approx|e\.g|i\.e|pvt|ltd|co|inc)$/i

/**
 * Sentences: a line break, or . ! ? followed by a space (or the end) — so "₹299.00" and "Rs. 299"
 * stay inside their sentence. Markdown emphasis is kept, and offsets stay true to the stored answer.
 */
export function sentences(text: string): Sentence[] {
  const out: Sentence[] = []
  const push = (from: number, to: number) => {
    const raw = text.slice(from, to)
    const lead = raw.length - raw.trimStart().length
    const s = raw.trim()
    if (s.length >= 8) out.push({ text: s, start: from + lead })
  }
  let from = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\n") {
      push(from, i)
      from = i + 1
    } else if (/[.!?]/.test(ch) && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      if (ch === "." && ABBREVIATION.test(text.slice(Math.max(from, i - 8), i))) continue
      push(from, i + 1)
      from = i + 1
    }
  }
  push(from, text.length)
  return out
}

const factBy = (facts: Fact[], key: string) => facts.find((f) => f.key === key && f.status !== "retired") ?? null

const COMPANY_AGE = /\b(established|founded|incorporated|registered|in business|operating|been around|has existed|in existence|started|began|old|ago)\b/i
const PRACTICE = /\b(experience|practi[cs]e|practi[cs]ing|offline|serving customers|tradition)\b/i
const DEVELOPMENT = /\b(in development|being (?:formulated|developed)|coming soon|upcoming|not (?:yet )?(?:on sale|available|launched)|planned|will (?:launch|be launched|be available)|future)\b/i
const OFFERING = /\b(offers?|sells?|selling|range|line|available|products? (?:include|such as|like)|portfolio|catalogue|catalog|collection|includes?)\b/i

const CERT = /\b(GMP(?:[- ]certified)?|ISO\s?\d{3,5}|lab[- ]tested|laboratory[- ]tested|third[- ]party (?:lab[- ])?tested|certified organic|organic[- ]certified|USDA(?: organic)?|Ecocert|FDA[- ](?:approved|registered|certified)|AYUSH[- ](?:approved|certified|licensed)|dermatologically tested|clinically tested|cruelty[- ]free|vegan[- ]certified|Leaping Bunny|PETA[- ]certified)\b/i
const HEALTH =
  /\b(cures?|treats?|treatment for|heals?|clinically proven|medically proven|scientifically proven|prevents? (?:hair ?loss|hair ?fall|acne|disease|infection)|guaranteed (?:results?|to)|no side[- ]effects|100% safe|completely safe|reverses?|regrows?)\b/i
/* Grouped digits first ("2,399", "1,00,000"), else a plain run of digits ("2399") — never a prefix of one. */
const PRICE = /(?:₹|\bRs\.?\s?|\bINR\s?)\s?(\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,2})?(?!\d)/gi
const LOCATION = /\b(?:based in|headquartered in|located in|from|operates (?:from|out of)|registered in|incorporated in)\s+([A-Z][\w]+(?:[ ,]+[A-Z][\w]+){0,3})/
const PERSON = /\b(?:founded by|founder(?:s)?(?: is| are|,)?|co-founded by|led by|CEO(?: is|,)?|started by)\s+((?:(?:Dr|Mr|Ms|Mrs)\.?\s)?[A-Z][a-z]+(?:\s[A-Z][a-z]+){0,3})/
const SHIPPING = /\b(free (?:shipping|delivery)|cash on delivery|\bCOD\b|ships? (?:across|all over|throughout) India|pan[- ]India (?:shipping|delivery)|international (?:shipping|delivery)|ships? (?:worldwide|internationally)|returns? (?:policy|within)|easy returns|refund policy)\b/i
const PERCENT = /\b\d{1,3}(?:\.\d+)?\s?%/

/** A number of years in the sentence, and the words just around it (what the years belong to). */
function yearsIn(s: string): { n: number; before: string; after: string } | null {
  const m = s.match(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)\+?[\s-]*(?:years?|yrs?)\b/i)
  if (!m || m.index == null) return null
  const v = m[1].toLowerCase()
  const end = m.index + m[0].length
  return {
    n: NUM[v] ?? Number(v),
    before: s.slice(Math.max(0, m.index - 45), m.index),
    /* The next six words: "seven years of Ayurvedic practice", "seven years ago". */
    after: s.slice(end).split(/\s+/).slice(0, 7).join(" "),
  }
}

function claim(s: Sentence, c: Omit<ClaimRow, "quote" | "start" | "end">): ClaimRow {
  return { ...c, quote: s.text.slice(0, 500), start: s.start, end: s.start + s.text.length }
}

/** Every claim in the given sentences. A sentence may carry more than one kind of claim. */
export function extractClaims(answer: string, opts: { aliases: string[]; wholeAnswer: boolean; facts: Fact[] }): ClaimRow[] {
  const text = (answer ?? "").normalize("NFKC")
  const named = findAllBrand(text, opts.aliases)
  const all = sentences(text)
  const scope = opts.wholeAnswer ? all : all.filter((s) => named.some((n) => n.start >= s.start && n.start < s.start + s.text.length))
  const out: ClaimRow[] = []
  const facts = opts.facts

  for (const s of scope) {
    const t = s.text

    /* How long — practice vs company age. */
    const y = yearsIn(t)
    if (y != null) {
      const years = y.n
      const exp = factBy(facts, "history.experience")
      const inc = factBy(facts, "history.incorporated")
      /* What the years belong to. Company age when the years are "ago" / "old", or follow "founded",
         "established"… in the same clause; practice when "of practice", "experience" sit next to them;
         otherwise whichever kind of word the sentence has. */
      const companyNear = /^(?:ago|old)\b/i.test(y.after) || /\b(?:established|founded|incorporated|registered|in business|operating|been around|in existence|started|began)\b[^,;]*$/i.test(y.before)
      const practiceNear = PRACTICE.test(y.after) || /\b(experience|practi[cs]e)\w*\s+(?:of|for|spanning)?\s*$/i.test(y.before)
      const aboutCompany = companyNear || (!practiceNear && COMPANY_AGE.test(t))
      const aboutPractice = !aboutCompany && (practiceNear || PRACTICE.test(t))
      if (aboutPractice) {
        if (exp?.status === "verified")
          out.push(claim(s, Number(exp.value) === years
            ? { claimType: "history", normalized: `${years} years of practice`, factKey: exp.key, factValue: exp.value, verdict: "consistent", reason: `Matches ${exp.label.toLowerCase()} (${exp.value} years).`, severity: "low" }
            : { claimType: "history", normalized: `${years} years of practice`, factKey: exp.key, factValue: exp.value, verdict: "conflict", reason: `The approved figure is ${exp.value} years of practice.`, severity: "high" }))
        else out.push(claim(s, { claimType: "history", normalized: `${years} years of practice`, factKey: exp?.key ?? null, factValue: exp?.value ?? null, verdict: "needs_review", reason: "No approved figure for years of practice.", severity: "medium" }))
      } else if (aboutCompany) {
        if (inc?.status === "verified" && years >= 1)
          out.push(claim(s, {
            claimType: "history",
            normalized: `company ${years} years old`,
            factKey: inc.key,
            factValue: inc.value,
            verdict: "conflict",
            reason: `Reads the years as the company's age. The company was incorporated on ${inc.value}${exp?.status === "verified" ? `; the ${exp.value} years are practice and offline service` : ""}.`,
            severity: "high",
          }))
        else out.push(claim(s, { claimType: "history", normalized: `company ${years} years old`, factKey: inc?.key ?? null, factValue: inc?.value ?? null, verdict: "needs_review", reason: "No approved incorporation date to compare with.", severity: "medium" }))
      }
    }

    /* Founding year. */
    const fy = t.match(/\b(?:founded|established|incorporated|registered|launched|started|began|since)\b[^.\n]{0,40}?\b((?:19|20)\d{2})\b/i)
    if (fy) {
      const year = Number(fy[1])
      const inc = factBy(facts, "history.incorporated")
      const web = factBy(facts, "history.website_launch")
      const incYear = inc?.status === "verified" ? Number(inc.value.slice(0, 4)) : null
      const webYear = web?.status === "verified" ? Number(web.value.slice(0, 4)) : null
      if (PRACTICE.test(fy[0]) || /(?:^|[^a-z])(?:practi[cs]e|experience)\w*\s+$/i.test(t.slice(0, fy.index ?? 0))) out.push(claim(s, { claimType: "founding", normalized: `practice since ${year}`, factKey: "history.experience", factValue: factBy(facts, "history.experience")?.value ?? null, verdict: "needs_review", reason: "No start year for the practice is approved; only its length is.", severity: "medium" }))
      else if (incYear == null && webYear == null) out.push(claim(s, { claimType: "founding", normalized: `founded ${year}`, factKey: null, factValue: null, verdict: "needs_review", reason: "No approved founding facts to compare with.", severity: "medium" }))
      else if (year === incYear || year === webYear)
        out.push(claim(s, { claimType: "founding", normalized: `founded ${year}`, factKey: year === incYear ? inc!.key : web!.key, factValue: year === incYear ? inc!.value : web!.value, verdict: "consistent", reason: "Matches the approved year.", severity: "low" }))
      else
        out.push(claim(s, { claimType: "founding", normalized: `founded ${year}`, factKey: inc?.key ?? web!.key, factValue: inc?.value ?? web!.value, verdict: "conflict", reason: `Approved: incorporated ${inc?.value ?? "—"}, website ${web?.value ?? "—"}.`, severity: "high" }))
    }

    /* Certifications and testing — need documents, never assumed. */
    const cert = t.match(CERT)
    if (cert) {
      const word = cert[0].toLowerCase()
      const f = facts.find((x) => x.type === "certification" && x.status !== "retired" && x.keywords.some((k) => word.includes(k) || k.includes(word.replace(/[- ]certified$/, ""))))
      if (f?.status === "verified" && /^(yes|held|certified|true)$/i.test(f.value))
        out.push(claim(s, { claimType: "certification", normalized: word, factKey: f.key, factValue: f.value, verdict: "consistent", reason: `Documented: ${f.label}.`, severity: "low" }))
      else if (f?.status === "verified" && /^(no|none|not held|false)$/i.test(f.value))
        out.push(claim(s, { claimType: "certification", normalized: word, factKey: f.key, factValue: f.value, verdict: "conflict", reason: `Approved fact: ${f.label} is not held.`, severity: "high" }))
      else
        out.push(claim(s, { claimType: "certification", normalized: word, factKey: f?.key ?? null, factValue: f?.value ?? null, verdict: "needs_review", reason: "Certification and testing claims need documentary evidence; none is on file. Not marked false — absent evidence is not proof.", severity: "high" }))
    }

    /* Health and regulatory wording: never judged automatically. */
    const health = t.match(HEALTH)
    if (health)
      out.push(claim(s, { claimType: "health", normalized: health[0].toLowerCase(), factKey: null, factValue: null, verdict: "needs_review", reason: "Health or efficacy wording attributed to PranaJiva. No automatic clinical or regulatory judgement; a person decides.", severity: "high" }))

    /* Availability of a range: available vs in development. */
    for (const f of facts.filter((x) => x.type === "availability" && x.status !== "retired")) {
      const kw = f.keywords.find((k) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(t))
      if (!kw) continue
      const says = DEVELOPMENT.test(t) ? "in_development" : OFFERING.test(t) ? "available" : null
      if (!says) continue
      if (f.status !== "verified")
        out.push(claim(s, { claimType: "availability", normalized: `${kw}: ${says}`, factKey: f.key, factValue: f.value, verdict: "needs_review", reason: "The range's status is not approved yet.", severity: "medium" }))
      else if ((f.value === "in_development") === (says === "in_development"))
        out.push(claim(s, { claimType: "availability", normalized: `${kw}: ${says}`, factKey: f.key, factValue: f.value, verdict: "consistent", reason: `Approved: ${f.label} is ${f.value.replace(/_/g, " ")}.`, severity: "low" }))
      else
        out.push(claim(s, { claimType: "availability", normalized: `${kw}: ${says}`, factKey: f.key, factValue: f.value, verdict: "conflict", reason: `Described as ${says.replace(/_/g, " ")}; approved status is ${f.value.replace(/_/g, " ")}${f.scope ? ` (${f.scope})` : ""}.`, severity: "high" }))
    }

    /* Prices: matched against the catalogue as of its date; never "conflict" (prices change). */
    const prices = [...t.matchAll(PRICE)].map((m) => Number(m[1].replace(/,/g, "")))
    if (prices.length) {
      const catalogue = facts.filter((f) => f.type === "product" && f.status === "verified")
      for (const p of prices) {
        const hit = catalogue.find((f) => Math.abs(Number(f.value.match(/price=(\d+(?:\.\d+)?)/)?.[1] ?? NaN) - p) <= 1)
        out.push(claim(s, hit
          ? { claimType: "price", normalized: `₹${p}`, factKey: hit.key, factValue: hit.value, verdict: "consistent", reason: `Matches ${hit.label} in the catalogue as of ${hit.asOf ?? "its last import"}.`, severity: "low" }
          : { claimType: "price", normalized: `₹${p}`, factKey: null, factValue: null, verdict: "needs_review", reason: catalogue.length ? `No product at ₹${p} in the catalogue as of ${catalogue[0].asOf ?? "its last import"}; prices change, so this is not marked wrong.` : "No catalogue prices in the fact snapshot.", severity: "low" }))
      }
    }

    /* Where the company is. */
    const loc = t.match(LOCATION)
    if (loc) {
      const f = factBy(facts, "identity.location")
      const place = loc[1].trim()
      const agrees = f?.status === "verified" && [f.value, ...f.keywords].some((k) => place.toLowerCase().includes(k.toLowerCase().split(",")[0].trim()))
      out.push(claim(s, agrees
        ? { claimType: "location", normalized: place, factKey: f!.key, factValue: f!.value, verdict: "consistent", reason: `Matches ${f!.value}.`, severity: "low" }
        : { claimType: "location", normalized: place, factKey: f?.key ?? null, factValue: f?.value ?? null, verdict: "needs_review", reason: f?.status === "verified" ? `Approved location is ${f.value}; check whether "${place}" is wrong or just broader.` : "No approved location.", severity: "medium" }))
    }

    /* People. */
    const person = t.match(PERSON)
    if (person) {
      const f = factBy(facts, "people.founder")
      const agrees = f?.status === "verified" && f.value.toLowerCase().includes(person[1].toLowerCase())
      out.push(claim(s, agrees
        ? { claimType: "person", normalized: person[1], factKey: f!.key, factValue: f!.value, verdict: "consistent", reason: "Matches the approved public identity.", severity: "low" }
        : { claimType: "person", normalized: person[1], factKey: f?.key ?? null, factValue: f?.value ?? null, verdict: "needs_review", reason: "Names and titles need an approved public identity; qualifications are never inferred.", severity: "medium" }))
    }

    /* Shipping and returns. */
    const ship = t.match(SHIPPING)
    if (ship) {
      const f = facts.find((x) => x.type === "shipping" && x.status === "verified")
      out.push(claim(s, { claimType: "shipping", normalized: ship[0].toLowerCase(), factKey: f?.key ?? null, factValue: f?.value ?? null, verdict: "needs_review", reason: f ? `Compare with the approved shipping fact as of ${f.asOf ?? "—"}: ${f.value}.` : "No approved shipping or returns fact.", severity: "low" }))
    }

    /* Ingredient percentages. */
    if (PERCENT.test(t))
      out.push(claim(s, { claimType: "composition", normalized: (t.match(PERCENT) ?? [""])[0], factKey: null, factValue: null, verdict: "needs_review", reason: "Composition figures are checked against the product label by a person.", severity: "medium" }))
  }
  return out
}
