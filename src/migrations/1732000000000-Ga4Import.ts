import { MigrationInterface, QueryRunner } from "typeorm"

import { SEO_GA4_SQL } from "../services/seo/ga4-sql"

/** Sprint 6A–6C: GA4 aggregate import, audits and test-order exclusions; SQL in services/seo/ga4-sql.ts (export only the class here). */
export class Ga4Import1732000000000 implements MigrationInterface {
  name = "Ga4Import1732000000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(SEO_GA4_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: history. */
  }
}
