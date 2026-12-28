import type { Pool, PoolClient } from "pg"

type Q = Pick<Pool | PoolClient, "query">

/**
 * The photo of one size, for the pictures the backend freezes onto cart lines and offer gifts (and so
 * checkout, order confirmations and OPS). Same rule as the storefront's `variantImage`
 * (Pranajiva-FrontStore src/lib/product-facts.ts), which the product page and Merchant feed use: the
 * catalogue names pack shots by pack and quantity ("refill-250g-front.png", "jar-100g-front.png"), and a
 * shot of several packs ("jar-and-refill.png") never qualifies.
 *
 * Unlike the storefront version, no match returns null so callers keep the product thumbnail — exactly
 * what they showed before — for every product whose photos are not named by pack.
 */
export function packShot(images: string[], variantTitle: string | null | undefined): string | null {
  const t = variantTitle ?? ""
  const qty = t.match(/(\d+(?:\.\d+)?)\s*(kg|g|ml|l)\b/i)
  const pack = t.toLowerCase().match(/\b(jar|refill|pouch|bottle|box)\b/)?.[1]
  if (!qty || !pack) return null
  const compact = `${qty[1]}${qty[2]}`.toLowerCase()
  const file = (u: string) => (u.split("/").pop() ?? "").toLowerCase()
  return images.find((u) => file(u).includes(compact) && file(u).includes(pack) && !file(u).includes("-and-")) ?? null
}

/** Per variant id: its own pack shot when the product has one, else the product thumbnail. */
export async function variantThumbnails(db: Q, variantIds: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>()
  const ids = Array.from(new Set(variantIds.filter(Boolean)))
  if (!ids.length) return out
  /* A picture must never stop a cart: if the lookup fails, callers keep the product thumbnail. */
  const { rows } = await db.query(
    `SELECT v.id, v.title, p.thumbnail,
            COALESCE((SELECT array_agg(i.url ORDER BY i.created_at, i.id)
                        FROM product_images pi JOIN image i ON i.id = pi.image_id
                       WHERE pi.product_id = p.id AND i.deleted_at IS NULL), '{}') AS images
       FROM product_variant v JOIN product p ON p.id = v.product_id
      WHERE v.id = ANY($1::text[])`,
    [ids]
  ).catch((e) => {
    console.warn("[variant-image]", e instanceof Error ? e.message : e)
    return { rows: [] as any[] }
  })
  /* The thumbnail is tried first, so a size it already shows correctly keeps exactly the same picture. */
  for (const r of rows) {
    const candidates = [r.thumbnail, ...(r.images ?? [])].filter((u): u is string => typeof u === "string" && u !== "")
    out.set(r.id, packShot(candidates, r.title) ?? r.thumbnail ?? null)
  }
  return out
}
