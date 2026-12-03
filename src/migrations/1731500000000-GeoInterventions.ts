import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_INTERVENTIONS_SQL } from "../services/geo/interventions-sql"

/** Sprint 4 improvements register; SQL in services/geo/interventions-sql.ts (export only the class here). */
export class GeoInterventions1731500000000 implements MigrationInterface {
  name = "GeoInterventions1731500000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_INTERVENTIONS_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: the improvement register and its frozen evidence are history. */
  }
}
