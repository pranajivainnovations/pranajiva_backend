import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_INTEL_SEED_SQL, GEO_INTEL_SQL } from "../services/geo/intel/migration-sql"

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
 *
 * The SQL lives in services/geo/intel/migration-sql.ts. Never export a string from a migration
 * file: TypeORM treats exported strings as file globs and brace-expands them, and this SQL's {a,b}
 * array literals made `medusa migrations run` spin forever (2 Dec 2026).
 */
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
