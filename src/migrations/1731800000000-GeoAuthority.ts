import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_AUTHORITY_SQL } from "../services/geo/authority-sql"

/** Sprint 5C + 5D: content links and outside-work steps; SQL in services/geo/authority-sql.ts (export only the class here). */
export class GeoAuthority1731800000000 implements MigrationInterface {
  name = "GeoAuthority1731800000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_AUTHORITY_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: history. */
  }
}
