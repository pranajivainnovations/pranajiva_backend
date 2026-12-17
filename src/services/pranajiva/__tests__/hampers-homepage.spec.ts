/**
 * Hamper contents and the homepage document (Phase 2B).
 *
 * The savings rules run everywhere. The database half runs the real migration and seed against a
 * throwaway Postgres, never a real one:
 *
 *   docker run -d --name pj-test-pg -e POSTGRES_PASSWORD=pjtest -e POSTGRES_DB=pj_test -p 55434:5432 postgres:16-alpine
 *   PJ_TEST_DATABASE_URL=postgres://postgres:pjtest@localhost:55434/pj_test npx jest services/pranajiva
 */
import { Client } from "pg"

import {
  PRANAJIVA_HAMPER_SEED_SQL,
  PRANAJIVA_HOMEPAGE_HAMPERS_SQL,
} from "../homepage-migration-sql"
import { publicHampers, savingsFor, type HamperLine } from "../hampers"
import { publicHomepage } from "../homepage"

const line = (unitPaise: number | null, quantity = 1, available = true): HamperLine => ({
  kind: "variant", label: "x", quantity, handle: "h", variantTitle: "100 g Jar", unitPaise, available,
})
const accessory: HamperLine = { kind: "accessory", label: "Wooden Scoop", quantity: 1, handle: null, variantTitle: null, unitPaise: null, available: true }

describe("savingsFor", () => {
  const four = [line(29900), line(29900), line(29900), line(29900), accessory]
  it("shows the saving once approved, accessories excluded", () => {
    expect(savingsFor(true, 69900, four)).toEqual({ separatePaise: 119600, savePaise: 49700, percent: 42 })
  })
  it("stays hidden until someone approves it", () => {
    expect(savingsFor(false, 69900, four)).toBeNull()
  })
  it("never claims a saving when a line is unpriced, unavailable, or there are no product lines", () => {
    expect(savingsFor(true, 69900, [line(29900), line(null)])).toBeNull()
    expect(savingsFor(true, 69900, [line(29900), line(29900, 1, false)])).toBeNull()
    expect(savingsFor(true, 69900, [accessory])).toBeNull()
  })
  it("never claims a saving when the hamper costs the same or more", () => {
    expect(savingsFor(true, 119600, four)).toBeNull()
    expect(savingsFor(true, 200000, four)).toBeNull()
    expect(savingsFor(true, null, four)).toBeNull()
  })
  it("multiplies by quantity", () => {
    expect(savingsFor(true, 50000, [line(29900, 2)])?.separatePaise).toBe(59800)
  })
})

const url = process.env.PJ_TEST_DATABASE_URL
const dbDescribe = url ? describe : describe.skip

dbDescribe("migration, seed and public reads (throwaway Postgres)", () => {
  let c: Client
  const manager = { query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as any[])).rows } as any

  beforeAll(async () => {
    if (!/test/i.test(new URL(url as string).pathname)) throw new Error("The database name must contain 'test'.")
    c = new Client({ connectionString: url })
    await c.connect()
    /* Just enough of Medusa's public schema for the joins. */
    await c.query(`
      DROP SCHEMA IF EXISTS pranajiva CASCADE;
      DROP TABLE IF EXISTS product_variant_money_amount, money_amount, product_variant, product, product_collection CASCADE;
      CREATE TABLE product_collection (id varchar PRIMARY KEY, handle varchar, deleted_at timestamptz);
      CREATE TABLE product (id varchar PRIMARY KEY, handle varchar, status varchar, collection_id varchar, metadata jsonb, deleted_at timestamptz);
      CREATE TABLE product_variant (id varchar PRIMARY KEY, product_id varchar, title varchar, variant_rank int, created_at timestamptz DEFAULT now(), deleted_at timestamptz, manage_inventory boolean DEFAULT true, allow_backorder boolean DEFAULT false, inventory_quantity int DEFAULT 10);
      CREATE TABLE money_amount (id varchar PRIMARY KEY, currency_code varchar, amount int, region_id varchar, price_list_id varchar, deleted_at timestamptz);
      CREATE TABLE product_variant_money_amount (id varchar PRIMARY KEY, money_amount_id varchar, variant_id varchar, deleted_at timestamptz);
      INSERT INTO product_collection VALUES ('col_g', 'gift-hampers', NULL), ('col_c', 'glow-care', NULL);
    `)
    const care: [string, string][] = [
      ["herbal-hair-cleanse-powder", "100 g Jar"], ["herbal-body-ubtan", "100 g Jar"],
      ["beetroot-face-pack", "100 g Jar"], ["tila-abhyanga-oil", "100 mL"],
    ]
    for (const [i, [handle, title]] of care.entries()) {
      await c.query(`INSERT INTO product VALUES ($1, $2, 'published', 'col_c', '{}', NULL)`, [`p${i}`, handle])
      await c.query(`INSERT INTO product_variant (id, product_id, title, variant_rank) VALUES ($1, $2, $3, 0), ($4, $2, '250 g Refill', 1)`, [`v${i}`, `p${i}`, title, `v${i}r`])
      await c.query(`INSERT INTO money_amount VALUES ($1, 'inr', 29900, NULL, NULL, NULL), ($2, 'inr', 59900, NULL, NULL, NULL)`, [`m${i}`, `m${i}r`])
      await c.query(`INSERT INTO product_variant_money_amount VALUES ($1, $2, $3, NULL), ($4, $5, $6, NULL)`, [`x${i}`, `m${i}`, `v${i}`, `x${i}r`, `m${i}r`, `v${i}r`])
    }
    const contents = ["Herbal Hair Cleanse Powder — 100 g glass jar", "Herbal Body Ubtan — 100 g glass jar", "Beetroot Face Pack — 100 g glass jar", "Tila Abhyanga Oil — 100 ml", "Wooden Scoop — one"]
    await c.query(`INSERT INTO product VALUES ('hp', 'gift-hamper-ayurveda-aarambh', 'published', 'col_g', $1, NULL)`, [JSON.stringify({ contents })])
    await c.query(`INSERT INTO product_variant (id, product_id, title, variant_rank) VALUES ('hv', 'hp', 'Gift Box', 0)`)
    await c.query(`INSERT INTO money_amount VALUES ('hm', 'inr', 69900, NULL, NULL, NULL); INSERT INTO product_variant_money_amount VALUES ('hx', 'hm', 'hv', NULL)`)
    before = await snapshot()
    await c.query(PRANAJIVA_HOMEPAGE_HAMPERS_SQL)
    await c.query(PRANAJIVA_HAMPER_SEED_SQL)
  })

  /* Every existing Medusa row, as text: the migration must leave all of it exactly as it was. */
  let before = ""
  const snapshot = async () => {
    const parts: string[] = []
    for (const t of ["product_collection", "product", "product_variant", "money_amount", "product_variant_money_amount"]) {
      parts.push(JSON.stringify((await c.query(`SELECT * FROM ${t} ORDER BY id`)).rows))
    }
    return parts.join("|")
  }

  it("is additive: products, variants, prices and stock are untouched", async () => {
    expect(await snapshot()).toBe(before)
    for (const sql of [PRANAJIVA_HOMEPAGE_HAMPERS_SQL, PRANAJIVA_HAMPER_SEED_SQL]) {
      /* Writes only ever target the pranajiva schema. */
      const writes = sql.match(/\b(INSERT INTO|UPDATE|DELETE FROM|ALTER TABLE|DROP TABLE|TRUNCATE)\s+([\w.]+)/gi) ?? []
      for (const w of writes) expect(w).toMatch(/pranajiva\./)
    }
  })
  afterAll(async () => c?.end())

  it("seeds the four care products as their smallest packs and the rest as accessories", async () => {
    const rows = (await c.query(`SELECT kind, variant_id, label FROM pranajiva.hamper_items ORDER BY position`)).rows
    expect(rows.map((r) => r.kind)).toEqual(["variant", "variant", "variant", "variant", "accessory"])
    expect(rows.slice(0, 4).map((r) => r.variant_id)).toEqual(["v0", "v1", "v2", "v3"])
  })

  it("is safe to run again: an existing hamper is never overwritten", async () => {
    await c.query(PRANAJIVA_HAMPER_SEED_SQL)
    expect((await c.query(`SELECT count(*)::int AS n FROM pranajiva.hamper_items`)).rows[0].n).toBe(5)
  })

  it("prices lines live and keeps the saving hidden until approved", async () => {
    let [h] = await publicHampers(manager)
    expect(h.handle).toBe("gift-hamper-ayurveda-aarambh")
    expect(h.pricePaise).toBe(69900)
    expect(h.lines.filter((l) => l.kind === "variant").every((l) => l.unitPaise === 29900)).toBe(true)
    expect(h.savings).toBeNull()

    await c.query(`UPDATE pranajiva.hamper_controls SET show_savings = TRUE`)
    ;[h] = await publicHampers(manager)
    expect(h.savings).toEqual({ separatePaise: 119600, savePaise: 49700, percent: 42 })

    /* A price change in the catalogue flows through; the hamper price is never touched. */
    await c.query(`UPDATE money_amount SET amount = 31900 WHERE id = 'm0'`)
    ;[h] = await publicHampers(manager)
    expect(h.savings?.separatePaise).toBe(121600)
    expect(h.pricePaise).toBe(69900)

    /* An out-of-stock product withdraws the claim, and so does an unpublished one. */
    await c.query(`UPDATE product_variant SET inventory_quantity = 0 WHERE id = 'v2'`)
    ;[h] = await publicHampers(manager)
    expect(h.savings).toBeNull()
    await c.query(`UPDATE product_variant SET inventory_quantity = 10 WHERE id = 'v2'`)
    ;[h] = await publicHampers(manager)
    expect(h.savings).not.toBeNull()

    await c.query(`UPDATE product SET status = 'draft' WHERE id = 'p1'`)
    ;[h] = await publicHampers(manager)
    expect(h.savings).toBeNull()
  })

  it("serves only the published homepage, or a draft to its unexpired preview token", async () => {
    expect(await publicHomepage(manager)).toBeNull()
    const draft = (
      await c.query(
        `INSERT INTO pranajiva.homepage_versions (config, preview_token, preview_expires_at)
         VALUES ('{"version":1}', 'tok-123', now() + interval '1 day') RETURNING id`
      )
    ).rows[0].id
    expect(await publicHomepage(manager)).toBeNull()
    expect(await publicHomepage(manager, draft)).toBeNull()
    expect(await publicHomepage(manager, draft, "wrong")).toBeNull()
    expect((await publicHomepage(manager, draft, "tok-123"))?.state).toBe("draft")
    await c.query(`UPDATE pranajiva.homepage_versions SET preview_expires_at = now() - interval '1 minute' WHERE id = $1`, [draft])
    expect(await publicHomepage(manager, draft, "tok-123")).toBeNull()
    expect(await publicHomepage(manager, "not-a-uuid", "tok-123")).toBeNull()
    await c.query(`UPDATE pranajiva.homepage_versions SET state = 'published', published_at = now() WHERE id = $1`, [draft])
    expect((await publicHomepage(manager))?.id).toBe(draft)
    expect((await publicHomepage(manager, draft))?.id).toBe(draft)
    /* Two published at once is impossible. */
    await expect(c.query(`INSERT INTO pranajiva.homepage_versions (config, state) VALUES ('{}', 'published')`)).rejects.toThrow()
  })
})
