/**
 * PranaJiva product-label backfill — a release step of the taxonomy switch-over (14 Dec 2026).
 *
 * Sets each placed product's metadata.wellness_category (the small category label on product cards,
 * the cart and the product page) to its home pillar's name, e.g. "Glow Care" -> "Personal Care".
 * From then on OPS keeps it in step on every placement save and pillar rename
 * (crossfriend-ops lib/pranajiva/taxonomy-data.ts, alignWellnessCategory).
 *
 * Run AFTER OPS is live and BEFORE the storefront switches. Needs DATABASE_URL.
 *
 *   node scripts/pranajiva-label-backfill.js           dry run: shows what would change, changes nothing
 *   node scripts/pranajiva-label-backfill.js --apply   changes it, logs it in the taxonomy history, verifies
 *
 * Safe to run twice: the second run finds nothing to change. Products with no home (gift hampers)
 * are left alone.
 */
const { Client } = require("pg")

const APPLY = process.argv.includes("--apply")

const STATE_SQL = `
  SELECT p.handle, p.status, p.metadata->>'wellness_category' AS label, tp.name AS home
    FROM pranajiva.product_placements pl
    JOIN product p ON p.id = pl.product_id AND p.deleted_at IS NULL
    JOIN pranajiva.taxonomy_pillars tp ON tp.id = pl.pillar_id
   WHERE pl.is_home
   ORDER BY p.status DESC, p.handle`

const UPDATE_SQL = `
  UPDATE product p
     SET metadata = jsonb_set(COALESCE(p.metadata, '{}'::jsonb), '{wellness_category}', to_jsonb(tp.name::text)),
         updated_at = NOW()
    FROM pranajiva.product_placements pl
    JOIN pranajiva.taxonomy_pillars tp ON tp.id = pl.pillar_id
   WHERE pl.product_id = p.id AND pl.is_home AND p.deleted_at IS NULL
     AND COALESCE(p.metadata->>'wellness_category', '') <> tp.name
  RETURNING p.handle`

const show = (rows) =>
  rows.forEach((r) => console.log(`  ${r.status === "published" ? "live " : "draft"}  ${r.handle.padEnd(34)} ${String(r.label ?? "(none)").padEnd(22)} home: ${r.home}`))

;(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL })
  await c.connect()
  try {
    console.log(APPLY ? "APPLY" : "DRY RUN (nothing is saved; add --apply to save)")
    console.log("Before:")
    show((await c.query(STATE_SQL)).rows)

    await c.query("BEGIN")
    const changed = (await c.query(UPDATE_SQL)).rows.map((r) => r.handle)
    if (APPLY && changed.length) {
      await c.query(
        `INSERT INTO pranajiva.taxonomy_changes (entity, entity_key, action, summary, actor_email)
         VALUES ('placement', 'wellness_category', 'update', $1, 'release-step')`,
        [`Product label set to the home pillar for ${changed.length} product(s) (taxonomy switch-over, 14 Dec 2026): ${changed.join(", ")}.`]
      )
    }
    const after = (await c.query(STATE_SQL)).rows
    await c.query(APPLY ? "COMMIT" : "ROLLBACK")

    console.log(`${APPLY ? "Changed" : "Would change"} ${changed.length}: ${changed.join(", ") || "nothing"}`)
    console.log(APPLY ? "After:" : "After (preview):")
    show(after)
    const wrong = after.filter((r) => r.label !== r.home)
    if (wrong.length) {
      console.log(`VERIFY FAILED: ${wrong.length} product(s) still differ from their home pillar`)
      process.exitCode = 1
    } else {
      console.log(`VERIFY OK: every placed product's label equals its home pillar (${after.filter((r) => r.status === "published").length} live)`)
    }
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {})
    console.error("FAILED, nothing saved:", e.message)
    process.exitCode = 1
  } finally {
    await c.end()
  }
})()
