# Phase 2B rollback — homepage management and hamper contents

Released 17 Dec 2026. Commits before this release: backend 32b2985, OPS 1ba2116, storefront 970d7e4.

## What the release adds

Five new tables in the `pranajiva` schema:

- `homepage_versions`
- `homepage_changes`
- `hamper_items`
- `hamper_controls`
- `hamper_changes`

The migration is `PranajivaHomepageHampers1733300000000`. Its SQL is in `src/services/pranajiva/homepage-migration-sql.ts`.

It does not change any existing table. On a restored copy of the production database, all 114 existing tables had identical row hashes before and after. Running it a second time changed nothing.

## Backup taken before release

- Server: `~/backups/pranajiva_db-pre-phase2b-20261217T040833Z.dump` (7,863,205 bytes).
- sha256: `9a61d3b0c35bb66d1845adc230a072e451cc0b0e75b28e01a75777ead20cbb3f`.
- Format: `pg_dump --format=custom --no-owner`.
- The backup was test-restored locally: 36 products, 49 variants and 185 migration rows.

## Roll back, least drastic first

1. **Storefront only.** Redeploy storefront 970d7e4. The old homepage never reads the new endpoints.
2. **OPS only.** Redeploy OPS 1ba2116. The Homepage and Hamper contents screens disappear, and nothing else changes.
3. **Backend code.** Redeploy the previous image using the rollback tag noted in DEPLOYED.md for this release, with `SKIP_MIGRATIONS=1`. The new tables can stay; nothing old reads them.
4. **Remove the tables.** Only if they must go. Inside the backend container, run `npx medusa migrations revert`. Its `down()` drops only the five tables listed above. Any saved homepage drafts and hamper contents are lost.
5. **Full restore.** Last resort, and it loses every order and change made since 04:08 UTC on 17 Dec:
   `pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" ~/backups/pranajiva_db-pre-phase2b-20261217T040833Z.dump`

## If the homepage service fails

The storefront does not need any of this to render:

- No version published (404): it uses the built-in homepage.
- Error or timeout: it keeps the last good copy, or falls back to the built-in homepage.

Hamper savings stay hidden unless someone switches them on per hamper in OPS. They also stay hidden when any product in the hamper is:

- sold out,
- unpriced,
- unpublished,
- or mapped to a pack that no longer exists.
