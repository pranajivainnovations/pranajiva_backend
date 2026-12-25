import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * PranaJiva Promotions & Offers Engine (Phase 1) and finished-goods stock (Phase 1A), approved by
 * the owner 24 Dec 2026. Both ship switched OFF.
 *
 * ── Stock never blocks an order (owner decision, 24 Dec 2026) ──────────────────────────────────
 * PranaJiva makes to order. Stock is tracked for planning and warnings only: nothing here can
 * refuse, limit or delay a customer's order, and nothing changes what the shop shows as available.
 * A shortage becomes production or purchasing demand and an OPS warning.
 *
 *   ops_auth.permission_grants    who may do which sensitive thing (publish offers, override a margin
 *                                 warning, adjust stock, flip a switch, grant permissions). Separate
 *                                 from the order-cancellation list on purpose.
 *   ops_auth.audit_log            every sensitive action, append-only.
 *   pranajiva.feature_switches    'offers' and 'stock', both off.
 *   pranajiva.variant_controls    per variant: promotion-only, paused, target and low-stock levels, opening-
 *                                 stock verification, and processing / overhead / wastage costs.
 *                                 NULL cost = unknown, 0 = known to be nothing.
 *   pranajiva.variant_packaging   which packaging items (jar, label, box…) one unit uses.
 *   pranajiva.raw_materials       + 'pcs' unit for packaging, + cost per g / mL / piece.
 *   pranajiva.stock_movements     every change to physical stock, with the reason. Physical stock
 *                                 itself stays where it always was: Medusa's inventory_quantity.
 *                                 "Reserved" is not stored: it is the open orders, counted the same
 *                                 way Production counts them, so it can never drift from them.
 *   pranajiva.stock_returns       what happened to units from a parcel that came back.
 *   pranajiva.production_settings + daily capacity and the fulfilment target, for warnings.
 *   pranajiva.production_batch_lines + variant_id on product lines; production_batch_extras for
 *                                 units made for stock rather than for an order.
 *   offers.*                      campaigns, published versions, redemptions, gift choices, daily
 *                                 cart counts and an activity log.
 *   orders.orders                 + discount_paise; the totals rule now includes it.
 *   orders.order_items            + list price, discount, complimentary flag, offer ids, cost snapshot.
 *
 * Shared rules live in the database as functions, so the backend and OPS cannot disagree:
 *   pranajiva.stock_move()           the only way physical stock changes. Never below zero;
 *                                    idempotent on its key.
 *   pranajiva.estimate_unit_cost()   manufacturing cost of one unit of a variant, unknowns named.
 *   ops_auth.has_permission()        the permission check.
 *
 * Every existing row stays valid: new columns default to 0/false/NULL, and the new totals rule is
 * the old one with a discount that is 0 on every existing order.
 */
export class OffersAndStock1733900000000 implements MigrationInterface {
  name = "OffersAndStock1733900000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE SCHEMA IF NOT EXISTS ops_auth;

      CREATE TABLE IF NOT EXISTS ops_auth.permission_grants (
        id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        email       TEXT        NOT NULL,
        permission  VARCHAR(48) NOT NULL,
        granted_by  TEXT        NOT NULL,
        granted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        revoked_by  TEXT,
        revoked_at  TIMESTAMPTZ,
        CONSTRAINT permission_grants_email_ck CHECK (email = lower(btrim(email)) AND email LIKE '%@%'),
        CONSTRAINT permission_grants_perm_ck CHECK (permission IN (
          'permissions.manage', 'features.manage', 'offers.publish', 'offers.margin_override', 'stock.adjust'
        )),
        CONSTRAINT permission_grants_revoke_ck CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS permission_grants_active_uq
        ON ops_auth.permission_grants (email, permission) WHERE revoked_at IS NULL;

      CREATE TABLE IF NOT EXISTS ops_auth.audit_log (
        id           BIGSERIAL   PRIMARY KEY,
        actor        TEXT        NOT NULL,
        action       VARCHAR(64) NOT NULL,
        target_kind  VARCHAR(32),
        target_id    TEXT,
        detail       JSONB       NOT NULL DEFAULT '{}'::jsonb,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS audit_log_created_ix ON ops_auth.audit_log (created_at DESC);
      CREATE INDEX IF NOT EXISTS audit_log_target_ix ON ops_auth.audit_log (target_kind, target_id);

      CREATE OR REPLACE FUNCTION ops_auth.has_permission(p_email TEXT, p_permission TEXT)
      RETURNS BOOLEAN LANGUAGE sql STABLE AS $fn$
        SELECT EXISTS (
          SELECT 1 FROM ops_auth.permission_grants
           WHERE email = lower(btrim(p_email)) AND permission = p_permission AND revoked_at IS NULL
        )
      $fn$;
    `)

    await queryRunner.query(`
      CREATE SCHEMA IF NOT EXISTS pranajiva;

      CREATE TABLE IF NOT EXISTS pranajiva.feature_switches (
        brand       VARCHAR(32) NOT NULL DEFAULT 'pranajiva',
        key         VARCHAR(32) NOT NULL,
        enabled     BOOLEAN     NOT NULL DEFAULT FALSE,
        updated_by  TEXT,
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (brand, key),
        CONSTRAINT feature_switches_key_ck CHECK (key IN ('offers', 'stock'))
      );
      INSERT INTO pranajiva.feature_switches (brand, key, enabled) VALUES
        ('pranajiva', 'offers', FALSE), ('pranajiva', 'stock', FALSE)
      ON CONFLICT DO NOTHING;

      CREATE TABLE IF NOT EXISTS pranajiva.variant_controls (
        variant_id           VARCHAR(255) PRIMARY KEY,
        promotion_only       BOOLEAN      NOT NULL DEFAULT FALSE,
        sale_paused          BOOLEAN      NOT NULL DEFAULT FALSE,
        target_stock         INTEGER,
        low_stock_threshold  INTEGER,
        stock_verified       BOOLEAN      NOT NULL DEFAULT FALSE,
        verified_qty         INTEGER,
        verified_by          TEXT,
        verified_at          TIMESTAMPTZ,
        processing_paise     INTEGER,
        overhead_paise       INTEGER,
        wastage_percent      NUMERIC(5,2),
        updated_by           TEXT,
        updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT variant_controls_levels_ck CHECK (
          (target_stock IS NULL OR target_stock >= 0) AND (low_stock_threshold IS NULL OR low_stock_threshold >= 0)
        ),
        CONSTRAINT variant_controls_verified_ck CHECK (
          NOT stock_verified OR (verified_qty IS NOT NULL AND verified_by IS NOT NULL AND verified_at IS NOT NULL)
        ),
        CONSTRAINT variant_controls_costs_ck CHECK (
          (processing_paise IS NULL OR processing_paise >= 0)
          AND (overhead_paise IS NULL OR overhead_paise >= 0)
          AND (wastage_percent IS NULL OR (wastage_percent >= 0 AND wastage_percent < 100))
        )
      );

      ALTER TABLE pranajiva.raw_materials DROP CONSTRAINT IF EXISTS raw_materials_unit_ck;
      ALTER TABLE pranajiva.raw_materials ADD CONSTRAINT raw_materials_unit_ck CHECK (unit IN ('g', 'mL', 'pcs'));
      ALTER TABLE pranajiva.raw_materials
        ADD COLUMN IF NOT EXISTS unit_cost_paise NUMERIC(14,4),
        ADD COLUMN IF NOT EXISTS cost_updated_by TEXT,
        ADD COLUMN IF NOT EXISTS cost_updated_at TIMESTAMPTZ;
      ALTER TABLE pranajiva.raw_materials DROP CONSTRAINT IF EXISTS raw_materials_cost_ck;
      ALTER TABLE pranajiva.raw_materials ADD CONSTRAINT raw_materials_cost_ck
        CHECK (unit_cost_paise IS NULL OR unit_cost_paise >= 0);

      CREATE TABLE IF NOT EXISTS pranajiva.variant_packaging (
        variant_id       VARCHAR(255)  NOT NULL,
        raw_material_id  UUID          NOT NULL REFERENCES pranajiva.raw_materials(id) ON DELETE RESTRICT,
        role             VARCHAR(16)   NOT NULL,
        qty_per_unit     NUMERIC(10,3) NOT NULL,
        updated_by       TEXT,
        updated_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
        PRIMARY KEY (variant_id, raw_material_id),
        CONSTRAINT variant_packaging_role_ck CHECK (role IN ('primary', 'secondary', 'label', 'other')),
        CONSTRAINT variant_packaging_qty_ck CHECK (qty_per_unit > 0)
      );

      CREATE TABLE IF NOT EXISTS pranajiva.stock_movements (
        id               BIGSERIAL    PRIMARY KEY,
        variant_id       VARCHAR(255) NOT NULL,
        delta            INTEGER      NOT NULL,
        physical_before  INTEGER      NOT NULL,
        physical_after   INTEGER      NOT NULL,
        reason           VARCHAR(24)  NOT NULL,
        source_kind      VARCHAR(24),
        source_id        TEXT,
        idem_key         TEXT         NOT NULL,
        discrepancy      INTEGER      NOT NULL DEFAULT 0,
        note             TEXT,
        actor            TEXT         NOT NULL,
        created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT stock_movements_reason_ck CHECK (reason IN (
          'count', 'adjustment', 'production', 'dispatch', 'return_restock', 'write_off'
        )),
        CONSTRAINT stock_movements_after_ck CHECK (physical_after >= 0 AND physical_before >= 0)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_idem_uq ON pranajiva.stock_movements (idem_key);
      CREATE INDEX IF NOT EXISTS stock_movements_variant_ix ON pranajiva.stock_movements (variant_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS pranajiva.stock_returns (
        id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id     UUID         NOT NULL,
        variant_id   VARCHAR(255) NOT NULL,
        qty          INTEGER      NOT NULL,
        outcome      VARCHAR(16)  NOT NULL,
        resolves_id  UUID         REFERENCES pranajiva.stock_returns(id),
        note         TEXT,
        actor        TEXT         NOT NULL,
        created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT stock_returns_qty_ck CHECK (qty > 0),
        CONSTRAINT stock_returns_outcome_ck CHECK (outcome IN ('restock', 'damaged', 'quarantine', 'written_off'))
      );
      CREATE INDEX IF NOT EXISTS stock_returns_order_ix ON pranajiva.stock_returns (order_id);

      ALTER TABLE pranajiva.production_settings
        ADD COLUMN IF NOT EXISTS daily_capacity_units INTEGER,
        ADD COLUMN IF NOT EXISTS fulfilment_target_days INTEGER;
      ALTER TABLE pranajiva.production_settings DROP CONSTRAINT IF EXISTS production_settings_ops_ck;
      ALTER TABLE pranajiva.production_settings ADD CONSTRAINT production_settings_ops_ck CHECK (
        (daily_capacity_units IS NULL OR daily_capacity_units > 0)
        AND (fulfilment_target_days IS NULL OR fulfilment_target_days > 0)
      );

      ALTER TABLE pranajiva.production_batch_lines
        ADD COLUMN IF NOT EXISTS variant_id VARCHAR(255),
        ADD COLUMN IF NOT EXISTS for_stock  BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS from_stock INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS pranajiva.production_batch_extras (
        id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id     UUID         NOT NULL REFERENCES pranajiva.production_batches(id) ON DELETE CASCADE,
        variant_id   VARCHAR(255) NOT NULL,
        qty          INTEGER      NOT NULL,
        reason       VARCHAR(16)  NOT NULL,
        campaign_id  UUID,
        note         TEXT,
        created_by   TEXT         NOT NULL,
        created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT production_batch_extras_qty_ck CHECK (qty > 0),
        CONSTRAINT production_batch_extras_reason_ck CHECK (reason IN ('replenish', 'buffer', 'campaign'))
      );
    `)

    /* The only way physical stock changes. Locks the variant row and is a no-op when the same
       idem_key was already applied. Never below zero: a dispatch of more than the record shows stops
       at zero and records the gap as a discrepancy (the parcel left, so the record was short) — an
       OPS warning, never an error for the person dispatching. Other reasons refuse to go below zero,
       because a person entered a number that cannot be true. */
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION pranajiva.stock_move(
        p_variant_id TEXT, p_delta INTEGER, p_reason TEXT, p_source_kind TEXT, p_source_id TEXT,
        p_idem_key TEXT, p_note TEXT, p_actor TEXT
      ) RETURNS INTEGER LANGUAGE plpgsql AS $fn$
      DECLARE
        v_before INTEGER;
        v_after  INTEGER;
        v_gap    INTEGER := 0;
        v_done   INTEGER;
      BEGIN
        SELECT physical_after INTO v_done FROM pranajiva.stock_movements WHERE idem_key = p_idem_key;
        IF FOUND THEN RETURN v_done; END IF;

        SELECT GREATEST(COALESCE(inventory_quantity, 0), 0) INTO v_before
          FROM public.product_variant WHERE id = p_variant_id AND deleted_at IS NULL FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'stock_move: no such variant %', p_variant_id USING ERRCODE = 'P0002'; END IF;

        v_after := v_before + p_delta;
        IF v_after < 0 THEN
          IF p_reason = 'dispatch' THEN
            v_gap := -v_after;
            v_after := 0;
          ELSE
            RAISE EXCEPTION 'Physical stock cannot go below zero (has %, change %).', v_before, p_delta
              USING ERRCODE = '23514';
          END IF;
        END IF;

        UPDATE public.product_variant SET inventory_quantity = v_after, updated_at = NOW() WHERE id = p_variant_id;
        INSERT INTO pranajiva.stock_movements
          (variant_id, delta, physical_before, physical_after, reason, source_kind, source_id, idem_key, discrepancy, note, actor)
        VALUES (p_variant_id, v_after - v_before, v_before, v_after, p_reason, p_source_kind, p_source_id, p_idem_key, v_gap, p_note, p_actor);
        RETURN v_after;
      END
      $fn$;
    `)

    /* Manufacturing cost of one unit: recipe × pack size (from the variant title) × raw-material prices,
       plus wastage on materials, packaging items × their prices, processing and overhead. Unknown is
       never treated as zero: "known" is false and "missing" names what is not entered. Paise. */
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION pranajiva.estimate_unit_cost(p_variant_id TEXT)
      RETURNS JSONB LANGUAGE plpgsql STABLE AS $fn$
      DECLARE
        v_title   TEXT;
        v_handle  TEXT;
        m         TEXT[];
        v_amount  NUMERIC;
        v_loss    NUMERIC;
        v_has_recipe BOOLEAN;
        v_mat     NUMERIC := 0;
        v_pack    NUMERIC := 0;
        v_has_pack BOOLEAN := FALSE;
        v_missing TEXT[] := ARRAY[]::TEXT[];
        r         RECORD;
        c_waste   NUMERIC;
        c_proc    INTEGER;
        c_over    INTEGER;
        v_mat_w   NUMERIC;
        v_total   NUMERIC;
      BEGIN
        SELECT v.title, p.handle INTO v_title, v_handle
          FROM public.product_variant v JOIN public.product p ON p.id = v.product_id
         WHERE v.id = p_variant_id;
        IF NOT FOUND THEN RETURN jsonb_build_object('known', false, 'missing', jsonb_build_array('variant')); END IF;

        m := regexp_match(coalesce(v_title, ''), '(\\d+(?:\\.\\d+)?)\\s*(kg|gm|grams|gram|g|ml|litres|litre|liters|liter|l)(?![a-z])', 'i');
        IF m IS NULL THEN
          v_missing := v_missing || 'pack size'::text;
        ELSE
          v_amount := m[1]::numeric * CASE WHEN lower(m[2]) IN ('kg', 'l', 'litre', 'litres', 'liter', 'liters') THEN 1000 ELSE 1 END;
        END IF;

        SELECT loss_percent INTO v_loss FROM pranajiva.recipe_products WHERE product_handle = v_handle;
        v_has_recipe := FOUND AND EXISTS (SELECT 1 FROM pranajiva.recipe_items WHERE product_handle = v_handle);
        IF NOT v_has_recipe THEN
          v_missing := v_missing || 'recipe'::text;
        ELSIF v_amount IS NOT NULL THEN
          FOR r IN
            SELECT ri.percent, rm.name, rm.unit_cost_paise
              FROM pranajiva.recipe_items ri JOIN pranajiva.raw_materials rm ON rm.id = ri.raw_material_id
             WHERE ri.product_handle = v_handle
          LOOP
            IF r.unit_cost_paise IS NULL THEN
              v_missing := v_missing || ('price of ' || r.name);
            ELSE
              v_mat := v_mat + v_amount * (1 + coalesce(v_loss, 0) / 100) * r.percent / 100 * r.unit_cost_paise;
            END IF;
          END LOOP;
        END IF;

        FOR r IN
          SELECT vp.qty_per_unit, rm.name, rm.unit_cost_paise
            FROM pranajiva.variant_packaging vp JOIN pranajiva.raw_materials rm ON rm.id = vp.raw_material_id
           WHERE vp.variant_id = p_variant_id
        LOOP
          v_has_pack := TRUE;
          IF r.unit_cost_paise IS NULL THEN
            v_missing := v_missing || ('price of ' || r.name);
          ELSE
            v_pack := v_pack + r.qty_per_unit * r.unit_cost_paise;
          END IF;
        END LOOP;
        IF NOT v_has_pack THEN v_missing := v_missing || 'packaging'::text; END IF;

        SELECT wastage_percent, processing_paise, overhead_paise INTO c_waste, c_proc, c_over
          FROM pranajiva.variant_controls WHERE variant_id = p_variant_id;
        IF c_waste IS NULL THEN v_missing := v_missing || 'wastage %'::text; END IF;
        IF c_proc IS NULL THEN v_missing := v_missing || 'processing'::text; END IF;
        IF c_over IS NULL THEN v_missing := v_missing || 'overhead'::text; END IF;

        v_mat_w := round(v_mat * (1 + coalesce(c_waste, 0) / 100));
        v_total := v_mat_w + round(v_pack) + coalesce(c_proc, 0) + coalesce(c_over, 0);

        RETURN jsonb_build_object(
          'known', cardinality(v_missing) = 0,
          'totalPaise', CASE WHEN cardinality(v_missing) = 0 THEN v_total END,
          'partialPaise', v_total,
          'packAmount', v_amount,
          'parts', jsonb_build_object(
            'materials', CASE WHEN v_has_recipe AND v_amount IS NOT NULL THEN v_mat_w END,
            'packaging', CASE WHEN v_has_pack THEN round(v_pack) END,
            'processing', c_proc,
            'overhead', c_over,
            'wastagePercent', c_waste
          ),
          'missing', to_jsonb(v_missing),
          'at', NOW()
        );
      END
      $fn$;
    `)

    await queryRunner.query(`
      CREATE SCHEMA IF NOT EXISTS offers;

      CREATE TABLE IF NOT EXISTS offers.campaigns (
        id                    UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        brand                 VARCHAR(32)  NOT NULL DEFAULT 'pranajiva',
        ref                   VARCHAR(48)  NOT NULL,
        name                  TEXT         NOT NULL,
        title                 TEXT         NOT NULL DEFAULT '',
        description           TEXT         NOT NULL DEFAULT '',
        terms                 TEXT         NOT NULL DEFAULT '',
        status                VARCHAR(12)  NOT NULL DEFAULT 'draft',
        starts_at             TIMESTAMPTZ,
        ends_at               TIMESTAMPTZ,
        priority              INTEGER      NOT NULL DEFAULT 100,
        combinable            BOOLEAN      NOT NULL DEFAULT FALSE,
        require_sign_in       BOOLEAN      NOT NULL DEFAULT FALSE,
        prepaid_only          BOOLEAN      NOT NULL DEFAULT FALSE,
        total_limit           INTEGER,
        per_customer_limit    INTEGER,
        gift_allocation       INTEGER,
        show_home             BOOLEAN      NOT NULL DEFAULT FALSE,
        show_listing          BOOLEAN      NOT NULL DEFAULT TRUE,
        show_product          BOOLEAN      NOT NULL DEFAULT TRUE,
        show_cart             BOOLEAN      NOT NULL DEFAULT TRUE,
        show_landing          BOOLEAN      NOT NULL DEFAULT TRUE,
        utm_campaign          VARCHAR(64),
        est_shipping_paise    INTEGER,
        draft_rules           JSONB        NOT NULL DEFAULT '{}'::jsonb,
        live_version_id       UUID,
        margin_override_by    TEXT,
        margin_override_at    TIMESTAMPTZ,
        margin_override_note  TEXT,
        created_by            TEXT         NOT NULL,
        created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_by            TEXT,
        updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT campaigns_brand_ck   CHECK (brand = 'pranajiva'),
        CONSTRAINT campaigns_ref_ck     CHECK (ref ~ '^[a-z0-9][a-z0-9-]{1,47}$'),
        CONSTRAINT campaigns_status_ck  CHECK (status IN ('draft', 'live', 'paused', 'ended')),
        CONSTRAINT campaigns_dates_ck   CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
        CONSTRAINT campaigns_limits_ck  CHECK (
          (total_limit IS NULL OR total_limit >= 0) AND (per_customer_limit IS NULL OR per_customer_limit >= 1)
          AND (gift_allocation IS NULL OR gift_allocation >= 0) AND (est_shipping_paise IS NULL OR est_shipping_paise >= 0)
        ),
        CONSTRAINT campaigns_live_ck    CHECK (status = 'draft' OR live_version_id IS NOT NULL)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS campaigns_ref_uq ON offers.campaigns (ref);

      CREATE TABLE IF NOT EXISTS offers.campaign_versions (
        id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        campaign_id  UUID         NOT NULL REFERENCES offers.campaigns(id) ON DELETE RESTRICT,
        version      INTEGER      NOT NULL,
        rules        JSONB        NOT NULL,
        published_by TEXT         NOT NULL,
        published_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT campaign_versions_uq UNIQUE (campaign_id, version)
      );

      CREATE TABLE IF NOT EXISTS offers.redemptions (
        id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        campaign_id     UUID         NOT NULL REFERENCES offers.campaigns(id) ON DELETE RESTRICT,
        version_id      UUID         NOT NULL REFERENCES offers.campaign_versions(id) ON DELETE RESTRICT,
        order_id        UUID         NOT NULL,
        customer_id     TEXT,
        phone           TEXT,
        status          VARCHAR(12)  NOT NULL,
        expires_at      TIMESTAMPTZ,
        applications    INTEGER      NOT NULL DEFAULT 1,
        gift_units      INTEGER      NOT NULL DEFAULT 0,
        gift_list_paise INTEGER      NOT NULL DEFAULT 0,
        gift_cost_paise INTEGER,
        discount_paise  INTEGER      NOT NULL DEFAULT 0,
        snapshot        JSONB        NOT NULL,
        release_reason  TEXT,
        created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT redemptions_status_ck CHECK (status IN ('held', 'confirmed', 'released')),
        CONSTRAINT redemptions_expiry_ck CHECK (status <> 'held' OR expires_at IS NOT NULL),
        CONSTRAINT redemptions_amounts_ck CHECK (applications >= 1 AND gift_units >= 0 AND discount_paise >= 0),
        CONSTRAINT redemptions_order_uq UNIQUE (order_id, campaign_id)
      );
      CREATE INDEX IF NOT EXISTS redemptions_campaign_ix ON offers.redemptions (campaign_id, status);
      CREATE INDEX IF NOT EXISTS redemptions_customer_ix ON offers.redemptions (campaign_id, customer_id);
      CREATE INDEX IF NOT EXISTS redemptions_phone_ix ON offers.redemptions (campaign_id, phone);

      CREATE TABLE IF NOT EXISTS offers.cart_choices (
        cart_id      UUID         NOT NULL,
        campaign_id  UUID         NOT NULL REFERENCES offers.campaigns(id) ON DELETE CASCADE,
        variant_id   VARCHAR(255) NOT NULL,
        updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        PRIMARY KEY (cart_id, campaign_id)
      );

      CREATE TABLE IF NOT EXISTS offers.cart_daily (
        campaign_id  UUID         NOT NULL REFERENCES offers.campaigns(id) ON DELETE CASCADE,
        day          DATE         NOT NULL,
        cart_id      UUID         NOT NULL,
        outcome      VARCHAR(12)  NOT NULL,
        PRIMARY KEY (campaign_id, day, cart_id),
        CONSTRAINT cart_daily_outcome_ck CHECK (outcome IN ('eligible', 'near'))
      );

      CREATE TABLE IF NOT EXISTS offers.campaign_events (
        id           BIGSERIAL    PRIMARY KEY,
        campaign_id  UUID         NOT NULL REFERENCES offers.campaigns(id) ON DELETE CASCADE,
        event        VARCHAR(32)  NOT NULL,
        detail       TEXT,
        actor        TEXT         NOT NULL,
        created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS campaign_events_campaign_ix ON offers.campaign_events (campaign_id, created_at DESC);
    `)

    await queryRunner.query(`
      ALTER TABLE orders.orders ADD COLUMN IF NOT EXISTS discount_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE orders.orders DROP CONSTRAINT IF EXISTS orders_totals_ck;
      ALTER TABLE orders.orders ADD CONSTRAINT orders_totals_ck CHECK (
        subtotal_paise >= 0 AND delivery_paise >= 0 AND credit_applied_paise >= 0 AND discount_paise >= 0
        AND discount_paise <= subtotal_paise
        AND payable_paise >= 0
        AND payable_paise = subtotal_paise + delivery_paise - discount_paise - credit_applied_paise
      );

      ALTER TABLE orders.order_items
        ADD COLUMN IF NOT EXISTS list_unit_price_paise INTEGER,
        ADD COLUMN IF NOT EXISTS discount_paise        INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS is_complimentary      BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS offer_campaign_id     UUID,
        ADD COLUMN IF NOT EXISTS offer_redemption_id   UUID,
        ADD COLUMN IF NOT EXISTS unit_cost_paise       INTEGER,
        ADD COLUMN IF NOT EXISTS cost_snapshot         JSONB;
      ALTER TABLE orders.order_items DROP CONSTRAINT IF EXISTS order_items_offer_ck;
      ALTER TABLE orders.order_items ADD CONSTRAINT order_items_offer_ck CHECK (
        discount_paise >= 0
        AND (NOT is_complimentary OR (unit_price_paise = 0 AND offer_redemption_id IS NOT NULL))
      );
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    /* Only safe while nothing has been redeemed or moved. Once used, switch the features off in OPS
       instead of reversing this. */
    const [{ n }] = await queryRunner.query(
      `SELECT (SELECT count(*) FROM offers.redemptions) + (SELECT count(*) FROM pranajiva.stock_movements) AS n`
    )
    if (Number(n) > 0) {
      throw new Error("Offers or stock have been used; switch them off in OPS instead of reverting this migration.")
    }
    await queryRunner.query(`
      ALTER TABLE orders.order_items DROP CONSTRAINT IF EXISTS order_items_offer_ck;
      ALTER TABLE orders.order_items
        DROP COLUMN IF EXISTS cost_snapshot, DROP COLUMN IF EXISTS unit_cost_paise,
        DROP COLUMN IF EXISTS offer_redemption_id, DROP COLUMN IF EXISTS offer_campaign_id,
        DROP COLUMN IF EXISTS is_complimentary, DROP COLUMN IF EXISTS discount_paise,
        DROP COLUMN IF EXISTS list_unit_price_paise;
      ALTER TABLE orders.orders DROP CONSTRAINT IF EXISTS orders_totals_ck;
      ALTER TABLE orders.orders ADD CONSTRAINT orders_totals_ck CHECK (
        subtotal_paise >= 0 AND delivery_paise >= 0 AND credit_applied_paise >= 0
        AND payable_paise >= 0
        AND payable_paise = subtotal_paise + delivery_paise - credit_applied_paise
      );
      ALTER TABLE orders.orders DROP COLUMN IF EXISTS discount_paise;
      DROP SCHEMA IF EXISTS offers CASCADE;
      DROP FUNCTION IF EXISTS pranajiva.estimate_unit_cost(TEXT);
      DROP FUNCTION IF EXISTS pranajiva.stock_move(TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT);
      DROP TABLE IF EXISTS pranajiva.production_batch_extras;
      ALTER TABLE pranajiva.production_batch_lines DROP COLUMN IF EXISTS variant_id, DROP COLUMN IF EXISTS for_stock, DROP COLUMN IF EXISTS from_stock;
      ALTER TABLE pranajiva.production_settings DROP CONSTRAINT IF EXISTS production_settings_ops_ck;
      ALTER TABLE pranajiva.production_settings DROP COLUMN IF EXISTS fulfilment_target_days, DROP COLUMN IF EXISTS daily_capacity_units;
      DROP TABLE IF EXISTS pranajiva.stock_returns;
      DROP TABLE IF EXISTS pranajiva.stock_movements;
      DROP TABLE IF EXISTS pranajiva.variant_packaging;
      ALTER TABLE pranajiva.raw_materials DROP CONSTRAINT IF EXISTS raw_materials_cost_ck;
      ALTER TABLE pranajiva.raw_materials
        DROP COLUMN IF EXISTS cost_updated_at, DROP COLUMN IF EXISTS cost_updated_by, DROP COLUMN IF EXISTS unit_cost_paise;
      ALTER TABLE pranajiva.raw_materials DROP CONSTRAINT IF EXISTS raw_materials_unit_ck;
      ALTER TABLE pranajiva.raw_materials ADD CONSTRAINT raw_materials_unit_ck CHECK (unit IN ('g', 'mL'));
      DROP TABLE IF EXISTS pranajiva.variant_controls;
      DROP TABLE IF EXISTS pranajiva.feature_switches;
      DROP FUNCTION IF EXISTS ops_auth.has_permission(TEXT, TEXT);
      DROP SCHEMA IF EXISTS ops_auth CASCADE;
    `)
  }
}
