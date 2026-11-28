import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * GEO Intelligence, Sprint 1 (services/geo): the `geo` schema.
 *
 *   prompts          the benchmark questions of a site (stable key such as PJ-07, category, on/off)
 *   prompt_versions  their wording; a change is a new version, never an edit (trigger-enforced)
 *   runs             one benchmark batch: the exact settings, prices and question versions it used
 *                    (frozen by trigger), what it reserved and what it held when finished
 *   requests         one question × provider × repeat: state, attempts, reservation, cost, answer
 *                    (write-once, trigger-enforced), whether the brand appears and where
 *   citations        every URL of an answer, kept by kind: cited inline, retrieved by the search,
 *                    or a plain link in the text; whether it is one of the site's own domains
 *   competitors      brands to measure against; nothing counts until a person approves it
 *
 * Site scoping is structural: every table carries site_id and the composite foreign keys make a
 * request of one site impossible to attach to another site's run or question. Nothing cascades —
 * switching a question or a site off keeps every measurement.
 *
 * Seeds PranaJiva's 25 questions (version 1), the 10 competitor candidates (to verify) and its GEO
 * settings (switched off, so nothing runs until someone turns it on). CrossFriend gets nothing.
 * Additive.
 */

const QUESTIONS: Array<[string, string, boolean, string]> = [
  ["PJ-01", "brand", true, "What is Pranajiva?"],
  ["PJ-02", "brand", true, "Is Pranajiva a legitimate Indian wellness brand?"],
  ["PJ-03", "brand", true, "What products does Pranajiva offer?"],
  ["PJ-04", "brand", true, "What makes Pranajiva different from other Ayurvedic brands?"],
  ["PJ-05", "brand", true, "What is Pranajiva's approach to herbal formulations?"],
  ["PJ-06", "product", false, "Which Indian brands offer herbal shampoo alternatives?"],
  ["PJ-07", "product", false, "Where can I buy reetha, shikakai and amla hair wash powder?"],
  ["PJ-08", "product", false, "Which Indian brands sell traditional herbal body ubtan?"],
  ["PJ-09", "product", false, "Where can I buy beetroot face pack powder?"],
  ["PJ-10", "product", false, "Which brands offer sesame oil for Abhyanga?"],
  ["PJ-11", "product", false, "Which Ayurvedic brands disclose exact ingredient percentages?"],
  ["PJ-12", "product", false, "Which brands offer herbal personal care products under ₹500?"],
  ["PJ-13", "ingredient", false, "What is the difference between reetha and shikakai?"],
  ["PJ-14", "ingredient", false, "How is amla traditionally used in hair care?"],
  ["PJ-15", "ingredient", false, "What are the traditional cosmetic uses of neem powder?"],
  ["PJ-16", "ingredient", false, "What is the difference between multani mitti and traditional ubtan?"],
  ["PJ-17", "ritual", false, "What is an Ayurvedic Abhyanga Snan routine?"],
  ["PJ-18", "ritual", false, "How can I create a traditional Ayurvedic bath ritual at home?"],
  ["PJ-19", "ritual", false, "How do I wash my hair using traditional herbal powders?"],
  ["PJ-20", "ritual", false, "Where can I learn about Dinacharya and Ritucharya?"],
  ["PJ-21", "corporate", false, "Which companies offer corporate Ayurveda workshops in India?"],
  ["PJ-22", "corporate", false, "Where can HR teams arrange Ayurveda wellness sessions?"],
  ["PJ-23", "corporate", false, "Which Indian brands offer Ayurvedic corporate gifting?"],
  ["PJ-24", "competitor", false, "Which emerging Indian Ayurvedic personal care brands are worth exploring?"],
  ["PJ-25", "competitor", false, "Which brands offer complete traditional Ayurvedic self-care routines?"],
]

/** Researched 29 Nov 2026. Domains are only those verified as the brand's own site; every one stays "to_verify" until approved. */
const COMPETITORS: Array<[string, string[], string]> = [
  ["Anahata Organic", ["anahataorganic.com"], "Official site anahataorganic.com (Vadodara, founded 2009). Wellness beauty and food; Ayurveda is one influence. Not Organic India."],
  ["Nat Habit", ["nathabit.in"], "Official site nathabit.in. Ayurvedic D2C hair, skin and body care, founded 2019; also on Amazon and BigBasket."],
  ["Santulan Ayurveda", [], "Website not verified: santulan.in appears only in older product catalogues. Founded by Dr Balaji Tambe; mostly Ayurvedic medicines, some personal care."],
  ["HerbtoniQ", ["herbtoniq.com"], "Official site herbtoniq.com; Instagram @herbtoniq (about 2k followers). Ayurvedic hair and skin care."],
  ["Roots & Herbs", [], "No official website found. Kolkata brand (founder Aakansha Modi) sold on Nykaa and Tira; IndiaMART lists it as Roots N Herbs."],
  ["Naturenna", [], "Not found under this name: no website, marketplace listing or press. Check the spelling or source."],
  ["Thenvanam", [], "Not found under this name: no website, marketplace listing or press. Check the spelling or source."],
  ["Wonder Bath", [], "Not found under this name. Possibly Wonder Herbals (Instagram @wonderherbals, Ayurveda since 2009) — unconfirmed."],
  ["Vital Leaf", [], "Not found under this name. Closest: Vital Herbs, a B2B herbal extract supplier in Delhi — probably not the same brand."],
  ["Radhvé", [], "Not found under this name. Closest: Sadhev (sadhev.com), a luxury Ayurvedic skincare brand — unconfirmed."],
]

/** Off; prices checked 29 Nov 2026 on developers.openai.com/api/docs/pricing. */
const PRANAJIVA_GEO = {
  enabled: false,
  provider: "openai",
  model: "gpt-4.1-mini",
  repeats: 1,
  country: "IN",
  language: "en",
  monthlyCapUsd: 10,
  runCapUsd: 2,
  maxOutputTokens: 1500,
  maxSearchCalls: 3,
  maxInputTokens: 30000,
  timeoutMs: 90000,
  brandDomains: ["pranajiva.in"],
  brandAliases: ["PranaJiva", "Prana Jiva"],
  prices: {
    "openai:gpt-4.1-mini": {
      input: 0.4,
      output: 1.6,
      perSearchCall: 10,
      searchBlockTokens: 8000,
      checkedOn: "2026-11-29",
      source: "developers.openai.com/api/docs/pricing — $10 per 1k web search calls; search content billed as a fixed 8,000 input-token block per call",
    },
  },
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`
const arr = (a: string[]) => (a.length ? `ARRAY[${a.map(q).join(", ")}]::text[]` : `'{}'::text[]`)

export const GEO_SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS geo;

CREATE OR REPLACE FUNCTION geo.forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'geo.%: % is not allowed — this data is kept as recorded', TG_TABLE_NAME, TG_OP;
END $$;

CREATE TABLE IF NOT EXISTS geo.prompts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  key VARCHAR(32) NOT NULL,
  category VARCHAR(24) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_prompts_key_uq UNIQUE (site_id, key),
  CONSTRAINT geo_prompts_site_uq UNIQUE (id, site_id)
);

CREATE TABLE IF NOT EXISTS geo.prompt_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  prompt_id UUID NOT NULL,
  site_id UUID NOT NULL,
  version INTEGER NOT NULL,
  text TEXT NOT NULL,
  branded BOOLEAN NOT NULL,
  language VARCHAR(8) NOT NULL DEFAULT 'en',
  country CHAR(2) NOT NULL DEFAULT 'IN',
  repeats SMALLINT,
  created_by VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_prompt_versions_prompt_fk FOREIGN KEY (prompt_id, site_id) REFERENCES geo.prompts(id, site_id),
  CONSTRAINT geo_prompt_versions_uq UNIQUE (prompt_id, version),
  CONSTRAINT geo_prompt_versions_site_uq UNIQUE (id, site_id),
  CONSTRAINT geo_prompt_versions_version_ck CHECK (version >= 1),
  CONSTRAINT geo_prompt_versions_repeats_ck CHECK (repeats IS NULL OR repeats BETWEEN 1 AND 5)
);
DROP TRIGGER IF EXISTS geo_prompt_versions_frozen ON geo.prompt_versions;
CREATE TRIGGER geo_prompt_versions_frozen BEFORE UPDATE OR DELETE ON geo.prompt_versions
  FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  trigger VARCHAR(10) NOT NULL,
  retry_of UUID REFERENCES geo.runs(id),
  client_token UUID,
  status VARCHAR(16) NOT NULL DEFAULT 'queued',
  config JSONB NOT NULL,
  prompts JSONB NOT NULL,
  planned INTEGER NOT NULL,
  max_cost NUMERIC(12, 6) NOT NULL,
  cost NUMERIC(12, 6),
  budget_month DATE NOT NULL,
  note TEXT,
  created_by VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  cancelled_by VARCHAR(64),
  CONSTRAINT geo_runs_site_uq UNIQUE (id, site_id),
  CONSTRAINT geo_runs_token_uq UNIQUE (site_id, client_token),
  CONSTRAINT geo_runs_trigger_ck CHECK (trigger IN ('manual', 'retry', 'schedule')),
  CONSTRAINT geo_runs_status_ck CHECK (status IN ('queued', 'running', 'completed', 'partial', 'failed', 'cancelled', 'budget_blocked'))
);
CREATE INDEX IF NOT EXISTS geo_runs_site_idx ON geo.runs (site_id, created_at DESC);
CREATE INDEX IF NOT EXISTS geo_runs_month_idx ON geo.runs (site_id, budget_month);
DROP TRIGGER IF EXISTS geo_runs_frozen ON geo.runs;
CREATE TRIGGER geo_runs_frozen BEFORE UPDATE ON geo.runs FOR EACH ROW
  WHEN (OLD.config IS DISTINCT FROM NEW.config OR OLD.prompts IS DISTINCT FROM NEW.prompts OR OLD.max_cost IS DISTINCT FROM NEW.max_cost
        OR OLD.budget_month IS DISTINCT FROM NEW.budget_month OR OLD.site_id IS DISTINCT FROM NEW.site_id OR OLD.planned IS DISTINCT FROM NEW.planned)
  EXECUTE FUNCTION geo.forbid_change();
DROP TRIGGER IF EXISTS geo_runs_kept ON geo.runs;
CREATE TRIGGER geo_runs_kept BEFORE DELETE ON geo.runs FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL,
  site_id UUID NOT NULL,
  prompt_version_id UUID NOT NULL,
  provider VARCHAR(16) NOT NULL,
  mode VARCHAR(8) NOT NULL DEFAULT 'api',
  model VARCHAR(64) NOT NULL,
  replicate SMALLINT NOT NULL DEFAULT 1,
  retry_of UUID REFERENCES geo.requests(id),
  state VARCHAR(12) NOT NULL DEFAULT 'queued',
  attempts SMALLINT NOT NULL DEFAULT 0,
  not_before TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reserved_cost NUMERIC(12, 6) NOT NULL,
  actual_cost NUMERIC(12, 6),
  answer TEXT,
  actual_model VARCHAR(80),
  provider_request_id VARCHAR(120),
  search_observed BOOLEAN,
  citations_supported BOOLEAN,
  usage JSONB,
  brand_mentioned BOOLEAN,
  brand_match JSONB,
  error_code VARCHAR(40),
  error TEXT,
  attempt_log JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  CONSTRAINT geo_requests_run_fk FOREIGN KEY (run_id, site_id) REFERENCES geo.runs(id, site_id),
  CONSTRAINT geo_requests_prompt_fk FOREIGN KEY (prompt_version_id, site_id) REFERENCES geo.prompt_versions(id, site_id),
  CONSTRAINT geo_requests_logical_uq UNIQUE (run_id, prompt_version_id, provider, mode, replicate),
  CONSTRAINT geo_requests_site_uq UNIQUE (id, site_id),
  CONSTRAINT geo_requests_state_ck CHECK (state IN ('queued', 'running', 'retry_wait', 'succeeded', 'partial', 'refused', 'failed', 'skipped', 'cancelled', 'uncertain'))
);
CREATE INDEX IF NOT EXISTS geo_requests_due_idx ON geo.requests (not_before) WHERE state IN ('queued', 'retry_wait');
CREATE INDEX IF NOT EXISTS geo_requests_run_idx ON geo.requests (run_id);
CREATE INDEX IF NOT EXISTS geo_requests_site_idx ON geo.requests (site_id, created_at DESC);
DROP TRIGGER IF EXISTS geo_requests_answer_frozen ON geo.requests;
CREATE TRIGGER geo_requests_answer_frozen BEFORE UPDATE ON geo.requests FOR EACH ROW
  WHEN (OLD.answer IS NOT NULL AND NEW.answer IS DISTINCT FROM OLD.answer)
  EXECUTE FUNCTION geo.forbid_change();
DROP TRIGGER IF EXISTS geo_requests_kept ON geo.requests;
CREATE TRIGGER geo_requests_kept BEFORE DELETE ON geo.requests FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.citations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL,
  site_id UUID NOT NULL,
  kind VARCHAR(10) NOT NULL,
  raw_url TEXT NOT NULL,
  url TEXT NOT NULL,
  host VARCHAR(255) NOT NULL,
  title TEXT,
  start_index INTEGER,
  end_index INTEGER,
  owned BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT geo_citations_request_fk FOREIGN KEY (request_id, site_id) REFERENCES geo.requests(id, site_id),
  CONSTRAINT geo_citations_kind_ck CHECK (kind IN ('inline', 'source', 'text_link'))
);
CREATE INDEX IF NOT EXISTS geo_citations_request_idx ON geo.citations (request_id);
CREATE INDEX IF NOT EXISTS geo_citations_host_idx ON geo.citations (site_id, host);

CREATE TABLE IF NOT EXISTS geo.competitors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  name VARCHAR(120) NOT NULL,
  domains TEXT[] NOT NULL DEFAULT '{}',
  aliases TEXT[] NOT NULL DEFAULT '{}',
  status VARCHAR(10) NOT NULL DEFAULT 'to_verify',
  evidence TEXT,
  approved_by VARCHAR(64),
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_competitors_status_ck CHECK (status IN ('to_verify', 'active', 'inactive'))
);
CREATE UNIQUE INDEX IF NOT EXISTS geo_competitors_name_uq ON geo.competitors (site_id, LOWER(name));
`

export const GEO_SEED_SQL = `
WITH site AS (SELECT id FROM seo.sites WHERE slug = 'pranajiva'),
q(key, category, branded, text) AS (VALUES
${QUESTIONS.map(([k, c, b, t]) => `  (${q(k)}, ${q(c)}, ${b}, ${q(t)})`).join(",\n")}
),
ins AS (
  INSERT INTO geo.prompts (site_id, key, category, created_by)
  SELECT site.id, q.key, q.category, 'seed' FROM site, q
  ON CONFLICT (site_id, key) DO NOTHING
  RETURNING id, site_id, key
)
INSERT INTO geo.prompt_versions (prompt_id, site_id, version, text, branded, created_by)
SELECT ins.id, ins.site_id, 1, q.text, q.branded, 'seed' FROM ins JOIN q ON q.key = ins.key;

INSERT INTO geo.competitors (site_id, name, domains, evidence)
SELECT s.id, c.name, c.domains, c.evidence FROM seo.sites s, (VALUES
${COMPETITORS.map(([n, d, e]) => `  (${q(n)}, ${arr(d)}, ${q(e)})`).join(",\n")}
) AS c(name, domains, evidence)
WHERE s.slug = 'pranajiva'
ON CONFLICT (site_id, LOWER(name)) DO NOTHING;

UPDATE seo.sites
   SET settings = settings || jsonb_build_object('geo', ${q(JSON.stringify(PRANAJIVA_GEO))}::jsonb),
       updated_at = NOW()
 WHERE slug = 'pranajiva' AND NOT (settings ? 'geo');
`

export class GeoEngine1730000000000 implements MigrationInterface {
  name = "GeoEngine1730000000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_SCHEMA_SQL)
    await queryRunner.query(GEO_SEED_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP SCHEMA IF EXISTS geo CASCADE;
      UPDATE seo.sites SET settings = settings - 'geo' WHERE slug = 'pranajiva';
    `)
  }
}
