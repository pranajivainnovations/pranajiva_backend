import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * PranaJiva Controlled Free Samples — free samples come back, but only inside a campaign OPS
 * controls: named, product-limited, capped, dated, and switchable off at once.
 *
 *   support.sample_campaigns           one row per campaign: state, one total cap shared by all its
 *                                      products, optional daily cap, optional start/end days (IST),
 *                                      the line telling the customer what they receive, the
 *                                      conversion window, and per-sample cost inputs.
 *   support.sample_campaign_products   which products a campaign offers.
 *   support.sample_requests (+cols)    campaign_id, delivered_at, cancelled_at, released_at,
 *                                      release_reason.
 *
 * ── Capacity is counted from rows, not a counter ───────────────────────────────────────────────
 * A campaign's used capacity is the number of its requests whose reservation has not been
 * released. A counter column would drift the first time a release and a reservation interleaved;
 * a count cannot. The request path locks the campaign row (SELECT … FOR UPDATE) for the length of
 * the check and insert, which is what makes two requests racing for the last slot award one.
 *
 * ── One request per verified mobile per campaign ───────────────────────────────────────────────
 * The old UNIQUE (brand, phone) index made a sample one-per-person forever. It now applies only to
 * requests outside any campaign (the six historical ones), and campaign requests get their own
 * UNIQUE (campaign_id, phone). A retry finds its own row and gets the same answer back.
 *
 * ── The pilot ──────────────────────────────────────────────────────────────────────────────────
 * One campaign, "Pilot", is created paused, with no products, no cap and no dates. Nothing is
 * offered on the storefront until the owner fills those in OPS and activates it.
 */
export class SampleCampaigns1732600000000 implements MigrationInterface {
  name = "SampleCampaigns1732600000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS support.sample_campaigns (
        id                     UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        brand                  VARCHAR(32) NOT NULL DEFAULT 'pranajiva',
        name                   TEXT        NOT NULL,
        ref                    VARCHAR(40) NOT NULL,
        offer_text             TEXT        NOT NULL DEFAULT '',
        state                  VARCHAR(16) NOT NULL DEFAULT 'paused',
        total_cap              INTEGER,
        daily_cap              INTEGER,
        starts_on              DATE,
        ends_on                DATE,
        window_days            INTEGER     NOT NULL DEFAULT 30,
        sample_cost_paise      INTEGER,
        packaging_cost_paise   INTEGER,
        insert_cost_paise      INTEGER,
        postage_cost_paise     INTEGER,
        activated_at           TIMESTAMPTZ,
        paused_at              TIMESTAMPTZ,
        closed_at              TIMESTAMPTZ,
        created_by             TEXT,
        created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_by             TEXT,
        updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT sample_campaigns_brand_ck  CHECK (brand = 'pranajiva'),
        CONSTRAINT sample_campaigns_state_ck  CHECK (state IN ('active', 'paused', 'closed')),
        CONSTRAINT sample_campaigns_ref_ck    CHECK (ref ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
        CONSTRAINT sample_campaigns_caps_ck   CHECK ((total_cap IS NULL OR total_cap >= 0) AND (daily_cap IS NULL OR daily_cap >= 1)),
        CONSTRAINT sample_campaigns_dates_ck  CHECK (starts_on IS NULL OR ends_on IS NULL OR ends_on >= starts_on),
        CONSTRAINT sample_campaigns_window_ck CHECK (window_days BETWEEN 1 AND 365),
        CONSTRAINT sample_campaigns_costs_ck  CHECK (
          COALESCE(sample_cost_paise, 0) >= 0 AND COALESCE(packaging_cost_paise, 0) >= 0 AND
          COALESCE(insert_cost_paise, 0) >= 0 AND COALESCE(postage_cost_paise, 0) >= 0)
      );
    `)
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_sample_campaigns_ref ON support.sample_campaigns (ref);`)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS support.sample_campaign_products (
        campaign_id     UUID         NOT NULL REFERENCES support.sample_campaigns(id) ON DELETE CASCADE,
        product_handle  VARCHAR(160) NOT NULL,
        PRIMARY KEY (campaign_id, product_handle)
      );
    `)

    await queryRunner.query(`
      ALTER TABLE support.sample_requests
        ADD COLUMN IF NOT EXISTS campaign_id    UUID REFERENCES support.sample_campaigns(id),
        ADD COLUMN IF NOT EXISTS delivered_at   TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS cancelled_at   TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS released_at    TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS release_reason VARCHAR(16);
    `)

    /* Historical (campaign-less) requests keep their one-per-number-forever rule; campaign
       requests are one per number per campaign. */
    await queryRunner.query(`DROP INDEX IF EXISTS support.uq_sample_requests_phone;`)
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_sample_requests_phone
        ON support.sample_requests (brand, phone) WHERE campaign_id IS NULL;
    `)
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_sample_requests_campaign_phone
        ON support.sample_requests (campaign_id, phone) WHERE campaign_id IS NOT NULL;
    `)
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_sample_requests_campaign
        ON support.sample_requests (campaign_id, created_at) WHERE campaign_id IS NOT NULL;
    `)

    await queryRunner.query(`
      INSERT INTO support.sample_campaigns (name, ref, state, created_by, updated_by)
      SELECT 'Pilot', 'pilot', 'paused', 'migration', 'migration'
       WHERE NOT EXISTS (SELECT 1 FROM support.sample_campaigns);
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS support.idx_sample_requests_campaign;`)
    await queryRunner.query(`DROP INDEX IF EXISTS support.uq_sample_requests_campaign_phone;`)
    await queryRunner.query(`DELETE FROM support.sample_requests WHERE campaign_id IS NOT NULL;`)
    await queryRunner.query(`DROP INDEX IF EXISTS support.uq_sample_requests_phone;`)
    await queryRunner.query(`CREATE UNIQUE INDEX uq_sample_requests_phone ON support.sample_requests (brand, phone);`)
    await queryRunner.query(`
      ALTER TABLE support.sample_requests
        DROP COLUMN IF EXISTS release_reason,
        DROP COLUMN IF EXISTS released_at,
        DROP COLUMN IF EXISTS cancelled_at,
        DROP COLUMN IF EXISTS delivered_at,
        DROP COLUMN IF EXISTS campaign_id;
    `)
    await queryRunner.query(`DROP TABLE IF EXISTS support.sample_campaign_products;`)
    await queryRunner.query(`DROP TABLE IF EXISTS support.sample_campaigns;`)
  }
}
