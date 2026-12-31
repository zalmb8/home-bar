# Plan: Guest Catalog Cocktail of the Week, Favourites Shelf & Quick Flavor Chips

- **Resolves:** #351
- **Status:** active
- **Created:** 2026-12-30

## Objective & Non-Goals

- **Goal:** Add a Co-Host-curated **Cocktail of the week** feature, an automatic **House favourites** horizontal shelf, and a compact scrollable live **Flavor chips** strip above the main two-column guest catalog grid on `/`, with Co-Host management built directly into `/admin/cocktails`.
- **Non-Goals / Out of Scope:**
  - Personal per-user favourites or a `House | Yours` toggle (House favourites only).
  - Multi-pin ordered catalog shelves (single Cocktail of the Week at a time).
  - Hardcoded mood taxonomies (quick chips come strictly from live makeable `facets.flavorProfiles`, falling back to `facets.tags`).
  - Adding a new top-level admin navigation link or settings page (Co-Host management lives inside `/admin/cocktails`).
  - Showing unmakeable drinks or hidden reviews inside the Featured/Favourites block.

## Shared Seams & Contracts

All code, tests, docs, PRs, and screenshots must follow repository public privacy hygiene (`AGENTS.md`): synthetic placeholders only, no real personal data or live origins, no local absolute paths.

### 1. Database Schema, Migration & Backup/Export Coverage
- **Table `catalog_feature_settings`** in `src/db/schema/catalog.ts` (exported via `src/db/schema/index.ts`):
  - `CATALOG_FEATURE_SETTINGS_SINGLETON_ID = 1`
  - `MAX_FEATURED_NOTE_LENGTH = 120`
  - Columns:
    - `id: integer("id").primaryKey().default(1)` — `CHECK (id = 1)` (`chk_catalog_feature_settings_singleton`)
    - `featuredCocktailId: uuid("featured_cocktail_id").references(() => cocktails.id, { onDelete: "set null" })`
    - `featuredNote: text("featured_note")` — `CHECK (featured_note IS NULL OR char_length(btrim(featured_note)) BETWEEN 1 AND 120)` (`chk_catalog_feature_settings_note_length`)
    - `showFavouritesShelf: boolean("show_favourites_shelf").notNull().default(true)`
    - `updatedAt: timestamptz("updated_at").notNull().defaultNow()`
- **Migration (`drizzle/0006_*.sql`):**
  - Generate with `npm run db:generate` and hand-append the idempotent singleton seed (`INSERT INTO "catalog_feature_settings" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;`), matching `drizzle/0004_promotion_mode_schema.sql`.
  - Do not edit any prior migration on `main`.
- **Backups & Portable Export (per `.claude/rules/database-migrations.md`):**
  - `scripts/backup-raw.sh`: add `--table=public.catalog_feature_settings` to `pg_dump`, `DELETE FROM public.catalog_feature_settings;` to `restore.sql`, and `catalog_feature_settings` to the `awk` `allowed` table list (and update the comment count of restorable tables).
  - `tests/foundation/helpers/pg-fixtures.ts`: add `"catalog_feature_settings"` to `RESTORABLE_TABLES`.
  - `tests/foundation/backup-raw.integration.test.ts`: seed/assert `catalog_feature_settings` round-trip.
  - `src/modules/catalog/projections.ts` + `src/modules/media/export-service.ts` + `tests/media/portable-export.integration.test.ts`: export `catalogFeatureSettings` in `getCatalogExportProjection` and `buildData` (explicit field list: `featuredCocktailId`, `featuredNote`, `showFavouritesShelf`, `updatedAt`), keeping export strictly read-only.

### 2. Feature Service, Co-Host API & Catalog Read-Model Seam
- **Feature settings service (`src/modules/catalog/feature-service.ts`):**
  - `getCatalogFeatureSettings(requestId?: string, txOrDb?: DbExecutor)` — returns:
    - `featuredCocktailId: string | null`
    - `featuredNote: string | null`
    - `showFavouritesShelf: boolean`
    - `updatedAt: string` (ISO UTC Z)
    - `featuredCocktail`: hydrated summary when `featuredCocktailId` is set (`{ id, name, isMakeable, hasHeroPhoto, isPinnedFirstOnTv }` or `null`) so `/admin/cocktails` can display makeability/TV status accurately without extra round-trips.
  - `updateCatalogFeatureSettings(requestId: string, body: unknown)` — validates strict Zod body:
    - `featuredCocktailId: uuid | null`
    - `featuredNote: string | null` (trimmed; empty string normalizes to `null`; reject NUL/surrogates; `<= 120` code points; coerced to `null` when `featuredCocktailId === null`)
    - `showFavouritesShelf: boolean`
    - `pinFirstOnTv?: boolean` (default `false`)
    - Transactional behavior:
      - Ensures singleton row exists (`INSERT ... ON CONFLICT DO NOTHING`).
      - When `featuredCocktailId !== null`: locks/verifies the cocktail exists (`404` or `422` field error if missing — follow `updatePromotionSettings` convention: `422` validation error on unknown `featuredCocktailId`).
      - When `pinFirstOnTv === true`:
        - Rejects with `422` if `featuredCocktailId === null` or if the cocktail has no Hero Photo (Domain Rule 6).
        - Inside the same transaction, ensures `promotion_mode_settings` singleton exists, loads current `promotion_cocktail_overrides` (`overrideType = 'pinned'`, ordered by `pinOrder ASC, cocktailId ASC`), places `featuredCocktailId` at `pinOrder = 0` (removing any `excluded` override for it), renumbers remaining pinned rows sequentially (`1..N`), and touches `promotion_mode_settings.updatedAt` so displays invalidate their ETag cleanly!
- **Co-Host API routes (`src/app/api/v1/catalog/feature/route.ts`) & OpenAPI (`src/modules/catalog/openapi-catalog-feature.ts` registered in `src/lib/openapi/manifest.ts`):**
  - `GET /api/v1/catalog/feature`: `COHOST_BROWSER` + `API_TOKEN` (`read` scope), `isCoHostOnly: true`, `rateLimitBucket: "api_read"`.
  - `PUT /api/v1/catalog/feature`: `COHOST_BROWSER` + `API_TOKEN` (`write` scope), `isCoHostOnly: true`, `rateLimitBucket: "api_mutation"`.
- **Guest catalog discovery read (`getCatalogDiscovery` in `src/modules/catalog/read-service.ts`):**
  - Constants: `FAVOURITES_MIN_COUNT = 3`, `FAVOURITES_MIN_RATING = 4.0`, `FAVOURITES_MAX_CARDS = 8`.
  - Runs on one read-only snapshot (`onSnapshot`) and returns:
    - `mode: "none" | "spotlight" | "shelf"`
    - `featuredCocktailId: string | null` (only non-null when featured drink exists AND is Makeable)
    - `featuredNote: string | null`
    - `cards: CocktailCard[]`
  - Rules:
    1. Read `catalog_feature_settings` (defaulting to `{ featuredCocktailId: null, featuredNote: null, showFavouritesShelf: true }` if absent).
    2. Compute auto-favourites when `showFavouritesShelf === true`: all **Makeable** cocktails whose visible aggregate rating has `reviewCount > 0` and `averageRating >= 4.0`, ordered `averageRating DESC, reviewCount DESC, name ASC, id ASC`. Auto shelf qualifies iff `autoFavourites.length >= 3`.
    3. Resolve featured cocktail if `featuredCocktailId !== null`: include ONLY if it is currently **Makeable** (Domain Rule 1).
    4. Mode selection:
       - If auto shelf qualifies (`>= 3`): `mode = "shelf"`. Place makeable featured cocktail first (if any), followed by deduplicated `autoFavourites`, capped at `8` cards.
       - Else if makeable featured cocktail exists: `mode = "spotlight"`, `cards = [featuredCard]`.
       - Else: `mode = "none"`, `cards = []`.
    5. Fails closed on DB/review errors identically to `listCocktails` (never leaks hidden reviews or non-makeable drinks).

### 3. Guest Catalog UI (`/` — `src/app/(catalog)/page.tsx` & `src/components/catalog/*`)
- **Visibility (`D6-A`):**
  - `isDefaultLanding = makeableOnly && sort === "name" && offset === 0 && !q && !brand && selected.baseSpirit.length === 0 && selected.flavorProfile.length === 0 && selected.tag.length === 0`.
  - Call `getCatalogDiscovery` ONLY when `isDefaultLanding` is true (zero overhead on searches/filters/page 2+!).
- **Featured & Favourites presentation (`D1-A`, `D5-A`):**
  - `mode === "spotlight"`: render a full-width compact horizontal **Cocktail of the week** spotlight card (`CocktailSpotlightCard`) with `4:3` / square-ish left thumb (or Apricot tinted panel if no photo), `Cocktail of the week` badge, drink name, `featuredNote ?? card.description`, and rating summary. Uses `CatalogCardLink` so back-link origin works identically.
  - `mode === "shelf"`: render `FavouritesShelf` (`<section aria-labelledby=...>`):
    - Heading: `"Featured & favourites"` when `featuredCocktailId !== null`, else `"House favourites"`.
    - Contained horizontal scroll-snap rail (`data-testid="favourites-shelf"`, `overflow-x-auto snap-x snap-proximity`, `flex gap-2.5 pb-1`) with `148px`-wide compact cards (`w-[148px] shrink-0 snap-start`), `16:10` image / no-photo tinted panel, `Drink of the week` overlay pill + subtle `border-accent/65` ring on slot #1 when featured, `CatalogCardLink`, and `>= 44px` tap area.
  - When `mode !== "none"`, render a quiet `All ready to make` `<h2>` heading above the main two-column grid (preserving all makeable drinks in full A–Z order below).
- **LCP (`T28`) eager image cap:**
  - `mode === "none"`: main grid `eager={index < 2}` (identical to today!).
  - `mode === "spotlight"`: spotlight thumb `eager={true}`, main grid `eager={index < 1}` (2 eager images max).
  - `mode === "shelf"`: shelf cards `eager={index < 2}`, main grid `eager={false}` (2 eager images max).
- **Quick Flavor Chips strip (`D3-A`):**
  - Rendered right below the sticky control bar / Featured block (or above the grid) when `makeableOnly && !q && !brand && selected.baseSpirit.length === 0`.
  - Source: `facets.flavorProfiles` filtered to `count >= 1`, sorted by `count DESC, value ASC`; if `< 2` values exist, fall back to `facets.tags` (`count >= 1`, sorted by `count DESC, value ASC`). Render nothing if `< 2` values exist.
  - Wait: when a single flavor (or tag) is already selected via the chip strip, keep the strip visible (using `facets.flavorProfiles` which is already disjunctive!) so the guest can switch flavors or untoggle in 1 tap.
  - Contained horizontal scroll rail (`data-testid="quick-mood-chips"`, `overflow-x-auto flex gap-2 pb-0.5`), each item a `ChipLink` (`min-h-[44px] shrink-0`) toggling `?flavorProfile=<value>` (or `?tag=<value>` in fallback mode), resetting `offset` to 0 and preserving `sort`.
- **360px `fitsPhone` compatibility:** Both `data-testid="favourites-shelf"` and `data-testid="quick-mood-chips"` scroll strictly inside their own container (`document.documentElement.scrollWidth <= 360`); update `fitsPhone` in `tests/catalog/catalog-ui.e2e.spec.ts` to exempt off-screen scroll-rail children inside those test IDs while still measuring the rail containers themselves (same pattern as `photo-strip`).

### 4. Co-Host Management UI (`/admin/cocktails` — `src/components/catalog/admin/*`)
- Add a compact **Featured on menu** bar (`CatalogFeatureBar` + `CatalogFeatureSheet`) at the top of `CocktailManager` (when in list mode, not while editing a recipe):
  - Loads initial state from SSR (`src/app/(admin)/admin/cocktails/page.tsx` passes initial `feature` from `getCatalogFeatureSettings`, or refreshes via `GET /api/v1/catalog/feature` after edits/saves).
  - Shows current Cocktail of the Week (name, thumbnail/placeholder, host note, `Not tonight · Out of stock` badge if currently unmakeable, Auto Favourites On/Off summary, and TV #1 sync indicator if currently pinned #1 on TV), plus a `Change` / `Pick drink` button.
  - Clicking opens one non-nested Apricot `Sheet`:
    - Searchable list of cocktails (loaded via `/api/v1/cocktails?makeableOnly=false&limit=100`, showing photo & stock status) to select or switch the Cocktail of the Week.
    - Optional `Short host note` input (`maxLength={120}`) with live character count.
    - `Also pin #1 on TV` `Switch` (disabled with clear helper copy `"Requires a Hero Photo for TV"` when the selected drink has no Hero Photo or no drink is selected).
    - `Show auto Favourites shelf` `Switch` (default ON).
    - `Clear` (clears featured drink) + primary `Save` button. Saves via `PUT /api/v1/catalog/feature`, closes `Sheet`, shows `Toast` confirmation, and updates the bar immediately.

## Wave DAG

### Wave 1 — Schema, Migration, Backup/Export & API/Read Seam (1 PR, serialized migration)
1. **`catalog-feature-backend`** *(build tier, port budget `3110..3119`, DB prefix `homebar_feat_be_*`)*
   - **Editable files:**
     - `src/db/schema/catalog.ts`, `drizzle/*` (new `0006_*.sql` + `drizzle/meta/*`)
     - `scripts/backup-raw.sh`, `tests/foundation/helpers/pg-fixtures.ts`, `tests/foundation/backup-raw.integration.test.ts`
     - `src/modules/catalog/projections.ts`, `src/modules/media/export-service.ts`, `tests/media/portable-export.integration.test.ts`
     - `src/modules/catalog/openapi-catalog-feature.ts`, `src/lib/openapi/manifest.ts`
     - `src/modules/catalog/feature-service.ts`, `src/app/api/v1/catalog/feature/route.ts`
     - `src/modules/catalog/read-service.ts` (`getCatalogDiscovery` + exported types)
     - `tests/catalog/feature-and-discovery.integration.test.ts`
   - **Out of scope:** `src/app/(catalog)/**`, `src/app/(admin)/**`, `src/components/**`, `docs/**`, `.claude/rules/**`
   - **Verification:** `npm run db:generate` (no drift), `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, integration tests (`tests/catalog/feature-and-discovery.integration.test.ts`, `tests/foundation/backup-raw.integration.test.ts`, `tests/media/portable-export.integration.test.ts`, `tests/catalog/facets-related.integration.test.ts`, `tests/promotion/deck-preview-settings.integration.test.ts`).

### Wave 2 — Two Parallel UI Deliverables (Disjoint Files, after Wave 1 merges)
2. **`catalog-favourites-ui`** *(build tier, port budget `3120..3129`, DB prefix `homebar_fav_ui_*`)*
   - **Editable files:**
     - `src/app/(catalog)/page.tsx`
     - `src/components/catalog/types.ts`
     - `src/components/catalog/FavouritesShelf.tsx` (new: shelf + spotlight card)
     - `src/components/catalog/QuickMoodChips.tsx` (new: live flavor/tag chip strip)
     - `src/components/catalog/CocktailCard.tsx` (only if exporting shared `GlassPlaceholder` / `RatingSummary` helper cleanly)
     - `tests/catalog/catalog-ui.e2e.spec.ts` (update `fitsPhone` for scroll rails + add E2E tests for Spotlight, Favourites shelf, Quick flavor chips, out-of-stock hiding, and confirm `T28` LCP `< 2.0s`)
   - **Out of scope:** `src/app/(admin)/**`, `src/components/catalog/admin/**`, `src/db/**`, `drizzle/**`, `docs/**`, `.claude/rules/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, Playwright `tests/catalog/catalog-ui.e2e.spec.ts`, Orca headless browser visual pass (`360px`, `390px`, `1280px`).

3. **`host-featured-drink-ui`** *(build tier, port budget `3130..3139`, DB prefix `homebar_host_feat_*`)*
   - **Editable files:**
     - `src/app/(admin)/admin/cocktails/page.tsx`
     - `src/components/catalog/admin/CocktailManager.tsx`
     - `src/components/catalog/admin/CatalogFeatureControl.tsx` (new: Featured on menu bar + Apricot picker Sheet)
     - `tests/catalog/host-feature-ui.e2e.spec.ts` (new standalone E2E spec — zero conflict with `catalog-ui.e2e.spec.ts`!)
   - **Out of scope:** `src/app/(catalog)/**`, `src/components/catalog/*.tsx` (guest files), `tests/catalog/catalog-ui.e2e.spec.ts`, `src/db/**`, `drizzle/**`, `docs/**`, `.claude/rules/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, Playwright `tests/catalog/host-feature-ui.e2e.spec.ts`, Orca headless browser visual pass (`360px`, `390px`, `1280px`).

### Wave 3 — Living Docs, Plan Distillation & Closeout (1 PR, after Wave 2 merges)
4. **`catalog-favourites-closeout`** *(build tier, port budget `3140..3149`, DB prefix `homebar_fav_close_*`)*
   - **Editable files:**
     - `.claude/rules/ui-components.md` (document Favourites shelf, Cocktail of the Week spotlight, Quick flavor chips, LCP 2-eager-image rule, and `/admin/cocktails` Featured on menu control)
     - `docs/architecture.md` (update catalog/domain note if needed)
     - `docs/operations.md` (update restorable table count if documented)
     - Delete `docs/plans/catalog-favourites-shelf.md`
   - **Verification:** `npm run docs:check`, `npm run typecheck`, `npm run lint`, `npm test` (plus PR body includes `Closes #351`).

## Decision Log

- `2026-12-30`: **D1 (Featured & shelf layout)** — Option A: Slot #1 in Favourites shelf with `Drink of the week` pill + subtle accent border, auto-upgrading to a full-width compact Spotlight card when `< 3` makeable drinks average `>= 4.0★` (or Auto Favourites is off).
- `2026-12-30`: **D2 (Co-Host control & TV link)** — Option A: Single Cocktail of the Week + optional short host note (`<= 120` chars) + `Show auto Favourites shelf` switch + optional `Also pin #1 on TV` switch (Hero Photo required), managed inside `/admin/cocktails` via an Apricot `Sheet`, backed by singleton `catalog_feature_settings`.
- `2026-12-30`: **D3 (Quick mood / flavors)** — Option A: Compact scrollable live Flavor chips from `facets.flavorProfiles` (falling back to `facets.tags`), shown when `>= 2` makeable values exist, synced with `?flavorProfile=` / Filter sheet.
- `2026-12-30`: **D4 (House vs. personal)** — Option A: House favourites for everyone.
- `2026-12-30`: **D5 (Card density & main grid)** — Option A: Compact `16:10` snap cards (`148px`) + full A–Z grid preserved below under `All ready to make` + 2-eager-image LCP cap.
- `2026-12-30`: **D6 (Visibility while browsing)** — Option A: Default `Ready to make` page 1 only (quick flavor chips stay visible while filtering by their facet on `Ready to make`).

## Next-Wave Notes

*(Populated by the coordinator between waves from `pr-lens-review` `Active Plan` notes; workers treat this file as read-only during parallel waves.)*

## Closeout Distillation Checklist

Before deleting this file in Wave 3:
- [ ] Document Favourites shelf, Cocktail of the Week spotlight, Quick flavor chips, 2-eager-image LCP rule, and `/admin/cocktails` Featured control in `.claude/rules/ui-components.md`
- [ ] Check `docs/architecture.md` and `docs/operations.md` for any affected invariant or backup table count
- [ ] Delete `docs/plans/catalog-favourites-shelf.md` and verify `npm run docs:check` passes
- [ ] Close `#351` via `Closes #351` in the Wave 3 PR
