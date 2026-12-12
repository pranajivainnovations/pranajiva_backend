/**
 * Test database for the GEO suites — a throwaway Postgres, never a real one:
 *
 *   docker run -d --name geo-test-pg -e POSTGRES_PASSWORD=geotest -e POSTGRES_DB=geo_test -p 55433:5432 postgres:16-alpine
 *   GEO_TEST_DATABASE_URL=postgres://postgres:geotest@localhost:55433/geo_test npm run test:geo
 *
 * Importing this file (first, before anything that touches the pool) points DATABASE_URL at that
 * database for the test process, and refuses any database whose name does not contain "test".
 * Each suite rebuilds the seo + geo schemas from the real migrations.
 */

const url = process.env.GEO_TEST_DATABASE_URL
if (!url) throw new Error("GEO_TEST_DATABASE_URL is not set. Start the throwaway database (see services/geo/__testkit__.ts).")
if (!/test/i.test(new URL(url).pathname)) throw new Error(`Refusing to run GEO tests against "${new URL(url).pathname}": the database name must contain "test".`)
process.env.DATABASE_URL = url
process.env.NODE_ENV = "test"

import { GEO_SCHEMA_SQL, GEO_SEED_SQL } from "../../migrations/1730000000000-GeoEngine"
import { GEO_KEYS_SQL } from "../../migrations/1730100000000-GeoProviderKeys"
import { GEO_ENTITY_SQL } from "../../migrations/1730200000000-GeoEntitySearch"
import { GEO_CAPTURE_SQL } from "../../migrations/1730300000000-GeoAppCapture"
import { GEO_MEASURE_SQL } from "../../migrations/1730400000000-GeoMeasurement"
import { GEO_INTEL_SEED_SQL, GEO_INTEL_SQL } from "./intel/migration-sql"
import { GEO_SCHEDULE_SEED_SQL, GEO_SCHEDULE_SQL } from "./schedule/migration-sql"
import { GEO_TRACKING_SEED_SQL, GEO_TRACKING_SQL } from "./intel/tracking-sql"
import { GEO_QUERIES_SQL } from "./intel/queries-sql"
import { SEO_CONNECTORS_SQL } from "../seo/connectors-sql"
import { SEO_SEARCH_SQL } from "../seo/search-sql"
import { SEO_GA4_SQL } from "../seo/ga4-sql"
import { KEYWORDS_SQL } from "../seo/keywords-sql"
import { SEO_PAGE_CONTENT_SQL } from "../seo/page-content-sql"
import { SEO_CRAWLERS_SQL } from "../seo/crawlers-sql"
import { SEO_FRESHNESS_SQL } from "../seo/freshness-sql"
import { GEO_REPORTS_SQL } from "./reports-sql"
import { GEO_INTERVENTIONS_SQL } from "./interventions-sql"
import { GEO_IMPROVEMENTS_SQL } from "./improvements-sql"
import { GEO_PRESENCE_SQL } from "./presence-sql"
import { GEO_AUTHORITY_SQL } from "./authority-sql"
import { GEO_READINESS_SQL, READINESS_FINDINGS_SQL } from "./readiness-sql"
import { SEO_MONITOR_SQL } from "../../migrations/1729700000000-SeoMonitor"
import { INDEXNOW_SQL } from "../../migrations/1729900000000-IndexNow"
import { seoDb } from "../seo/db"
import { resetFake } from "./providers/fake"
import { setProviderForTests } from "./providers"

export const db = () => seoDb()

/** Checked "today", so the fixture price never goes stale (prices older than 120 days block a run). */
export const TODAY = new Date().toISOString().slice(0, 10)

/** The fake provider's price (mirrors gpt-4.1-mini); production settings never carry it. */
const FAKE_PRICE = {
  "openai:gpt-4.1-mini": { input: 0.4, output: 1.6, perSearchCall: 10, searchBlockTokens: 8000, checkedOn: TODAY, source: "developers.openai.com/api/docs/pricing" },
  "fake:fixture-v1": { input: 0.4, output: 1.6, perSearchCall: 10, searchBlockTokens: 8000, checkedOn: TODAY, source: "Fake provider (local tests only)" },
}

/** Fresh schemas: the real SEO migration (sites), then the GEO migration and its seed. */
export async function rebuild(): Promise<void> {
  await db().query(`DROP SCHEMA IF EXISTS geo CASCADE; DROP SCHEMA IF EXISTS seo CASCADE;`)
  await db().query(SEO_MONITOR_SQL)
  await db().query(INDEXNOW_SQL)
  await db().query(GEO_SCHEMA_SQL)
  await db().query(GEO_SEED_SQL)
  await db().query(GEO_KEYS_SQL)
  await db().query(GEO_ENTITY_SQL)
  await db().query(GEO_CAPTURE_SQL)
  await db().query(GEO_MEASURE_SQL)
  await db().query(GEO_INTEL_SQL)
  await db().query(GEO_INTEL_SEED_SQL)
  await db().query(GEO_SCHEDULE_SQL)
  await db().query(GEO_SCHEDULE_SEED_SQL)
  await db().query(GEO_TRACKING_SQL)
  await db().query(GEO_TRACKING_SEED_SQL)
  await db().query(GEO_QUERIES_SQL)
  await db().query(SEO_CONNECTORS_SQL)
  await db().query(SEO_SEARCH_SQL)
  await db().query(SEO_PAGE_CONTENT_SQL)
  await db().query(SEO_CRAWLERS_SQL)
  await db().query(SEO_FRESHNESS_SQL)
  await db().query(GEO_REPORTS_SQL)
  await db().query(GEO_INTERVENTIONS_SQL)
  await db().query(GEO_IMPROVEMENTS_SQL)
  await db().query(GEO_PRESENCE_SQL)
  await db().query(GEO_AUTHORITY_SQL)
  await db().query(GEO_READINESS_SQL)
  await db().query(READINESS_FINDINGS_SQL)
  await db().query(SEO_GA4_SQL)
  await db().query(KEYWORDS_SQL)
}

/** Between tests: empty the measurements, keep the seeded questions as they were. */
export async function reset(geo: Record<string, unknown> = {}): Promise<void> {
  await db().query(
    `TRUNCATE geo.keyword_events, geo.keyword_aliases, geo.keyword_reviews, geo.keyword_clusters, geo.keyword_demand, geo.keyword_watch, geo.readiness_events, geo.readiness_items, geo.asset_links, geo.presence_observations, geo.presences, geo.intervention_snapshots, geo.intervention_events, geo.intervention_opportunities, geo.interventions, geo.alerts, geo.search_queries, geo.opportunity_evidence, geo.validation_labels, geo.validation_sets, geo.report_snapshots, geo.schedule_dispatches, geo.schedules, geo.extraction_items, geo.extractions, geo.review_log, geo.opportunities, geo.source_labels, geo.claim_reviews, geo.claims, geo.mentions, geo.analyses, geo.fact_snapshots, geo.facts, geo.rosters,
              geo.reconciliations, geo.cost_revisions, geo.entity_verdicts, geo.attachments, geo.corrections, geo.citations, geo.requests, geo.runs,
              geo.prompt_versions, geo.prompts, geo.competitors, geo.provider_keys, geo.provider_key_events`
  )
  await db().query(`UPDATE seo.sites SET settings = settings - 'geo'`)
  await db().query(GEO_SEED_SQL)
  await db().query(GEO_MEASURE_SQL)
  await db().query(GEO_INTEL_SEED_SQL)
  await setGeo(geo)
  resetFake()
  setProviderForTests("openai", null)
  setProviderForTests("fake", null)
}

/** The seeded settings, switched on with the fake provider, plus overrides. */
export async function setGeo(overrides: Record<string, unknown> = {}): Promise<void> {
  await db().query(
    `UPDATE seo.sites SET settings = jsonb_set(settings, '{geo}', (settings->'geo') || $1::jsonb) WHERE slug = 'pranajiva'`,
    [
      JSON.stringify({
        enabled: true,
        provider: "fake",
        model: "fixture-v1",
        prices: { ...FAKE_PRICE, ...((overrides.prices as object) ?? {}) },
        ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== "prices")),
      }),
    ]
  )
}

export async function siteId(slug = "pranajiva"): Promise<string> {
  const { rows } = await db().query(`SELECT id FROM seo.sites WHERE slug = $1`, [slug])
  return rows[0].id
}

let n = 0
/** A preview token, as OPS would send with the confirmation. */
export const token = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`

/** Make every waiting retry due now (instead of waiting out the backoff). */
export async function makeDue(): Promise<void> {
  await db().query(`UPDATE geo.requests SET not_before = NOW() WHERE state = 'retry_wait'`)
}

export async function close(): Promise<void> {
  await db().end()
}
