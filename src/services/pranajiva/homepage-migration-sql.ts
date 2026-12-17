/**
 * SQL for migration 1733300000000-PranajivaHomepageHampers (Phase 2B). Kept out of the migration
 * file on purpose: TypeORM treats every string a migration module exports as a glob, and brace
 * patterns in SQL have hung `medusa migrations run` before (GEO Stage 3). A migration file exports
 * only its class.
 *
 * Additive only: it creates five tables in the pranajiva schema and seeds the new hamper tables
 * from each hamper's own metadata.contents. It never writes to a product, variant, price, stock or
 * taxonomy row (checked by services/pranajiva/__tests__/hampers-homepage.spec.ts).
 */

export const PRANAJIVA_HOMEPAGE_HAMPERS_SQL = `
  CREATE SCHEMA IF NOT EXISTS pranajiva;

  CREATE TABLE IF NOT EXISTS pranajiva.homepage_versions (
    id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    config        JSONB        NOT NULL,
    state         VARCHAR(16)  NOT NULL DEFAULT 'draft',
    note          VARCHAR(200),
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    created_by    UUID,
    created_email VARCHAR(255),
    published_at  TIMESTAMPTZ,
    published_by  VARCHAR(255),
    -- An unpublished version is shown only to a link carrying this token, until it expires.
    preview_token       VARCHAR(64),
    preview_expires_at  TIMESTAMPTZ,
    CONSTRAINT homepage_versions_state_ck CHECK (state IN ('draft', 'published', 'archived')),
    CONSTRAINT homepage_versions_config_ck CHECK (jsonb_typeof(config) = 'object')
  );
  CREATE UNIQUE INDEX IF NOT EXISTS homepage_versions_one_published
    ON pranajiva.homepage_versions ((state)) WHERE state = 'published';
  CREATE INDEX IF NOT EXISTS homepage_versions_created ON pranajiva.homepage_versions (created_at DESC);

  CREATE TABLE IF NOT EXISTS pranajiva.homepage_changes (
    id           BIGSERIAL    PRIMARY KEY,
    version_id   UUID         REFERENCES pranajiva.homepage_versions(id) ON DELETE SET NULL,
    action       VARCHAR(24)  NOT NULL,
    summary      TEXT         NOT NULL,
    actor_id     UUID,
    actor_email  VARCHAR(255),
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS pranajiva.hamper_items (
    id                 UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    hamper_product_id  VARCHAR(255)  NOT NULL REFERENCES public.product(id) ON DELETE CASCADE,
    position           INT           NOT NULL DEFAULT 0,
    kind               VARCHAR(16)   NOT NULL,
    variant_id         VARCHAR(255)  REFERENCES public.product_variant(id) ON DELETE SET NULL,
    label              VARCHAR(200)  NOT NULL,
    quantity           INT           NOT NULL DEFAULT 1,
    created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    CONSTRAINT hamper_items_kind_ck CHECK (kind IN ('variant', 'accessory')),
    CONSTRAINT hamper_items_qty_ck CHECK (quantity BETWEEN 1 AND 99),
    CONSTRAINT hamper_items_label_ck CHECK (length(btrim(label)) > 0)
  );
  CREATE INDEX IF NOT EXISTS hamper_items_hamper ON pranajiva.hamper_items (hamper_product_id, position);

  CREATE TABLE IF NOT EXISTS pranajiva.hamper_controls (
    hamper_product_id  VARCHAR(255)  PRIMARY KEY REFERENCES public.product(id) ON DELETE CASCADE,
    show_savings       BOOLEAN       NOT NULL DEFAULT FALSE,
    checked_at         TIMESTAMPTZ,
    checked_by         VARCHAR(255),
    updated_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS pranajiva.hamper_changes (
    id                 BIGSERIAL     PRIMARY KEY,
    hamper_product_id  VARCHAR(255)  NOT NULL,
    action             VARCHAR(24)   NOT NULL,
    summary            TEXT          NOT NULL,
    before             JSONB,
    after              JSONB,
    actor_id           UUID,
    actor_email        VARCHAR(255),
    created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
  );
`

/**
 * Starting contents from each hamper's own metadata.contents text. A line naming one of the four
 * care products becomes a 'variant' line on that product's smallest pack (100 g jar / 100 mL); every
 * other line becomes an accessory. Runs only for hampers with no items yet, so it never overwrites
 * an edit made in OPS.
 */
export const PRANAJIVA_HAMPER_SEED_SQL = `
  WITH hampers AS (
    SELECT p.id, p.metadata
      FROM public.product p
      JOIN public.product_collection c ON c.id = p.collection_id AND c.deleted_at IS NULL
     WHERE c.handle = 'gift-hampers' AND p.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM pranajiva.hamper_items i WHERE i.hamper_product_id = p.id)
  ),
  lines AS (
    SELECT h.id AS hamper_id, l.value AS line, l.ordinality AS pos
      FROM hampers h,
           jsonb_array_elements_text(CASE WHEN jsonb_typeof(h.metadata->'contents') = 'array'
                                          THEN h.metadata->'contents' ELSE '[]'::jsonb END)
           WITH ORDINALITY AS l(value, ordinality)
  ),
  care AS (
    SELECT DISTINCT ON (pr.handle) pr.handle, v.id AS variant_id
      FROM public.product pr
      JOIN public.product_variant v ON v.product_id = pr.id AND v.deleted_at IS NULL
     WHERE pr.deleted_at IS NULL
       AND pr.handle IN ('herbal-hair-cleanse-powder', 'herbal-body-ubtan', 'beetroot-face-pack', 'tila-abhyanga-oil')
     ORDER BY pr.handle, v.variant_rank NULLS LAST, v.created_at
  ),
  matched AS (
    SELECT l.hamper_id, l.pos, l.line,
           (SELECT c.variant_id FROM care c
             WHERE (c.handle = 'herbal-hair-cleanse-powder' AND l.line ILIKE 'Herbal Hair Cleanse Powder%')
                OR (c.handle = 'herbal-body-ubtan'          AND l.line ILIKE 'Herbal Body Ubtan%')
                OR (c.handle = 'beetroot-face-pack'         AND l.line ILIKE 'Beetroot Face Pack%')
                OR (c.handle = 'tila-abhyanga-oil'          AND l.line ILIKE 'Tila Abhyanga Oil%')
             LIMIT 1) AS variant_id
      FROM lines l
  ),
  inserted AS (
    INSERT INTO pranajiva.hamper_items (hamper_product_id, position, kind, variant_id, label, quantity)
    SELECT hamper_id, pos::int,
           CASE WHEN variant_id IS NULL THEN 'accessory' ELSE 'variant' END,
           variant_id, left(line, 200), 1
      FROM matched
    RETURNING hamper_product_id
  ),
  controls AS (
    INSERT INTO pranajiva.hamper_controls (hamper_product_id)
    SELECT DISTINCT hamper_product_id FROM inserted
    ON CONFLICT DO NOTHING
    RETURNING hamper_product_id
  )
  INSERT INTO pranajiva.hamper_changes (hamper_product_id, action, summary, actor_email)
  SELECT hamper_product_id, 'seed',
         'Contents copied from the hamper''s text list; savings hidden until checked in OPS.',
         'migration'
    FROM controls;
`

