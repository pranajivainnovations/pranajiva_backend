/**
 * Sprint 3C/3E — what the existing daily crawl already reads, now kept (migration 1731100000000).
 *
 *   seo.pages.headings / text_excerpt / content_sha256
 *       h1–h3 text, the first 3,000 characters of the main content, and a hash of the whole main
 *       text — for matching AI questions and search queries to pages (3C). Same pages, same fetches.
 *   seo.page_versions
 *       one row per page and distinct content: first and last seen. A new row is a real content
 *       change; the same text crawled again only moves last_seen_at (3E freshness).
 */
export const SEO_PAGE_CONTENT_SQL = `
ALTER TABLE seo.pages ADD COLUMN IF NOT EXISTS headings TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE seo.pages ADD COLUMN IF NOT EXISTS text_excerpt TEXT;
ALTER TABLE seo.pages ADD COLUMN IF NOT EXISTS content_sha256 CHAR(64);

CREATE TABLE IF NOT EXISTS seo.page_versions (
  site_id UUID NOT NULL REFERENCES seo.sites(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  content_sha256 CHAR(64) NOT NULL,
  title TEXT,
  words INTEGER,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, url, content_sha256)
);
CREATE INDEX IF NOT EXISTS seo_page_versions_url_idx ON seo.page_versions (site_id, url, first_seen_at DESC);
`
