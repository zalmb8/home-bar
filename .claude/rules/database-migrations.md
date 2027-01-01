---
paths:
  - "src/db/**"
  - "drizzle/**"
  - "scripts/migrate*"
  - "scripts/backup-raw.sh"
  - "src/modules/media/export-service.ts"
  - "drizzle.config.ts"
---

# Database and migration invariants

Target: PostgreSQL 18 with `pg_trgm` and ICU (`en-x-icu`). Schema: `src/db/schema/*.ts`. Config: `drizzle.config.ts`.

## Generating
- After editing `src/db/schema/*.ts`, MUST run `npm run db:generate`.
- MUST commit the schema, the generated SQL and `drizzle/meta/` (snapshot and `_journal.json`) together.
- Parallel branches MUST NOT merge migrations generated from the same base. Rebase, drop your generated migration, regenerate.
- MUST NOT edit a migration already on `main`; add a new one.
- Drizzle cannot express these hand-added statements. MUST keep them if you regenerate the migration that holds them:
  - the `pg_trgm` extension and `DEFERRABLE INITIALLY DEFERRED` on `cocktail_photos_cocktail_display_order_uniq`, and re-add `DEFERRABLE INITIALLY DEFERRED` in any new migration that recreates that constraint
  - the `promotion_mode_settings` singleton seed
  - the `catalog_feature_settings` singleton seed
- `scripts/migrate.ts` (the pre-deploy runner) MUST keep its advisory lock and bounded timeouts, and log error codes only.

## Invariants to preserve
- Composite foreign key `recipe_items_pinned_bottle_fk`: a pinned bottle belongs to the item's ingredient.
- Partial unique index `cocktail_photos_one_hero_per_cocktail_uniq`: one Hero Photo per cocktail.
- `ON DELETE RESTRICT` on review and retained moderation hide authors, and on referenced ingredients and pinned bottles.
- `CHECK` constraints (lengths, enums, singletons, hash sizes). MUST NOT drop or loosen one to make a write pass.
- Code maps races by constraint name. MUST NOT rename constraints casually.

## Exports and backups
- Portable exports (`scripts/backup-raw.sh`, `src/modules/media/export-service.ts`) MUST NOT select `user_profiles.verified_email`.
- They MUST NOT include credential, secret or operational tables: `user_sessions`, `guest_access_policy`, `promotion_display_sessions`, `display_pairing_codes`, `api_tokens`, `rate_limit_buckets`, `idempotency_keys`, `media_deletion_outbox`, `printed_guest_codes`.
- `review_hides.hidden_by_api_token_id` MUST be `NULL` in `backup-raw.sh` and omitted from the portable export (`export-service.ts`).
- A new or changed table MUST be checked against both export paths.

## Verify
- `npm run db:generate` reports no further changes.
- `npm run db:migrate` (with `DATABASE_URL` set), `npm run typecheck`, `npm run build`, then `npm run test:integration` against a `_test` database (see `README.md`).
