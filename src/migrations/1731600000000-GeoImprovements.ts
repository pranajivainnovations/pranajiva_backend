import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_IMPROVEMENTS_SQL } from "../services/geo/improvements-sql"

/** Sprint 4 brief, closing decision and link/evaluation history; SQL in services/geo/improvements-sql.ts (export only the class here). */
export class GeoImprovements1731600000000 implements MigrationInterface {
  name = "GeoImprovements1731600000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_IMPROVEMENTS_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: history. */
  }
}
