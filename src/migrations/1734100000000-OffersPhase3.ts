import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * PranaJiva offers Phase 3 (approved for development 28 Dec 2026): codes, shared links, audiences,
 * Merchant Center promotions and the optional Instagram link. Additive only: every existing campaign
 * stays automatic, with no audience and no Merchant Center listing, so nothing a customer sees changes
 * until an authorised person publishes a campaign that uses the new settings.
 *
 *   offers.campaigns    + access               automatic (every Phase 1/2 offer) | code (only for a cart
 *                                              holding one of its codes, typed or from a /o/CODE link)
 *                       + merchant_promotion   listed in the Merchant Center promotions feed (opt-in)
 *   offers.codes        one row per code. A shared link is a code in a URL, so links and codes are one
 *                       object. public = reusable by anyone up to max_uses; single_use = once in total;
 *                       assigned = only the named customer. Upper-case, unique across campaigns.
 *   offers.cart_codes   the codes a cart holds, and the channel the link came from (consent-independent
 *                       per-channel counting: it is the shopper's own action, not a tracking cookie)
 *   offers.redemptions  + code_id, + channel   each use counted under the campaign row lock with the
 *                                              existing limits and budget
 *   meta.campaigns      + offer_campaign_id    optional: the offer an Instagram campaign advertises; its
 *                                              DM link is left out whenever that offer is not live.
 *                                              Skipped where the meta schema does not exist.
 */
export class OffersPhase31734100000000 implements MigrationInterface {
  name = "OffersPhase31734100000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE offers.campaigns
        ADD COLUMN IF NOT EXISTS access             VARCHAR(16) NOT NULL DEFAULT 'automatic',
        ADD COLUMN IF NOT EXISTS merchant_promotion BOOLEAN     NOT NULL DEFAULT FALSE;
      ALTER TABLE offers.campaigns DROP CONSTRAINT IF EXISTS campaigns_access_ck;
      ALTER TABLE offers.campaigns ADD CONSTRAINT campaigns_access_ck CHECK (access IN ('automatic', 'code'));

      CREATE TABLE IF NOT EXISTS offers.codes (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        campaign_id  UUID        NOT NULL REFERENCES offers.campaigns(id),
        code         VARCHAR(24) NOT NULL,
        kind         VARCHAR(16) NOT NULL,
        customer_id  TEXT,
        max_uses     INTEGER,
        channel      VARCHAR(32),
        label        TEXT,
        batch_id     UUID,
        starts_at    TIMESTAMPTZ,
        ends_at      TIMESTAMPTZ,
        disabled_at  TIMESTAMPTZ,
        disabled_by  TEXT,
        created_by   TEXT        NOT NULL,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT codes_code_ck     CHECK (code ~ '^[A-Z0-9]{4,24}$'),
        CONSTRAINT codes_kind_ck     CHECK (kind IN ('public', 'single_use', 'assigned')),
        CONSTRAINT codes_assigned_ck CHECK (kind <> 'assigned' OR customer_id IS NOT NULL),
        CONSTRAINT codes_single_ck   CHECK (kind <> 'single_use' OR max_uses = 1),
        CONSTRAINT codes_uses_ck     CHECK (max_uses IS NULL OR max_uses >= 1),
        CONSTRAINT codes_dates_ck    CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_offer_codes_code ON offers.codes (code);
      CREATE INDEX IF NOT EXISTS idx_offer_codes_campaign ON offers.codes (campaign_id);
      CREATE INDEX IF NOT EXISTS idx_offer_codes_customer ON offers.codes (customer_id) WHERE customer_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS offers.cart_codes (
        cart_id     UUID        NOT NULL,
        code_id     UUID        NOT NULL REFERENCES offers.codes(id),
        source      VARCHAR(8)  NOT NULL DEFAULT 'typed',
        channel     VARCHAR(32),
        applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (cart_id, code_id),
        CONSTRAINT cart_codes_source_ck CHECK (source IN ('typed', 'link'))
      );

      ALTER TABLE offers.redemptions
        ADD COLUMN IF NOT EXISTS code_id UUID REFERENCES offers.codes(id),
        ADD COLUMN IF NOT EXISTS channel VARCHAR(32);
      CREATE INDEX IF NOT EXISTS idx_offer_redemptions_code ON offers.redemptions (code_id) WHERE code_id IS NOT NULL;

      DO $$
      BEGIN
        IF to_regclass('meta.campaigns') IS NOT NULL THEN
          ALTER TABLE meta.campaigns ADD COLUMN IF NOT EXISTS offer_campaign_id UUID REFERENCES offers.campaigns(id) ON DELETE SET NULL;
        END IF;
      END $$;
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    /* Only safe while no order used a code. Once one has, disable codes in OPS instead. */
    const [{ n }] = await queryRunner.query(`SELECT count(*) AS n FROM offers.redemptions WHERE code_id IS NOT NULL`)
    if (Number(n) > 0) {
      throw new Error("Orders have used offer codes; disable the codes in OPS instead of reverting this migration.")
    }
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('meta.campaigns') IS NOT NULL THEN
          ALTER TABLE meta.campaigns DROP COLUMN IF EXISTS offer_campaign_id;
        END IF;
      END $$;
      DROP INDEX IF EXISTS offers.idx_offer_redemptions_code;
      ALTER TABLE offers.redemptions DROP COLUMN IF EXISTS channel, DROP COLUMN IF EXISTS code_id;
      DROP TABLE IF EXISTS offers.cart_codes;
      DROP TABLE IF EXISTS offers.codes;
      ALTER TABLE offers.campaigns DROP CONSTRAINT IF EXISTS campaigns_access_ck;
      ALTER TABLE offers.campaigns DROP COLUMN IF EXISTS merchant_promotion, DROP COLUMN IF EXISTS access;
    `)
  }
}
