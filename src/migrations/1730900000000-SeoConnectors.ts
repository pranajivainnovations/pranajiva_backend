import { MigrationInterface, QueryRunner } from "typeorm"

import { SEO_CONNECTORS_SQL } from "../services/seo/connectors-sql"

/** Sealed credentials for read-only search reporting connectors; SQL in services/seo/connectors-sql.ts (export only the class here). */
export class SeoConnectors1730900000000 implements MigrationInterface {
  name = "SeoConnectors1730900000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(SEO_CONNECTORS_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS seo.connector_key_events, seo.connector_keys; DROP FUNCTION IF EXISTS seo.connector_events_kept();`)
  }
}
