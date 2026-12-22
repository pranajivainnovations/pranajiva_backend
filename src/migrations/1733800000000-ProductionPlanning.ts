import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * PranaJiva production planning: what to buy and make for open orders and free samples.
 *
 *   pranajiva.production_settings   one row: the size of one free sample (g or mL), entered in OPS.
 *   pranajiva.raw_materials         each raw material, its unit (g or mL) and how much is in stock.
 *   pranajiva.recipe_products       one row per product that has an internal recipe, with an optional
 *                                   process loss (extra made to cover what is lost while making).
 *   pranajiva.recipe_items          the recipe: % of each raw material in that product. Internal only:
 *                                   never shown on the website, separate from the public ingredient list.
 *   pranajiva.production_batches    a frozen set of open orders and samples, worked through together.
 *   pranajiva.production_batch_sources   which orders / samples a batch covers. A source can be in only
 *                                   one batch, so the "not yet in a batch" list never double-counts.
 *   pranajiva.production_batch_lines     what the batch needs, snapshotted when it was started: one
 *                                   line per raw material (needed, available then, to buy, received)
 *                                   and one per product to make. Each line is ticked off.
 *
 * Stock rules:
 *   - Ticking a raw material records the quantity actually received and adds it to stock at once,
 *     so a purchase is never lost, even if the batch is later cancelled. Unticking takes it back out.
 *   - An open batch reserves what it will use: the live plan and new batches only see stock minus
 *     what open batches still need.
 *   - When the last line is ticked the batch completes and what it used is taken out of stock, once:
 *     the batch row is locked and only an open batch can complete.
 *   - Cancelling keeps the batch and its lines as a record, frees its orders and samples, and leaves
 *     stock (including anything received) as it is.
 *
 * Read-only towards everything else: no column is added to orders, samples or products, and nothing
 * here changes an order's or a sample's status.
 */
export class ProductionPlanning1733800000000 implements MigrationInterface {
  name = "ProductionPlanning1733800000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE SCHEMA IF NOT EXISTS pranajiva;`)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS pranajiva.production_settings (
        brand           VARCHAR(32)   PRIMARY KEY,
        sample_size     NUMERIC(10,2),
        updated_by      TEXT,
        updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
        CONSTRAINT production_settings_brand_ck CHECK (brand = 'pranajiva'),
        CONSTRAINT production_settings_size_ck  CHECK (sample_size IS NULL OR sample_size > 0)
      );
    `)
    await queryRunner.query(`
      INSERT INTO pranajiva.production_settings (brand) VALUES ('pranajiva') ON CONFLICT (brand) DO NOTHING;
    `)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS pranajiva.raw_materials (
        id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
        name        TEXT          NOT NULL,
        unit        VARCHAR(8)    NOT NULL DEFAULT 'g',
        in_stock    NUMERIC(12,2) NOT NULL DEFAULT 0,
        created_by  TEXT,
        created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
        updated_by  TEXT,
        updated_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
        CONSTRAINT raw_materials_unit_ck  CHECK (unit IN ('g', 'mL')),
        CONSTRAINT raw_materials_stock_ck CHECK (in_stock >= 0),
        CONSTRAINT raw_materials_name_ck  CHECK (length(trim(name)) > 0)
      );
    `)
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS raw_materials_name_uq ON pranajiva.raw_materials (lower(trim(name)));
    `)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS pranajiva.recipe_products (
        product_handle  TEXT          PRIMARY KEY,
        loss_percent    NUMERIC(5,2)  NOT NULL DEFAULT 0,
        updated_by      TEXT,
        updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
        CONSTRAINT recipe_products_loss_ck CHECK (loss_percent >= 0 AND loss_percent < 100)
      );
    `)
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS pranajiva.recipe_items (
        product_handle   TEXT          NOT NULL REFERENCES pranajiva.recipe_products(product_handle) ON DELETE CASCADE,
        raw_material_id  UUID          NOT NULL REFERENCES pranajiva.raw_materials(id) ON DELETE RESTRICT,
        percent          NUMERIC(6,3)  NOT NULL,
        PRIMARY KEY (product_handle, raw_material_id),
        CONSTRAINT recipe_items_percent_ck CHECK (percent > 0 AND percent <= 100)
      );
    `)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS pranajiva.production_batches (
        id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
        number        SERIAL        UNIQUE,
        status        VARCHAR(16)   NOT NULL DEFAULT 'open',
        sample_size   NUMERIC(10,2),
        created_by    TEXT,
        created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
        completed_by  TEXT,
        completed_at  TIMESTAMPTZ,
        cancelled_by  TEXT,
        cancelled_at  TIMESTAMPTZ,
        CONSTRAINT production_batches_status_ck    CHECK (status IN ('open', 'completed', 'cancelled')),
        CONSTRAINT production_batches_done_ck      CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
        CONSTRAINT production_batches_cancelled_ck CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
      );
    `)
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS pranajiva.production_batch_sources (
        batch_id  UUID         NOT NULL REFERENCES pranajiva.production_batches(id) ON DELETE CASCADE,
        kind      VARCHAR(8)   NOT NULL,
        ref_id    TEXT         NOT NULL,
        PRIMARY KEY (kind, ref_id),
        CONSTRAINT production_batch_sources_kind_ck CHECK (kind IN ('order', 'sample'))
      );
    `)
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS pranajiva.production_batch_lines (
        id               UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id         UUID          NOT NULL REFERENCES pranajiva.production_batches(id) ON DELETE CASCADE,
        line_kind        VARCHAR(10)   NOT NULL,
        raw_material_id  UUID          REFERENCES pranajiva.raw_materials(id) ON DELETE SET NULL,
        label            TEXT          NOT NULL,
        unit             VARCHAR(8)    NOT NULL,
        needed           NUMERIC(12,2) NOT NULL DEFAULT 0,
        in_stock_then    NUMERIC(12,2) NOT NULL DEFAULT 0,
        to_buy           NUMERIC(12,2) NOT NULL DEFAULT 0,
        received         NUMERIC(12,2) NOT NULL DEFAULT 0,
        position         INTEGER       NOT NULL DEFAULT 0,
        done             BOOLEAN       NOT NULL DEFAULT FALSE,
        done_by          TEXT,
        done_at          TIMESTAMPTZ,
        CONSTRAINT production_batch_lines_kind_ck CHECK (line_kind IN ('material', 'product', 'other')),
        CONSTRAINT production_batch_lines_done_ck CHECK (done = (done_at IS NOT NULL)),
        CONSTRAINT production_batch_lines_recv_ck CHECK (received >= 0 AND (done OR received = 0))
      );
    `)
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS production_batch_lines_batch_ix ON pranajiva.production_batch_lines (batch_id, position);
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.production_batch_lines;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.production_batch_sources;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.production_batches;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.recipe_items;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.recipe_products;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.raw_materials;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.production_settings;`)
  }
}
