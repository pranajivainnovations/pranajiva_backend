import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * GEO Sprint 2, stage 3 — intelligence on stored answers. Rule-based; nothing here calls a provider.
 *
 *   competitors (extended)  candidates and measured competitors stay apart: to_verify → active, or
 *                           inactive / rejected. Category, first/last seen, where the name came from.
 *                           A rejected name is remembered so it is not suggested again.
 *   rosters                 the competitor list as it stood when an analysis ran (every name that is
 *                           not rejected, with its status, aliases and domains). Frozen; a changed
 *                           list is a new version, so an old analysis keeps the roster it used.
 *   facts                   PranaJiva's approved facts, editable: history, identity, availability,
 *                           catalogue prices, shipping, certifications (needs evidence until proven).
 *   fact_snapshots          an approved, frozen copy of the facts. Claims are judged against a
 *                           snapshot, so later website or fact changes cannot rewrite old judgements.
 *                           An analysis of answers older than its snapshot is labelled
 *                           "retrospectively reviewed".
 *   analyses                one pass of the rules over one run's stored answers: extractor version,
 *                           roster, fact snapshot. The same inputs never run twice (unique).
 *   mentions                each brand named in an answer: ours, a competitor, a candidate, a name
 *                           clash, or a newly discovered name; recommended / mentioned / cited only,
 *                           a rank only when the answer is a numbered list, the exact quote and offsets.
 *   claims                  each statement about PranaJiva, with its exact quote, the fact it was
 *                           compared with, and consistent / conflict / needs review.
 *   claim_reviews           a person's verdict on a claim, kept; the latest counts.
 *   source_labels           what a cited website is: owned, editorial, marketplace, competitor,
 *                           institution, community or unknown — set by a person (rules suggest).
 *   opportunities           recommended GEO tasks with the answers and citations behind them,
 *                           proposed → approved / rejected / deferred by a person. Never published.
 *   review_log              every human decision on the above: who, when, before and after.
 *   extractions / extraction_items   the optional paid AI extractor (off by default): one approved
 *                           extraction of one run's answers, its reservation, each answer's raw model
 *                           output (frozen) and what survived validation. Counted in the monthly cap.
 *
 * Seeds: the candidate names AI answers gave in the December baseline (spec §5, to verify — none is
 * approved), and PranaJiva's owner-approved history facts. Additive; answers, citations, verdicts
 * and costs are not touched.
 */

/** Spec §5 seeds: provider-reported names. Researched 2 Dec 2026 by web search; a domain is filled only where the brand's own site was verified. None is approved. [name, category, domains, evidence] */
const OBSERVED: Array<[string, string, string[], string]> = [
  ["Naturenna", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Rechecked after Sprint 1."],
  ["Thenvanam", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Rechecked after Sprint 1."],
  ["HerbtoniQ", "direct", ["herbtoniq.com"], "Official site herbtoniq.com (verified in Sprint 1, 29 Nov 2026)."],
  ["Araga Organic", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Closest: Aragma (a Snapdeal skincare label), not Ayurvedic."],
  ["SatyaaVeda", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer."],
  ["Organic Urban", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Not Organic India."],
  ["Sisira Organics", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer."],
  ["Elecious Naturals", "direct", [], "Real brand seen only on marketplaces (BigBasket, Silkrute, Swadesii): single-herb powders incl. reetha, amla, multani mitti. No official website found (2 Dec 2026)."],
  ["DesiAlchemist", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer."],
  ["Adornn Herbal", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer."],
  ["Kalagura Gampa", "direct", [], "Real brand seen on BigBasket and a reseller store (pushmycart.com, not verified as its own): triphala, amla, kasturi manjal powders. No official website found (2 Dec 2026)."],
  ["Anusparsh", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Closest: Mother Sparsh, a different brand."],
  ["Veda Harvest", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer."],
  ["Vital Leaf", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Rechecked after Sprint 1."],
  ["The Body Chakra", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer."],
  ["Nature Sage", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Not Sage Herbals (Ghaziabad manufacturer) unless confirmed."],
  ["Ayushoveda", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Possibly Ayouthveda (ayouthveda.com, Aimil Pharmaceuticals) — unconfirmed."],
  ["Tatva Krti", "direct", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Closest: Tatha, Aro Tatvika — different names."],
  ["Just Herbs", "direct", ["justherbs.in"], "Official site justherbs.in (verified 2 Dec 2026): Ayurvedic skin and hair care, lists full ingredients; also on Nykaa, Amazon."],
  ["Forest Essentials", "leader", ["forestessentialsindia.com"], "Official site forestessentialsindia.com (verified 2 Dec 2026): luxury Ayurvedic skin, hair and gifting; founded 2000."],
  ["Khadi Natural", "leader", [], "Real company (Khadi Natural Healthcare, New Delhi; IndiaMART) sold on Nykaa, BigBasket, Apollo. Official website not confirmed (khadinatural.com unverified, 2 Dec 2026). Not Khadi India or Khadi Pure."],
  ["Biotique", "leader", ["biotique.com"], "Official site biotique.com (verified 2 Dec 2026): Ayurvedic beauty and personal care."],
  ["Lotus Herbals", "leader", [], "Real company (Lotus Herbals Pvt Ltd, New Delhi, 1993) sold on Nykaa, Tira, BigBasket. Official website not confirmed by search (lotusherbals.com unverified, 2 Dec 2026)."],
  ["Dabur", "leader", ["dabur.com"], "Official site dabur.com (verified 2 Dec 2026): Ayurvedic FMCG; Dabur Amla, Vatika personal care."],
  ["Satthwa", "publisher", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer."],
  ["HerbalWala", "publisher", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer."],
  ["Ayurveda Akademie", "publisher", ["ayurveda-akademie.org"], "Europäische Akademie für Ayurveda, Birstein, Germany (ayurveda-akademie.org, verified 2 Dec 2026): Ayurveda training. A German school — check it is the one the answer meant and whether it is relevant for India."],
  ["Bipha Ayurveda", "service", [], "Real brand seen on 1mg and Swadesii (herbal bars, gift packs). No official website found (2 Dec 2026)."],
  ["Swadhā Life", "service", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer."],
  ["ASLI Ayurveda", "service", [], "ASLI Ayurveda Wellness Pvt Ltd (founder Mohit Sardana; IndiaMART): a private-label Ayurvedic manufacturer, not a consumer brand. No official website found (2 Dec 2026)."],
  ["Anaghaya", "service", [], "Real brand seen on Brown Living (saffron, herbal extracts, face wash powder). No standalone website found (2 Dec 2026)."],
  ["Vedik Tattva", "service", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Possibly Sri Sri Tattva — unconfirmed."],
  ["Atmabodh", "service", [], "Atmabodh Wellness Center, Khadakwasala, Maharashtra (retreat booking page; contact domain atmabodhwellness.com not verified as a site). Retreats, not confirmed corporate workshops (2 Dec 2026)."],
  ["Jeevniya Ayurveda", "service", [], "Not found (web search 2 Dec 2026): no website, marketplace listing or press under this name. Possibly invented or misspelled by the AI answer. Possibly Jeeva Lifestyle — unconfirmed."],
]

/** Owner-approved positioning (December 2026; Pranajiva-FrontStore src/lib/company.ts). [key, type, label, value, scope, status, keywords] */
const FACTS: Array<[string, string, string, string, string, string, string[]]> = [
  ["history.experience", "history", "Ayurvedic practice and offline customer service", "7", "Years of practice — not the age of the company", "verified", ["experience", "practice", "offline"]],
  ["history.incorporated", "history", "Incorporated as Pranajiva Innovations (OPC) Private Limited", "2026-03-27", "Legal incorporation, Ghaziabad", "verified", ["incorporated", "registered", "founded", "established"]],
  ["history.website_launch", "history", "pranajiva.in launched", "2026", "Website launch year; no month stated", "verified", ["website", "online", "launched"]],
  ["identity.legal_name", "identity", "Legal name", "Pranajiva Innovations (OPC) Private Limited", "Company", "verified", []],
  ["identity.location", "location", "Registered location", "Ghaziabad, Uttar Pradesh, India", "Where the company is incorporated", "verified", ["ghaziabad", "uttar pradesh", "delhi ncr", "ncr"]],
  ["identity.domain", "identity", "Official website", "pranajiva.in", "Only this domain is PranaJiva's; pranajiva.com is unrelated", "verified", ["pranajiva.in"]],
  ["availability.intimate_wellness", "availability", "Intimate wellness range", "in_development", "Being formulated; not on sale; no launch date", "verified", ["intimate"]],
  ["certification.gmp", "certification", "GMP certification", "unknown", "No documentary evidence on file", "needs_evidence", ["gmp"]],
  ["certification.lab_tested", "certification", "Laboratory / third-party testing", "unknown", "No documentary evidence on file", "needs_evidence", ["lab-tested", "lab tested", "third-party tested", "laboratory"]],
  ["certification.organic", "certification", "Organic certification", "unknown", "No documentary evidence on file", "needs_evidence", ["certified organic", "organic certified", "usda", "ecocert"]],
  ["people.founder", "person", "Founder / public team", "unknown", "Names and titles need an approved public identity; no clinical qualification is inferred", "needs_evidence", ["founder", "founded by", "ceo"]],
  ["corporate.services", "corporate", "Corporate workshops and gifting", "unknown", "Confirm the scope that is actually offered", "needs_evidence", ["corporate", "workshop", "gifting"]],
]

const q = (s: string) => `'${s.replace(/'/g, "''")}'`
const arr = (a: string[]) => (a.length ? `ARRAY[${a.map(q).join(", ")}]::text[]` : `'{}'::text[]`)

export const GEO_INTEL_SQL = `
ALTER TABLE geo.competitors ADD COLUMN IF NOT EXISTS category VARCHAR(12);
ALTER TABLE geo.competitors ADD COLUMN IF NOT EXISTS origin VARCHAR(10) NOT NULL DEFAULT 'manual';
ALTER TABLE geo.competitors ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMPTZ;
ALTER TABLE geo.competitors ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
ALTER TABLE geo.competitors ADD COLUMN IF NOT EXISTS updated_by VARCHAR(64);
ALTER TABLE geo.competitors DROP CONSTRAINT IF EXISTS geo_competitors_status_ck;
ALTER TABLE geo.competitors ADD CONSTRAINT geo_competitors_status_ck CHECK (status IN ('to_verify', 'active', 'inactive', 'rejected'));
DO $$ BEGIN
  ALTER TABLE geo.competitors ADD CONSTRAINT geo_competitors_category_ck
    CHECK (category IS NULL OR category IN ('direct', 'leader', 'publisher', 'marketplace', 'service', 'name_clash'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE geo.competitors ADD CONSTRAINT geo_competitors_origin_ck CHECK (origin IN ('seed', 'observed', 'discovered', 'manual'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE geo.competitors ADD CONSTRAINT geo_competitors_site_uq UNIQUE (id, site_id);
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS geo.rosters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  version INTEGER NOT NULL,
  entries JSONB NOT NULL,
  hash CHAR(64) NOT NULL,
  created_by VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_rosters_version_uq UNIQUE (site_id, version),
  CONSTRAINT geo_rosters_site_uq UNIQUE (id, site_id)
);
DROP TRIGGER IF EXISTS geo_rosters_kept ON geo.rosters;
CREATE TRIGGER geo_rosters_kept BEFORE UPDATE OR DELETE ON geo.rosters FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.facts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  key VARCHAR(80) NOT NULL,
  type VARCHAR(16) NOT NULL,
  label TEXT NOT NULL,
  value TEXT NOT NULL,
  scope TEXT,
  keywords TEXT[] NOT NULL DEFAULT '{}',
  source_url TEXT,
  source_note TEXT,
  as_of DATE,
  status VARCHAR(16) NOT NULL DEFAULT 'needs_evidence',
  origin VARCHAR(10) NOT NULL DEFAULT 'manual',
  updated_by VARCHAR(64),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_facts_key_uq UNIQUE (site_id, key),
  CONSTRAINT geo_facts_type_ck CHECK (type IN ('history', 'identity', 'location', 'availability', 'product', 'shipping', 'certification', 'person', 'corporate')),
  CONSTRAINT geo_facts_status_ck CHECK (status IN ('verified', 'needs_evidence', 'retired')),
  CONSTRAINT geo_facts_origin_ck CHECK (origin IN ('owner', 'catalogue', 'manual'))
);

CREATE TABLE IF NOT EXISTS geo.fact_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  version INTEGER NOT NULL,
  facts JSONB NOT NULL,
  hash CHAR(64) NOT NULL,
  note TEXT,
  approved_by VARCHAR(64) NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_fact_snapshots_version_uq UNIQUE (site_id, version),
  CONSTRAINT geo_fact_snapshots_site_uq UNIQUE (id, site_id)
);
DROP TRIGGER IF EXISTS geo_fact_snapshots_kept ON geo.fact_snapshots;
CREATE TRIGGER geo_fact_snapshots_kept BEFORE UPDATE OR DELETE ON geo.fact_snapshots FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.analyses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL,
  run_id UUID NOT NULL,
  extractor_version VARCHAR(16) NOT NULL,
  roster_id UUID NOT NULL,
  fact_snapshot_id UUID,
  fact_basis VARCHAR(16) NOT NULL,
  answers INTEGER NOT NULL,
  counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_analyses_run_fk FOREIGN KEY (run_id, site_id) REFERENCES geo.runs(id, site_id),
  CONSTRAINT geo_analyses_roster_fk FOREIGN KEY (roster_id, site_id) REFERENCES geo.rosters(id, site_id),
  CONSTRAINT geo_analyses_facts_fk FOREIGN KEY (fact_snapshot_id, site_id) REFERENCES geo.fact_snapshots(id, site_id),
  CONSTRAINT geo_analyses_site_uq UNIQUE (id, site_id),
  CONSTRAINT geo_analyses_basis_ck CHECK (fact_basis IN ('contemporaneous', 'retrospective', 'none'))
);
/* Rule-based analyses are unique per inputs (re-running them is free and gives the same result); each
   AI extraction makes its own analysis (it is a separate, paid, approved event). */
CREATE UNIQUE INDEX IF NOT EXISTS geo_analyses_inputs_uq
  ON geo.analyses (run_id, extractor_version, roster_id, COALESCE(fact_snapshot_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE extractor_version NOT LIKE 'ai-%';
CREATE INDEX IF NOT EXISTS geo_analyses_run_idx ON geo.analyses (site_id, run_id, created_at DESC);
DROP TRIGGER IF EXISTS geo_analyses_kept ON geo.analyses;
CREATE TRIGGER geo_analyses_kept BEFORE UPDATE OR DELETE ON geo.analyses FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.mentions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  analysis_id UUID NOT NULL,
  request_id UUID NOT NULL,
  site_id UUID NOT NULL,
  entity_type VARCHAR(12) NOT NULL,
  competitor_id UUID,
  name VARCHAR(160) NOT NULL,
  kind VARCHAR(12) NOT NULL,
  rank SMALLINT,
  quote TEXT,
  start_index INTEGER,
  end_index INTEGER,
  hosts TEXT[] NOT NULL DEFAULT '{}',
  method VARCHAR(10) NOT NULL DEFAULT 'match',
  CONSTRAINT geo_mentions_analysis_fk FOREIGN KEY (analysis_id, site_id) REFERENCES geo.analyses(id, site_id),
  CONSTRAINT geo_mentions_request_fk FOREIGN KEY (request_id, site_id) REFERENCES geo.requests(id, site_id),
  CONSTRAINT geo_mentions_competitor_fk FOREIGN KEY (competitor_id, site_id) REFERENCES geo.competitors(id, site_id),
  CONSTRAINT geo_mentions_type_ck CHECK (entity_type IN ('own', 'competitor', 'candidate', 'name_clash', 'discovered')),
  CONSTRAINT geo_mentions_kind_ck CHECK (kind IN ('recommended', 'mentioned', 'cited_only')),
  CONSTRAINT geo_mentions_method_ck CHECK (method IN ('match', 'list', 'sentence', 'ai'))
);
CREATE INDEX IF NOT EXISTS geo_mentions_analysis_idx ON geo.mentions (analysis_id);
CREATE INDEX IF NOT EXISTS geo_mentions_name_idx ON geo.mentions (site_id, LOWER(name));
DROP TRIGGER IF EXISTS geo_mentions_kept ON geo.mentions;
CREATE TRIGGER geo_mentions_kept BEFORE UPDATE OR DELETE ON geo.mentions FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  analysis_id UUID NOT NULL,
  request_id UUID NOT NULL,
  site_id UUID NOT NULL,
  claim_type VARCHAR(16) NOT NULL,
  quote TEXT NOT NULL,
  start_index INTEGER,
  end_index INTEGER,
  normalized TEXT NOT NULL,
  fact_key VARCHAR(80),
  fact_value TEXT,
  verdict VARCHAR(12) NOT NULL,
  reason TEXT NOT NULL,
  severity VARCHAR(8) NOT NULL,
  CONSTRAINT geo_claims_analysis_fk FOREIGN KEY (analysis_id, site_id) REFERENCES geo.analyses(id, site_id),
  CONSTRAINT geo_claims_request_fk FOREIGN KEY (request_id, site_id) REFERENCES geo.requests(id, site_id),
  CONSTRAINT geo_claims_site_uq UNIQUE (id, site_id),
  CONSTRAINT geo_claims_verdict_ck CHECK (verdict IN ('consistent', 'conflict', 'needs_review')),
  CONSTRAINT geo_claims_severity_ck CHECK (severity IN ('high', 'medium', 'low'))
);
CREATE INDEX IF NOT EXISTS geo_claims_analysis_idx ON geo.claims (analysis_id);
DROP TRIGGER IF EXISTS geo_claims_kept ON geo.claims;
CREATE TRIGGER geo_claims_kept BEFORE UPDATE OR DELETE ON geo.claims FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.claim_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id UUID NOT NULL,
  site_id UUID NOT NULL,
  verdict VARCHAR(12) NOT NULL,
  rationale TEXT NOT NULL,
  evidence_url TEXT,
  actor VARCHAR(64) NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_claim_reviews_claim_fk FOREIGN KEY (claim_id, site_id) REFERENCES geo.claims(id, site_id),
  CONSTRAINT geo_claim_reviews_verdict_ck CHECK (verdict IN ('consistent', 'conflict', 'not_a_claim'))
);
CREATE INDEX IF NOT EXISTS geo_claim_reviews_claim_idx ON geo.claim_reviews (claim_id, at DESC);
DROP TRIGGER IF EXISTS geo_claim_reviews_kept ON geo.claim_reviews;
CREATE TRIGGER geo_claim_reviews_kept BEFORE UPDATE OR DELETE ON geo.claim_reviews FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.source_labels (
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  host VARCHAR(255) NOT NULL,
  label VARCHAR(12) NOT NULL,
  note TEXT,
  set_by VARCHAR(64) NOT NULL,
  set_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, host),
  CONSTRAINT geo_source_labels_label_ck CHECK (label IN ('owned', 'editorial', 'marketplace', 'competitor', 'institution', 'community', 'unknown'))
);

CREATE TABLE IF NOT EXISTS geo.opportunities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  rule_key VARCHAR(160) NOT NULL,
  generator_version VARCHAR(16) NOT NULL,
  prompt_keys TEXT[] NOT NULL DEFAULT '{}',
  category VARCHAR(24),
  gap_type VARCHAR(24) NOT NULL,
  target_kind VARCHAR(10) NOT NULL,
  target_url TEXT,
  title TEXT NOT NULL,
  action TEXT NOT NULL,
  rationale TEXT NOT NULL,
  human_check TEXT,
  evidence JSONB NOT NULL,
  priority SMALLINT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'proposed',
  current BOOLEAN NOT NULL DEFAULT TRUE,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_by VARCHAR(64),
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_opportunities_rule_uq UNIQUE (site_id, rule_key),
  CONSTRAINT geo_opportunities_gap_ck CHECK (gap_type IN ('common_gap', 'provider_gap', 'citation_gap', 'recognition_gap', 'authority_gap', 'commercial_availability', 'geography', 'unresolved_claim')),
  CONSTRAINT geo_opportunities_target_ck CHECK (target_kind IN ('existing', 'new', 'external', 'technical', 'unknown')),
  CONSTRAINT geo_opportunities_status_ck CHECK (status IN ('proposed', 'approved', 'rejected', 'deferred')),
  CONSTRAINT geo_opportunities_priority_ck CHECK (priority BETWEEN 1 AND 3)
);

CREATE TABLE IF NOT EXISTS geo.extractions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL,
  run_id UUID NOT NULL,
  client_token UUID NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'queued',
  config JSONB NOT NULL,
  planned INTEGER NOT NULL,
  max_cost NUMERIC(12, 6) NOT NULL,
  cost NUMERIC(12, 6),
  budget_month DATE NOT NULL,
  analysis_id UUID,
  created_by VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  CONSTRAINT geo_extractions_run_fk FOREIGN KEY (run_id, site_id) REFERENCES geo.runs(id, site_id),
  CONSTRAINT geo_extractions_site_uq UNIQUE (id, site_id),
  CONSTRAINT geo_extractions_token_uq UNIQUE (site_id, client_token),
  CONSTRAINT geo_extractions_status_ck CHECK (status IN ('queued', 'running', 'completed', 'partial', 'failed', 'budget_blocked'))
);
DROP TRIGGER IF EXISTS geo_extractions_frozen ON geo.extractions;
CREATE TRIGGER geo_extractions_frozen BEFORE UPDATE ON geo.extractions FOR EACH ROW
  WHEN (OLD.config IS DISTINCT FROM NEW.config OR OLD.max_cost IS DISTINCT FROM NEW.max_cost OR OLD.run_id IS DISTINCT FROM NEW.run_id
        OR OLD.site_id IS DISTINCT FROM NEW.site_id OR OLD.budget_month IS DISTINCT FROM NEW.budget_month OR OLD.planned IS DISTINCT FROM NEW.planned)
  EXECUTE FUNCTION geo.forbid_change();
DROP TRIGGER IF EXISTS geo_extractions_kept ON geo.extractions;
CREATE TRIGGER geo_extractions_kept BEFORE DELETE ON geo.extractions FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.extraction_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  extraction_id UUID NOT NULL,
  request_id UUID NOT NULL,
  site_id UUID NOT NULL,
  state VARCHAR(12) NOT NULL DEFAULT 'queued',
  reserved_cost NUMERIC(12, 6) NOT NULL,
  actual_cost NUMERIC(12, 6),
  usage JSONB,
  raw_output TEXT,
  validated JSONB,
  rejected INTEGER,
  error TEXT,
  finished_at TIMESTAMPTZ,
  CONSTRAINT geo_extraction_items_extraction_fk FOREIGN KEY (extraction_id, site_id) REFERENCES geo.extractions(id, site_id),
  CONSTRAINT geo_extraction_items_request_fk FOREIGN KEY (request_id, site_id) REFERENCES geo.requests(id, site_id),
  CONSTRAINT geo_extraction_items_uq UNIQUE (extraction_id, request_id),
  CONSTRAINT geo_extraction_items_state_ck CHECK (state IN ('queued', 'running', 'succeeded', 'invalid', 'failed', 'uncertain', 'skipped'))
);
DROP TRIGGER IF EXISTS geo_extraction_items_output_frozen ON geo.extraction_items;
CREATE TRIGGER geo_extraction_items_output_frozen BEFORE UPDATE ON geo.extraction_items FOR EACH ROW
  WHEN (OLD.raw_output IS NOT NULL AND (NEW.raw_output IS DISTINCT FROM OLD.raw_output OR NEW.validated IS DISTINCT FROM OLD.validated))
  EXECUTE FUNCTION geo.forbid_change();
DROP TRIGGER IF EXISTS geo_extraction_items_kept ON geo.extraction_items;
CREATE TRIGGER geo_extraction_items_kept BEFORE DELETE ON geo.extraction_items FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();

CREATE TABLE IF NOT EXISTS geo.review_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo.sites(id),
  object VARCHAR(12) NOT NULL,
  object_id TEXT NOT NULL,
  action VARCHAR(24) NOT NULL,
  before JSONB,
  after JSONB,
  note TEXT,
  actor VARCHAR(64) NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT geo_review_log_object_ck CHECK (object IN ('competitor', 'source', 'fact', 'snapshot', 'claim', 'opportunity', 'settings'))
);
CREATE INDEX IF NOT EXISTS geo_review_log_object_idx ON geo.review_log (site_id, object, object_id, at DESC);
DROP TRIGGER IF EXISTS geo_review_log_kept ON geo.review_log;
CREATE TRIGGER geo_review_log_kept BEFORE UPDATE OR DELETE ON geo.review_log FOR EACH ROW EXECUTE FUNCTION geo.forbid_change();
`

/** Sprint 1's researched seed names (1730000000000-GeoEngine), marked as seeds rather than manual entries. */
const SPRINT1 = ["Anahata Organic", "Nat Habit", "Santulan Ayurveda", "HerbtoniQ", "Roots & Herbs", "Naturenna", "Thenvanam", "Wonder Bath", "Vital Leaf", "Radhvé"]

export const GEO_INTEL_SEED_SQL = `
UPDATE geo.competitors SET origin = 'seed'
 WHERE origin = 'manual' AND updated_by IS NULL AND LOWER(name) IN (${SPRINT1.map((n) => q(n.toLowerCase())).join(", ")});

INSERT INTO geo.competitors (site_id, name, category, domains, origin, evidence)
SELECT s.id, c.name, c.category, c.domains, 'observed', 'Named by an AI answer in the December 2026 baseline (spec §5). ' || c.evidence
  FROM seo.sites s, (VALUES
${OBSERVED.map(([n, c, d, e]) => `  (${q(n)}, ${q(c)}, ${arr(d)}, ${q(e)})`).join(",\n")}
) AS c(name, category, domains, evidence)
 WHERE s.slug = 'pranajiva'
ON CONFLICT (site_id, LOWER(name)) DO NOTHING;

UPDATE geo.competitors k
   SET evidence = CONCAT_WS(E'\\n', k.evidence, '2 Dec 2026: rechecked by web search — still no website, marketplace listing or press under this name.')
  FROM seo.sites s
 WHERE s.id = k.site_id AND s.slug = 'pranajiva' AND k.origin = 'seed' AND LOWER(k.name) IN ('naturenna', 'thenvanam', 'vital leaf')
   AND COALESCE(k.evidence, '') NOT LIKE '%rechecked by web search%';

INSERT INTO geo.facts (site_id, key, type, label, value, scope, status, keywords, origin, source_note, as_of, updated_by)
SELECT s.id, f.key, f.type, f.label, f.value, f.scope, f.status, f.keywords, 'owner',
       CASE WHEN f.status = 'verified' THEN 'Owner-approved positioning, December 2026 (About page, Organization schema, llms.txt).' ELSE 'Seeded as needing evidence: nothing on file yet.' END,
       DATE '2026-12-02', 'seed'
  FROM seo.sites s, (VALUES
${FACTS.map(([k, t, l, v, sc, st, kw]) => `  (${q(k)}, ${q(t)}, ${q(l)}, ${q(v)}, ${q(sc)}, ${q(st)}, ${arr(kw)})`).join(",\n")}
) AS f(key, type, label, value, scope, status, keywords)
 WHERE s.slug = 'pranajiva'
ON CONFLICT (site_id, key) DO NOTHING;
`

export class GeoIntelligence1730500000000 implements MigrationInterface {
  name = "GeoIntelligence1730500000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_INTEL_SQL)
    await queryRunner.query(GEO_INTEL_SEED_SQL)
  }

  /* Rolling back is done by not using the new screens, not by deleting history; down() exists for
     a disposable database only. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE IF EXISTS geo.extraction_items, geo.extractions, geo.review_log, geo.opportunities, geo.source_labels, geo.claim_reviews, geo.claims, geo.mentions, geo.analyses, geo.fact_snapshots, geo.facts, geo.rosters;
      ALTER TABLE geo.competitors DROP CONSTRAINT IF EXISTS geo_competitors_origin_ck, DROP CONSTRAINT IF EXISTS geo_competitors_category_ck, DROP CONSTRAINT IF EXISTS geo_competitors_site_uq;
      ALTER TABLE geo.competitors DROP COLUMN IF EXISTS category, DROP COLUMN IF EXISTS origin, DROP COLUMN IF EXISTS first_seen_at, DROP COLUMN IF EXISTS last_seen_at, DROP COLUMN IF EXISTS updated_by;
    `)
  }
}
