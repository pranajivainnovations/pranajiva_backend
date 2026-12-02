import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_QUERIES_SQL } from "../services/geo/intel/queries-sql"

/** Engine-reported search queries; the SQL lives in queries-sql.ts (export only the class here). */
export class GeoQueries1730800000000 implements MigrationInterface {
  name = "GeoQueries1730800000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_QUERIES_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: observed queries are evidence. */
  }
}
