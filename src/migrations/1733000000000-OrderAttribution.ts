import { MigrationInterface, QueryRunner } from "typeorm"

import { ORDER_ATTRIBUTION_SQL } from "../services/orders/attribution-sql"

/** Sprint 8 Phase E: order attribution, payment entries, AI referral capture days. SQL in services/orders/attribution-sql.ts. */
export class OrderAttribution1733000000000 implements MigrationInterface {
  name = "OrderAttribution1733000000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(ORDER_ATTRIBUTION_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: payment entries are a money record. */
  }
}
