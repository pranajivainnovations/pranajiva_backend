# Offers and stock rollback (Phase 1 + 1A)

Released 25 Dec 2026. Commits before this release: backend 4cf40c1, OPS 71f1407, PranaJiva storefront d3b17c3.

## What the release adds

Migration `OffersAndStock1733900000000`:

- New schemas `offers` (campaigns, versions, redemptions, cart choices, events) and `ops_auth` (permission grants, audit log).
- New `pranajiva` tables for feature switches, stock movements, variant controls, packaging, counts and quarantine, plus the functions `stock_move` and `estimate_unit_cost`.
- New nullable or defaulted columns on `orders.orders` (`discount_paise`) and `orders.order_items` (list price, discount, free flag, campaign, cost snapshot). The order totals check now includes `discount_paise`.
- New columns on raw materials and production settings and on batch lines.

Both feature switches (`pranajiva.feature_switches`: offers, stock) are created OFF. While both are off, checkout, stock and Production behave as before.

On a restored copy of the production backup, the migration took 0.15 s. Variants (43 rows, 10,085 units) and products were identical afterwards. Orders were identical on every existing column.

## Backup taken before release

- Server: `~/backups/pranajiva_db-pre-offers-stock-20261225T022327Z.dump` (8,317,938 bytes, 325 TABLE DATA entries).
- sha256: `5a7062909c1390f40d65022e9e0d2ebd3002ac4792d36cc7e8bdcffb1eac77ec`.
- Format: `pg_dump --format=custom --no-owner`.

## Roll back, least drastic first

1. **Switch off.** In OPS, go to Shop → Stock and turn Offers and Stock off. Live campaigns stop showing, and past orders keep their lines.
2. **Storefront only.** Redeploy PranaJiva storefront d3b17c3. The website stops calling the offers endpoints.
3. **OPS only.** Redeploy OPS 71f1407.
4. **Backend code.** Redeploy the previous image using the rollback tag in DEPLOYED.md, with `SKIP_MIGRATIONS=1`. The new tables and columns can stay; old code ignores them.
5. **Remove the schema changes.** This only works while nothing has been redeemed or moved. Inside the backend container, run `npx medusa migrations revert`. `down()` refuses once offers or stock have been used.
6. **Full restore.** Last resort, and it loses every order since 02:23 UTC on 25 Dec:
   `pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" ~/backups/pranajiva_db-pre-offers-stock-20261225T022327Z.dump`
