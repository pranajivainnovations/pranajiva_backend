import { MigrationInterface, QueryRunner } from "typeorm"

import { CF_CROSS_REWORD_DOWN_SQL, CF_CROSS_REWORD_SQL } from "../services/customers/intel-sql"

/** CrossFriend's sister-brand permission draft: "Ayurvedic personal care" -> "everyday Ayurveda and holistic wellness". Drafts only. */
export class ConsentWordingPillars1733700000000 implements MigrationInterface {
  name = "ConsentWordingPillars1733700000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(CF_CROSS_REWORD_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(CF_CROSS_REWORD_DOWN_SQL)
  }
}
