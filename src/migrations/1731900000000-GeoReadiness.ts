import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_READINESS_SQL } from "../services/geo/readiness-sql"

/** GEO Readiness & Pending Actions; SQL in services/geo/readiness-sql.ts (export only the class here). */
export class GeoReadiness1731900000000 implements MigrationInterface {
  name = "GeoReadiness1731900000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_READINESS_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: history. */
  }
}
