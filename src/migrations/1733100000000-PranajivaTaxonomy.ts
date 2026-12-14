import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * PranaJiva taxonomy (Sprint 1, agreed with the owner 14 Dec 2026): pillars, sub-groups, the matrix
 * that pairs them, and where each product is placed — all managed in OPS at /pranajiva/taxonomy.
 *
 *   pranajiva.taxonomy_pillars     the big shelves (Nutrition & Ayurveda, Personal Care, …). The slug
 *                                  is the future web address. collection_id stays NULL until the
 *                                  storefront switch-over links each pillar to its shop collection.
 *   pranajiva.taxonomy_subgroups   needs within a pillar (Face Care, Massage Oils, …).
 *   pranajiva.taxonomy_pairs       the matrix: which sub-group sits under which pillar. A sub-group can
 *                                  sit under several pillars — the reason this is not the Medusa
 *                                  category tree, whose single parent cannot express it.
 *   pranajiva.product_placements   a product shown in one pillar × sub-group pair. Exactly one home
 *                                  per product (partial unique index); any number of "also in". The
 *                                  composite foreign key makes a placement outside a ticked pair
 *                                  impossible, and RESTRICT stops a pair being removed under one.
 *   pranajiva.taxonomy_changes     every save, with before and after: who changed what, and when.
 *
 * Nothing is deleted from pillars or sub-groups: retiring is is_active = false, which keeps every
 * pairing and placement so bringing one back restores it exactly.
 *
 * Product types are deliberately not used: that table is shared with CrossFriend and carries no brand
 * marker. The storefront does not read any of these tables yet, so this migration changes nothing on
 * pranajiva.in; the switch-over is a separate, approved step.
 */
export const PRANAJIVA_TAXONOMY_SQL = `
  CREATE SCHEMA IF NOT EXISTS pranajiva;

  CREATE TABLE IF NOT EXISTS pranajiva.taxonomy_pillars (
    id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    slug             VARCHAR(64)  NOT NULL,
    name             VARCHAR(80)  NOT NULL,
    tagline          VARCHAR(160),
    description      TEXT,
    icon             VARCHAR(16),
    banner_url       TEXT,
    seo_title        VARCHAR(80),
    seo_description  VARCHAR(200),
    display_order    INT          NOT NULL DEFAULT 0,
    is_active        BOOLEAN      NOT NULL DEFAULT TRUE,
    show_on_homepage BOOLEAN      NOT NULL DEFAULT TRUE,
    show_in_nav      BOOLEAN      NOT NULL DEFAULT TRUE,
    collection_id    VARCHAR(255) REFERENCES public.product_collection(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_by       UUID,
    CONSTRAINT taxonomy_pillars_slug_uq UNIQUE (slug),
    CONSTRAINT taxonomy_pillars_slug_ck CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    CONSTRAINT taxonomy_pillars_name_ck CHECK (length(btrim(name)) > 0)
  );

  CREATE TABLE IF NOT EXISTS pranajiva.taxonomy_subgroups (
    id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    slug             VARCHAR(64)  NOT NULL,
    name             VARCHAR(80)  NOT NULL,
    description      TEXT,
    icon             VARCHAR(16),
    thumbnail_url    TEXT,
    seo_title        VARCHAR(80),
    seo_description  VARCHAR(200),
    display_order    INT          NOT NULL DEFAULT 0,
    is_active        BOOLEAN      NOT NULL DEFAULT TRUE,
    show_in_nav      BOOLEAN      NOT NULL DEFAULT TRUE,
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_by       UUID,
    CONSTRAINT taxonomy_subgroups_slug_uq UNIQUE (slug),
    CONSTRAINT taxonomy_subgroups_slug_ck CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    CONSTRAINT taxonomy_subgroups_name_ck CHECK (length(btrim(name)) > 0)
  );

  CREATE TABLE IF NOT EXISTS pranajiva.taxonomy_pairs (
    pillar_id      UUID        NOT NULL REFERENCES pranajiva.taxonomy_pillars(id) ON DELETE RESTRICT,
    subgroup_id    UUID        NOT NULL REFERENCES pranajiva.taxonomy_subgroups(id) ON DELETE RESTRICT,
    display_order  INT         NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by     UUID,
    PRIMARY KEY (pillar_id, subgroup_id)
  );
  CREATE INDEX IF NOT EXISTS taxonomy_pairs_subgroup_idx ON pranajiva.taxonomy_pairs (subgroup_id);

  CREATE TABLE IF NOT EXISTS pranajiva.product_placements (
    product_id     VARCHAR(255) NOT NULL REFERENCES public.product(id) ON DELETE CASCADE,
    pillar_id      UUID         NOT NULL,
    subgroup_id    UUID         NOT NULL,
    is_home        BOOLEAN      NOT NULL DEFAULT FALSE,
    display_order  INT          NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_by     UUID,
    PRIMARY KEY (product_id, pillar_id, subgroup_id),
    CONSTRAINT product_placements_pair_fk FOREIGN KEY (pillar_id, subgroup_id)
      REFERENCES pranajiva.taxonomy_pairs (pillar_id, subgroup_id) ON DELETE RESTRICT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS product_placements_one_home
    ON pranajiva.product_placements (product_id) WHERE is_home;
  CREATE INDEX IF NOT EXISTS product_placements_pair_idx
    ON pranajiva.product_placements (pillar_id, subgroup_id);

  CREATE TABLE IF NOT EXISTS pranajiva.taxonomy_changes (
    id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    entity       VARCHAR(16) NOT NULL,
    entity_key   TEXT        NOT NULL,
    action       VARCHAR(16) NOT NULL,
    summary      TEXT        NOT NULL,
    before       JSONB,
    after        JSONB,
    actor_id     UUID,
    actor_email  TEXT,
    at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT taxonomy_changes_entity_ck CHECK (entity IN ('pillar', 'subgroup', 'pair', 'placement'))
  );
  CREATE INDEX IF NOT EXISTS taxonomy_changes_at_idx ON pranajiva.taxonomy_changes (at DESC);
`

/**
 * The starting draft the owner approved (plan doc, 14 Dec 2026): four pillars, fifteen sub-groups, the
 * matrix, and a home for each existing PranaJiva product except the gift hampers, which stay in their
 * own collection. Neem Powder is left unmapped for the owner to place. Every row is editable in OPS
 * afterwards. Idempotent: re-running inserts nothing twice, and a product that no longer exists is
 * skipped rather than failing the migration.
 */
export const PRANAJIVA_TAXONOMY_SEED_SQL = `
  INSERT INTO pranajiva.taxonomy_pillars (slug, name, display_order) VALUES
    ('nutrition-ayurveda', 'Nutrition & Ayurveda', 1),
    ('personal-care',      'Personal Care',        2),
    ('wellness',           'Wellness',             3),
    ('intimate-wellness',  'Intimate Wellness',    4)
  ON CONFLICT (slug) DO NOTHING;

  INSERT INTO pranajiva.taxonomy_subgroups (slug, name, display_order) VALUES
    ('superfoods',             'Superfoods',              1),
    ('herbal-teas',            'Herbal Teas',             2),
    ('kadhas',                 'Kadhas',                  3),
    ('ayurvedic-formulations', 'Ayurvedic Formulations',  4),
    ('face-care',              'Face Care',               5),
    ('hair-care',              'Hair Care',               6),
    ('body-care',              'Body Care',               7),
    ('massage-oils',           'Massage Oils',            8),
    ('oral-care',              'Oral Care',               9),
    ('menstrual-care',         'Menstrual Care',         10),
    ('breast-care',            'Breast Care',            11),
    ('stress-sleep',           'Stress & Sleep',         12),
    ('intimate-hygiene',       'Intimate Hygiene',       13),
    ('sensory-essentials',     'Sensory Essentials',     14),
    ('wellness-devices',       'Wellness Devices',       15)
  ON CONFLICT (slug) DO NOTHING;

  INSERT INTO pranajiva.taxonomy_pairs (pillar_id, subgroup_id, display_order)
  SELECT p.id, s.id, s.display_order
    FROM (VALUES
      ('nutrition-ayurveda', 'superfoods'),
      ('nutrition-ayurveda', 'herbal-teas'),
      ('nutrition-ayurveda', 'kadhas'),
      ('nutrition-ayurveda', 'ayurvedic-formulations'),
      ('personal-care',      'face-care'),
      ('personal-care',      'hair-care'),
      ('personal-care',      'body-care'),
      ('personal-care',      'massage-oils'),
      ('personal-care',      'oral-care'),
      ('wellness',           'massage-oils'),
      ('wellness',           'menstrual-care'),
      ('wellness',           'breast-care'),
      ('wellness',           'stress-sleep'),
      ('intimate-wellness',  'intimate-hygiene'),
      ('intimate-wellness',  'sensory-essentials'),
      ('intimate-wellness',  'wellness-devices')
    ) AS v(pillar, subgroup)
    JOIN pranajiva.taxonomy_pillars p ON p.slug = v.pillar
    JOIN pranajiva.taxonomy_subgroups s ON s.slug = v.subgroup
  ON CONFLICT (pillar_id, subgroup_id) DO NOTHING;

  WITH wanted (handle, pillar, subgroup, is_home) AS (VALUES
      ('beetroot-face-pack',         'personal-care',      'face-care',      TRUE),
      ('neem-face-wash',             'personal-care',      'face-care',      TRUE),
      ('herbal-hair-cleanse-powder', 'personal-care',      'hair-care',      TRUE),
      ('herbal-body-ubtan',          'personal-care',      'body-care',      TRUE),
      ('tila-abhyanga-oil',          'personal-care',      'massage-oils',   TRUE),
      ('tila-abhyanga-oil',          'wellness',           'massage-oils',   FALSE),
      ('breast-chest-massage-oil',   'wellness',           'breast-care',    TRUE),
      ('breast-chest-massage-oil',   'personal-care',      'massage-oils',   FALSE),
      ('moringa-powder',             'nutrition-ayurveda', 'superfoods',     TRUE)
  ),
  placed AS (
    INSERT INTO pranajiva.product_placements (product_id, pillar_id, subgroup_id, is_home)
    SELECT pr.id, p.id, s.id, w.is_home
      FROM wanted w
      JOIN public.product pr ON pr.handle = w.handle AND pr.deleted_at IS NULL
      JOIN pranajiva.taxonomy_pillars p ON p.slug = w.pillar
      JOIN pranajiva.taxonomy_subgroups s ON s.slug = w.subgroup
    ON CONFLICT DO NOTHING
    RETURNING product_id
  )
  INSERT INTO pranajiva.taxonomy_changes (entity, entity_key, action, summary, actor_email)
  SELECT 'placement', 'seed', 'seed',
         'Starting draft loaded: 4 pillars, 15 sub-groups, ' || count(*) || ' product placements (plan approved 14 Dec 2026).',
         'migration'
    FROM placed
  HAVING count(*) > 0;
`

export class PranajivaTaxonomy1733100000000 implements MigrationInterface {
  name = "PranajivaTaxonomy1733100000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(PRANAJIVA_TAXONOMY_SQL)
    await queryRunner.query(PRANAJIVA_TAXONOMY_SEED_SQL)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.taxonomy_changes;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.product_placements;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.taxonomy_pairs;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.taxonomy_subgroups;`)
    await queryRunner.query(`DROP TABLE IF EXISTS pranajiva.taxonomy_pillars;`)
  }
}
