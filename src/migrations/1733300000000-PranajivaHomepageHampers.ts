import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * PranaJiva homepage management and structured hamper contents (Phase 2B, approved 17 Dec 2026).
 * Both are edited in OPS (/pranajiva/homepage, /pranajiva/hampers), which writes these tables
 * directly as it does the taxonomy; pranajiva.in reads them through GET /store/pranajiva/homepage
 * and GET /store/pranajiva/hampers.
 *
 *   pranajiva.homepage_versions  every saved homepage, as one JSON document. At most one is
 *                                'published' (partial unique index); a draft can be previewed on
 *                                the site through a private link that expires (preview_token,
 *                                preview_expires_at); nothing is ever deleted, so any
 *                                earlier version can be restored. Prices, stock and ingredients are
 *                                never stored here — only which products and articles to feature.
 *   pranajiva.homepage_changes   who saved, published or restored what, and when.
 *
 *   pranajiva.hamper_items       what is inside each gift hamper: catalogue variants (priced live
 *                                from the variant) and accessories (text only, not sold separately).
 *   pranajiva.hamper_controls    per hamper: whether the website may show "bought separately" and
 *                                the saving. Off until someone checks the contents in OPS.
 *   pranajiva.hamper_changes     every contents or savings change, with before and after.
 *
 * The seed below copies each hamper's existing text contents into hamper_items, matching the four
 * care products to their 100 g / 100 mL variants. It changes nothing on pranajiva.in: savings stay
 * hidden until approved per hamper, and hamper selling prices are never touched.
 */
import { PRANAJIVA_HAMPER_SEED_SQL, PRANAJIVA_HOMEPAGE_HAMPERS_SQL } from "../services/pranajiva/homepage-migration-sql"

export class PranajivaHomepageHampers1733300000000 implements MigrationInterface {
  name = "PranajivaHomepageHampers1733300000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(PRANAJIVA_HOMEPAGE_HAMPERS_SQL)
    await queryRunner.query(PRANAJIVA_HAMPER_SEED_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.hamper_changes;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.hamper_controls;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.hamper_items;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.homepage_changes;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.homepage_versions;`)
  }
}
