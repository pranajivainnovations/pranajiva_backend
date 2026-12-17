import type { EntityManager } from "typeorm"

/**
 * The PranaJiva homepage document (Phase 2B). OPS writes pranajiva.homepage_versions directly and
 * owns the rules (crossfriend-ops src/lib/pranajiva/homepage.ts); this file only serves what was
 * saved. Products are referenced by handle and articles by slug: prices, stock and ingredients are
 * read live by the storefront, never copied here.
 */

export interface PublicHomepage {
  id: string
  state: "draft" | "published" | "archived"
  publishedAt: string | null
  config: Record<string, unknown>
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function homepageReady(manager: EntityManager): Promise<boolean> {
  const r = await manager.query(`SELECT to_regclass('pranajiva.homepage_versions')::text AS t`)
  return Boolean(r[0]?.t)
}

/**
 * The published homepage, or — with a version id — that exact version, for previewing a draft on
 * the site before publishing it. An unpublished version is served only with its preview token and
 * only until the token expires (OPS issues it on save; 14 days). The published version needs none,
 * since it is the live page anyway.
 */
export async function publicHomepage(
  manager: EntityManager,
  versionId?: string | null,
  token?: string | null
): Promise<PublicHomepage | null> {
  if (versionId && !UUID_RE.test(versionId)) return null
  const rows: any[] = versionId
    ? await manager.query(
        `SELECT id, state, published_at, config FROM pranajiva.homepage_versions
          WHERE id = $1
            AND (state = 'published'
                 OR (preview_token IS NOT NULL AND preview_token = $2 AND preview_expires_at > NOW()))`,
        [versionId, token ?? ""]
      )
    : await manager.query(
        `SELECT id, state, published_at, config FROM pranajiva.homepage_versions WHERE state = 'published' LIMIT 1`
      )
  const r = rows[0]
  if (!r) return null
  return {
    id: String(r.id),
    state: r.state,
    publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
    config: r.config ?? {},
  }
}
