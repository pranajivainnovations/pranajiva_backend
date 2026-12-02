import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_TRACKING_SEED_SQL, GEO_TRACKING_SQL } from "../services/geo/intel/tracking-sql"

/** Opportunities tracked across weekly observations; the SQL lives in tracking-sql.ts (export only the class here). */
export class GeoTracking1730700000000 implements MigrationInterface {
  name = "GeoTracking1730700000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_TRACKING_SQL)
    await queryRunner.query(GEO_TRACKING_SEED_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: the history is append-only. */
  }
}
