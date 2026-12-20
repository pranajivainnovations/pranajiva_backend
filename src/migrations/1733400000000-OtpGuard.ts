import { MigrationInterface, QueryRunner } from "typeorm"

import { OTP_GUARD_DOWN_SQL, OTP_GUARD_SQL } from "../services/messaging/otp-guard-sql"

/** SMS code limits and alerts, after the free-sample rush of 18 Dec 2026. SQL in services/messaging/otp-guard-sql.ts. */
export class OtpGuard1733400000000 implements MigrationInterface {
  name = "OtpGuard1733400000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(OTP_GUARD_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(OTP_GUARD_DOWN_SQL)
  }
}
