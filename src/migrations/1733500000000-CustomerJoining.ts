import { MigrationInterface, QueryRunner } from "typeorm"

import { CAPTURE_BRAND_FIRST_SEEN_SQL, CAPTURE_JOINING_SQL, JOINING_DOWN_SQL, JOINING_SQL } from "../services/customers/joining-sql"

/** Keeps how each customer joined before the 90-day sign-in log deletes it, then backfills. SQL in services/customers/joining-sql.ts. */
export class CustomerJoining1733500000000 implements MigrationInterface {
  name = "CustomerJoining1733500000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(JOINING_SQL)
    await queryRunner.query(CAPTURE_BRAND_FIRST_SEEN_SQL, ["backfill"])
    await queryRunner.query(CAPTURE_JOINING_SQL, ["backfill"])
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(JOINING_DOWN_SQL)
  }
}
