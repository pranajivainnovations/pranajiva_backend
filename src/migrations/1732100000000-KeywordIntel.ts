import { MigrationInterface, QueryRunner } from "typeorm"

import { KEYWORDS_SQL } from "../services/seo/keywords-sql"

/** Sprint 6F: keyword watchlist, reviews, clusters, owner-supplied demand, internal page links; SQL in services/seo/keywords-sql.ts (export only the class here). */
export class KeywordIntel1732100000000 implements MigrationInterface {
  name = "KeywordIntel1732100000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(KEYWORDS_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: history. */
  }
}
