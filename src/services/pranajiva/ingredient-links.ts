import type { EntityManager } from "typeorm"

import { queueLinkChange } from "../seo/indexnow"

/**
 * Sprint 8 Phase B — the approved product ↔ ingredient-guide links (migration IngredientLinks1732800000000).
 *
 * OPS owns the workflow (draft → preview → approval, crossfriend-ops lib/pranajiva/ingredient-links*)
 * and writes the approved state. This file is the backend's side of it:
 *
 *   publicLinkSet        what the storefront renders from (GET /store/pranajiva/ingredient-links)
 *   afterProductChange   a product that goes live, leaves, or changes handle changes every guide it
 *                        is linked to: their dates move and IndexNow is told
 *   carryForwardRenames  an ingredient line renamed in the catalogue editor keeps its link (the link
 *                        is keyed by product id and guide, the line name is only its anchor)
 *
 * Nothing here may fail a product save: every caller runs it after the response or swallows errors.
 */

export interface PublicLink {
  handle: string
  guide: string
  listedName: string
  /** null: every size. Otherwise only these sizes carry the ingredient (a variant exception). */
  variants: Array<{ id: string; sku: string | null; title: string }> | null
}

export interface PublicLinkSet {
  links: PublicLink[]
  /** Latest date the rendered links changed, per product handle and per guide (sitemap lower bounds). */
  changed: { products: Record<string, string>; guides: Record<string, string> }
  asOf: string
}

const BRAND = `(COALESCE(p.metadata->>'brand', '') = 'pranajiva' OR COALESCE(pc.metadata->>'brand', '') = 'pranajiva')`

export async function linksReady(manager: EntityManager): Promise<boolean> {
  const r = await manager.query(`SELECT to_regclass('pranajiva.ingredient_links')::text AS t`)
  return Boolean(r[0]?.t)
}

/**
 * Active links of published PranaJiva products. Change dates include removed links and links of
 * products that are no longer live, because their removal is itself a change to the guide page.
 */
export async function publicLinkSet(manager: EntityManager): Promise<PublicLinkSet> {
  const rows: any[] = await manager.query(
    `SELECT l.guide_slug, l.listed_name, l.variant_ids, p.handle
       FROM pranajiva.ingredient_links l
       JOIN product p ON p.id = l.product_id AND p.deleted_at IS NULL
       LEFT JOIN product_collection pc ON pc.id = p.collection_id
      WHERE l.state = 'active' AND p.status = 'published' AND ${BRAND}
      ORDER BY p.handle, l.created_at, l.guide_slug`
  )
  const variantIds = [...new Set(rows.flatMap((r) => r.variant_ids ?? []))]
  const variants: any[] = variantIds.length
    ? await manager.query(
        `SELECT id, sku, title FROM product_variant WHERE id = ANY($1::text[]) AND deleted_at IS NULL`,
        [variantIds]
      )
    : []
  const byId = new Map(variants.map((v) => [v.id, { id: v.id, sku: v.sku ?? null, title: v.title }]))

  const links: PublicLink[] = []
  for (const r of rows) {
    let limited: PublicLink["variants"] = null
    if (r.variant_ids) {
      limited = (r.variant_ids as string[]).map((id) => byId.get(id)).filter((v): v is NonNullable<typeof v> => Boolean(v))
      /* Every size it was limited to has been deleted: nothing on the page carries it, so no link. */
      if (!limited.length) continue
    }
    links.push({ handle: r.handle, guide: r.guide_slug, listedName: r.listed_name, variants: limited })
  }

  const dated: any[] = await manager.query(
    `SELECT p.handle, p.status, l.guide_slug, l.rendered_changed_at
       FROM pranajiva.ingredient_links l
       JOIN product p ON p.id = l.product_id
       LEFT JOIN product_collection pc ON pc.id = p.collection_id
      WHERE l.rendered_changed_at IS NOT NULL AND ${BRAND}`
  )
  const products: Record<string, string> = {}
  const guides: Record<string, string> = {}
  const later = (a: string | undefined, b: string) => (!a || b > a ? b : a)
  for (const d of dated) {
    const at = new Date(d.rendered_changed_at).toISOString()
    guides[d.guide_slug] = later(guides[d.guide_slug], at)
    if (d.status === "published") products[d.handle] = later(products[d.handle], at)
  }
  return { links, changed: { products, guides }, asOf: new Date().toISOString() }
}

/**
 * A product that went live, left, or changed its handle changes what every guide it is linked to
 * lists. Moves those links' dates (so the sitemap moves) and queues the guide pages with IndexNow.
 * The product's own address is queued by queueProductChange as before.
 */
export async function afterProductChange(
  manager: EntityManager,
  productId: string,
  before: { handle: string; status: string } | null,
  after: { handle: string; status: string } | null
): Promise<string[]> {
  const wasLive = before?.status === "published"
  const isLive = after?.status === "published"
  const moved = wasLive !== isLive || (wasLive && isLive && before!.handle !== after!.handle)
  if (!moved || !(await linksReady(manager))) return []
  /* Read, then update: TypeORM answers an UPDATE … RETURNING with [rows, count], not rows. */
  const rows: any[] = await manager.query(
    `SELECT DISTINCT guide_slug FROM pranajiva.ingredient_links WHERE product_id = $1 AND state = 'active'`,
    [productId]
  )
  if (!rows.length) return []
  await manager.query(
    `UPDATE pranajiva.ingredient_links SET rendered_changed_at = NOW(), updated_at = NOW()
      WHERE product_id = $1 AND state = 'active'`,
    [productId]
  )
  const guides = rows.map((r) => String(r.guide_slug))
  if (guides.length) await queueLinkChange("pranajiva", guides.map((g) => ({ path: `/ingredients/${g}`, reason: "updated" })))
  return guides
}

type Line = { name: string }

const linesOf = (raw: unknown): string[] =>
  Array.isArray(raw)
    ? raw
        .map((i) => (typeof i === "string" ? i : i && typeof i === "object" ? String((i as Line).name ?? "") : ""))
        .map((s) => s.trim())
    : []

/**
 * Keeps links attached when an ingredient line is renamed in the editor.
 *
 * A rename is exactly one line changing name in place, every other line unchanged. Anything else
 * (a line removed or added, lines reordered, two renamed in one save) is ambiguous and left alone:
 * the link's anchor no longer exists, so it renders in neither direction and OPS shows it as a gap
 * to fix. Each carry is recorded as an approved 'anchor' change naming who renamed the line.
 */
export async function carryForwardRenames(
  manager: EntityManager,
  productId: string,
  beforeRaw: unknown,
  afterRaw: unknown,
  actor: { id: string | null; name: string }
): Promise<Array<{ guide: string; from: string; to: string }>> {
  const before = linesOf(beforeRaw)
  const after = linesOf(afterRaw)
  if (!before.length || before.length !== after.length || !(await linksReady(manager))) return []
  const changedAt = before.map((name, i) => (name !== after[i] ? i : -1)).filter((i) => i >= 0)
  if (changedAt.length !== 1) return []
  const [i] = changedAt
  if (!before[i] || !after[i] || after.includes(before[i]) || before.includes(after[i])) return []
  const renamed = new Map([[before[i], after[i]]])

  const links: any[] = await manager.query(
    `SELECT id, guide_slug, listed_name FROM pranajiva.ingredient_links WHERE product_id = $1 AND state = 'active'`,
    [productId]
  )
  const carried: Array<{ guide: string; from: string; to: string }> = []
  for (const l of links) {
    const to = renamed.get(String(l.listed_name).trim())
    if (!to) continue
    /* A draft for the same link would now be based on a stale anchor: OPS asks for a re-preview. */
    const change: any[] = await manager.query(
      `INSERT INTO pranajiva.ingredient_link_changes
         (action, product_id, guide_slug, listed_name, state, note, base_link, proposed_by, proposed_by_id,
          decided_by, decided_at, decision_note, self_approved)
       VALUES ('anchor', $1, $2, $3, 'approved', $4, $5, $6, $7,
               'catalogue editor (automatic)', NOW(), 'The guide link follows its renamed ingredient line.', FALSE)
       RETURNING id`,
      [
        productId,
        l.guide_slug,
        to,
        `Ingredient line renamed from “${l.listed_name}” to “${to}”.`,
        JSON.stringify({ listed_name: l.listed_name }),
        actor.name.slice(0, 200) || "catalogue editor",
        actor.id,
      ]
    )
    await manager.query(
      `UPDATE pranajiva.ingredient_links
          SET listed_name = $2, approved_change_id = $3, rendered_changed_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [l.id, to, change[0].id]
    )
    carried.push({ guide: l.guide_slug, from: l.listed_name, to })
  }
  if (carried.length) {
    await queueLinkChange(
      "pranajiva",
      [...new Set(carried.map((c) => c.guide))].map((g) => ({ path: `/ingredients/${g}`, reason: "updated" }))
    )
  }
  return carried
}
