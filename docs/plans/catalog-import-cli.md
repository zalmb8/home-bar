# Plan: Reusable Local Catalog Import CLI

- **Resolves (partial):** #350 *(code, tests, and docs; leaves #350 open for the private local operator import run in Scope §4)*
- **Related (sibling run — do not touch):** #243 (`docs/plans/stock-and-recipe-editing.md` and UI files under `src/components/catalog/**`)
- **Status:** active
- **Created:** 2026-12-29

## Objective & Non-Goals

- **Goal:** Build a reusable, idempotent local CLI importer (`scripts/import-catalog.ts` + `scripts/catalog-import/*`) that validates a gitignored local catalog manifest and photo folder offline, supports `--dry-run`, and syncs Canonical Ingredients, Stocked Bottles, Cocktails, and Cocktail Photos through the existing `/api/v1` API using a `write`-scoped API Token (`hb_tok_*`) within API rate limits.
- **Non-Goals / Out of Scope:**
  - Adding new server-side bulk-import endpoints (use existing `/api/v1` endpoints strictly).
  - Recipe scraping, verbatim third-party book prose, or third-party photos (Domain Rule 10).
  - Importing guest reviews, user profiles, paired displays, or House Code/access policy.
  - Committing any personal recipes, bottle lists, photos, tokens, or live origins to Git (synthetic placeholders only).
  - Executing the private production import run (Scope §4 is run privately by the maintainer after these PRs merge).

## Shared Seams & Contracts

All work must follow repository public privacy hygiene (`AGENTS.md`): synthetic placeholders (`@example.com`, `bar.example.com`, synthetic image buffers) only, no absolute user paths, and no raw tokens or origins in logs, tests, or committed files.

### 1. Local Gitignored Workspace & Hygiene Guard
- Add `.local-import/` to `.gitignore`.
- Add `.local-import` to `SKIPPED_DIRS` in [`scripts/check-docs.mjs`](../../scripts/check-docs.mjs).
- Add `/^\.local-import\//` to `FORBIDDEN_FILENAMES` in [`tests/foundation/repo-hygiene.test.ts`](../../tests/foundation/repo-hygiene.test.ts).

### 2. Manifest Schema & Offline Preflight (`scripts/catalog-import/schema.ts`, `scripts/catalog-import/preflight.ts`)
Aligned with [`src/db/schema/catalog.ts`](../../src/db/schema/catalog.ts), [`src/modules/catalog/openapi-catalog-write.ts`](../../src/modules/catalog/openapi-catalog-write.ts), [`src/modules/catalog/openapi-catalog-photos.ts`](../../src/modules/catalog/openapi-catalog-photos.ts), and [`src/modules/media/photo-pipeline.ts`](../../src/modules/media/photo-pipeline.ts).

- **Normalization helper:** `normalizeCatalogKey(value: string): string` = `value.trim().toLowerCase()` (matching PostgreSQL `LOWER(BTRIM(...))`).
- **Text constraints:** Trim Unicode whitespace, reject NUL (`\0`) and unpaired UTF-16 surrogates (`/\p{Surrogate}/u`), and measure lengths in Unicode code points (`[...value].length`). Empty optional strings normalize to `null`.
- **Top-level manifest (`z.strictObject`):**
  - `version`: literal `1`
  - `ingredients`: array of strict objects:
    - `name`: `1..100` code points
    - `category`: `INGREDIENT_CATEGORIES`
    - `inStock`: optional `boolean` (**must be omitted** when `bottles` is non-empty, per Domain Rule 2)
    - `bottles`: optional array (default `[]`) of strict objects: `brandName` (`1..120`), `inStock` (`boolean`, default `true`), `note` (optional nullable `0..200`)
  - `cocktails`: array of strict objects:
    - `name`: `1..120` code points
    - `description`: optional nullable `0..500`
    - `preparationSteps`: `1..30` non-empty strings (`1..500` each)
    - `preparationNotes`: optional nullable `0..1000`
    - `attribution`: optional nullable `0..200`
    - `baseSpirit`: optional nullable trimmed lowercased `0..50`
    - `flavorProfiles`: optional array (`<= 10`, deduplicated trimmed lowercased `1..40`, default `[]`)
    - `tags`: optional array (`<= 15`, deduplicated trimmed lowercased `1..40`, default `[]`)
    - `recipeItems`: `1..50` strict objects:
      - `ingredient`: trimmed non-empty string (`1..100`, resolved by normalized name)
      - `pinnedBottle`: optional nullable trimmed string (`0..120`, resolved by normalized `brandName` under that ingredient)
      - `quantity`: finite number in `[0.001, 9999.999]` or `null` (default `null`; `null` allowed only when `unit.toLowerCase()` is in `UNMEASURED_UNITS`)
      - `unit`: trimmed non-empty string (`1..32`)
      - `preparationNote`: optional nullable `0..150`
      - `isRequired`: `boolean` (default `true`)
      - `displayOrder`: optional non-negative int `<= 2_147_483_647` (defaults to 0-based index)
    - `photos`: optional array (`0..20`, default `[]`) of strict objects:
      - `file`: trimmed non-empty relative path string (no NUL, no absolute path, no `..` or symlink escape outside the base photo directory)
      - `isHero`: optional `boolean` (default `false`; at most one `isHero: true` per cocktail)
      - `displayOrder`: optional non-negative int `<= 2_000_000_000` (defaults to 0-based index)
      - `altText`: optional nullable `0..200`
- **Offline preflight (`preflightCatalogManifest`):**
  - Collects **all** schema, cross-reference, Domain Rule 2, uniqueness, and photo-file issues before returning.
  - Checks unique normalized ingredient names, unique `(ingredient, normalized brandName)` bottles, unique normalized cocktail names, unique `displayOrder` values within each cocktail's `photos`, and unique resolved photo file paths within a cocktail.
  - Verifies every `recipeItems[i].ingredient` exists in `manifest.ingredients` and every non-null `pinnedBottle` exists in that ingredient's `bottles`.
  - Verifies each local photo file exists, is a regular file within the base photo root (after `realpath`), has byte size `1..10_485_760`, matches allowed magic bytes (JPEG, still PNG — rejecting APNG `acTL`, still WebP — rejecting animated `VP8X`/bit 1 or `ANIM`, HEIC/HEIF `ftyp` with brands `heic`/`heix`/`mif1`/`msf1`/`hevc`), and returns `{ absolutePath, byteSize, mimeType, sha256 }` for each photo.

### 3. `/api/v1` Client, Pacer & Idempotency (`scripts/catalog-import/api-client.ts`)
Aligned with [`docs/security.md`](../security.md), [`src/modules/access/rate-limit.ts`](../../src/modules/access/rate-limit.ts), [`src/modules/access/idempotency.ts`](../../src/modules/access/idempotency.ts), and [`src/modules/catalog/openapi-catalog-read.ts`](../../src/modules/catalog/openapi-catalog-read.ts).

- **Configuration (`loadImportClientConfig(env)`):**
  - Reads `HOME_BAR_ORIGIN` (falls back to `APP_ORIGIN` when unset/blank) and `HOME_BAR_API_TOKEN` from environment variables only (never CLI flags).
  - Validates origin is a bare `https://` origin (allowing `http://` only for loopback `127.0.0.1`, `localhost`, or `[::1]`) with no credentials, path segments, query, or fragment; strips trailing `/`.
  - Validates token matches `hb_tok_` prefix with printable non-whitespace characters.
  - Exports `redactImportSecrets(text, secrets)` to scrub the raw token, any `hb_tok_[A-Za-z0-9_-]+` substring, and the configured origin/host from all logs and error messages.
- **Deterministic `Idempotency-Key`:**
  - `buildIdempotencyKey(scope, fingerprint)` returns `imp-v1-<scope>-<sha256-base64url>` (`<= 128` printable ASCII, `/^[\x21-\x7e]{1,128}$/`).
  - Incorporates the method, path, and canonical request fingerprint (including photo bytes + metadata for uploads) so retries replay cleanly (`201`) while changed payloads receive a distinct key and never collide (`409 IDEMPOTENCY_KEY_CONFLICT`).
- **Rate-limit pacer & retries:**
  - Token buckets matching server quotas: `read` (`120/min`, burst `30`), `write` (`30/min`, burst `10`), `photo` (`10/min`, burst `10`). Sequential execution keeps concurrent photo uploads at `1` (under server's `MAX_IN_FLIGHT_UPLOADS_PER_ACTOR = 2`).
  - Injectable `fetch`, `now`, and `sleep` for deterministic unit tests.
  - Fails fast (`ImportAuthError`) on `401` or `403` without retrying.
  - Retries `429` and `503` (and `504` / transient network errors on idempotent calls) up to a bounded retry limit, honoring numeric or HTTP-date `Retry-After` headers (clamped to `[1s, 120s]`).
- **Surface:** Paginated snapshot readers (`listAllIngredients` with `includeBottles=true`, `listAllBottles`, `listAllCocktails` with `makeableOnly=false`), `getCocktailDetail(id)`, and write/photo endpoints (`createIngredient`, `patchIngredient`, `setIngredientStock`, `createBottle`, `patchBottle`, `setBottleStock`, `createCocktail`, `replaceCocktail`, `uploadCocktailPhoto`, `patchCocktailPhoto`, `reorderCocktailPhotos`).

### 4. Local Photo State, Sync Planner & CLI (`scripts/catalog-import/state.ts`, `planner.ts`, `runner.ts`, `scripts/import-catalog.ts`)
- **Local gitignored state file (`state.ts`):**
  - Default path `<dirname(manifest)>/.import-state.json` (overridable with `--state-file`).
  - Maps `sha256(origin)` → `normalizedCocktailName` → `photoSha256` → `{ photoId, updatedAt }` (never persists raw origin or token).
  - Written atomically (`tmp` + `rename`) after each photo upload; untouched in `--dry-run`.
- **Dependency-ordered sync & diff (`planner.ts`, `runner.ts`):**
  - Default mode syncs changes (creates missing items, updates changed items, skips unchanged items); `--create-only` skips updates to existing entities.
  - **Order:**
    1. **Canonical Ingredients:** Match by `normalizeCatalogKey(name)`. Respect Domain Rule 2: never send direct `inStock` when the ingredient has bottles either in the manifest OR on the server (create new bottle-backed ingredients with `inStock: false`).
    2. **Stocked Bottles:** Match by `(ingredientId, normalizeCatalogKey(brandName))`. Create missing; update changed `brandName`/`inStock`/`note` via `PATCH /api/v1/bottles/{id}`.
    3. **Cocktails:** Resolve ingredient and pinned bottle UUIDs. Match by `normalizeCatalogKey(name)`. Fetch `GET /api/v1/cocktails/{id}` for existing matches; update changed cocktails via `PUT /api/v1/cocktails/{id}` (skip unchanged).
    4. **Cocktail Photos:** Match each manifest photo via (a) verified `photoId` from local state `(originHash, cocktailKey, sha256)`, else (b) unique normalized non-empty `altText` fallback. Safety guard: if the remote gallery is non-empty with unmatched remote photos and local state has no tracked photos for that cocktail, skip uploading unmatched manifest photos and warn instead of duplicating blindly. Upload new photos sequentially with `Idempotency-Key` and persist state immediately; reconcile `altText`, Hero designation (`PATCH`), and gallery ordering (`PUT .../order`, preserving any unmanaged remote photos at the tail so the permutation rule holds).
  - **Error handling & summary:** Fail fast on `401`/`403`; record and continue cleanly on per-item `422`/`409` errors (skipping dependent bottles/cocktails/photos whose prerequisite failed to create); print final counts (`created`, `updated`, `skipped`, `failed`) with zero leaked tokens or origins.
- **CLI (`scripts/import-catalog.ts`, `package.json` `cli:import-catalog`):**
  - Flags: `--file <path>` (required), `--dry-run`, `--create-only`, `--state-file <path>`, `--photos-dir <path>`, `--help`.
  - Rejects unknown flags and never echoes raw flag values on usage error (exit `2`).

## Wave DAG

### Wave 1 — Two Parallel Deliverables (Disjoint Files)
1. **`import-manifest-schema`** *(build tier)*
   - **Editable files:** `.gitignore`, `scripts/check-docs.mjs`, `tests/foundation/repo-hygiene.test.ts`, `scripts/catalog-import/schema.ts`, `scripts/catalog-import/preflight.ts`, `tests/catalog/import-manifest.test.ts`
   - **Out of scope:** `scripts/catalog-import/api-client.ts`, `scripts/import-catalog.ts`, `package.json`, `docs/**`, `src/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm run docs:check`, `npm test`

2. **`import-api-client`** *(build tier)*
   - **Editable files:** `scripts/catalog-import/api-client.ts`, `tests/catalog/import-api-client.test.ts`
   - **Out of scope:** `.gitignore`, `scripts/check-docs.mjs`, `scripts/catalog-import/schema.ts`, `scripts/catalog-import/preflight.ts`, `scripts/import-catalog.ts`, `package.json`, `docs/**`, `src/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm run docs:check`, `npm test`

### Wave 2 — Sync Engine & CLI (1 PR, after Wave 1 merges)
3. **`import-sync-cli`** *(build tier)*
   - **Editable files:** `scripts/catalog-import/state.ts`, `scripts/catalog-import/planner.ts`, `scripts/catalog-import/runner.ts`, `scripts/import-catalog.ts`, `package.json`, `tests/catalog/import-planner-runner.test.ts` (and minimal contract refinements in `scripts/catalog-import/schema.ts` / `api-client.ts` only if needed)
   - **Out of scope:** `docs/**`, `src/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm run docs:check`, `npm test`

### Wave 3 — Standalone Integration Tests, Living Docs & Closeout (1 PR, after Wave 2 merges)
4. **`import-integration-and-docs`** *(build tier, port budget `3310..3319`, DB prefix `homebar_imp_*`)*
   - **Editable files:** `tests/catalog/import-catalog.integration.test.ts`, `docs/operations.md`, `README.md`, delete `docs/plans/catalog-import-cli.md`
   - **Out of scope:** `src/**`, `docs/plans/stock-and-recipe-editing.md`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm run docs:check`, `npm test`, `npm run build`, `DATABASE_URL=... TEST_DATABASE_URL=... npx vitest run --project integration tests/catalog/import-catalog.integration.test.ts`

## Decision Log

- `2026-12-29`: **D1 (Re-run update policy)** — Sync changes by default (create missing, update changed, skip unchanged), with `--create-only` flag to skip existing entities.
- `2026-12-29`: **D2 (Long-term photo deduplication)** — Gitignored local state file (`.import-state.json`, keyed by origin hash + cocktail + source photo SHA-256 → server `photoId`) + `Idempotency-Key` + unique `altText` fallback + safe skip when remote gallery is non-empty and untracked.
- `2026-12-29`: **D3 (Environment variables)** — `HOME_BAR_ORIGIN` (fallback `APP_ORIGIN`) and `HOME_BAR_API_TOKEN`, read strictly from env and redacted from all output.
- `2026-12-29`: **D4 (Issue #350 closeout)** — PRs reference `Part of #350` so #350 stays open for the maintainer's private production import run (Scope §4).

## Next-Wave Notes

*(Populated by the coordinator between waves from `pr-lens-review` `Active Plan` notes; workers treat this file as read-only during parallel waves.)*

Consolidated from PR #369 and PR #370 for Wave 2.

- **Idempotency replay verification (`PR #369 DI-N1`):** Deterministic `Idempotency-Key` values replay a cached `201` for 24h per API Token even if an entity or photo was deleted or renamed in the meantime. In Wave 2, after a `POST` create, confirm returned IDs still exist (or handle 404/stale replay cleanly by retrying with an explicit distinct key) before referencing them in dependents or persisting a `photoId` to `.import-state.json`.
- **Multipart `altText` newline normalization (`PR #369 DI-N2`, `PR #370 DI-N2`):** `multipart/form-data` turns `\n` in `altText` into `\r\n`, while JSON `PATCH` preserves `\n`, which can break exact `altText` matching/diffing and push a value near 200 code points over the limit. Normalize line endings (e.g., collapse or convert `\r\n` to `\n` before diff/match, and avoid sending raw `\r\n` bloat) in Wave 2.
- **3-decimal quantity comparison (`PR #370 DI-N1`):** PostgreSQL stores `recipe_items.quantity` as `numeric(8,3)`. Round manifest quantities to 3 decimal places when diffing against server cocktail details so values like `0.3333` do not trigger unnecessary `PUT` updates on every run.
- **Server-side photo rejections (`PR #370 DI-N3`):** Photos exceeding 10,000 px per edge, 40 MP, multi-page HEIF, excess JPEG scans, or corrupt streams pass offline preflight and are refused by the server on upload. Record these as per-photo failures in Wave 2 and document the image bounds in Wave 3 (`docs/operations.md`).
- **Hero upload order & `isHero: false` (`PR #370 DI-N4`):** The server automatically designates the first uploaded photo as Hero and rejects `PATCH { isHero: false }` on the current Hero (`422`). Upload photos in `displayOrder` order when no manifest photo sets `isHero: true`, and never send `isHero: false` to a photo that is currently Hero (promote the target Hero with `{ isHero: true }` instead).
- **Omitted ingredient `inStock` (`PR #370 DI-N5`):** An omitted `inStock` (`undefined`) on a manifest ingredient must leave existing server direct stock unchanged (never coerce to `false`).
- **Single-read photo upload + digest check (`PR #370 SEC-N2`):** Read each photo file once under the `10_485_760`-byte cap, confirm its SHA-256 matches the preflight digest before uploading that exact buffer, and never log `absolutePath`.

### Wave 3 Documentation Notes (from PR #373)

- **Manifest is authoritative in default sync mode (recommend `--dry-run` first):**
  - Omitted optional cocktail fields, bottle notes and photo `altText` clear the app-side values (`DI-N4`).
  - An omitted bottle `inStock` defaults to `true`, whereas an omitted ingredient `inStock` leaves existing direct stock unchanged (`DI-N3`).
  - When no manifest photo sets `isHero: true`, the first manifest photo (by `displayOrder`) becomes Hero (`DI-N2`).
- **Replacing an image (`DI-N1`):** A replaced image file that keeps the exact same `altText` matches the existing photo through the `altText` fallback, so it is not uploaded. To replace an image, remove the old photo in the app or change its `altText` (a changed `altText` uploads the new image and leaves the old photo in the gallery).
- **Recovery after interrupted uploads:**
  - Check the gallery after a failed or interrupted upload (`DI-N5`).
  - If a gallery's first upload was interrupted and left an untracked remote photo that blocks re-runs, remove that photo in the app and re-run (`RES-N1`).
- **Error handling and exit behavior (`COR-N3`):**
  - Stop the run immediately: `401`/`403`, network failures, and `429`/`503`/`504` once retries are exhausted.
  - Recorded per item, and the run continues: `422`, `409`, `413`, `415`, a proxy `502`, and a per-photo `503 image_processing_timeout`.
  - Also document the server-side image bounds: `10,000 px` per edge, `40 MP`, still formats only, `10 MB` (`PR #370 DI-N3`).
- **Command (`SEC-N1`):** Suggest `npm run --silent cli:import-catalog -- ...` so npm does not echo local file paths before running.

## Closeout Distillation Checklist

Before deleting this file in Wave 3:
- [ ] Document manifest format, synthetic example manifest, CLI flags, env vars, temporary `write` API Token workflow, and privacy/Domain Rule 10 hygiene in `docs/operations.md` (with a pointer in `README.md`)
- [ ] Verify `npm run docs:check` passes after deleting `docs/plans/catalog-import-cli.md`
- [ ] Confirm PRs reference `Part of #350` and leave #350 open for the private production import run
