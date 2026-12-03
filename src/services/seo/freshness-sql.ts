/**
 * Sprint 3E — content freshness (migration 1731300000000): the dates a page declares in its own
 * structured data, kept from the existing daily crawl. "Declared" — a page can claim a date its
 * content does not reflect; the freshness report sets it beside the observed content changes.
 */
export const SEO_FRESHNESS_SQL = `
ALTER TABLE seo.pages ADD COLUMN IF NOT EXISTS declared_modified TIMESTAMPTZ;
ALTER TABLE seo.pages ADD COLUMN IF NOT EXISTS declared_published TIMESTAMPTZ;
`
