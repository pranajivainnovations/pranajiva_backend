import { MigrationInterface, QueryRunner } from "typeorm"

import { SEO_CRAWLERS_SQL } from "../services/seo/crawlers-sql"

/** Aggregated crawler visits; SQL in services/seo/crawlers-sql.ts (export only the class here). */
export class SeoCrawlers1731200000000 implements MigrationInterface {
  name = "SeoCrawlers1731200000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(SEO_CRAWLERS_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS seo.crawler_daily, seo.crawler_batches; DROP FUNCTION IF EXISTS seo.crawler_batches_kept();`)
  }
}
