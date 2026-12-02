import { MigrationInterface, QueryRunner } from "typeorm"

import { SEO_PAGE_CONTENT_SQL } from "../services/seo/page-content-sql"

/** Headings, excerpt and content hash from the existing crawl; SQL in services/seo/page-content-sql.ts (export only the class here). */
export class SeoPageContent1731100000000 implements MigrationInterface {
  name = "SeoPageContent1731100000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(SEO_PAGE_CONTENT_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS seo.page_versions; ALTER TABLE seo.pages DROP COLUMN IF EXISTS headings, DROP COLUMN IF EXISTS text_excerpt, DROP COLUMN IF EXISTS content_sha256;`
    )
  }
}
