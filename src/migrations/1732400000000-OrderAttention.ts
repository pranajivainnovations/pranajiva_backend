import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * Orders that need a person, instead of orders that cancel themselves.
 *
 * ── Why this exists ────────────────────────────────────────────────────────────────────────────
 * Until 9 Dec 2026 an unpaid order was cancelled by the close-unpaid-orders sweep after 24 hours.
 * That sweep also cancelled cash-on-delivery orders (which are unpaid by design until the door) and
 * so lost a genuine customer (#1091) with nobody told. The owner's decision: no PranaJiva order is
 * ever cancelled by time or by missing payment. It is flagged, escalated, and a person decides.
 *
 * What this adds, all per brand so CrossFriend is untouched until it opts in with a settings row:
 *
 *   orders.attention_settings      thresholds OPS can change (15 min / 24 h / 48 h by default), and
 *                                   who may cancel by hand.
 *   orders.order_attention         one row per order somebody has touched: follow-up state, the
 *                                   reminder date, and what the payment check last found.
 *   orders.order_attention_notes   append-only history of notes, state changes, payment checks and
 *                                   cancellation reasons — the audit trail. Never shown to customers
 *                                   (order_events is, which is why reasons do not go there).
 *   orders.attention_queue         a VIEW: which open orders need attention right now, why, and how
 *                                   urgently. OPS reads it and the escalation job reads it, so the
 *                                   rule lives in exactly one place.
 *
 * Two owner SMS rules, `ops_attention_escalated` and `ops_attention_critical`, are added DISABLED
 * and with no template. They reuse orders.notifications, whose unique index already guarantees at
 * most one successful text per order per level.
 */
export class OrderAttention1732400000000 implements MigrationInterface {
  name = "OrderAttention1732400000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS orders.attention_settings (
        brand                    VARCHAR(32) PRIMARY KEY,
        payment_pending_minutes  INTEGER     NOT NULL DEFAULT 15,
        escalate_hours           INTEGER     NOT NULL DEFAULT 24,
        critical_hours           INTEGER     NOT NULL DEFAULT 48,
        /* Emails of OPS users allowed to cancel by hand. Empty = nobody may cancel (enforced in ops.ts and OPS). */
        cancel_allowed_emails    TEXT[]      NOT NULL DEFAULT '{}',
        updated_by               TEXT,
        updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT attention_pending_ck  CHECK (payment_pending_minutes BETWEEN 1 AND 1440),
        CONSTRAINT attention_escalate_ck CHECK (escalate_hours BETWEEN 1 AND 720),
        CONSTRAINT attention_critical_ck CHECK (critical_hours > escalate_hours AND critical_hours <= 1440)
      );
    `)
    await queryRunner.query(`
      INSERT INTO orders.attention_settings (brand) VALUES ('pranajiva')
      ON CONFLICT (brand) DO NOTHING;
    `)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS orders.order_attention (
        order_id            UUID PRIMARY KEY REFERENCES orders.orders(id),
        state               VARCHAR(16) NOT NULL DEFAULT 'open',
        /* The level it was at when marked resolved. It comes back if it later gets worse. */
        resolved_level      VARCHAR(16),
        remind_at           TIMESTAMPTZ,
        payment_failed_at   TIMESTAMPTZ,
        payment_failure     TEXT,
        payment_checked_at  TIMESTAMPTZ,
        updated_by          TEXT,
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT order_attention_state_ck CHECK (state IN ('open', 'following_up', 'resolved')),
        CONSTRAINT order_attention_level_ck CHECK (resolved_level IS NULL OR resolved_level IN ('flagged', 'escalated', 'critical'))
      );
    `)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS orders.order_attention_notes (
        id          BIGSERIAL PRIMARY KEY,
        order_id    UUID        NOT NULL REFERENCES orders.orders(id),
        kind        VARCHAR(16) NOT NULL,
        note        TEXT        NOT NULL,
        created_by  TEXT        NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT order_attention_notes_kind_ck CHECK (kind IN ('note', 'state', 'reminder', 'payment', 'cancel'))
      );
      CREATE INDEX IF NOT EXISTS order_attention_notes_order_idx
        ON orders.order_attention_notes (order_id, created_at DESC);
    `)

    /* Append-only, like order_events: an audit trail that can be edited is not one. */
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION orders.order_attention_notes_append_only() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'orders.order_attention_notes is append-only';
      END;
      $$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS order_attention_notes_append_only ON orders.order_attention_notes;
      CREATE TRIGGER order_attention_notes_append_only
        BEFORE UPDATE OR DELETE ON orders.order_attention_notes
        FOR EACH ROW EXECUTE FUNCTION orders.order_attention_notes_append_only();
    `)

    /**
     * The one definition of "needs attention".
     *
     *   problem   unpaid          an online order whose payment has not been confirmed
     *             not_dispatched  cash, or paid online, and still not sent out
     *   level     flagged    unpaid and (a failed attempt, or older than payment_pending_minutes)
     *             escalated  older than escalate_hours
     *             critical   older than critical_hours
     *
     * A not_dispatched order under escalate_hours is ordinary work (it is in "To dispatch"), so it
     * has no level. Test orders excluded in seo.order_exclusions never appear. `visible` is false
     * when somebody resolved it at this level or higher; it reappears if it gets worse.
     */
    await queryRunner.query(`
      CREATE OR REPLACE VIEW orders.attention_queue AS
      WITH base AS (
        SELECT o.id AS order_id, o.display_id, o.brand, o.status, o.payment_method, o.payment_status,
               o.payable_paise, o.created_at,
               EXTRACT(EPOCH FROM (NOW() - o.created_at)) / 60.0 AS age_minutes,
               s.payment_pending_minutes, s.escalate_hours, s.critical_hours,
               COALESCE(a.state, 'open') AS state, a.resolved_level, a.remind_at,
               a.payment_failed_at, a.payment_failure, a.payment_checked_at,
               CASE
                 WHEN o.payment_method <> 'cod' AND o.payment_status IN ('awaiting', 'failed') THEN 'unpaid'
                 WHEN o.status IN ('placed', 'accepted', 'making') THEN 'not_dispatched'
               END AS problem
          FROM orders.orders o
          JOIN orders.attention_settings s ON s.brand = o.brand
          LEFT JOIN orders.order_attention a ON a.order_id = o.id
         WHERE o.status NOT IN ('cancelled', 'delivered')
           AND NOT EXISTS (SELECT 1 FROM seo.order_exclusions x
                            WHERE x.order_id = o.id AND x.restored_at IS NULL)
      ), levelled AS (
        SELECT b.*,
               CASE
                 WHEN b.problem IS NULL THEN NULL
                 WHEN b.age_minutes >= b.critical_hours * 60 THEN 'critical'
                 WHEN b.age_minutes >= b.escalate_hours * 60 THEN 'escalated'
                 WHEN b.problem = 'unpaid'
                      AND (b.payment_failed_at IS NOT NULL OR b.payment_status = 'failed'
                           OR b.age_minutes >= b.payment_pending_minutes) THEN 'flagged'
               END AS level
          FROM base b
      )
      SELECT l.*,
             CASE l.level WHEN 'flagged' THEN 1 WHEN 'escalated' THEN 2 WHEN 'critical' THEN 3 END AS level_rank,
             CASE
               WHEN l.problem = 'unpaid' AND (l.payment_failed_at IS NOT NULL OR l.payment_status = 'failed')
                 THEN 'Payment failed'
               WHEN l.problem = 'unpaid' THEN 'Online payment not completed'
               WHEN l.payment_method = 'cod' THEN 'Cash order not dispatched'
               ELSE 'Paid order not dispatched'
             END AS reason,
             NOT (l.state = 'resolved' AND l.resolved_level IS NOT NULL AND
                  (CASE l.resolved_level WHEN 'flagged' THEN 1 WHEN 'escalated' THEN 2 ELSE 3 END)
                  >= (CASE l.level WHEN 'flagged' THEN 1 WHEN 'escalated' THEN 2 ELSE 3 END)) AS visible
        FROM levelled l
       WHERE l.level IS NOT NULL;
    `)

    /* Two more owner alerts. Same shape and same guard as ops_new_order. */
    await queryRunner.query(`
      ALTER TABLE orders.notify_rules DROP CONSTRAINT IF EXISTS notify_rules_status_ck;
      ALTER TABLE orders.notify_rules
        ADD CONSTRAINT notify_rules_status_ck CHECK (status IN (
          'placed', 'accepted', 'making', 'out_for_delivery', 'delivered', 'cancelled', 'paid',
          'ops_new_order', 'ops_attention_escalated', 'ops_attention_critical'
        ));
      ALTER TABLE orders.notify_rules DROP CONSTRAINT IF EXISTS notify_rules_internal_needs_mobile_ck;
      ALTER TABLE orders.notify_rules
        ADD CONSTRAINT notify_rules_internal_needs_mobile_ck
          CHECK (left(status, 4) <> 'ops_' OR recipient_mobile IS NOT NULL);
    `)
    await queryRunner.query(`
      INSERT INTO orders.notify_rules (brand, status, recipient_mobile, is_enabled, note)
      VALUES
        ('pranajiva', 'ops_attention_escalated', '9811730868', false,
         'Internal alert. One text per order when it has needed attention for the escalation time (24 h by default) — unpaid online, or not dispatched. Needs its own DLT template.'),
        ('pranajiva', 'ops_attention_critical', '9811730868', false,
         'Internal alert. One text per order when it is still unattended at the critical time (48 h by default). Needs its own DLT template.')
      ON CONFLICT (brand, status) DO NOTHING;
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM orders.notify_rules
       WHERE status IN ('ops_attention_escalated', 'ops_attention_critical')
         AND template_id IS NULL AND NOT is_enabled;
      DROP VIEW IF EXISTS orders.attention_queue;
    `)
    /* Tables kept: they hold notes and cancellation reasons, which are an audit trail. */
  }
}
