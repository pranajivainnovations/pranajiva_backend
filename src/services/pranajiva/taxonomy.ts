import type { EntityManager } from "typeorm"

/**
 * The PranaJiva taxonomy as the storefront reads it (switch-over, 14 Dec 2026).
 *
 * OPS owns every decision (crossfriend-ops /pranajiva/taxonomy, tables from migration
 * PranajivaTaxonomy1733100000000). This is the public, read-only side: what pranajiva.in renders its
 * pillar pages, breadcrumbs, sitemap, llms.txt and analytics labels from.
 *
 * Only what a visitor may see: active pillars and sub-groups, pairings where both are active, and
 * placements of published PranaJiva products inside those pairings. Drafts, retired shelves and who
 * changed what stay in OPS.
 */

export interface PublicPillar {
  /** Permanent database id. Never changes, even when OPS renames the pillar or its web address. */
  id: string
  slug: string
  name: string
  tagline: string | null
  description: string | null
  icon: string | null
  bannerUrl: string | null
  seoTitle: string | null
  seoDescription: string | null
  order: number
  showOnHomepage: boolean
  showInNav: boolean
  updatedAt: string
}

export interface PublicSubgroup {
  slug: string
  name: string
  description: string | null
  icon: string | null
  thumbnailUrl: string | null
  seoTitle: string | null
  seoDescription: string | null
  order: number
  updatedAt: string
}

export interface PublicPair {
  pillar: string
  subgroup: string
  order: number
}

export interface PublicPlacement {
  productId: string
  handle: string
  pillar: string
  subgroup: string
  home: boolean
  order: number
  updatedAt: string
}

export interface PublicTaxonomy {
  pillars: PublicPillar[]
  subgroups: PublicSubgroup[]
  pairs: PublicPair[]
  placements: PublicPlacement[]
  asOf: string
}

const BRAND = `(COALESCE(p.metadata->>'brand', '') = 'pranajiva' OR COALESCE(pc.metadata->>'brand', '') = 'pranajiva')`

const iso = (v: unknown) => new Date(v as string).toISOString()

export async function taxonomyReady(manager: EntityManager): Promise<boolean> {
  const r = await manager.query(`SELECT to_regclass('pranajiva.product_placements')::text AS t`)
  return Boolean(r[0]?.t)
}

export async function publicTaxonomy(manager: EntityManager): Promise<PublicTaxonomy> {
  const pillars: any[] = await manager.query(
    `SELECT id, slug, name, tagline, description, icon, banner_url, seo_title, seo_description,
            display_order, show_on_homepage, show_in_nav, updated_at
       FROM pranajiva.taxonomy_pillars
      WHERE is_active
      ORDER BY display_order, name`
  )
  const subgroups: any[] = await manager.query(
    `SELECT slug, name, description, icon, thumbnail_url, seo_title, seo_description, display_order, updated_at
       FROM pranajiva.taxonomy_subgroups
      WHERE is_active
      ORDER BY display_order, name`
  )
  const pairs: any[] = await manager.query(
    `SELECT tp.slug AS pillar, ts.slug AS subgroup, x.display_order
       FROM pranajiva.taxonomy_pairs x
       JOIN pranajiva.taxonomy_pillars tp ON tp.id = x.pillar_id AND tp.is_active
       JOIN pranajiva.taxonomy_subgroups ts ON ts.id = x.subgroup_id AND ts.is_active
      ORDER BY tp.display_order, x.display_order, ts.display_order, ts.name`
  )
  const placements: any[] = await manager.query(
    `SELECT p.id AS product_id, p.handle, tp.slug AS pillar, ts.slug AS subgroup, pl.is_home,
            pl.display_order, pl.updated_at
       FROM pranajiva.product_placements pl
       JOIN product p ON p.id = pl.product_id AND p.deleted_at IS NULL AND p.status = 'published'
       LEFT JOIN product_collection pc ON pc.id = p.collection_id
       JOIN pranajiva.taxonomy_pillars tp ON tp.id = pl.pillar_id AND tp.is_active
       JOIN pranajiva.taxonomy_subgroups ts ON ts.id = pl.subgroup_id AND ts.is_active
      WHERE ${BRAND}
      ORDER BY tp.display_order, ts.display_order, pl.is_home DESC, pl.display_order, p.handle`
  )

  return {
    pillars: pillars.map((r) => ({
      id: String(r.id),
      slug: r.slug,
      name: r.name,
      tagline: r.tagline ?? null,
      description: r.description ?? null,
      icon: r.icon ?? null,
      bannerUrl: r.banner_url ?? null,
      seoTitle: r.seo_title ?? null,
      seoDescription: r.seo_description ?? null,
      order: Number(r.display_order) || 0,
      showOnHomepage: Boolean(r.show_on_homepage),
      showInNav: Boolean(r.show_in_nav),
      updatedAt: iso(r.updated_at),
    })),
    subgroups: subgroups.map((r) => ({
      slug: r.slug,
      name: r.name,
      description: r.description ?? null,
      icon: r.icon ?? null,
      thumbnailUrl: r.thumbnail_url ?? null,
      seoTitle: r.seo_title ?? null,
      seoDescription: r.seo_description ?? null,
      order: Number(r.display_order) || 0,
      updatedAt: iso(r.updated_at),
    })),
    pairs: pairs.map((r) => ({ pillar: r.pillar, subgroup: r.subgroup, order: Number(r.display_order) || 0 })),
    placements: placements.map((r) => ({
      productId: r.product_id,
      handle: r.handle,
      pillar: r.pillar,
      subgroup: r.subgroup,
      home: Boolean(r.is_home),
      order: Number(r.display_order) || 0,
      updatedAt: iso(r.updated_at),
    })),
    asOf: new Date().toISOString(),
  }
}
