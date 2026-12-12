import { MigrationInterface, QueryRunner } from "typeorm"

import { READINESS_FINDINGS_SQL } from "../services/geo/readiness-sql"

/** Readiness findings (Sprint 8 Phase C content gaps); SQL in services/geo/readiness-sql.ts (export only the class here). */
export class ReadinessFindings1732900000000 implements MigrationInterface {
  name = "ReadinessFindings1732900000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(READINESS_FINDINGS_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: history (items recorded as 'unknown' would break the old constraint). */
  }
}
