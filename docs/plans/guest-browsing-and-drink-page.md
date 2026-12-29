# Plan: Guest Browsing & Drink Page

- **Resolves:** #242 (and consolidated decisions #295, #122)
- **Parked follow-up:** #351 (Favourites shelf & optional mood tiles above the catalog grid)
- **Status:** active
- **Created:** 2026-12-29

## Objective & Non-Goals

- **Goal:** Make guest browsing denser, faster to filter without dead ends, and effortless to scan and rate on mobile (`360px` / `390px`) using the Apricot design system (`#241`):
  1. Two-column mobile catalog grid with one sticky control bar and everyday wording (`Ready to make` / `All drinks` / `Not tonight`).
  2. Filter & Sort `Sheet` backed by live disjunctive PostgreSQL counts and a `"Show N drinks"` primary button.
  3. Drink detail page with a swipeable horizontal scroll-snap photo strip, plain scannable recipe rows with bold `tabular-nums` amounts, and related makeable drinks at the end.
  4. Quiet `"Not tonight: we're out of ..."` inline status line on unavailable drinks (no blocking amber top banner, never suggesting a substitute bottle) paired with `"Other drinks to try"`.
  5. Compact mobile 5-star tap-or-slide rating control (`#122`) with progressive comment disclosure and contextual Promotion Mode TV notice.
- **Non-Goals / Out of Scope:**
  - Favourites shelf and mood tiles above the catalog grid (parked in `#351`).
  - Typo-tolerant search, `"Make it"` mode, `"Surprise me"`, serving-size scaling.
  - Suggesting a substitute bottle when a recipe names/pins a specific bottle (decided: a named bottle is intentional).
  - Database schema migrations or review API payload changes (`rating_half_stars` `2..10` stays identical).
  - Co-Host admin screen redesigns (owned by `#243` and `#244`).

## Shared Seams & Contracts

All guest screens follow `.claude/rules/ui-components.md` (Apricot semantic tokens, zero external UI/icon libraries, one primary solid Apricot button per view/sheet, `>= 44px` touch targets, `0` horizontal overflow at `360px`, `tabular-nums`, hydration-safe dates).

### 1. Live Disjunctive Facet Counts (`GET /api/v1/cocktails/facets`)
- **Service (`src/modules/catalog/read-service.ts`):**
  - Export `parseCocktailFacetsQuery(searchParams: URLSearchParams)` reusing the same strict parsers as `parseCocktailListQuery` (`makeableOnly`, `q`, `brand`, `bottleId`, `ingredientIds`, `baseSpirits`, `flavorProfiles`, `tags`).
  - Export `getCatalogFacetCounts(query: CocktailFacetsQuery, txOrDb = db)` executing in a single `onSnapshot` (`repeatable read`, `read only`) transaction and reusing `cocktailFilters(...)` so counts never drift from `listCocktails`.
  - Returns:
    - `total`: matching cocktails for the exact `query`.
    - `makeableTotal`: matching cocktails for `{ ...query, makeableOnly: true }`.
    - `allTotal`: matching cocktails for `{ ...query, makeableOnly: false }`.
    - `baseSpirits`, `flavorProfiles`, `tags`: arrays of `{ value: string, count: number }` ordered alphabetically by `value`.
  - **Disjunctive (multi-select OR within each group, AND across groups):**
    - `baseSpirits` counts are evaluated with `baseSpirits: []` while keeping all other filters (`makeableOnly`, `q`, `brand`, `bottleId`, `ingredientIds`, `flavorProfiles`, `tags`).
    - `flavorProfiles` counts are evaluated with `flavorProfiles: []` while keeping all other filters.
    - `tags` counts are evaluated with `tags: []` while keeping all other filters.
    - Include every distinct facet value present in the catalog (so zero-count options can render dimmed/disabled in the sheet, and currently selected values with `count: 0` remain deselectable).
- **Route & OpenAPI (`src/app/api/v1/cocktails/facets/route.ts`, `src/modules/catalog/openapi-catalog-read.ts`):**
  - Protected by `CATALOG_READ_POLICY` (`GUEST_PASS`, `BAR_GUEST_AUTH_UNLOCKED`, `COHOST_BROWSER`, `API_TOKEN` with `read` scope).
  - Register `CocktailFacetCount`, `CatalogFacetsResponse`, and `GET /api/v1/cocktails/facets` in `openapi-catalog-read.ts`.
  - Keep existing `getCatalogFilterFacets()` exported until Wave 2 migrates `src/app/(catalog)/page.tsx` to `getCatalogFacetCounts`.

### 2. Related Makeable Cocktails (`getRelatedMakeableCocktails`)
- **Service (`src/modules/catalog/read-service.ts`):**
  - Export `getRelatedMakeableCocktails(cocktailId: string, opts?: { limit?: number; fallbackToAnyMakeable?: boolean; requestId?: string }, txOrDb = db): Promise<CocktailCard[]>`.
  - Runs in `onSnapshot` (`repeatable read`, `read only`), returns `[]` if `cocktailId` is not a UUID or does not exist.
  - Considers **only Makeable** cocktails (`cocktailIsMakeableSql(cocktails.id)`) excluding `cocktailId`.
  - Deterministic relevance score:
    - Same non-null `baseSpirit`: `+4`
    - Each shared `flavorProfile`: `+2`
    - Each shared `tag`: `+1`
    - Each shared canonical ingredient (`recipe_items.ingredient_id`): `+1`
  - Tie-breakers: `score DESC`, `aggregateRating.averageRating DESC NULLS LAST`, `reviewCount DESC`, `name ASC`, `id ASC`.
  - When `fallbackToAnyMakeable` is `false` (default — `"Related drinks"` on makeable drink pages), return only candidates with `score > 0`.
  - When `fallbackToAnyMakeable` is `true` (`"Other drinks to try"` on unavailable drink pages), return highest-scored matches first and fill remaining slots up to `limit` (default `4`) with top-rated/named makeable drinks so unavailable pages never dead-end when makeable drinks exist.
  - Hydrates full `CocktailCard[]` (with `matchedBottles: []`) using the shared card hydration helper so Wave 3 renders them directly with `<CocktailCard />`.

### 3. Compact Mobile Star Rating & Disclosure (`#122`)
- **Files:** `src/components/reviews/ReviewForm.tsx` (plus `src/components/reviews/StarRatingInput.tsx`).
- **Control (Option A1):**
  - One horizontal row of 5 stars (`>= 44px × 44px` hit target per star, total row height `~48px`, zero overflow at `360px`).
  - Values stay `1.0` to `5.0` in `0.5` steps (zero API/DB change).
  - **WCAG 2.5.7 non-dragging support:** Tap star `N` for `N.0`; tap the same star `N` again (when `N > 1` and current value is `N.0`) for `N - 0.5`.
  - **Touch/pointer slide:** Slide across the star row in `0.5` steps with `touch-action: pan-y` so vertical page scroll is never blocked; suppress click after a drag so releasing never toggles a half-star.
  - **Keyboard & screen reader:** Native `<input type="range" min="1" max="5" step="0.5">` (or properly linked native range control) announcing `"4.5 out of 5 stars"` via `aria-valuetext` / `aria-label="Rating"`, plus visible readout (`4.5 · Great`, `tabular-nums`) and `"Tap or slide"` hint before rating.
- **Progressive disclosure & contextual TV notice:**
  - When creating a new review (`viewerReview === null`) with no rating chosen (and no restored draft), show only the star rating prompt (`~122px`).
  - Reveal the comment box, character counter, and submit button once a rating is chosen (or immediately when editing an existing review or restoring a draft).
  - Render the Promotion Mode TV notice **contextually** only when `rating !== null && rating >= 4.0 && comment.trim().length > 0` so it is always visible before submitting a TV-eligible comment.

### 4. Guest Catalog Grid, Sticky Controls, Filter Sheet & No-Photo Panel (Wave 2)
- **Layout (`#242` Option A):** Plain two-column grid (`grid-cols-2 gap-2.5 sm:gap-3 md:grid-cols-3 lg:grid-cols-4`) directly below a single compact sticky control bar (`Search` + `Filter` button with active count badge + compact `Ready to make (N)` / `All drinks (M)` segmented toggle). First `4` cards use `eager` image loading.
- **Filter & Sort `Sheet` (`src/components/catalog/CatalogFilterSheet.tsx`):**
  - Uses shared `<Sheet title="Filter & sort">` from `@/components/ui`.
  - Draft state edits Sort (`A–Z`, `Top rated`, `Newest`) and facets (`Base spirit`, `Flavor`, `Tags`) with live disjunctive counts fetched from `GET /api/v1/cocktails/facets` (using `AbortController` + latest-request guard).
  - Non-selected chips with `count === 0` are disabled/dimmed; selected chips remain tappable to deselect.
  - Single solid Apricot primary button: `"Show N drinks"` (`"Show 1 drink"` singular; disabled or prompts clear when `0`), plus `"Clear"` secondary/ghost action. Applying commits the URL query via `router.replace(..., { scroll: false })` and closes the sheet (restoring focus to the Filter button).
- **No-Photo Treatment (`#295` Option A):**
  - On `CocktailCard`: replace the generic martini outline (`GlassPlaceholder`) with a warm Apricot tinted typographic panel (`aspect-[4/3]`, `aria-hidden="true"`, subtle warm gradient using semantic tokens, showing `baseSpirit` if present + `name`, keeping `data-testid="photo-placeholder"` if useful for tests).
  - Compact 2-column card body: title, 1-decimal rating summary, matched bottles (only when searching by brand/bottle), and concise `Not tonight` warning badge when `!isMakeable`.

### 5. Drink Page Redesign: Plain Recipe Rows, Swipeable Photos, Quiet "Not tonight" & Related Drinks (Wave 3)
- **No-Photo Detail Treatment (`#295` Option A):** When `photos.length === 0`, **omit the photo container completely** so the drink title, rating, and ingredients start immediately at the top.
- **Swipeable Photo Strip (`src/components/catalog/CocktailPhotoGallery.tsx`):**
  - Native horizontal scroll-snap track (`overflow-x-auto snap-x snap-mandatory scroll-smooth`) with `aspect-[4/3]` slides, accessible `Previous photo` / `Next photo` `44px` buttons, and pagination dot indicators (no bulky thumbnail row stealing vertical space).
- **Plain Recipe Rows (`src/app/(catalog)/cocktails/[cocktailId]/page.tsx`):**
  - Single `surfaceCardClass` list with `divide-y divide-border-subtle` (never nested cards/boxes).
  - Two-column scannable rows: **bold primary ink `tabular-nums` amount** on the left, ingredient name + inline `Optional` badge / prep note / bottle stock status on the right (`bg-warn-tint` + `Out of stock` when `!isSatisfied`).
- **Quiet Unavailable Notice + Alternatives:**
  - Keep the drink's photo (if any) and title first; remove the giant top amber banner.
  - Show a quiet inline `role="status"` notice below the title/meta: `"Not tonight: we're out of {missingNames}."` (never suggesting a substitute bottle).
  - Immediately below the notice, render `"Other drinks to try"` via `<RelatedDrinksSection />` (`fallbackToAnyMakeable: true`) in the 2-column `CocktailCard` grid.
- **Related Drinks (Makeable Drinks):**
  - Render `"Related drinks"` via `<RelatedDrinksSection />` (`fallbackToAnyMakeable: false`, hidden if empty) at the end of `<main>` using the 2-column `CocktailCard` grid.

## Wave DAG (1 Deliverable = 1 Worktree = 1 PR)

### Wave 1 — Backend Read Seams + Compact Star Rating (2 Parallel PRs, Disjoint Files)
1. **`catalog-facets-and-related`** *(build tier)*
   - **Editable files:** `src/modules/catalog/read-service.ts`, `src/modules/catalog/openapi-catalog-read.ts`, `src/app/api/v1/cocktails/facets/route.ts`, `tests/catalog/**` (unit + integration tests only; do not edit E2E or UI components)
   - **Out of scope:** `src/components/**`, `src/app/(catalog)/**`, `tests/reviews/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `DATABASE_URL="$TEST_DATABASE_URL" npm run test:integration`
2. **`review-star-rating`** *(build tier)*
   - **Editable files:** `src/components/reviews/ReviewForm.tsx`, `src/components/reviews/StarRatingInput.tsx` (new), `src/components/reviews/text.ts`, `tests/reviews/reviews-ui.e2e.spec.ts`, `tests/reviews/review-ui-helpers.test.ts`
   - **Out of scope:** `src/modules/**`, `src/app/**`, `src/components/catalog/**`, `tests/catalog/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `E2E_PORT=<assigned> npx playwright test tests/reviews/reviews-ui.e2e.spec.ts --project=mobile-360`, plus Orca browser visual pass at `360x800`, `390x844`, and `1280x800`

### Wave 2 — Guest Catalog Grid, Sticky Controls & Filter/Sort Sheet (1 PR; depends on Wave 1 `catalog-facets-and-related`)
3. **`guest-catalog-grid-and-sheet`** *(build tier)*
   - **Editable files:** `src/app/(catalog)/page.tsx`, `src/components/catalog/CatalogFilterBar.tsx`, `src/components/catalog/CatalogFilterSheet.tsx` (new), `src/components/catalog/CocktailCard.tsx`, `src/components/catalog/CatalogEmptyState.tsx`, `src/components/catalog/UnavailableNoticeBanner.tsx`, `src/components/catalog/styles.ts`, `src/components/catalog/types.ts`, `tests/catalog/catalog-ui.e2e.spec.ts` (catalog listing specs), `tests/catalog/*.test.ts`
   - **Out of scope:** `src/app/(catalog)/cocktails/[cocktailId]/page.tsx`, `src/components/catalog/CocktailPhotoGallery.tsx`, `src/components/reviews/**`, `src/modules/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `E2E_PORT=<assigned> npm run test:e2e`, plus Orca browser visual pass at `360x800`, `390x844`, and `1280x800`

### Wave 3 — Drink Page: Plain Recipe Rows, Swipeable Photos, Quiet "Not tonight" & Related Drinks (1 PR; depends on Wave 1 & Wave 2)
4. **`drink-page-recipe-and-unavailable`** *(build tier)*
   - **Editable files:** `src/app/(catalog)/cocktails/[cocktailId]/page.tsx`, `src/components/catalog/CocktailPhotoGallery.tsx`, `src/components/catalog/RelatedDrinksSection.tsx` (new), `src/components/catalog/CatalogBackLink.tsx`, `tests/catalog/catalog-ui.e2e.spec.ts` (drink detail specs), `tests/catalog/*.test.ts`
   - **Out of scope:** `src/app/(catalog)/page.tsx`, `src/components/catalog/CatalogFilterBar.tsx`, `src/components/catalog/CatalogFilterSheet.tsx`, `src/components/reviews/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `E2E_PORT=<assigned> npm run test:e2e`, plus Orca browser visual pass at `360x800`, `390x844`, and `1280x800`

### Wave 4 — Closeout & Distillation (1 PR)
5. **`closeout-guest-browsing`** *(build/sweep tier)*
   - Promote durable guest browsing, no-photo, filter-facets, related-drinks, and compact star-rating invariants into `.claude/rules/ui-components.md` and `docs/architecture.md` (updating Domain Rule 6 for the settled `#295` no-photo behavior).
   - Delete `docs/plans/guest-browsing-and-drink-page.md`.
   - Verify `npm run docs:check` passes.
   - PR body includes `Closes #242`.

## Decision Log

- `2026-12-29`: **Catalog opening (#242)** — Approved **Option A** (plain two-column grid first with one sticky control bar). Parked Favourites shelf & optional mood tiles in **#351**.
- `2026-12-29`: **Drink without a real photo (#295)** — Approved **Option A**: warm Apricot tinted typographic panel on catalog cards (keeping 2-column rows aligned without the generic martini outline); omit the empty 4:3 photo box on the drink detail page so the title and ingredients move straight up. Photoless drinks remain excluded from Promotion Mode TV (Domain Rule 6).
- `2026-12-29`: **Compact mobile star rating (#122)** — Approved **Option A1**: 5 tap-or-slide stars (`1.0`–`5.0` in `0.5` steps, tap again for half-star less, WCAG 2.5.7 compliant, native range input for keyboard/SR) + progressive disclosure (show only stars first; reveal comment & submit once rated; show Promotion Mode TV notice contextually only when `rating >= 4.0` and comment is non-empty).
- `2026-12-29`: **Bottle substitution (#242)** — Already decided: never suggest a substitute bottle when a recipe names one.
- `2026-12-29`: **Prototype gate (#242)** — Reviewed interactive Apricot HTML previews directly; proceed straight through Waves 1–4 with automated E2E + Orca browser visual passes per wave.

## Next-Wave Notes

*(Populated by the coordinator between waves from `pr-lens-review` `Active Plan` notes; workers treat this file as read-only during parallel waves.)*

## Closeout Distillation Checklist

Before deleting this file in the final PR:
- [ ] Promote durable guest browsing, filter-sheet, no-photo (`#295`), related-drinks, and mobile star-rating (`#122`) invariants to `.claude/rules/ui-components.md`
- [ ] Update `docs/architecture.md` (Domain Rule 6 no-photo wording + any contract/module map notes)
- [ ] Delete `docs/plans/guest-browsing-and-drink-page.md` and verify `npm run docs:check` passes
- [ ] Confirm `#242` closes cleanly (`Closes #242`)
