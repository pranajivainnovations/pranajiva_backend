# SMS guard and Customers rollback

Released 20 Dec 2026. Commits before this release: backend 8156263, OPS 03f76b4, storefront d7b0b97.

## What the release adds

Migration `OtpGuard1733400000000` (SQL in `src/services/messaging/otp-guard-sql.ts`):

- column `crossfriend.otp_attempts.purpose`, default `login`
- tables `crossfriend.otp_guard_settings` and `crossfriend.otp_alerts`

On a restored copy of production, all 310 existing tables were identical before and after. A second run changed nothing, the previous backend's insert still worked, and `down()` returned the database to exactly where it started. The Customers screens have no tables of their own.

## Backup taken before release

- Server: `~/backups/pranajiva_db-pre-smsguard-20261220T181400Z.dump` (8,008,389 bytes), restored locally to test it.
- sha256: `1104058a73fa9f73c5c7ab5462b1bca73687933f8910afca954b2958a1681603`

## Roll back, least drastic first

1. **Storefront:** start the image tagged `pranajiva-storefront:rollback-d7b0b97`. The sample page then asks for ordinary sign-in codes again.
2. **OPS:** start `pranajiva-ops:rollback-03f76b4`. The Customers tab and SMS alerts disappear.
3. **Backend:** start `pranajiva-backend:rollback-8156263`. The new column and tables can stay; the old code ignores them.
4. **Remove the tables:** `npx medusa migrations revert` in the NEW backend image, after step 3. Alerts and limits are lost.
5. **Full restore:** last resort. It loses every order and sign-up since 18:14 UTC on 20 Dec.
