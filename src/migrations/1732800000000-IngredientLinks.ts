import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * Sprint 8 Phase B — product ↔ ingredient-guide links, managed and approved in OPS.
 *
 * Until now the approved mapping was a file in the storefront (lib/ingredient-map.ts, commit dcd83d5):
 * every new link needed a code change and a redeploy. This moves it into the database, carried forward
 * exactly, so both link directions keep deriving from one approved record:
 *
 *   product page → guide    an approved link's listed ingredient is linked to its guide
 *   guide → products        a guide lists every published product with an approved link to it
 *
 *   pranajiva.ingredient_links         the approved state: one row per product and guide.
 *       product_id     Medusa product id — stable across handle and title changes.
 *       guide_slug     the guide (guides are still written in the storefront code).
 *       listed_name    the ingredient line on the product that carries the forward link. OPS keeps it
 *                      in step when that line is renamed in the catalogue editor; a line that no longer
 *                      exists renders in neither direction (never one-way) and is shown as a gap.
 *       variant_ids    NULL: every size contains it. Otherwise only these sizes (a variant exception).
 *       state          active | removed. A removed link keeps its row, so its removal date still
 *                      moves the sitemap and IndexNow is told.
 *       rendered_changed_at   when the public links last changed because of this row; the sitemap's
 *                      lower bound for the product page and the guide. NULL: unchanged since cutover.
 *   pranajiva.ingredient_link_changes  every proposal: draft → approved | rejected | withdrawn, with who
 *                      proposed and who decided, the preview at approval, and the link state the draft
 *                      was based on (a draft whose base changed must be re-previewed before approval).
 *                      Decided rows are kept as they are.
 *   pranajiva.link_approvers           OPS users allowed to approve. OPS has no roles yet (deferred,
 *                      9 Dec 2026), so this allowlist is the permission. Empty until the owner names them.
 */
export const INGREDIENT_LINKS_SQL = `
  CREATE SCHEMA IF NOT EXISTS pranajiva;

  CREATE TABLE IF NOT EXISTS pranajiva.ingredient_links (
    id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id          VARCHAR(64)  NOT NULL,
    guide_slug          VARCHAR(64)  NOT NULL,
    listed_name         TEXT         NOT NULL,
    variant_ids         TEXT[],
    state               VARCHAR(8)   NOT NULL DEFAULT 'active',
    approved_change_id  UUID,
    rendered_changed_at TIMESTAMPTZ,
    created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT ingredient_links_state_ck CHECK (state IN ('active', 'removed')),
    CONSTRAINT ingredient_links_slug_ck CHECK (guide_slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    CONSTRAINT ingredient_links_name_ck CHECK (length(btrim(listed_name)) > 0),
    CONSTRAINT ingredient_links_variants_ck CHECK (variant_ids IS NULL OR cardinality(variant_ids) > 0),
    CONSTRAINT ingredient_links_one UNIQUE (product_id, guide_slug)
  );
  CREATE INDEX IF NOT EXISTS ingredient_links_guide_idx ON pranajiva.ingredient_links (guide_slug);

  CREATE TABLE IF NOT EXISTS pranajiva.ingredient_link_changes (
    id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    action         VARCHAR(8)   NOT NULL,
    product_id     VARCHAR(64)  NOT NULL,
    guide_slug     VARCHAR(64)  NOT NULL,
    listed_name    TEXT,
    variant_ids    TEXT[],
    note           TEXT,
    state          VARCHAR(10)  NOT NULL DEFAULT 'draft',
    base_link      JSONB,
    preview        JSONB,
    proposed_by    TEXT         NOT NULL,
    proposed_by_id UUID,
    proposed_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    decided_by     TEXT,
    decided_by_id  UUID,
    decided_at     TIMESTAMPTZ,
    decision_note  TEXT,
    self_approved  BOOLEAN,
    CONSTRAINT ingredient_link_changes_action_ck CHECK (action IN ('add', 'update', 'remove', 'anchor')),
    CONSTRAINT ingredient_link_changes_state_ck CHECK (state IN ('draft', 'approved', 'rejected', 'withdrawn')),
    CONSTRAINT ingredient_link_changes_decided_ck CHECK ((state = 'draft') = (decided_at IS NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS ingredient_link_changes_one_draft
    ON pranajiva.ingredient_link_changes (product_id, guide_slug) WHERE state = 'draft';
  CREATE INDEX IF NOT EXISTS ingredient_link_changes_recent_idx ON pranajiva.ingredient_link_changes (proposed_at DESC);

  /* A decided change is the record of who approved what: it is never edited or deleted. */
  CREATE OR REPLACE FUNCTION pranajiva.keep_decided_link_change() RETURNS trigger AS $$
  BEGIN
    IF OLD.state <> 'draft' THEN
      RAISE EXCEPTION 'A decided ingredient-link change is kept as it is (%).', OLD.id;
    END IF;
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'Ingredient-link changes are withdrawn, never deleted (%).', OLD.id;
    END IF;
    RETURN NEW;
  END $$ LANGUAGE plpgsql;
  DROP TRIGGER IF EXISTS ingredient_link_changes_kept ON pranajiva.ingredient_link_changes;
  CREATE TRIGGER ingredient_link_changes_kept BEFORE UPDATE OR DELETE ON pranajiva.ingredient_link_changes
    FOR EACH ROW EXECUTE FUNCTION pranajiva.keep_decided_link_change();

  CREATE TABLE IF NOT EXISTS pranajiva.link_approvers (
    ops_user_id UUID        PRIMARY KEY,
    added_by    TEXT        NOT NULL,
    added_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`

/**
 * The storefront mapping at commit dcd83d5, carried forward exactly (owner-approved 10 Dec 2026).
 * `rendered_changed_at` keeps each entry's linksUpdated, so every sitemap date is unchanged at cutover.
 * Each link gets an approved change row recording where it came from. Idempotent.
 *
 * Not exported: TypeORM loads every export of a migration file as a migration (strings are read as
 * file globs and ignored; an array is not), so exporting this list fails `medusa migrations run`.
 */
const INGREDIENT_LINKS_SEED = [
  ["herbal-hair-cleanse-powder", "Shikakai Powder", "shikakai", "2026-12-10"],
  ["herbal-hair-cleanse-powder", "Reetha Powder", "reetha", "2026-12-10"],
  ["herbal-hair-cleanse-powder", "Amla Powder", "amla", "2026-12-10"],
  ["herbal-hair-cleanse-powder", "Methi Powder", "methi", "2026-12-10"],
  ["herbal-hair-cleanse-powder", "Neem Powder", "neem", "2026-12-10"],
  ["herbal-hair-cleanse-powder", "Alsi Powder", "alsi", "2026-12-10"],
  ["herbal-hair-cleanse-powder", "Kalonji Powder", "kalonji", "2026-12-10"],
  ["beetroot-face-pack", "Multani Mitti", "multani-mitti", null],
  ["beetroot-face-pack", "Besan", "besan", null],
  ["beetroot-face-pack", "Beetroot Powder", "beetroot", null],
  ["herbal-body-ubtan", "Masoor Dal Powder", "masoor-dal", null],
  ["herbal-body-ubtan", "Rice Powder", "rice", null],
  ["herbal-body-ubtan", "Barley (Jau) Powder", "barley", null],
  ["herbal-body-ubtan", "White Sesame (Safed Til) Powder", "sesame-oil", null],
  ["herbal-body-ubtan", "Neem Powder", "neem", null],
  ["tila-abhyanga-oil", "Cold-Pressed Sesame Seed Oil", "sesame-oil", null],
] as const

const lit = (v: string | null) => (v === null ? "NULL" : `'${v.replace(/'/g, "''")}'`)

export const INGREDIENT_LINKS_SEED_SQL = `
  WITH seed(handle, listed_name, guide_slug, changed) AS (VALUES
    ${INGREDIENT_LINKS_SEED.map(([h, n, s, d]) => `(${lit(h)}, ${lit(n)}, ${lit(s)}, ${d ? `'${d}'::date` : "NULL::date"})`).join(",\n    ")}
  ),
  resolved AS (
    SELECT p.id AS product_id, s.* FROM seed s JOIN product p ON p.handle = s.handle AND p.deleted_at IS NULL
     WHERE NOT EXISTS (SELECT 1 FROM pranajiva.ingredient_links l WHERE l.product_id = p.id AND l.guide_slug = s.guide_slug)
  ),
  changes AS (
    INSERT INTO pranajiva.ingredient_link_changes
      (action, product_id, guide_slug, listed_name, state, note, proposed_by, proposed_at, decided_by, decided_at, decision_note, self_approved)
    SELECT 'add', r.product_id, r.guide_slug, r.listed_name, 'approved',
           'Carried forward from the storefront mapping file (lib/ingredient-map.ts, commit dcd83d5).',
           'storefront mapping file (dcd83d5)', '2026-12-10T00:00:00Z',
           'owner (mapping approved 10 Dec 2026)', NOW(), 'Phase B cutover: carried forward unchanged.', FALSE
      FROM resolved r
    RETURNING id, product_id, guide_slug
  )
  INSERT INTO pranajiva.ingredient_links (product_id, guide_slug, listed_name, state, approved_change_id, rendered_changed_at)
  SELECT r.product_id, r.guide_slug, r.listed_name, 'active', c.id,
         CASE WHEN r.changed IS NULL THEN NULL ELSE (r.changed::text || 'T00:00:00Z')::timestamptz END
    FROM resolved r JOIN changes c ON c.product_id = r.product_id AND c.guide_slug = r.guide_slug;
`

export class IngredientLinks1732800000000 implements MigrationInterface {
  name = "IngredientLinks1732800000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(INGREDIENT_LINKS_SQL)
    await queryRunner.query(INGREDIENT_LINKS_SEED_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.link_approvers;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.ingredient_link_changes;`)
    await queryRunner.query(`DROP FUNCTION IF EXISTS pranajiva.keep_decided_link_change();`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.ingredient_links;`)
  }
}
