import { MigrationInterface, QueryRunner } from "typeorm"

import { SEO_FRESHNESS_SQL } from "../services/seo/freshness-sql"

/** Declared page dates from the crawl; SQL in services/seo/freshness-sql.ts (export only the class here). */
export class SeoFreshness1731300000000 implements MigrationInterface {
  name = "SeoFreshness1731300000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(SEO_FRESHNESS_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE seo.pages DROP COLUMN IF EXISTS declared_modified, DROP COLUMN IF EXISTS declared_published;`)
  }
}
