import { MigrationInterface, QueryRunner } from "typeorm"

import { CONSENT_BACKFILL_SQL, CONSENT_WORDING_DRAFTS_SQL, INTEL_DOWN_SQL, INTEL_SQL } from "../services/customers/intel-sql"

/** Parcel QR tokens and scans, customer sources, and one marketing-permission record. SQL in services/customers/intel-sql.ts. */
export class CustomerIntelligence1733600000000 implements MigrationInterface {
  name = "CustomerIntelligence1733600000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(INTEL_SQL)
    await queryRunner.query(CONSENT_WORDING_DRAFTS_SQL)
    await queryRunner.query(CONSENT_BACKFILL_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(INTEL_DOWN_SQL)
  }
}
