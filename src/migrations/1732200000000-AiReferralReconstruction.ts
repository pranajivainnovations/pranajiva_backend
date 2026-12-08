import { MigrationInterface, QueryRunner } from "typeorm"

import { AI_REFERRAL_RECONSTRUCTION_SQL } from "../services/seo/ai-referral-sql"

/** Sprint 7B-B: preserved AI referral counts from nginx logs; SQL in services/seo/ai-referral-sql.ts (export only the class here). */
export class AiReferralReconstruction1732200000000 implements MigrationInterface {
  name = "AiReferralReconstruction1732200000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(AI_REFERRAL_RECONSTRUCTION_SQL)
  }

  public async down(): Promise<void> {
    /* Kept on purpose: history. */
  }
}
