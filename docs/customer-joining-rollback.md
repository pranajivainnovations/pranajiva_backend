# Customer joining record: release and rollback (22 Dec 2026)

## What it adds
- Migration `CustomerJoining1733500000000`: schema `crm`, tables `crm.customer_joining` (one row per
  customer) and `crm.customer_brand_first_seen` (one row per customer and brand), then a one-off backfill.
- Job `customer-joining` (minute 21 every hour) keeps both tables current.
- The sign-in log purge (`purgeExpiredAttempts`) now copies first, in the same transaction; if the copy
  fails nothing is deleted. Log retention itself is unchanged (90 days).
- No mobile numbers, codes or provider replies are copied. Rows are deleted with the customer.

## Rules
- `joining_brand` is set only when confirmed: a verified sign-in on that brand within 10 minutes of the
  account being created. Otherwise it stays empty and `earliest_observed_*` says what was seen first
  (sign-in, order, sample request, AI Studio, newsletter, notifications, referral). `unknown` = nothing on record.
- Values only move earlier or to stronger evidence; a later run never overwrites what was recorded.

## Rehearsal on the restored backup
Backup `~/backups/pranajiva_db-pre-joining-20261221T194859Z.dump` (8,168,020 bytes, 312 tables with data),
sha256 adaf006752b45338f959cfdd0adc7a8dbaef3178edc2e6bf1ee95bb84fe16e33, copied locally (checksum matches)
and restored into a throwaway postgres:15.
- Before: customers 143, sign-in rows 269, orders 16, sample requests 107. After up: identical; tables +2.
- Joining: 135 confirmed (PranaJiva 125, CrossFriend 10), 5 earliest observed only (AI Studio 4, order 1),
  3 unknown. First verified sign-in kept for 137 customers.
- Second run changed nothing (row hash identical). Down removed both tables; existing counts unchanged; re-up OK.

## Rollback, least drastic first
1. Stop only the job: the tables are harmless on their own; redeploy the previous image
   (`pranajiva-backend:rollback-<sha>` tagged by deploy.sh). The previous code never reads `crm`.
2. Remove the tables: `npx medusa migrations revert` for this migration only, or run
   `DROP TABLE crm.customer_brand_first_seen; DROP TABLE crm.customer_joining;`. Nothing else references them.
3. Full restore from the backup above (only if something unrelated went wrong).
