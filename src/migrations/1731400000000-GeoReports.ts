import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_REPORTS_SQL } from "../services/geo/reports-sql"

/** Weekly report and alerts; SQL in services/geo/reports-sql.ts (export only the class here). */
export class GeoReports1731400000000 implements MigrationInterface {
  name = "GeoReports1731400000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_REPORTS_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: alerts and reports are history. */
  }
}
