import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * Remembering when a notify rule was switched on, so retries can never reach back before it.
 *
 * ── Why this exists ───────────────────────────────────────────────────────────────────────────
 * The owner's new-order alert now retries a failed send (jobs/retry-owner-alerts.ts). A retry job
 * looks for "orders that should have been alerted and were not" — and on the day the alert is first
 * switched on, every order ever placed matches that description. Without a fixed starting point the
 * first run would text the owner about every historical order.
 *
 * `updated_at` cannot be that point: editing the recipient number bumps it, which would silently
 * shrink the retry window. So the moment of switching on gets its own column.
 *
 * ── Why a trigger and not the OPS action ─────────────────────────────────────────────────────
 * OPS is one writer and psql is another. A trigger stamps it whichever way the rule is enabled, and
 * clears it when the rule is switched off, so switching off and on again starts a fresh window and
 * an outage while it was off is never back-filled.
 */
export class NotifyRuleEnabledAt1732300000000 implements MigrationInterface {
  name = "NotifyRuleEnabledAt1732300000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE orders.notify_rules
        ADD COLUMN IF NOT EXISTS enabled_at TIMESTAMPTZ;
    `)

    /* A rule already on keeps a starting point; today no rule is, so this changes nothing. */
    await queryRunner.query(`
      UPDATE orders.notify_rules SET enabled_at = updated_at WHERE is_enabled AND enabled_at IS NULL;
    `)

    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION orders.notify_rules_stamp_enabled() RETURNS trigger AS $$
      BEGIN
        IF NEW.is_enabled AND (TG_OP = 'INSERT' OR NOT OLD.is_enabled) THEN
          NEW.enabled_at := NOW();
        ELSIF NOT NEW.is_enabled THEN
          NEW.enabled_at := NULL;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `)

    await queryRunner.query(`
      DROP TRIGGER IF EXISTS notify_rules_stamp_enabled ON orders.notify_rules;
      CREATE TRIGGER notify_rules_stamp_enabled
        BEFORE INSERT OR UPDATE ON orders.notify_rules
        FOR EACH ROW EXECUTE FUNCTION orders.notify_rules_stamp_enabled();
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER IF EXISTS notify_rules_stamp_enabled ON orders.notify_rules;
      DROP FUNCTION IF EXISTS orders.notify_rules_stamp_enabled();
      ALTER TABLE orders.notify_rules DROP COLUMN IF EXISTS enabled_at;
    `)
  }
}
