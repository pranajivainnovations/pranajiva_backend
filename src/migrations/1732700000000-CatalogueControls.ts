import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * Sprint 8 Phase A — what OPS decides about a PranaJiva product without touching the product itself.
 *
 *   pranajiva.product_controls          one row per product that has a decision recorded:
 *       priority      P1–P3, the order the review queue works in (Sprint 8 S8-05). A product with no
 *                     row is P3. Priority orders work; it never authorises spend or publication.
 *       save_hold     a reason, while the product's own record must not change (a measurement
 *                     window). The backend refuses every product write while it is set — edits,
 *                     prices, sizes, weights, photos, archive. Priority can still change, because it
 *                     lives here and not on the product. Lifting a hold is a deliberate owner
 *                     decision; no date lifts it.
 *   pranajiva.product_priority_history  every priority change: from, to, who, when.
 *
 * ── Why not product.metadata ──────────────────────────────────────────────────────────────────
 * Any write to the product row moves its updated_at, which is the sitemap lastmod, which makes the
 * IndexNow job resubmit the page to Bing. Ranking Ubtan and Beetroot must not do that during their
 * measurement windows. A separate table ranks them without touching them.
 *
 * Keyed by Medusa product id, so a handle change keeps the decision. Seeded from handles once.
 */
export const CATALOGUE_CONTROLS_SQL = `
  CREATE SCHEMA IF NOT EXISTS pranajiva;

  CREATE TABLE IF NOT EXISTS pranajiva.product_controls (
    product_id        VARCHAR(64) PRIMARY KEY,
    priority          VARCHAR(2)  NOT NULL DEFAULT 'P3',
    priority_set_by   TEXT,
    priority_set_at   TIMESTAMPTZ,
    save_hold         TEXT,
    save_hold_set_by  TEXT,
    save_hold_set_at  TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT product_controls_priority_ck CHECK (priority IN ('P1', 'P2', 'P3')),
    CONSTRAINT product_controls_hold_ck CHECK (save_hold IS NULL OR length(btrim(save_hold)) > 0)
  );

  CREATE TABLE IF NOT EXISTS pranajiva.product_priority_history (
    id            BIGSERIAL   PRIMARY KEY,
    product_id    VARCHAR(64) NOT NULL,
    from_priority VARCHAR(2),
    to_priority   VARCHAR(2)  NOT NULL,
    changed_by    TEXT        NOT NULL,
    changed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS product_priority_history_product_idx
    ON pranajiva.product_priority_history (product_id, changed_at DESC);
`

/**
 * The owner's starting priorities (Sprint 8 Phase A approval, 10 Dec 2026) and the two measurement
 * holds that were in force that day. Idempotent: a product that already has a row keeps it.
 */
export const CATALOGUE_CONTROLS_SEED_SQL = `
  INSERT INTO pranajiva.product_controls
    (product_id, priority, priority_set_by, priority_set_at, save_hold, save_hold_set_by, save_hold_set_at)
  SELECT p.id, s.priority, 'migration (owner-approved Phase A)', NOW(),
         s.hold, CASE WHEN s.hold IS NULL THEN NULL ELSE 'migration (owner-approved Phase A)' END,
         CASE WHEN s.hold IS NULL THEN NULL ELSE NOW() END
    FROM (VALUES
      ('herbal-body-ubtan', 'P1',
       'Sprint 7A measurement: Ubtan copy, title, images and questions stay unchanged until the owner closes the review (on or after 5 Jan 2027).'),
      ('beetroot-face-pack', 'P1',
       'IV-6 measurement: the Beetroot Face Pack page stays unchanged until the owner releases it at the 5 Jan 2027 review.'),
      ('herbal-hair-cleanse-powder', 'P2', NULL),
      ('tila-abhyanga-oil', 'P3', NULL)
    ) AS s(handle, priority, hold)
    JOIN product p ON p.handle = s.handle AND p.deleted_at IS NULL
  ON CONFLICT (product_id) DO NOTHING;

  INSERT INTO pranajiva.product_priority_history (product_id, from_priority, to_priority, changed_by)
  SELECT c.product_id, NULL, c.priority, c.priority_set_by
    FROM pranajiva.product_controls c
   WHERE c.priority_set_by = 'migration (owner-approved Phase A)'
     AND NOT EXISTS (SELECT 1 FROM pranajiva.product_priority_history h WHERE h.product_id = c.product_id);
`

export class CatalogueControls1732700000000 implements MigrationInterface {
  name = "CatalogueControls1732700000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(CATALOGUE_CONTROLS_SQL)
    await queryRunner.query(CATALOGUE_CONTROLS_SEED_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.product_priority_history;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.product_controls;`)
  }
}
