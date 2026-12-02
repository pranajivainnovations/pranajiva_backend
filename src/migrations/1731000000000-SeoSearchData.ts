import { MigrationInterface, QueryRunner } from "typeorm"

import { SEO_SEARCH_SQL } from "../services/seo/search-sql"

/** Read-only Google/Bing search data; SQL in services/seo/search-sql.ts (export only the class here). */
export class SeoSearchData1731000000000 implements MigrationInterface {
  name = "SeoSearchData1731000000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(SEO_SEARCH_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS seo.index_inspections, seo.search_metric_changes, seo.search_metrics, seo.search_syncs;`)
  }
}
