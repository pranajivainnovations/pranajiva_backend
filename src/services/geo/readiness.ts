import { seoDb } from "../seo/db"
import { ga4Status } from "../seo/ga4"
import { keywordReadiness } from "../seo/keywords"
import { alertSettings } from "./alerts"
import { boardTask } from "./intervention-links"
import { interventionProposals } from "./intervention-proposals"
import { bucketOf } from "./presence"
import { latestSchedule } from "./schedule/service"
import { upcomingWindows } from "./schedule/window"
import { GeoError } from "./types"
import { searchConnections } from "./weekly"

/**
 * GEO Readiness & Pending Actions — one place for what is missing, incomplete, blocked or awaiting
 * someone. It consolidates; it does not duplicate. Each item points at the screen (or Board task) that
 * is the source of truth.
 *
 *   derived items  the status is worked out live from what the system already holds (bills, schedule,
 *                  weekly runs, validation sets, alert settings, the presence register, facts, content
 *                  links, improvement proposals, search imports, social connections). A person can add
 *                  the owner, due date, next action, a Board task and a note, but not the status.
 *   manual items   operational dependencies nothing can detect (future integrations, outside steps):
 *                  a person sets the status too.
 *
 *   findings       Sprint 8 Phase C: items worked out by another screen and recorded here in one family
 *                  (recordFindings) — first, PranaJiva content gaps from OPS. One item per finding key;
 *                  a finding no longer reported is marked completed, and comes back if it reappears.
 *                  Advisory: the status is the finder's; people add owner, due date, note and Board task.
 *
 * Every status change (worked out or set) and every edit is appended to geo.readiness_events. No
 * provider is called, nothing is sent, and no background worker is added: a status change is noticed
 * when the page or the weekly report is opened.
 */

export const READINESS_VERSION = "readiness-v1"
export const STATUSES = ["completed", "in_progress", "pending", "blocked", "scheduled", "deferred", "unknown"] as const
export type ReadinessStatus = (typeof STATUSES)[number]
const UNRESOLVED: ReadinessStatus[] = ["pending", "blocked"]
const SYSTEM = "system:readiness"

interface Ctx {
  siteId: string
  slug: string
  now: Date
}
type Derived = { status: ReadinessStatus; detail: string }

interface Def {
  key: string
  area: string
  title: string
  priority: 0 | 1 | 2
  /** Relative to the site's OPS SEO page ("geo/settings", "?view=search") or absolute ("/social"). */
  link: string
  nextAction: string
  derive?: (c: Ctx, d: Data) => Derived
  /** For manual items: the status they start with. */
  initial?: { status: ReadinessStatus; detail: string }
}

/* ---------- data read once per view ---------- */

async function rows<T = any>(sql: string, params: unknown[]): Promise<T[]> {
  return seoDb()
    .query(sql, params)
    .then((r) => r.rows as T[])
    .catch(() => [] as T[])
}

async function load(c: Ctx) {
  const [gemini, sched, weekly, sets, alerts, presences, facts, media, links, proposals, search, social] = await Promise.all([
    rows(`SELECT 1 FROM geo.reconciliations WHERE site_id = $1 AND provider = 'gemini' LIMIT 1`, [c.siteId]),
    latestSchedule(c.siteId).catch(() => null),
    rows<{ id: string; status: string; at: string; window: string | null }>(
      `SELECT id, status, created_at AS at, observation_window AS window FROM geo.runs WHERE site_id = $1 AND purpose = 'weekly' AND status IN ('completed', 'partial') ORDER BY created_at`,
      [c.siteId]
    ),
    rows<{ run_ids: string[]; closed_at: string | null }>(`SELECT run_ids, closed_at FROM geo.validation_sets WHERE site_id = $1`, [c.siteId]),
    alertSettings(c.siteId).catch(() => ({ enabled: false })),
    rows<{ channel: string; kind: string; affiliation: string; disclosure: string; source_type: string; status: string }>(
      `SELECT channel, kind, affiliation, disclosure, source_type, status FROM geo.presences WHERE site_id = $1 AND status <> 'retired'`,
      [c.siteId]
    ),
    rows<{ open: number; total: number }>(
      `SELECT COUNT(*) FILTER (WHERE status = 'needs_evidence')::int AS open, COUNT(*) FILTER (WHERE status <> 'retired')::int AS total FROM geo.facts WHERE site_id = $1 AND type = 'certification'`,
      [c.siteId]
    ),
    rows<{ key: string; platform: string; caption: string | null }>(
      `SELECT a.id || ':' || m.external_id AS key, a.platform, m.caption FROM meta.accounts a JOIN meta.media m ON m.account_id = a.id WHERE a.workspace_id = $1 AND a.status = 'active'`,
      [c.slug]
    ),
    rows<{ asset_key: string }>(`SELECT DISTINCT asset_key FROM geo.asset_links WHERE site_id = $1 AND asset_kind = 'meta_media' AND unlinked_at IS NULL`, [c.siteId]),
    interventionProposals(c.siteId).catch(() => null),
    searchConnections(c.siteId).catch(() => []),
    rows<{ platform: string }>(`SELECT DISTINCT platform FROM meta.accounts WHERE workspace_id = $1 AND status = 'active'`, [c.slug]),
  ])
  const ga4 = await ga4Status(c.siteId).catch(() => null)
  const kw = await keywordReadiness(c.siteId).catch(() => null)
  const [lead, weeklySnap, opsOrders] = await Promise.all([
    rows(`SELECT 1 FROM seo.analytics_rows WHERE site_id = $1 AND report = 'events' AND dims->>'eventName' = 'generate_lead' LIMIT 1`, [c.siteId]),
    rows<{ at: string }>(`SELECT MAX(as_of) AS at FROM geo.report_snapshots WHERE site_id = $1 AND kind = 'weekly'`, [c.siteId]),
    rows<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM orders.orders o WHERE o.brand = $1 AND o.status = 'cancelled' AND o.created_at > NOW() - INTERVAL '90 days'
          AND NOT EXISTS (SELECT 1 FROM seo.order_exclusions e WHERE e.order_id = o.id AND e.site_id = $2)`,
      [c.slug, c.siteId]
    ),
  ])
  return {
    gemini: gemini.length > 0,
    sched,
    weekly,
    sets,
    alertsOn: alerts.enabled,
    presences,
    facts: facts[0] ?? { open: 0, total: 0 },
    media,
    linked: new Set(links.map((l) => l.asset_key)),
    proposals,
    search,
    social: new Set(social.map((s) => s.platform)),
    ga4,
    leadSeen: lead.length > 0,
    lastWeeklySnapshot: weeklySnap[0]?.at ?? null,
    cancelledUnreviewed: opsOrders[0]?.n ?? 0,
    kw,
  }
}
type Data = Awaited<ReturnType<typeof load>>

/* ---------- the checklist ---------- */

const day = (d: Date | string, tz = "Asia/Kolkata") => new Date(d).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: tz })
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function listing(d: Data, channel: string, label: string): Derived {
  const mine = d.presences.filter((p) => p.channel === channel)
  if (mine.some((p) => p.status === "verified")) return { status: "completed", detail: `${plural(mine.filter((p) => p.status === "verified").length, "verified entry", "verified entries")} in the register` }
  if (mine.length) return { status: "pending", detail: `${plural(mine.length, "entry", "entries")} in the register, not verified yet` }
  return { status: "pending", detail: `No ${label} listing is in the register yet` }
}

function connection(d: Data, source: "google" | "bing"): Derived {
  const c = (d.search as Array<{ source: string; state: string; note: string; dataThrough: string | null }>).find((x) => x.source === source)
  if (!c) return { status: "pending", detail: "Connection state could not be read" }
  if (c.state === "ready") return { status: "completed", detail: c.dataThrough ? `Imported daily; data through ${c.dataThrough}` : "Imported daily" }
  if (c.state === "failing" || c.state === "not_configured" || c.state === "not_verified") return { status: "blocked", detail: c.note }
  return { status: "pending", detail: c.note }
}

export const CHECKLIST: Def[] = [
  {
    key: "gemini_billing",
    area: "GEO",
    title: "Gemini billing reconciliation",
    priority: 1,
    link: "geo/settings",
    nextAction: "Enter the Gemini bill in GEO Settings → Billing reconciliation; Gemini cannot be scheduled before that.",
    derive: (_c, d) => (d.gemini ? { status: "completed", detail: "A Gemini bill is entered" } : { status: "pending", detail: "No Gemini bill is entered; Gemini costs stay provisional" }),
  },
  {
    key: "first_openai_run",
    area: "GEO",
    title: "First scheduled OpenAI benchmark",
    priority: 1,
    link: "geo/schedule",
    nextAction: "Nothing to do before the window; check the run and its cost afterwards.",
    derive: (c, d) => {
      if (d.weekly.length) return { status: "completed", detail: `First weekly run completed ${day(d.weekly[0].at)}` }
      const s = d.sched
      if (s?.enabled && !s.supersededAt) {
        const next = upcomingWindows(s.spec, c.now, 1)[0]
        return { status: "scheduled", detail: `Scheduled — ${day(next.start, s.spec.timezone)} ${s.spec.localTime} (${s.spec.timezone})` }
      }
      return { status: "pending", detail: "The weekly schedule is off" }
    },
  },
  {
    key: "accuracy_validation",
    area: "GEO",
    title: "Independent accuracy validation",
    priority: 1,
    link: "geo/accuracy",
    nextAction: "After the first weekly run, create a validation set from it and label the sample.",
    derive: (_c, d) => {
      if (!d.weekly.length) return { status: "blocked", detail: "Awaiting the first weekly run" }
      const ids = new Set(d.weekly.map((r) => r.id))
      const covering = d.sets.filter((s) => (s.run_ids ?? []).some((id) => ids.has(id)))
      if (covering.some((s) => s.closed_at)) return { status: "completed", detail: "A validation set of a weekly run is closed" }
      if (covering.length) return { status: "pending", detail: "A validation set exists; labelling is not finished" }
      return { status: "pending", detail: "No validation set of a weekly run yet" }
    },
  },
  {
    key: "alert_thresholds",
    area: "Monitoring",
    title: "Alert threshold configuration",
    priority: 1,
    link: "geo/report",
    nextAction: "Decide the thresholds and turn alerts on in the Weekly report → Alert settings.",
    derive: (_c, d) => (d.alertsOn ? { status: "completed", detail: "Alerts are on" } : { status: "pending", detail: "Alerts are off (preview only)" }),
  },
  {
    key: "google_business",
    area: "Google",
    title: "Business Profile video verification",
    priority: 1,
    link: "geo/sources/presence",
    nextAction: "Owner completes Google's video verification, then adds the Business Profile link to the register.",
    derive: (_c, d) => {
      const g = listing(d, "google_business", "Google Business Profile")
      return g.status === "completed" || d.presences.some((p) => p.channel === "google_business") ? g : { status: "pending", detail: "Pending video verification (owner)" }
    },
  },
  ...(["amazon", "flipkart", "meesho"] as const).map(
    (m): Def => ({
      key: `${m}_listing`,
      area: m[0].toUpperCase() + m.slice(1),
      title: "Product listing registration",
      priority: 1,
      link: "geo/sources/presence",
      nextAction: `Add the ${m[0].toUpperCase() + m.slice(1)} store or product listing link to the register and verify it.`,
      derive: (_c, d) => listing(d, m, m[0].toUpperCase() + m.slice(1)),
    })
  ),
  {
    key: "linkedin_page",
    area: "LinkedIn",
    title: "Company page confirmation",
    priority: 1,
    link: "geo/sources/presence",
    nextAction: "Confirm whether PranaJiva has a LinkedIn company page; if so, add it to the register.",
    derive: (_c, d) => {
      const own = d.presences.filter((p) => p.channel === "linkedin" && p.affiliation === "owned")
      if (own.some((p) => p.status === "verified")) return { status: "completed", detail: "Company page verified in the register" }
      if (own.length) return { status: "pending", detail: "Recorded in the register, not verified yet" }
      return { status: "pending", detail: "No company page recorded" }
    },
  },
  {
    key: "facebook_analytics",
    area: "Facebook",
    title: "Detailed post analytics",
    priority: 2,
    link: "/social",
    nextAction: "Future integration: import Facebook post insights.",
    initial: { status: "deferred", detail: "Future integration" },
  },
  {
    key: "youtube_analytics",
    area: "YouTube",
    title: "Automated analytics integration",
    priority: 2,
    link: "geo/sources/content",
    nextAction: "Future integration: connect YouTube analytics; videos are entered by hand until then.",
    initial: { status: "deferred", detail: "Future integration" },
  },
  {
    key: "certification_evidence",
    area: "Brand facts",
    title: "Pending certification evidence",
    priority: 1,
    link: "geo/facts",
    nextAction: "Attach the certificate or registration source to each certification fact in Fact review.",
    derive: (_c, d) =>
      d.facts.open > 0
        ? { status: "pending", detail: `${plural(d.facts.open, "certification fact")} ${d.facts.open === 1 ? "needs" : "need"} evidence` }
        : { status: "completed", detail: d.facts.total ? "Every certification fact has evidence" : "No certification facts are recorded" },
  },
  {
    key: "hindi_mapping",
    area: "Content",
    title: "Hindi content-to-topic mapping",
    priority: 1,
    link: "geo/sources/content",
    nextAction: "Link each Hindi post to its question or research topic in Sources → Content (word suggestions cannot match Hindi).",
    derive: (_c, d) => {
      const hindi = d.media.filter((m) => /[ऀ-ॿ]/.test(m.caption ?? ""))
      const done = hindi.filter((m) => d.linked.has(m.key)).length
      if (!d.media.length) return { status: "pending", detail: "No social posts are imported yet" }
      if (!hindi.length) return { status: "completed", detail: "No Hindi posts among the imported posts" }
      return done === hindi.length ? { status: "completed", detail: `All ${hindi.length} Hindi posts are linked` } : { status: "pending", detail: `${done} of ${hindi.length} Hindi posts linked to a topic` }
    },
  },
  {
    key: "independent_mentions",
    area: "Authority",
    title: "Independent brand mentions",
    priority: 1,
    link: "geo/sources/outside",
    nextAction: "Ongoing business activity: confirm outside-work proposals and record what is published.",
    derive: (_c, d) => {
      const n = d.presences.filter((p) => p.status === "verified" && bucketOf({ affiliation: p.affiliation, disclosure: p.disclosure, sourceType: p.source_type }) === "independent").length
      return n ? { status: "completed", detail: `${plural(n, "verified independent mention")} — ongoing` } : { status: "pending", detail: "No verified independent mention yet — ongoing business activity" }
    },
  },
  {
    key: "improvement_groups",
    area: "Website",
    title: "Review improvement groups",
    priority: 1,
    link: "geo/opportunities/improvements",
    nextAction: "Confirm or set aside each proposed group in Opportunities → Improvements.",
    derive: (_c, d) => {
      if (!d.proposals) return { status: "pending", detail: "Proposals could not be read" }
      const n = d.proposals.proposals.length
      return n ? { status: "pending", detail: `${plural(n, "group")} not yet confirmed as improvements` } : { status: "completed", detail: "Every proposed group has been reviewed" }
    },
  },
  {
    key: "ga4",
    area: "Analytics",
    title: "GA4 access (read-only)",
    priority: 1,
    link: "?view=search",
    nextAction: "Keep Viewer access for the service account; re-run Check access after any property change.",
    derive: (_c, d) => {
      const g = d.ga4
      if (!g) return { status: "pending", detail: "GA4 status could not be read" }
      if (g.state === "not_configured") return { status: "pending", detail: "No GA4 property ID is saved" }
      if (g.state === "not_verified") return { status: "pending", detail: `Property ${g.propertyId} saved; access not checked yet` }
      if (g.state === "no_access") return { status: "blocked", detail: `The service account cannot read property ${g.propertyId} (Viewer role needed)` }
      return { status: "completed", detail: `Property ${g.propertyId}: access checked ${g.audit ? day(g.audit.at) : ""}`.trim() }
    },
  },
  {
    key: "ga4_import",
    area: "Analytics",
    title: "GA4 daily import",
    priority: 1,
    link: "?view=search",
    nextAction: "Nothing to do while it runs daily; fix it here if it fails.",
    derive: (_c, d) => {
      const g = d.ga4
      if (!g || ["not_configured", "not_verified", "no_access"].includes(g.state)) return { status: "pending", detail: "Waits for verified GA4 access" }
      if (g.state === "off") return { status: "pending", detail: "Verified; the daily import is off" }
      if (g.state === "failing") return { status: "blocked", detail: `The last import failed: ${String(g.lastRun?.error ?? "no reason recorded").slice(0, 160)}` }
      if (g.state === "awaiting_first_import") return { status: "in_progress", detail: "On; the first import has not finished yet" }
      return { status: "completed", detail: `Last import ${g.lastSuccess ? day(g.lastSuccess) : "—"}; final data through ${g.latestFinalDate ?? "—"}` }
    },
  },
  {
    key: "ga4_events",
    area: "Analytics",
    title: "GA4 event validation",
    priority: 1,
    link: "?view=search",
    nextAction: "Re-run Check access after storefront tracking changes.",
    derive: (_c, d) => {
      const c = d.ga4?.audit?.result?.checks?.find((x: any) => x.key === "events")
      if (!c) return { status: "pending", detail: "No access check has run yet" }
      return c.ok ? { status: "completed", detail: c.detail } : { status: "pending", detail: c.detail }
    },
  },
  {
    key: "ga4_property_metadata",
    area: "Analytics",
    title: "GA4 property and stream verification (Admin API)",
    priority: 2,
    link: "?view=search",
    nextAction: "Enable the Google Analytics Admin API in the service account's Google Cloud project, then re-run Check access. Not blocking the import.",
    derive: (_c, d) => {
      const checks: any[] = d.ga4?.audit?.result?.checks ?? []
      if (!checks.length) return { status: "pending", detail: "No access check has run yet" }
      /* "identity" is recorded only when the Admin API could not be read; otherwise stream, currency and time zone are. */
      if (checks.some((x) => x.key === "identity")) return { status: "blocked", detail: "Not blocking: the Admin API is not enabled, so time zone, currency and stream were checked by host name only" }
      const stream = checks.find((x) => x.key === "stream")
      return stream?.ok ? { status: "completed", detail: "Property time zone, currency and web stream verified" } : { status: "pending", detail: stream?.detail ?? "The web stream was not verified" }
    },
  },
  {
    key: "lead_tracking",
    area: "Analytics",
    title: "Corporate enquiry tracking (generate_lead)",
    priority: 1,
    link: "geo/impact",
    nextAction: "Deploy the approved storefront change (generate_lead after a successful corporate enquiry) once the storefront is cleared for release.",
    derive: (_c, d) =>
      d.leadSeen
        ? { status: "completed", detail: "generate_lead has been received from the storefront" }
        : { status: "pending", detail: "Built and tested; storefront deployment on hold — enquiries are not measured yet (shown as N/A, not zero)" },
  },
  {
    key: "order_reconciliation",
    area: "Analytics",
    title: "GA4 and OPS order reconciliation",
    priority: 1,
    link: "geo/impact",
    nextAction: "Check each cancelled order; exclude only confirmed test orders, with a reason.",
    derive: (_c, d) => {
      if (!d.ga4?.latestFinalDate) return { status: "pending", detail: "Waits for the first GA4 import" }
      return d.cancelledUnreviewed
        ? { status: "pending", detail: `${plural(d.cancelledUnreviewed, "cancelled order")} in the last 90 days not reviewed as test or real (none is excluded automatically)` }
        : { status: "completed", detail: "Reconciliation shown on Business Impact; no cancelled order awaits review" }
    },
  },
  {
    key: "weekly_report",
    area: "GEO",
    title: "Weekly report frozen",
    priority: 1,
    link: "geo/report",
    nextAction: "Freeze the weekly report after each Monday benchmark.",
    derive: (c, d) => {
      if (!d.lastWeeklySnapshot) return { status: "pending", detail: "No weekly report has been frozen yet" }
      const age = (c.now.getTime() - new Date(d.lastWeeklySnapshot).getTime()) / 864e5
      return age <= 8 ? { status: "completed", detail: `Last frozen ${day(d.lastWeeklySnapshot)}` } : { status: "pending", detail: `Last frozen ${day(d.lastWeeklySnapshot)} — more than a week ago` }
    },
  },
  {
    key: "keyword_data",
    area: "Search",
    title: "Keyword & Content data (Search Console queries)",
    priority: 1,
    link: "geo/keywords",
    nextAction: "Keep the daily Google and Bing imports on; Keywords reads their query rows.",
    derive: (_c, d) => {
      const q = d.kw?.queries ?? []
      if (!q.length) return { status: "pending", detail: "No final query rows imported yet" }
      return { status: "completed", detail: q.map((r: any) => `${r.source === "google" ? "Google" : "Bing"} ${r.first} to ${r.last}`).join("; ") }
    },
  },
  {
    key: "page_links",
    area: "Search",
    title: "Internal link evidence from the daily crawl",
    priority: 2,
    link: "geo/keywords?tab=content",
    nextAction: "Nothing to do: the daily SEO crawl stores each page's internal links.",
    derive: (_c, d) => {
      const l = d.kw?.links
      if (!l || !l.n) return { status: "pending", detail: "Stored by the next daily SEO crawl" }
      return { status: "completed", detail: `${l.n} internal links from the crawl of ${day(l.at)}` }
    },
  },
  {
    key: "sprint7",
    area: "GEO",
    title: "Sprint 7 agentic automation",
    priority: 2,
    link: "geo/readiness",
    nextAction: "Out of current scope by owner decision.",
    initial: { status: "deferred", detail: "Deferred by the owner; no automation is built" },
  },
  {
    key: "search_google",
    area: "Search",
    title: "Google Search Console import",
    priority: 1,
    link: "?view=search",
    nextAction: "Keep the daily import on; fix it here if it fails.",
    derive: (_c, d) => connection(d, "google"),
  },
  {
    key: "search_bing",
    area: "Search",
    title: "Bing Webmaster import",
    priority: 1,
    link: "?view=search",
    nextAction: "Keep the daily import on; fix it here if it fails.",
    derive: (_c, d) => connection(d, "bing"),
  },
  {
    key: "instagram_connection",
    area: "Social",
    title: "Instagram connection",
    priority: 1,
    link: "/social",
    nextAction: "Reconnect in Social if the account stops importing.",
    derive: (_c, d) => (d.social.has("instagram") ? { status: "completed", detail: "Connected; posts and stats import nightly" } : { status: "pending", detail: "No active Instagram account" }),
  },
  {
    key: "facebook_import",
    area: "Social",
    title: "Facebook Page post import",
    priority: 1,
    link: "/social",
    nextAction: "Reconnect in Social if the Page stops importing.",
    derive: (_c, d) =>
      d.social.has("facebook")
        ? { status: "completed", detail: `Connected; ${plural(d.media.filter((m) => m.platform === "facebook").length, "post")} imported (post stats not available)` }
        : { status: "pending", detail: "No active Facebook Page" },
  },
]
const DEF = new Map(CHECKLIST.map((d) => [d.key, d]))

/* ---------- helpers ---------- */

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "")

function checkDate(v: unknown): string | null {
  const s = text(v, 10)
  if (!s) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) throw new GeoError("The due date must be a date.")
  return s
}

async function checkOwner(v: unknown): Promise<string | null> {
  const id = text(v, 64)
  if (!id) return null
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new GeoError("Choose the owner from the OPS team list.")
  const r = await rows(`SELECT 1 FROM baker_network.ops_users WHERE id = $1 AND is_active`, [id])
  if (!r[0]) throw new GeoError("That owner is not an active OPS user.")
  return id
}

async function checkBoard(v: unknown): Promise<string | null> {
  const id = text(v, 64)
  if (!id) return null
  const t = await boardTask(id)
  if (!t || t.deleted) throw new GeoError("No Team Board task has that ID.")
  if (!t.isTask) throw new GeoError("That Board message is not a task.")
  return t.id
}

function checkLink(v: unknown): string | null {
  const s = text(v, 300)
  if (!s) return null
  /* OPS screens only: a path inside OPS, never an outside address. */
  if (!/^(\/|\?|geo\/)[^\s]*$/.test(s) || s.startsWith("//")) throw new GeoError("The link must be an OPS screen (for example geo/sources/presence or /social).")
  return s
}

function checkPriority(v: unknown): 0 | 1 | 2 {
  const n = Number(v)
  if (n !== 0 && n !== 1 && n !== 2) throw new GeoError("Priority is P0, P1 or P2.")
  return n
}

async function siteOf(siteId: string) {
  const r = await rows<{ slug: string }>(`SELECT slug FROM seo.sites WHERE id = $1`, [siteId])
  if (!r[0]) throw new GeoError("Unknown site.")
  return r[0].slug
}

async function event(siteId: string, itemId: string, kind: string, before: unknown, after: unknown, note: string | null, actor: string) {
  await seoDb().query(`INSERT INTO geo.readiness_events (site_id, item_id, kind, before, after, note, actor) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
    siteId,
    itemId,
    kind,
    before === null ? null : JSON.stringify(before),
    after === null ? null : JSON.stringify(after),
    note,
    actor,
  ])
}

/* ---------- sync + view ---------- */

/**
 * Make sure every checklist item has its row, work out the derived statuses, and record any status that
 * changed since it was last seen. Safe to run concurrently: a change is recorded once (conditional update).
 */
async function sync(siteId: string, now: Date) {
  const slug = await siteOf(siteId)
  const ctx: Ctx = { siteId, slug, now }
  const data = await load(ctx)
  const computed = new Map<string, Derived>()
  for (const d of CHECKLIST) if (d.derive) computed.set(d.key, d.derive(ctx, data))

  for (const d of CHECKLIST) {
    const first = d.derive ? computed.get(d.key)! : d.initial!
    const ins = await seoDb().query(
      `INSERT INTO geo.readiness_items (site_id, key, source, area, title, priority, status, status_detail, link_path, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (site_id, key) DO NOTHING RETURNING id`,
      [siteId, d.key, d.derive ? "derived" : "manual", d.area, d.title, d.priority, first.status, first.detail, d.link, SYSTEM]
    )
    if (ins.rows[0]) await event(siteId, ins.rows[0].id, "created", null, { status: first.status, detail: first.detail }, null, SYSTEM)
  }

  /* An item that used to be set by hand and is now worked out from its source: switch it, keep its history. */
  const nowDerived = CHECKLIST.filter((d) => d.derive).map((d) => d.key)
  const { rows: switched } = await seoDb().query(
    `UPDATE geo.readiness_items SET source = 'derived' WHERE site_id = $1 AND key = ANY($2::text[]) AND source = 'manual' RETURNING id, key, title`,
    [siteId, nowDerived]
  )
  for (const r of switched) {
    const d = DEF.get(r.key)!
    await seoDb().query(`UPDATE geo.readiness_items SET title = $3, area = $4, link_path = $5 WHERE id = $1 AND site_id = $2`, [r.id, siteId, d.title, d.area, d.link])
    await event(siteId, r.id, "details", { source: "manual", title: r.title }, { source: "derived", title: d.title }, "Now worked out from its source", SYSTEM)
  }

  const { rows: derived } = await seoDb().query(`SELECT id, key, status, status_detail FROM geo.readiness_items WHERE site_id = $1 AND source = 'derived' AND retired_at IS NULL`, [siteId])
  for (const r of derived) {
    const c = computed.get(r.key)
    if (!c) continue
    if (c.status !== r.status) {
      const up = await seoDb().query(
        `UPDATE geo.readiness_items SET status = $3, status_detail = $4, status_since = $5 WHERE id = $1 AND site_id = $2 AND status = $6 RETURNING id`,
        [r.id, siteId, c.status, c.detail, now, r.status]
      )
      if (up.rows[0]) await event(siteId, r.id, "status", { status: r.status, detail: r.status_detail }, { status: c.status, detail: c.detail }, "Worked out from the source", SYSTEM)
    } else if (c.detail !== r.status_detail) {
      /* Only the wording or a count moved: kept current, not a status change. */
      await seoDb().query(`UPDATE geo.readiness_items SET status_detail = $3 WHERE id = $1 AND site_id = $2`, [r.id, siteId, c.detail])
    }
  }
}

export interface ReadinessItem {
  id: string
  key: string
  source: "derived" | "manual"
  area: string
  title: string
  priority: number
  status: ReadinessStatus
  statusDetail: string | null
  statusSince: string
  owner: { id: string; name: string } | null
  dueOn: string | null
  overdue: boolean
  nextAction: string | null
  nextActionIsDefault: boolean
  link: string | null
  board: Awaited<ReturnType<typeof boardTask>> | { id: string; missing: true } | null
  note: string | null
  createdAt: string
  updatedBy: string | null
  updatedAt: string | null
}

const ORDER: Record<ReadinessStatus, number> = { blocked: 0, pending: 1, unknown: 2, in_progress: 3, scheduled: 4, deferred: 5, completed: 6 }

export async function readinessView(siteId: string, now = new Date()) {
  await sync(siteId, now)
  const { rows: items } = await seoDb().query(
    `SELECT r.*, r.due_on::text AS due_on_text, COALESCE(u.name, u.email) AS owner_name FROM geo.readiness_items r LEFT JOIN baker_network.ops_users u ON u.id::text = r.owner_id
      WHERE r.site_id = $1 AND r.retired_at IS NULL`,
    [siteId]
  )
  const today = now.toISOString().slice(0, 10)
  const out: ReadinessItem[] = []
  for (const r of items) {
    const def = DEF.get(r.key)
    /* A calendar date, read as text: converting it through a Date would shift it by the time zone. */
    const dueOn = (r.due_on_text as string | null) ?? null
    out.push({
      id: r.id,
      key: r.key,
      source: r.source,
      area: r.area,
      title: r.title,
      priority: r.priority,
      status: r.status,
      statusDetail: r.status_detail,
      statusSince: new Date(r.status_since).toISOString(),
      owner: r.owner_id ? { id: r.owner_id, name: r.owner_name ?? "Former user" } : null,
      dueOn,
      overdue: !!dueOn && dueOn < today && r.status !== "completed" && r.status !== "deferred",
      nextAction: r.next_action ?? def?.nextAction ?? r.default_next_action ?? null,
      nextActionIsDefault: !r.next_action,
      link: r.link_path,
      board: r.board_task_id ? ((await boardTask(r.board_task_id)) ?? { id: r.board_task_id, missing: true as const }) : null,
      note: r.note,
      createdAt: new Date(r.created_at).toISOString(),
      updatedBy: r.updated_by,
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    })
  }
  out.sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.priority - b.priority || a.area.localeCompare(b.area) || a.title.localeCompare(b.title))
  const summary = Object.fromEntries(STATUSES.map((s) => [s, out.filter((i) => i.status === s).length])) as Record<ReadinessStatus, number>
  return {
    version: READINESS_VERSION,
    asOf: now.toISOString(),
    summary,
    total: out.length,
    overdue: out.filter((i) => i.overdue).length,
    areas: [...new Set(out.map((i) => i.area))].sort(),
    items: out,
  }
}

/** For the weekly report: the summary, and unresolved items that are new or became unresolved in the last 7 days, plus overdue ones. */
export async function readinessDigest(siteId: string, now = new Date()) {
  const v = await readinessView(siteId, now)
  const since = now.getTime() - 7 * 86400_000
  const brief = (i: ReadinessItem) => ({ id: i.id, area: i.area, title: i.title, priority: i.priority, status: i.status, detail: i.statusDetail, dueOn: i.dueOn, owner: i.owner?.name ?? null })
  return {
    version: v.version,
    summary: v.summary,
    total: v.total,
    newUnresolved: v.items.filter((i) => UNRESOLVED.includes(i.status) && (Date.parse(i.statusSince) >= since || Date.parse(i.createdAt) >= since)).map(brief),
    overdue: v.items.filter((i) => i.overdue).map(brief),
  }
}

export async function readinessHistory(siteId: string, itemId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(itemId)) throw new GeoError("Unknown item.")
  const { rows: ev } = await seoDb().query(
    `SELECT kind, before, after, note, actor, at FROM geo.readiness_events WHERE site_id = $1 AND item_id = $2 ORDER BY at DESC, id`,
    [siteId, itemId]
  )
  return ev.map((e) => ({ kind: e.kind as string, before: e.before, after: e.after, note: e.note as string | null, actor: e.actor as string, at: new Date(e.at).toISOString() }))
}

/* ---------- people's edits ---------- */

const FIELDS = ["owner_id", "due_on", "next_action", "board_task_id", "note", "link_path", "priority"] as const

export async function updateReadinessItem(siteId: string, itemId: string, input: Record<string, unknown>, by: string) {
  if (!/^[0-9a-f-]{36}$/i.test(itemId)) throw new GeoError("Unknown item.")
  const { rows: cur } = await seoDb().query(`SELECT *, due_on::text AS due_on_text FROM geo.readiness_items WHERE id = $1 AND site_id = $2 AND retired_at IS NULL`, [itemId, siteId])
  const row = cur[0] ? { ...cur[0], due_on: cur[0].due_on_text } : null
  if (!row) throw new GeoError("Unknown item.")
  const next: Record<string, unknown> = {}
  if (input.ownerId !== undefined) next.owner_id = await checkOwner(input.ownerId)
  if (input.dueOn !== undefined) next.due_on = checkDate(input.dueOn)
  if (input.nextAction !== undefined) next.next_action = text(input.nextAction, 1000) || null
  if (input.boardTaskId !== undefined) next.board_task_id = await checkBoard(input.boardTaskId)
  if (input.note !== undefined) next.note = text(input.note, 2000) || null
  if (input.link !== undefined) next.link_path = checkLink(input.link)
  if (input.priority !== undefined) next.priority = checkPriority(input.priority)

  const norm = (_k: string, v: unknown) => (v === null || v === undefined ? null : String(v))
  const changed = FIELDS.filter((k) => k in next && norm(k, next[k]) !== norm(k, row[k]))

  let status: ReadinessStatus | null = null
  if (input.status !== undefined && input.status !== row.status) {
    if (row.source === "derived") throw new GeoError("This status is worked out from its source; change it there.")
    if (!STATUSES.includes(input.status as ReadinessStatus) || input.status === "unknown") throw new GeoError("Choose a status.")
    status = input.status as ReadinessStatus
  }
  const note = text(input.changeNote, 1000) || null
  if (status && (status === "blocked" || status === "deferred") && !note && !text(input.statusDetail, 300)) throw new GeoError("Say why it is blocked or deferred.")
  if (!changed.length && !status) throw new GeoError("Nothing changed.")

  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    if (changed.length) {
      const sets = changed.map((k, i) => `${k} = $${i + 3}`)
      await client.query(`UPDATE geo.readiness_items SET ${sets.join(", ")}, updated_by = $${changed.length + 3}, updated_at = NOW() WHERE id = $1 AND site_id = $2`, [
        itemId,
        siteId,
        ...changed.map((k) => next[k]),
        by,
      ])
      await client.query(`INSERT INTO geo.readiness_events (site_id, item_id, kind, before, after, note, actor) VALUES ($1, $2, 'details', $3, $4, $5, $6)`, [
        siteId,
        itemId,
        JSON.stringify(Object.fromEntries(changed.map((k) => [k, norm(k, row[k])]))),
        JSON.stringify(Object.fromEntries(changed.map((k) => [k, norm(k, next[k])]))),
        note,
        by,
      ])
    }
    if (status) {
      const detail = text(input.statusDetail, 300) || null
      await client.query(`UPDATE geo.readiness_items SET status = $3, status_detail = $4, status_since = NOW(), updated_by = $5, updated_at = NOW() WHERE id = $1 AND site_id = $2`, [itemId, siteId, status, detail, by])
      await client.query(`INSERT INTO geo.readiness_events (site_id, item_id, kind, before, after, note, actor) VALUES ($1, $2, 'status', $3, $4, $5, $6)`, [
        siteId,
        itemId,
        JSON.stringify({ status: row.status, detail: row.status_detail }),
        JSON.stringify({ status, detail }),
        note,
        by,
      ])
    }
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK")
    throw e
  } finally {
    client.release()
  }
  return { id: itemId, changed: [...changed, ...(status ? ["status"] : [])] }
}

/** A dependency nothing can detect (an outside step, a future integration): kept by people. */
export async function addReadinessItem(siteId: string, input: Record<string, unknown>, by: string) {
  const area = text(input.area, 40)
  const title = text(input.title, 200)
  if (!area || !title) throw new GeoError("Give the area and what is pending.")
  const status = (input.status ?? "pending") as ReadinessStatus
  if (!STATUSES.includes(status) || status === "unknown") throw new GeoError("Choose a status.")
  const detail = text(input.statusDetail, 300) || null
  if ((status === "blocked" || status === "deferred") && !detail) throw new GeoError("Say why it is blocked or deferred.")
  const priority = checkPriority(input.priority ?? 1)
  const values = {
    owner_id: await checkOwner(input.ownerId),
    due_on: checkDate(input.dueOn),
    next_action: text(input.nextAction, 1000) || null,
    board_task_id: await checkBoard(input.boardTaskId),
    note: text(input.note, 2000) || null,
    link_path: checkLink(input.link),
  }
  const key = `manual:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const { rows: r } = await seoDb().query(
    `INSERT INTO geo.readiness_items (site_id, key, source, area, title, priority, status, status_detail, owner_id, due_on, next_action, board_task_id, note, link_path, created_by)
     VALUES ($1, $2, 'manual', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [siteId, key, area, title, priority, status, detail, values.owner_id, values.due_on, values.next_action, values.board_task_id, values.note, values.link_path, by]
  )
  await event(siteId, r[0].id, "created", null, { area, title, priority, status, detail, ...values }, null, by)
  return { id: r[0].id as string }
}

/** Only a person-added item can be retired (with a reason); checklist items stay, as history. */
export async function retireReadinessItem(siteId: string, itemId: string, note: unknown, by: string) {
  const why = text(note, 1000)
  if (!why) throw new GeoError("Say why it is no longer needed.")
  if (!/^[0-9a-f-]{36}$/i.test(itemId)) throw new GeoError("Unknown item.")
  const { rows: cur } = await seoDb().query(`SELECT key, status FROM geo.readiness_items WHERE id = $1 AND site_id = $2 AND retired_at IS NULL`, [itemId, siteId])
  if (!cur[0]) throw new GeoError("Unknown item.")
  if (DEF.has(cur[0].key)) throw new GeoError("Checklist items are kept; mark it completed or deferred instead.")
  await seoDb().query(`UPDATE geo.readiness_items SET retired_at = NOW(), retired_by = $3 WHERE id = $1 AND site_id = $2`, [itemId, siteId, by])
  await event(siteId, itemId, "retired", { status: cur[0].status }, null, why, by)
  return { id: itemId }
}

/* ---------- findings recorded by another screen (Sprint 8 Phase C) ---------- */

/** Each family: the key prefix its items use, the site it belongs to and the statuses a finder may report. */
const FAMILIES: Record<string, { prefix: string; site: string; area: string; actor: string }> = {
  content_gaps: { prefix: "content_gap:", site: "pranajiva", area: "Content", actor: "system:content-gaps" },
}
const FINDING_STATUSES: ReadinessStatus[] = ["pending", "deferred", "unknown"]
const MAX_FINDINGS = 300

export interface FindingInput {
  key: string
  title: string
  status: ReadinessStatus
  priority: 0 | 1 | 2
  detail: string
  nextAction: string
  link: string | null
}

function checkFindings(prefix: string, raw: unknown): FindingInput[] {
  if (!Array.isArray(raw)) throw new GeoError("Findings must be a list.")
  if (raw.length > MAX_FINDINGS) throw new GeoError(`At most ${MAX_FINDINGS} findings at once.`)
  const seen = new Set<string>()
  return raw.map((f: any) => {
    const key = text(f?.key, 64)
    if (!key.startsWith(prefix) || !/^[a-z0-9_:-]+$/.test(key)) throw new GeoError(`Finding keys start with ${prefix} and use a-z, 0-9, _, : and - only.`)
    if (seen.has(key)) throw new GeoError(`The finding ${key} is listed twice.`)
    seen.add(key)
    const title = text(f.title, 200)
    if (!title) throw new GeoError("Every finding needs a title.")
    if (!FINDING_STATUSES.includes(f.status)) throw new GeoError("A finding is pending, deferred or unknown.")
    return {
      key,
      title,
      status: f.status as ReadinessStatus,
      priority: checkPriority(f.priority ?? 1),
      detail: text(f.detail, 2000),
      nextAction: text(f.nextAction, 1000),
      link: checkLink(f.link),
    }
  })
}

/**
 * Record the complete current set of findings in one family. New findings become items; a changed
 * status is recorded as a status change; wording or counts that move are kept current quietly; a
 * finding no longer reported is marked completed ("No longer found"). People's details (owner, due
 * date, next action, note, Board task, link, priority) are never overwritten. Nothing is sent.
 */
export async function recordFindings(siteId: string, family: unknown, findings: unknown, by: string) {
  const fam = typeof family === "string" ? FAMILIES[family] : undefined
  if (!fam) throw new GeoError("Unknown kind of finding.")
  if ((await siteOf(siteId)) !== fam.site) throw new GeoError(`These findings belong to the ${fam.site} site.`)
  const list = checkFindings(fam.prefix, findings)
  const now = new Date()
  const note = `Reported by OPS (opened by ${by})`
  const out = { created: 0, changed: 0, resolved: 0, unchanged: 0 }

  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    /* One recorder at a time per site and family: two open pages must not both create the same item. */
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`geo.readiness:${siteId}:${fam.prefix}`])
    const { rows: cur } = await client.query(
      `SELECT id, key, status, status_detail, title, default_next_action FROM geo.readiness_items
        WHERE site_id = $1 AND left(key, length($2)) = $2 AND retired_at IS NULL`,
      [siteId, fam.prefix]
    )
    const byKey = new Map<string, any>(cur.map((r) => [r.key as string, r]))
    const ev = (itemId: string, kind: string, before: unknown, after: unknown, why: string) =>
      client.query(`INSERT INTO geo.readiness_events (site_id, item_id, kind, before, after, note, actor) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
        siteId,
        itemId,
        kind,
        before === null ? null : JSON.stringify(before),
        after === null ? null : JSON.stringify(after),
        why,
        fam.actor,
      ])

    for (const f of list) {
      const r = byKey.get(f.key)
      if (!r) {
        const { rows } = await client.query(
          `INSERT INTO geo.readiness_items (site_id, key, source, area, title, priority, status, status_detail, status_since, link_path, default_next_action, created_by)
           VALUES ($1, $2, 'derived', $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
          [siteId, f.key, fam.area, f.title, f.priority, f.status, f.detail || null, now, f.link, f.nextAction || null, fam.actor]
        )
        await ev(rows[0].id, "created", null, { status: f.status, detail: f.detail }, note)
        out.created++
      } else if (r.status !== f.status) {
        await client.query(
          `UPDATE geo.readiness_items SET status = $2, status_detail = $3, status_since = $4, title = $5, default_next_action = $6 WHERE id = $1`,
          [r.id, f.status, f.detail || null, now, f.title, f.nextAction || null]
        )
        await ev(r.id, "status", { status: r.status, detail: r.status_detail }, { status: f.status, detail: f.detail }, note)
        out.changed++
      } else if ((r.status_detail ?? "") !== f.detail || r.title !== f.title || (r.default_next_action ?? "") !== f.nextAction) {
        /* Only the wording or a count moved: kept current, not a status change. */
        await client.query(`UPDATE geo.readiness_items SET status_detail = $2, title = $3, default_next_action = $4 WHERE id = $1`, [r.id, f.detail || null, f.title, f.nextAction || null])
        out.unchanged++
      } else out.unchanged++
    }

    const reported = new Set(list.map((f) => f.key))
    for (const r of cur) {
      if (reported.has(r.key) || r.status === "completed") continue
      const detail = "No longer found"
      await client.query(`UPDATE geo.readiness_items SET status = 'completed', status_detail = $2, status_since = $3 WHERE id = $1`, [r.id, detail, now])
      await ev(r.id, "status", { status: r.status, detail: r.status_detail }, { status: "completed", detail }, note)
      out.resolved++
    }
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {})
    throw e
  } finally {
    client.release()
  }
  return out
}
