import { MigrationInterface, QueryRunner } from "typeorm"

import { GEO_SCHEDULE_SEED_SQL, GEO_SCHEDULE_SQL } from "../services/geo/schedule/migration-sql"

/**
 * GEO Sprint 3, stages 3A–3B — weekly schedules (off by default), explicit run purposes, frozen
 * trend reports and independent accuracy checks. Additive; see services/geo/schedule/migration-sql.ts.
 *
 * The SQL lives in that module. Never export a string from a migration file: TypeORM treats exported
 * strings as file globs and brace-expands them (the 2 Dec 2026 deploy hang).
 */
export class GeoSchedule1730600000000 implements MigrationInterface {
  name = "GeoSchedule1730600000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GEO_SCHEDULE_SQL)
    await queryRunner.query(GEO_SCHEDULE_SEED_SQL)
  }

  /* For a disposable database only: schedules, dispatches, reports and labels are history. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE IF EXISTS geo.validation_labels, geo.validation_sets, geo.report_snapshots, geo.schedule_dispatches, geo.schedules;
      ALTER TABLE geo.runs DROP CONSTRAINT IF EXISTS geo_runs_purpose_ck, DROP CONSTRAINT IF EXISTS geo_runs_window_ck;
      DROP INDEX IF EXISTS geo.geo_runs_observation_idx;
      ALTER TABLE geo.runs DROP COLUMN IF EXISTS purpose, DROP COLUMN IF EXISTS observation_window;
    `)
  }
}
