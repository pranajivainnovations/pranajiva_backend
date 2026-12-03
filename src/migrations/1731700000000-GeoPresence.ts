import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_PRESENCE_SQL } from "../services/geo/presence-sql"

/** Sprint 5A + 5B source labels and the external presence register; SQL in services/geo/presence-sql.ts (export only the class here). */
export class GeoPresence1731700000000 implements MigrationInterface {
  name = "GeoPresence1731700000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_PRESENCE_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: history. */
  }
}
