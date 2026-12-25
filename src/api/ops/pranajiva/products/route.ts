import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa"
import type { EntityManager } from "typeorm"

import {
  isValidOpsServiceKey,
  OPS_SERVICE_KEY_HEADER,
} from "../../../../services/baker-portal/ops-service-auth"
import { queueProductChange } from "../../../../services/seo/indexnow"
import { afterProductChange, carryForwardRenames } from "../../../../services/pranajiva/ingredient-links"
import { getOrdersDbPool } from "../../../../services/orders/db"
import { switchOn } from "../../../../services/offers/store"
import { audit, requirePermission } from "../../../../services/ops-auth"

/**
 * Catalogue writes for the PranaJiva products screen in OPS.
 *
 * ── Why OPS cannot just write SQL ─────────────────────────────────────────────────────────────
 * It reads Postgres directly for everything it displays, and that is fine. Creating or changing a
 * product is not: Medusa fires hooks, events and search indexing off its own services, and an
 * UPDATE from outside skips all of it silently. The product looks right in the database and is
 * wrong everywhere that listens. So reads stay in OPS and writes come here — the same split
 * baker visibility already uses.
 *
 * ── Why one route with an action ──────────────────────────────────────────────────────────────
 * Every operation here shares the same guard, the same brand check and the same failure shape, and
 * splitting them into five files would be five copies of all three. The action is validated
 * against a closed list, so it is not a dispatcher onto arbitrary behaviour.
 *
 * ── The brand check is not a formality ────────────────────────────────────────────────────────
 * This endpoint can edit any product id it is given, and the backend serves CrossFriend from the
 * same database. Every action therefore re-reads the product and refuses one that is not
 * PranaJiva's, rather than trusting that the screen only ever sends its own. A bug in a URL must
 * not be able to rename a cake.
 */

type Action = "create" | "update" | "archive" | "restore" | "setImages" | "setPrice" | "addVariant" | "setWeight" | "setStock"

const ACTIONS: Action[] = ["create", "update", "archive", "restore", "setImages", "setPrice", "addVariant", "setWeight", "setStock"]

/** Medusa's own statuses. `published` is the only one the storefront shows. */
const STATUSES = ["draft", "proposed", "published", "rejected"]

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!isValidOpsServiceKey(req.headers[OPS_SERVICE_KEY_HEADER] as string | undefined)) {
    res.status(401).json({ error: "Unauthorized." })
    return
  }

  const body = (req.body ?? {}) as Record<string, any>
  const action = String(body.action ?? "") as Action

  if (!ACTIONS.includes(action)) {
    res.status(400).json({ error: `action must be one of ${ACTIONS.join(", ")}.` })
    return
  }

  const productService: any = req.scope.resolve("productService")
  const manager: EntityManager = req.scope.resolve("manager")

  try {
    /* What the public page looked like before, for IndexNow (see notifySearch below). */
    const productId = await productIdOf(action, body, manager)
    /* A product in a measurement window cannot change at all (pranajiva.product_controls.save_hold). */
    if (action !== "create") await assertNotHeld(manager, productId)
    const before = productId ? await publicState(manager, productId) : null
    /* The ingredient lines before an edit, so a renamed line keeps its guide link (Phase B). */
    const linesBefore =
      action === "update" && productId && body.metadata?.ingredients !== undefined
        ? (await manager.query(`SELECT metadata->'ingredients' AS i FROM product WHERE id = $1`, [productId]).catch(() => []))[0]?.i ?? null
        : null

    let result: Record<string, any>
    switch (action) {
      case "create":
        result = await create(req, body, productService, manager)
        break
      case "update":
        result = await update(body, productService, manager)
        if (linesBefore) {
          result.carriedLinks = await carryForwardRenames(manager, result.id, linesBefore, body.metadata.ingredients, {
            id: typeof body.actor?.id === "string" && /^[0-9a-f-]{36}$/i.test(body.actor.id) ? body.actor.id : null,
            name: String(body.actor?.name ?? body.actor?.email ?? "catalogue editor"),
          }).catch((e) => {
            console.error(`[ops/pranajiva/products] link carry-forward: ${e instanceof Error ? e.message : e}`)
            return []
          })
        }
        break
      case "archive":
      case "restore":
        result = await setStatus(body, action, productService, manager)
        break
      case "setImages":
        result = await setImages(body, productService, manager)
        break
      case "setPrice":
        result = await setPrice(body, manager)
        break
      case "addVariant":
        result = await addVariant(req, body, productService, manager)
        break
      case "setWeight":
        result = await setWeight(req, body, manager)
        break
      case "setStock":
        result = await setStock(req, body, manager)
        break
    }
    res.status(200).json(result)
    void notifySearch(manager, productId ?? result.id ?? null, before)
    return
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[ops/pranajiva/products ${action}]`, message)
    res.status(400).json({ error: message })
  }
}

/* ── IndexNow ───────────────────────────────────────────────────────────────────────────────── */

/**
 * This route is the publication hook for PranaJiva products: every write goes through it, so every
 * write tells IndexNow (services/seo/indexnow.ts) — after the response, never failing the save.
 * The queue decides what that means from the before/after status and handle: a draft that stays a
 * draft sends nothing, publishing is "added", an edit to a live product is "updated", archiving or
 * unpublishing is "removed", and a new handle removes the old address and adds the new one.
 */
async function productIdOf(action: Action, body: Record<string, any>, manager: EntityManager): Promise<string | null> {
  if (action === "create") return null
  if (action === "setPrice" || action === "setWeight" || action === "setStock") {
    const r = await manager
      .query(`SELECT product_id FROM product_variant WHERE id = $1 AND deleted_at IS NULL`, [String(body.variantId ?? "")])
      .catch(() => [])
    return r[0]?.product_id ?? null
  }
  return body.productId ? String(body.productId) : null
}

async function publicState(manager: EntityManager, productId: string): Promise<{ handle: string; status: string } | null> {
  const r = await manager
    .query(`SELECT handle, status FROM product WHERE id = $1 AND deleted_at IS NULL`, [productId])
    .catch(() => [])
  return r[0] ? { handle: r[0].handle, status: r[0].status } : null
}

async function notifySearch(
  manager: EntityManager,
  productId: string | null,
  before: { handle: string; status: string } | null
): Promise<void> {
  if (!productId) return
  try {
    const after = await publicState(manager, productId)
    await queueProductChange("pranajiva", before, after)
    /* Live, gone or re-addressed: every guide this product is linked to lists it differently now. */
    await afterProductChange(manager, productId, before, after)
  } catch {
    /* Logged by the hooks themselves where they can; nothing here may surface to the editor. */
  }
}

/* ── Guards ─────────────────────────────────────────────────────────────────────────────────── */

/**
 * Refuses a product that is not PranaJiva's, and returns it when it is.
 *
 * Brand lives on the product's own metadata or on its collection's — both count, because the
 * catalogue genuinely uses both today and treating the collection route as invalid would lock
 * somebody out of editing Moringa Powder, which reaches the site that way.
 */
async function assertOurs(manager: EntityManager, productId: string): Promise<Record<string, any>> {
  const rows = await manager.query(
    `SELECT p.id, p.handle, p.title, p.metadata, p.status,
            pc.metadata->>'brand' AS collection_brand
       FROM product p
       LEFT JOIN product_collection pc ON pc.id = p.collection_id
      WHERE p.id = $1 AND p.deleted_at IS NULL`,
    [productId]
  )
  if (!rows.length) throw new Error("That product does not exist.")

  const row = rows[0]
  const ownBrand = (row.metadata ?? {})?.brand
  if (ownBrand !== "pranajiva" && row.collection_brand !== "pranajiva") {
    throw new Error("That product does not belong to PranaJiva.")
  }
  return row
}

/**
 * Refuses any write to a product whose record is held for a measurement window.
 *
 * The hold lives in pranajiva.product_controls (migration CatalogueControls1732700000000), the same
 * row OPS reads to show the editor as read-only. Fails closed: if the table is missing, the release
 * was shipped ahead of its migration, and writing to a protected product by accident is worse than
 * a clear refusal.
 */
async function assertNotHeld(manager: EntityManager, productId: string | null): Promise<void> {
  if (!productId) return
  const ready = await manager.query(`SELECT to_regclass('pranajiva.product_controls')::text AS t`)
  if (!ready[0]?.t) {
    throw new Error("Catalogue controls are not set up on this server yet. Apply the CatalogueControls migration first.")
  }
  const rows = await manager.query(
    `SELECT save_hold FROM pranajiva.product_controls WHERE product_id = $1 AND save_hold IS NOT NULL`,
    [productId]
  )
  if (rows.length) {
    throw new Error(`This product is held for measurement, so it cannot be changed: ${rows[0].save_hold}`)
  }
}

/** Lowercase, hyphenated, no leading or trailing hyphen — the shape every existing handle has. */
function normaliseHandle(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/* ── Actions ────────────────────────────────────────────────────────────────────────────────── */

/**
 * A new product, created ready to sell.
 *
 * One variant with an INR price, because a product without either cannot be added to a cart and
 * would be created into a state the storefront treats as broken. `brand` is written here rather
 * than left to the editor for the same reason: a product created without it does not appear on
 * pranajiva.in, and "created successfully, invisible everywhere" is the worst possible outcome of
 * pressing Create.
 *
 * Status is draft. Creating something customers can immediately buy, before anyone has added a
 * photograph or checked the price, is not a default worth having.
 */
async function create(
  req: MedusaRequest,
  body: Record<string, any>,
  productService: any,
  manager: EntityManager
): Promise<{ id: string; handle: string }> {
  const title = String(body.title ?? "").trim()
  if (!title) throw new Error("A title is required.")

  const handle = normaliseHandle(String(body.handle ?? "") || title)
  if (!handle) throw new Error("That title does not produce a usable handle — set one explicitly.")

  const clash = await manager.query(
    `SELECT id FROM product WHERE handle = $1 AND deleted_at IS NULL`,
    [handle]
  )
  if (clash.length) throw new Error(`The handle “${handle}” is already taken.`)

  const rupees = Number(body.priceRupees)
  if (!Number.isFinite(rupees) || rupees <= 0) {
    throw new Error("A price in rupees is required, and must be above zero.")
  }

  const defaultProfile = await manager
    .query(`SELECT id FROM shipping_profile WHERE type = 'default' LIMIT 1`)
    .then((r: any[]) => r[0] ?? null)

  /* The store API lists only products in a sales channel, so a product created without one is
     invisible on pranajiva.in however it is published. Resolved before creating, so a missing or
     ambiguous channel refuses the create instead of leaving an invisible product behind. */
  const channels: Array<{ id: string }> = await manager.query(
    `SELECT id FROM sales_channel WHERE lower(name) = 'pranajiva' AND deleted_at IS NULL AND is_disabled = false`
  )
  if (channels.length !== 1) {
    throw new Error(`Expected one PranaJiva sales channel, found ${channels.length}. Nothing was created.`)
  }

  const created = await productService.withTransaction(manager).create({
    title,
    handle,
    description: String(body.description ?? "").trim() || undefined,
    status: "draft",
    discountable: true,
    is_giftcard: false,
    collection_id: body.collectionId ? String(body.collectionId) : undefined,
    profile_id: defaultProfile?.id,
    metadata: {
      brand: "pranajiva",
      ...(body.wellnessCategory ? { wellness_category: String(body.wellnessCategory) } : {}),
    },
    /* Medusa needs an option for variants to vary along, even when there is only one of them. */
    options: [{ title: "Size" }],
    variants: [
      {
        title: String(body.variantTitle ?? "").trim() || "Default",
        sku: String(body.sku ?? "").trim() || undefined,
        manage_inventory: false,
        inventory_quantity: 0,
        variant_rank: 0,
        options: [{ value: String(body.variantTitle ?? "").trim() || "Default" }],
        /* Medusa stores money in the currency's smallest unit. */
        prices: [{ currency_code: "inr", amount: Math.round(rupees * 100) }],
      },
    ],
  })

  try {
    await req.scope.resolve("salesChannelService").withTransaction(manager).addProducts(channels[0].id, [created.id])
  } catch (e) {
    throw new Error(
      `The product was created (${handle}) but could not be added to the PranaJiva sales channel, so the site will not show it: ${
        e instanceof Error ? e.message : e
      }`
    )
  }

  return { id: created.id, handle }
}

/**
 * Title, description, placement and the brand metadata.
 *
 * `metadata` arrives as the complete set of fields the editor knows about, with a cleared field
 * sent as an empty string. That is Medusa's own convention — setMetadata merges what it is given
 * and treats `""` as "remove this key" — so clearing a field in the form actually removes it
 * rather than storing an empty value that reads as present everywhere it is checked.
 */
async function update(
  body: Record<string, any>,
  productService: any,
  manager: EntityManager
): Promise<{ id: string }> {
  const id = String(body.productId ?? "")
  if (!id) throw new Error("productId is required.")
  await assertOurs(manager, id)

  const patch: Record<string, any> = {}

  if (typeof body.title === "string" && body.title.trim()) patch.title = body.title.trim()
  if (typeof body.subtitle === "string") patch.subtitle = body.subtitle.trim() || null
  if (typeof body.description === "string") patch.description = body.description.trim() || null

  if (typeof body.handle === "string" && body.handle.trim()) {
    const handle = normaliseHandle(body.handle)
    const clash = await manager.query(
      `SELECT id FROM product WHERE handle = $1 AND id <> $2 AND deleted_at IS NULL`,
      [handle, id]
    )
    if (clash.length) throw new Error(`The handle “${handle}” is already taken.`)
    patch.handle = handle
  }

  if (typeof body.status === "string" && body.status) {
    if (!STATUSES.includes(body.status)) throw new Error("Unknown status.")
    patch.status = body.status
  }

  /* Null clears the collection; undefined leaves it alone. The two are different intentions and
     the screen can express both. */
  if (body.collectionId !== undefined) {
    patch.collection_id = body.collectionId ? String(body.collectionId) : null
  }

  if (body.metadata && typeof body.metadata === "object") {
    patch.metadata = body.metadata as Record<string, unknown>
  }

  if (Object.keys(patch).length === 0) return { id }

  await productService.withTransaction(manager).update(id, patch)
  return { id }
}

/**
 * Hide a product, or bring it back.
 *
 * Archive sets the status to `rejected`, which is Medusa's own "not for sale" state, rather than
 * deleting. A product that has been ordered cannot be deleted without orphaning the order lines
 * that reference its variants, and the whole point of removing one is usually "stop selling this",
 * which is reversible and should stay that way. The storefront, the sitemap and the Google feed
 * all read `published`, so archiving removes it from every one of them.
 */
async function setStatus(
  body: Record<string, any>,
  action: "archive" | "restore",
  productService: any,
  manager: EntityManager
): Promise<{ id: string; status: string }> {
  const id = String(body.productId ?? "")
  if (!id) throw new Error("productId is required.")
  await assertOurs(manager, id)

  const status = action === "archive" ? "rejected" : "published"
  await productService.withTransaction(manager).update(id, { status })
  return { id, status }
}

/**
 * The gallery and the thumbnail together.
 *
 * Medusa keeps them separate — `thumbnail` is what listings, the sitemap, the Merchant feed and
 * the social preview read, `images` is the gallery on the product page — and they drift apart the
 * moment they are set independently. The first image is the thumbnail unless one is named, so
 * reordering in the screen does the obvious thing.
 *
 * An empty list is allowed: it is how a wrong photograph gets removed. It does mean the product
 * leaves the Merchant feed, which the screen says before it happens.
 */
async function setImages(
  body: Record<string, any>,
  productService: any,
  manager: EntityManager
): Promise<{ id: string; count: number }> {
  const id = String(body.productId ?? "")
  if (!id) throw new Error("productId is required.")
  await assertOurs(manager, id)

  const urls: string[] = Array.isArray(body.images)
    ? body.images.map((u: unknown) => String(u)).filter((u: string) => /^https?:\/\//.test(u))
    : []

  const thumbnail =
    typeof body.thumbnail === "string" && /^https?:\/\//.test(body.thumbnail)
      ? body.thumbnail
      : urls[0] ?? null

  await productService.withTransaction(manager).update(id, { images: urls, thumbnail })
  return { id, count: urls.length }
}

/**
 * The INR price of one variant.
 *
 * Written against product_variant_money_amount, which is where this Medusa version links a variant
 * to its amounts — money_amount has no variant_id column, and assuming it does is a mistake this
 * code made once already.
 *
 * Only the default price is touched: a row with a price_list_id is a sale or a customer-group
 * override, and quietly rewriting one from a product screen would change a promotion nobody was
 * looking at.
 */
async function setPrice(
  body: Record<string, any>,
  manager: EntityManager
): Promise<{ variantId: string; amount: number }> {
  const variantId = String(body.variantId ?? "")
  if (!variantId) throw new Error("variantId is required.")

  const rupees = Number(body.priceRupees)
  if (!Number.isFinite(rupees) || rupees <= 0) throw new Error("Price must be above zero.")
  const amount = Math.round(rupees * 100)

  const owner = await manager.query(
    `SELECT product_id FROM product_variant WHERE id = $1 AND deleted_at IS NULL`,
    [variantId]
  )
  if (!owner.length) throw new Error("That variant does not exist.")
  await assertOurs(manager, owner[0].product_id)

  await manager.transaction(async (tm) => {
    const existing = await tm.query(
      `SELECT ma.id
         FROM product_variant_money_amount pvma
         JOIN money_amount ma ON ma.id = pvma.money_amount_id
        WHERE pvma.variant_id = $1 AND pvma.deleted_at IS NULL
          AND ma.currency_code = 'inr' AND ma.deleted_at IS NULL
          AND ma.price_list_id IS NULL
        LIMIT 1`,
      [variantId]
    )

    if (existing.length) {
      await tm.query(`UPDATE money_amount SET amount = $2, updated_at = now() WHERE id = $1`, [
        existing[0].id,
        amount,
      ])
      return
    }

    /* No default INR price yet — the state the list screen flags as "cannot be added to a cart". */
    const maId = `ma_${cuid()}`
    await tm.query(
      `INSERT INTO money_amount (id, currency_code, amount, created_at, updated_at)
       VALUES ($1, 'inr', $2, now(), now())`,
      [maId, amount]
    )
    await tm.query(
      `INSERT INTO product_variant_money_amount (id, money_amount_id, variant_id, created_at, updated_at)
       VALUES ($1, $2, $3, now(), now())`,
      [`pvma_${cuid()}`, maId, variantId]
    )
  })

  return { variantId, amount }
}

/* ── Sizes and packed weight ────────────────────────────────────────────────────────────────── */

/** Packed weight in grams, as Medusa stores it on the variant: what the parcel weighs, not the net fill. */
export function parseWeightGrams(raw: unknown): number | null {
  const text = String(raw ?? "").trim()
  if (text === "") return null
  const grams = Number(text)
  if (!Number.isFinite(grams) || !Number.isInteger(grams) || grams <= 0 || grams > 50000) {
    throw new Error("Packed weight must be a whole number of grams between 1 and 50000.")
  }
  return grams
}

/**
 * A second (or further) size of an existing product, through Medusa's own variant service so its
 * events fire exactly as an admin-created size would.
 *
 * The size gets a SKU and a default INR price at once, because the Merchant feed holds back a size
 * without either and the cart cannot sell one without a price. Stock tracking copies the product's
 * existing sizes, so a new size never quietly behaves differently from its siblings; a tracked size
 * starts with the stock given here (0 by default, which reads as out of stock until stock is added).
 * The product's status is not touched: a size added to a draft stays draft.
 */
async function addVariant(
  req: MedusaRequest,
  body: Record<string, any>,
  productService: any,
  manager: EntityManager
): Promise<{ id: string; variantId: string }> {
  const id = String(body.productId ?? "")
  if (!id) throw new Error("productId is required.")
  await assertOurs(manager, id)

  const title = String(body.title ?? "").trim()
  if (!title) throw new Error("Name the size, e.g. “250 g Refill”.")
  if (title.length > 80) throw new Error("Keep the size name under 80 characters.")

  const sku = String(body.sku ?? "").trim()
  if (!sku) throw new Error("A SKU is required. Google Shopping leaves out a size without one.")
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(sku)) {
    throw new Error("A SKU is 2–64 letters, digits, dots, hyphens or underscores.")
  }

  const rupees = Number(body.priceRupees)
  if (!Number.isFinite(rupees) || rupees <= 0) throw new Error("A price in rupees is required, and must be above zero.")

  const weight = parseWeightGrams(body.weightGrams)

  const stockText = String(body.stock ?? "").trim()
  const stock = stockText === "" ? 0 : Number(stockText)
  if (!Number.isInteger(stock) || stock < 0 || stock > 1000000) throw new Error("Stock must be a whole number, 0 or more.")

  const skuClash = await manager.query(
    `SELECT 1 FROM product_variant WHERE lower(sku) = lower($1) AND deleted_at IS NULL LIMIT 1`,
    [sku]
  )
  if (skuClash.length) throw new Error(`The SKU “${sku}” is already used by another size.`)

  const product = await productService.withTransaction(manager).retrieve(id, { relations: ["options", "variants"] })
  const variants: any[] = (product.variants ?? []).filter((v: any) => !v.deleted_at)
  if (variants.some((v) => String(v.title ?? "").trim().toLowerCase() === title.toLowerCase())) {
    throw new Error(`This product already has a size called “${title}”.`)
  }
  const optionId = product.options?.[0]?.id
  if (!optionId) throw new Error("This product has no size option to add to. Add the first size in Medusa’s admin.")
  if ((product.options ?? []).length > 1) {
    throw new Error("This product varies along more than one option; add sizes in Medusa’s admin.")
  }

  const sibling = variants[0]
  const manageInventory = sibling ? sibling.manage_inventory !== false : false
  const productVariantService: any = req.scope.resolve("productVariantService")

  const created = await manager.transaction(async (tm) =>
    productVariantService.withTransaction(tm).create(id, {
      title,
      sku,
      manage_inventory: manageInventory,
      allow_backorder: sibling ? Boolean(sibling.allow_backorder) : false,
      inventory_quantity: manageInventory ? stock : 0,
      variant_rank: variants.length,
      ...(weight === null ? {} : { weight }),
      options: [{ option_id: optionId, value: title }],
      prices: [{ currency_code: "inr", amount: Math.round(rupees * 100) }],
    })
  )

  return { id, variantId: created.id }
}

/** The packed (shipping) weight of one size, or clear it with an empty value. */
async function setWeight(
  req: MedusaRequest,
  body: Record<string, any>,
  manager: EntityManager
): Promise<{ variantId: string; weight: number | null }> {
  const variantId = String(body.variantId ?? "")
  if (!variantId) throw new Error("variantId is required.")
  const weight = parseWeightGrams(body.weightGrams)

  const owner = await manager.query(
    `SELECT product_id FROM product_variant WHERE id = $1 AND deleted_at IS NULL`,
    [variantId]
  )
  if (!owner.length) throw new Error("That variant does not exist.")
  await assertOurs(manager, owner[0].product_id)

  const productVariantService: any = req.scope.resolve("productVariantService")
  await manager.transaction(async (tm) => productVariantService.withTransaction(tm).update(variantId, { weight }))
  return { variantId, weight }
}

/**
 * Stock for one size (added 14 Dec 2026). Until then OPS could set stock only when adding a new
 * size, and only on a product that already tracked it, so a size created in OPS sat at 0 with
 * tracking off and the product page showed "Out of Stock". Setting a number turns tracking on, so
 * the number is what the site shows; the checkout does not reduce it (own ordering pipeline).
 */
async function setStock(
  req: MedusaRequest,
  body: Record<string, any>,
  manager: EntityManager
): Promise<{ variantId: string; stock: number }> {
  const variantId = String(body.variantId ?? "")
  if (!variantId) throw new Error("variantId is required.")
  const raw = String(body.stock ?? "").trim()
  const stock = Number(raw)
  if (!raw || !Number.isInteger(stock) || stock < 0 || stock > 1_000_000) {
    throw new Error("Stock must be a whole number from 0 to 1,000,000.")
  }

  const owner = await manager.query(
    `SELECT product_id FROM product_variant WHERE id = $1 AND deleted_at IS NULL`,
    [variantId]
  )
  if (!owner.length) throw new Error("That variant does not exist.")
  await assertOurs(manager, owner[0].product_id)

  /**
   * Once Stock tracking is on (Phase 1A), physical stock changes only through pranajiva.stock_move, so
   * every change has a reason, a person and a place in the movement history. Setting a number here is
   * then an adjustment and needs the stock permission. Off, it is exactly what it was before.
   */
  if (await switchOn("stock", getOrdersDbPool())) {
    const actor = await requirePermission(String(body.actorEmail ?? ""), "stock.adjust")
    const pool = getOrdersDbPool()
    const client = await pool.connect()
    try {
      await client.query("BEGIN")
      const cur = await client.query(
        `SELECT GREATEST(COALESCE(inventory_quantity, 0), 0) AS q FROM product_variant WHERE id = $1 FOR UPDATE`,
        [variantId]
      )
      const delta = stock - Number(cur.rows[0]?.q ?? 0)
      if (delta !== 0) {
        await client.query(`SELECT pranajiva.stock_move($1, $2, 'adjustment', 'products_screen', NULL, $3, $4, $5)`, [
          variantId, delta, `products:${variantId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
          "Set on the Products screen", actor,
        ])
        await audit(client, actor, "stock.adjust", { kind: "variant", id: variantId }, { delta, setTo: stock, via: "products" })
      }
      await client.query(`UPDATE product_variant SET manage_inventory = TRUE WHERE id = $1`, [variantId])
      await client.query("COMMIT")
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {})
      throw e
    } finally {
      client.release()
    }
    return { variantId, stock }
  }

  const productVariantService: any = req.scope.resolve("productVariantService")
  await manager.transaction(async (tm) =>
    productVariantService.withTransaction(tm).update(variantId, { inventory_quantity: stock, manage_inventory: true })
  )
  return { variantId, stock }
}

/** Medusa ids are prefixed ULID-ish strings; this only has to be unique and collision-safe. */
function cuid(): string {
  return (
    Date.now().toString(36).toUpperCase() +
    Math.random().toString(36).slice(2, 12).toUpperCase()
  )
}
