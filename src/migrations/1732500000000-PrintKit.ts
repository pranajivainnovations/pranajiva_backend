import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * PranaJiva Print Kit — what OPS needs to print a dispatch kit (label, packing slip with an
 * exact-amount UPI QR, and personalised inserts) from an order or an approved sample.
 *
 *   pranajiva.print_kit_settings   one row: the return address on every label, and the UPI payee
 *                                  the Scan & Pay QR pays. Empty until the owner fills it in OPS;
 *                                  kits still print meanwhile, flagged in preview.
 *   pranajiva.print_kit_inserts    reusable inserts: thank-you note, product usage cards, offer or
 *                                  campaign cards — who they go to, which products they apply to,
 *                                  print order, an optional last day, and on/off.
 *
 * Read-only towards everything else: no column is added to orders or sample requests, and printing
 * records nothing. One draft thank-you note is seeded so a first kit is not bare; its wording is a
 * draft for the owner to edit.
 */
export class PrintKit1732500000000 implements MigrationInterface {
  name = "PrintKit1732500000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE SCHEMA IF NOT EXISTS pranajiva;`)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS pranajiva.print_kit_settings (
        brand           VARCHAR(32) PRIMARY KEY,
        return_name     TEXT        NOT NULL DEFAULT '',
        return_line1    TEXT        NOT NULL DEFAULT '',
        return_line2    TEXT        NOT NULL DEFAULT '',
        return_city     TEXT        NOT NULL DEFAULT '',
        return_state    TEXT        NOT NULL DEFAULT '',
        return_pincode  TEXT        NOT NULL DEFAULT '',
        return_phone    TEXT        NOT NULL DEFAULT '',
        upi_vpa         TEXT        NOT NULL DEFAULT '',
        upi_payee_name  TEXT        NOT NULL DEFAULT '',
        updated_by      TEXT,
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT print_kit_settings_brand_ck CHECK (brand = 'pranajiva')
      );
    `)
    await queryRunner.query(`
      INSERT INTO pranajiva.print_kit_settings (brand) VALUES ('pranajiva') ON CONFLICT (brand) DO NOTHING;
    `)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS pranajiva.print_kit_inserts (
        id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        kind             VARCHAR(16) NOT NULL,
        title            TEXT        NOT NULL,
        body             TEXT        NOT NULL,
        audience         VARCHAR(16) NOT NULL DEFAULT 'all',
        product_handles  TEXT[]      NOT NULL DEFAULT '{}',
        active           BOOLEAN     NOT NULL DEFAULT TRUE,
        position         INTEGER     NOT NULL DEFAULT 100,
        ends_on          DATE,
        created_by       TEXT,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_by       TEXT,
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT print_kit_inserts_kind_ck     CHECK (kind IN ('thank_you', 'usage', 'offer')),
        CONSTRAINT print_kit_inserts_audience_ck CHECK (audience IN ('all', 'orders', 'samples')),
        CONSTRAINT print_kit_inserts_position_ck CHECK (position BETWEEN 0 AND 9999)
      );
    `)

    await queryRunner.query(`
      INSERT INTO pranajiva.print_kit_inserts (kind, title, body, audience, position, created_by, updated_by)
      SELECT 'thank_you',
             'Thank you, {first_name}',
             E'Everything in this parcel ({order_ref}) was packed by hand for you.\\n\\nWe hope {product_name} becomes a small, calm part of your day. If anything is not right, message us and we will put it right.\\n\\nWith care,\\nThe PranaJiva team',
             'all', 10, 'migration', 'migration'
       WHERE NOT EXISTS (SELECT 1 FROM pranajiva.print_kit_inserts);
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.print_kit_inserts;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.print_kit_settings;`)
  }
}
