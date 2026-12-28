import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * PranaJiva offers Phase 2 (approved for development 28 Dec 2026): money off, set prices, bundles,
 * free delivery and tiers, on the Phase 1 engine. Nothing changes for a customer until an authorised
 * campaign is published; every existing row stays valid (new columns default to 0/false/NULL).
 *
 *   offers.campaigns        + discount_budget_paise  most money the campaign may take off in total
 *                                                    (held + confirmed redemptions count)
 *                           + seo_indexable          whether its public page may be indexed. Off by
 *                                                    default: short, private or targeted offers stay
 *                                                    out of search unless OPS says otherwise.
 *   offers.settings         per brand: the high-discount warning level (30% by default). Internal
 *                           only — a warning in OPS, never a checkout failure.
 *   offers.redemptions      + delivery_waived_paise
 *   orders.orders           + delivery_waived_paise  delivery the order would have paid without an
 *                                                    offer. delivery_paise stays what was charged, so
 *                                                    the totals rule is unchanged.
 *   orders.order_items      + credit_paise           the wallet credit carried by this line, so a
 *                                                    refund can be split between money and wallet
 *                                                    exactly as it was paid.
 *
 * Each line's record of what was paid is then complete and immutable: list price, discount, net
 * (qty × unit price − discount), wallet credit, and the campaign and redemption behind it.
 */
export class OffersPhase21734000000000 implements MigrationInterface {
  name = "OffersPhase21734000000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE offers.campaigns
        ADD COLUMN IF NOT EXISTS discount_budget_paise INTEGER,
        ADD COLUMN IF NOT EXISTS seo_indexable         BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE offers.campaigns DROP CONSTRAINT IF EXISTS campaigns_budget_ck;
      ALTER TABLE offers.campaigns ADD CONSTRAINT campaigns_budget_ck
        CHECK (discount_budget_paise IS NULL OR discount_budget_paise >= 0);

      CREATE TABLE IF NOT EXISTS offers.settings (
        brand                   VARCHAR(32) PRIMARY KEY,
        high_discount_warn_bps  INTEGER     NOT NULL DEFAULT 3000,
        updated_by              TEXT,
        updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT offers_settings_brand_ck CHECK (brand = 'pranajiva'),
        CONSTRAINT offers_settings_warn_ck  CHECK (high_discount_warn_bps BETWEEN 100 AND 10000)
      );
      INSERT INTO offers.settings (brand) VALUES ('pranajiva') ON CONFLICT (brand) DO NOTHING;

      ALTER TABLE offers.redemptions
        ADD COLUMN IF NOT EXISTS delivery_waived_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE offers.redemptions DROP CONSTRAINT IF EXISTS redemptions_delivery_ck;
      ALTER TABLE offers.redemptions ADD CONSTRAINT redemptions_delivery_ck CHECK (delivery_waived_paise >= 0);

      ALTER TABLE orders.orders
        ADD COLUMN IF NOT EXISTS delivery_waived_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE orders.orders DROP CONSTRAINT IF EXISTS orders_delivery_waived_ck;
      ALTER TABLE orders.orders ADD CONSTRAINT orders_delivery_waived_ck CHECK (delivery_waived_paise >= 0);

      ALTER TABLE orders.order_items
        ADD COLUMN IF NOT EXISTS credit_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE orders.order_items DROP CONSTRAINT IF EXISTS order_items_money_ck;
      ALTER TABLE orders.order_items ADD CONSTRAINT order_items_money_ck CHECK (
        credit_paise >= 0 AND discount_paise + credit_paise <= qty * unit_price_paise
      );
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    /* Only safe while no order carries a Phase 2 amount. Once used, unpublish campaigns in OPS instead. */
    const [{ n }] = await queryRunner.query(
      `SELECT (SELECT count(*) FROM orders.orders WHERE delivery_waived_paise > 0)
            + (SELECT count(*) FROM orders.order_items WHERE credit_paise > 0) AS n`
    )
    if (Number(n) > 0) {
      throw new Error("Phase 2 amounts are recorded on orders; unpublish the campaigns in OPS instead of reverting this migration.")
    }
    await queryRunner.query(`
      ALTER TABLE orders.order_items DROP CONSTRAINT IF EXISTS order_items_money_ck;
      ALTER TABLE orders.order_items DROP COLUMN IF EXISTS credit_paise;
      ALTER TABLE orders.orders DROP CONSTRAINT IF EXISTS orders_delivery_waived_ck;
      ALTER TABLE orders.orders DROP COLUMN IF EXISTS delivery_waived_paise;
      ALTER TABLE offers.redemptions DROP CONSTRAINT IF EXISTS redemptions_delivery_ck;
      ALTER TABLE offers.redemptions DROP COLUMN IF EXISTS delivery_waived_paise;
      DROP TABLE IF EXISTS offers.settings;
      ALTER TABLE offers.campaigns DROP CONSTRAINT IF EXISTS campaigns_budget_ck;
      ALTER TABLE offers.campaigns DROP COLUMN IF EXISTS seo_indexable, DROP COLUMN IF EXISTS discount_budget_paise;
    `)
  }
}
