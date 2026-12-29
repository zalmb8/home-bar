# Plan: Stock & Recipe Editing on a Phone

- **Resolves:** #243
- **Related (active sibling run — do not touch):** #336 (`useDraft` in-flight revert in `src/components/catalog/admin/shared.tsx`)
- **Status:** active
- **Created:** 2026-12-29

## Objective & Non-Goals

- **Goal:** Make Co-Host stock updates and cocktail recipe editing fast and ergonomic on a `360px` / `390px` phone using the Apricot design system (`#241`):
  1. **Compact Stock list (`/admin/inventory`):** One compact row per ingredient grouped in natural bar-shelf category sections, one `Switch` per direct or single-bottle ingredient with immediate save + live `"N drinks ready"` header count + 8s `Undo` toast, inline bottle expansion (`"M of N ▾"` pill) for multi-bottle ingredients, `Out (N)` and Category filter chips, and all ingredient/bottle create/edit/delete forms inside a single non-nested Apricot `Sheet` (using `onBack` step swaps).
  2. **One-line recipe rows & full-height Ingredient Picker (`/admin/cocktails`):** Compact 1-line recipe rows inside one card, tap-to-edit `Sheet` with 1-tap unit chips (automatically hiding quantity for unmeasured units `top`, `rinse`, `garnish`, `to taste`), Specific bottle picker (only when the ingredient has bottles), Required/Optional switch, Move up/down, and Remove. `+ Add ingredient` opens a full-height Picker `Sheet` with inline creation of missing ingredients (`POST /api/v1/ingredients`, Category chips + `In stock now` switch defaulting ON) flowing straight into the Amount step via `onBack`.
  3. **Recipe-first editor, sticky Save bar & validation error jump (`/admin/cocktails`):** Compact Photos bar + Name & Description + Ingredients + Steps + collapsible `Details & tags` disclosure (`Base spirit`, `Flavor profiles`, `Tags`, `Prep notes`, `Attribution`, auto-expanding on validation error) + sticky bottom Save bar always in reach, real `border-danger-border` / `aria-invalid` field highlighting, and scroll+focus jump + clickable error summary strip on failed Save.
- **Non-Goals / Out of Scope:**
  - Party mode (`#245`), pasting a recipe, shopping lists.
  - Host bottom tab bar / navigation redesign (`#244`).
  - Database schema migrations or breaking OpenAPI read/write contract changes (`sort=category` API ordering stays backward-compatible).
  - Modifying `src/components/catalog/admin/shared.tsx` or `draft-storage.ts` (`#336` is being fixed in a parallel sibling run).

## Shared Seams & Contracts

All Co-Host screens MUST follow [`.claude/rules/ui-components.md`](../../.claude/rules/ui-components.md) (Apricot semantic tokens, zero external UI/icon libraries, one primary solid Apricot button per view/sheet, `>= 44px` touch targets, `0` horizontal overflow at `360px`, `tabular-nums`, hydration-safe dates, never nesting `<dialog>` modals).

### 1. Stock Summary & Deterministic Category Tie-Break (`src/modules/catalog/read-service.ts`, `src/app/(admin)/admin/inventory/page.tsx`)
- Keep `GET /api/v1/ingredients` and `INGREDIENT_SORTS` backward-compatible (in particular `sort=category` still sorts by the category column ascending so existing integration tests remain green, adding `asc(byName(canonicalIngredients.name))` before `asc(canonicalIngredients.id)` as deterministic secondary order).
- Add a lightweight read helper `getInventoryHeaderCounts(txOrDb = db): Promise<{ makeableCocktailCount: number; outOfStockIngredientCount: number }>` (running in `onSnapshot`) for SSR on `/admin/inventory` so the Stock header shows accurate household-wide `"N drinks ready"` and `"Out (M)"` totals even when paginated past 50 items.
- In `InventoryManager`, update `makeableCocktailCount` optimistically from `affectedMakeableCocktailCount` (returned by both `PUT /api/v1/ingredients/:id/stock` and `PUT /api/v1/bottles/:id/stock`: subtract when toggling `true -> false`, add when toggling `false -> true`), update `outOfStockIngredientCount` when an ingredient's effective `inStock` flips, and reconcile on reload/add/delete.

### 2. Compact Stock Row & Single-Sheet Editing (`src/components/catalog/admin/InventoryManager.tsx`)
- **Grouping & Filtering:** Bar-shelf section order on screen: `spirit` (`Spirits`), `liqueur` (`Liqueurs`), `fortified_wine` (`Fortified wine`), `mixer` (`Mixers`), `juice` (`Juices`), `syrup` (`Syrups`), `bitters` (`Bitters`), `garnish` (`Garnish`), `other` (`Other`). Compact search bar + `Out (N)` toggle `Chip` + horizontal Category `Chip` strip (`All` + categories). Keep `PAGE_SIZE = 50` and `Pager` for large inventories (`T32`).
- **Row behavior (D1 = A1, D2 = A):**
  - **Direct ingredient (0 bottles):** Row shows name (and `"Out"` muted/accent text when out) + trailing `Switch` (`stopPropagation`). Tapping the row opens the Ingredient Edit `Sheet`.
  - **Single-bottle ingredient (1 bottle):** Row shows name + bottle brand subtitle (and `"Out · <brand>"` when out) + trailing `Switch` (`stopPropagation`) that toggles that single bottle via `PUT /api/v1/bottles/:id/stock`. Tapping the row opens the Ingredient Edit `Sheet`.
  - **Multi-bottle ingredient (2+ bottles):** Row shows name + in-stock brand summary (or `"Out"`) + trailing `"M of N ▾"` expand pill (`aria-expanded`, NO parent `Switch`). Tapping the expand pill expands bottle sub-rows inline directly underneath, each with its own `Switch` and row tap to open Bottle Edit in the `Sheet`. Tapping the parent ingredient label opens the Ingredient Edit `Sheet`.
- **Undo toast:** Every stock switch toggle shows an Apricot `Toast` with an 8s **`Undo`** action (e.g., `"<Name> is out. N drinks off the menu."` / `"<Name> is in stock. N drinks ready."`, or `"No drinks affected."` when 0). Clicking `Undo` calls the inverse `PUT` and restores state (catching and showing an error toast if Undo fails).
- **Single non-nested `Sheet`:** Ingredient Edit, Add Bottle, Edit Bottle, New Ingredient, and Delete confirmation (with `ReferenceConflict` links and last-bottle revert warning) all swap inside ONE `Sheet` using `onBack` / `backLabel` and explicit focus movement on step swap. Preserve existing `sessionStorage` draft keys (`draftKeys.newIngredient`, `draftKeys.ingredient(id)`, `draftKeys.newBottle(id)`, `draftKeys.bottle(id)`), `RestoredBanner`, off-page `DraftBanner`, `reconcileResumed`, and `keepEdits` in-flight edit preservation.

### 3. Compact Recipe Rows, Full-Height Ingredient Picker & Sticky Save (`src/components/catalog/admin/CocktailEditorForm.tsx`, `IngredientPicker.tsx`, `CocktailManager.tsx`)
- **Recipe-first layout (D5 = A):**
  1. Compact Photos bar: on existing cocktails, shows cover thumb + photo count + `Manage photos` button opening `CocktailGalleryManager` (in a Sheet or expandable panel without losing upload-in-progress leave protection or alt-text/reconcile/cover/delete flows); on new unsaved cocktails, shows a compact 1-line notice (`"Save drink first to add photos"`).
  2. Name & Description fields (compact card or clean top stack).
  3. **Ingredients** (`D3 = A`): One `surfaceCardClass` list of compact 1-line rows (`[amount] [ingredient name + subtle prep note / pinned bottle / Optional badge] [···]`) + full-width `+ Add ingredient` button. Tapping a row opens the **Recipe Ingredient `Sheet`** with: Quantity (hidden & cleared when an unmeasured unit is chosen), 1-tap unit `Chip`s (`oz`, `ml`, `dash`, `tsp`, `top`, `rinse`, `garnish`, `to taste`) + custom unit input, Specific bottle `<select>` (shown when the ingredient has bottles or an unloaded/stale pin), Prep note, Required/Optional `Switch`, `Change ingredient` (swaps to Picker via `onBack`), `Move up` / `Move down` (WCAG 2.5.7), and `Remove`.
  4. **Preparation steps:** Compact numbered step rows with accessible Move up/down/Remove + `+ Add step`.
  5. **Collapsible `Details & tags` disclosure (`D5 = A`):** Collapsed by default with summary subtitle (`Base spirit`, flavor/tag counts); contains `Base spirit`, `Flavor profiles`, `Tags`, `Preparation notes`, and `Attribution`. Automatically opens when a validation error targets a field inside it or when restored draft data/user click opens it.
  6. **Sticky bottom Save bar (`D6 = A`):** Always visible at the bottom of the viewport (`sticky bottom-0`) showing live draft/dirty/saved status + single primary `Save` button.
- **Full-height Ingredient Picker `Sheet` (`D4 = A`):**
  - Tapping `+ Add ingredient` opens a full-height Apricot `Sheet` with search pinned at top, debounced server search (`/api/v1/ingredients`), `"Load more"` pagination, and an inline **`+ Add "<typed>" to stock`** action whenever the trimmed query has no exact case-insensitive match.
  - Tapping `+ Add "<typed>" to stock` swaps the same `Sheet` (`onBack` returns to search) to a compact quick-create form: pre-filled Name, 1-tap Category `Chip`s (all 9 `INGREDIENT_CATEGORIES`), and `In stock now` `Switch` defaulting **ON**. Submitting calls `POST /api/v1/ingredients`, adds the created ingredient to local state, and advances inside the same `Sheet` to the **Amount & Details** step.
  - Picking an existing ingredient likewise advances inside the same `Sheet` to **Amount & Details** (so adding a recipe item takes one seamless Sheet flow and never leaves the recipe!).
- **Real field highlighting & error jump (`D6 = A`):**
  - Invalid inputs receive `border-danger-border` + `aria-invalid="true"` + `aria-describedby` pointing to their inline error message. Invalid recipe rows receive a visible danger highlight + inline error text.
  - On failed Save (client validation OR server `422` `details.fields`): auto-expand `Details & tags` if any error lives inside it, smoothly scroll (`prefers-reduced-motion` aware) and move focus to the **first invalid control** (or bad recipe row button), and render a compact error-jump summary bar directly above the sticky Save bar with clickable chips for each invalid field.
  - Preserve existing `sessionStorage` cocktail draft behavior (`draftKeys.newCocktail`, `draftKeys.cocktail(id)`), `RestoredBanner`, pending-chip persistence, and in-flight edit preservation (`keepEdits`). Navigating `Back` silently keeps the local draft on this device (with the existing upload-in-progress confirm guard intact).

## Wave DAG

### Wave 1 — Two Parallel Deliverables (Disjoint `src/` Files)
1. **`stock-list-and-sheet`** *(build tier, port budget `E2E_PORT=3210..3219`)*
   - **Editable files:** `src/modules/catalog/read-service.ts`, `src/app/(admin)/admin/inventory/page.tsx`, `src/components/catalog/admin/InventoryManager.tsx`, new stock subcomponents under `src/components/catalog/admin/stock-*.tsx` (or `Stock*.tsx`), `tests/catalog/catalog-ui.e2e.spec.ts` (inventory test sections only), new unit/integration tests under `tests/catalog/`
   - **Out of scope:** `src/components/catalog/admin/CocktailEditorForm.tsx`, `src/components/catalog/admin/CocktailManager.tsx`, `src/components/catalog/admin/IngredientPicker.tsx`, `src/components/catalog/admin/CocktailGalleryManager.tsx`, `src/components/catalog/admin/shared.tsx`, `src/components/catalog/admin/draft-storage.ts`, `docs/plans/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, integration test `read-routes.integration.test.ts`, `E2E_PORT=3210 npx playwright test tests/catalog/catalog-ui.e2e.spec.ts --project=mobile-360`, plus Orca browser visual pass at `360x800`, `390x844`, and `1280x800`.

2. **`recipe-editor-and-save`** *(build tier, port budget `E2E_PORT=3220..3229`)*
   - **Editable files:** `src/components/catalog/admin/CocktailEditorForm.tsx`, `src/components/catalog/admin/IngredientPicker.tsx`, `src/components/catalog/admin/CocktailManager.tsx`, new recipe subcomponents under `src/components/catalog/admin/recipe-*.tsx` (or `Recipe*.tsx`), `tests/catalog/catalog-ui.e2e.spec.ts` (cocktail editor test sections only), new unit tests under `tests/catalog/`
   - **Out of scope:** `src/modules/catalog/**`, `src/app/(admin)/admin/inventory/**`, `src/components/catalog/admin/InventoryManager.tsx`, `src/components/catalog/admin/shared.tsx`, `src/components/catalog/admin/draft-storage.ts`, `docs/plans/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `E2E_PORT=3220 npx playwright test tests/catalog/catalog-ui.e2e.spec.ts --project=mobile-360`, plus Orca browser visual pass at `360x800`, `390x844`, and `1280x800`.

*(Coordinator merges PR 1 first, then rebases PR 2 on `origin/main` to reconcile any `catalog-ui.e2e.spec.ts` or `#336` drift cleanly before PR 2's final merge.)*

### Wave 2 — Closeout & Distillation (1 PR)
3. **`closeout-stock-recipe-editing`** *(build/sweep tier)*
   - Promote durable Co-Host Stock & Recipe Editor invariants into `.claude/rules/ui-components.md` (and `docs/architecture.md` if any documented behavior changed).
   - Delete `docs/plans/stock-and-recipe-editing.md`.
   - Verify `npm run docs:check` passes.
   - PR body includes `Closes #243`.

## Decision Log

- `2026-12-29`: **D1 (Multi-bottle switch)** — Approved **A1**: show `"M of N ▾"` expand pill (no parent `Switch`); direct and 1-bottle ingredients show a trailing `Switch`.
- `2026-12-29`: **D2 (Stock row editing, grouping & filtering)** — Approved **A**: bar-shelf category sections, tap row to open single non-nested Edit `Sheet` (`onBack` for bottles), `Out (N)` toggle chip + Category chip strip, live `"N drinks ready"` header count, 8s `Undo` toast on toggles.
- `2026-12-29`: **D3 (Recipe rows & editing)** — Approved **A**: compact 1-line recipe rows inside one card; tapping a row opens an Edit `Sheet` with Quantity, 1-tap unit chips (auto-hiding Quantity for unmeasured units), Specific bottle when applicable, Prep note, Required/Optional switch, Move up/down, and Remove.
- `2026-12-29`: **D4 (Add missing ingredient in picker)** — Approved **A**: inline quick-create step inside the same full-height Picker `Sheet` (pre-filled Name, Category chips, `In stock now` defaulting **ON**) flowing directly to Amount via `onBack`.
- `2026-12-29`: **D5 (Editor layout & photos)** — Approved **A**: recipe-first flow (compact Photos bar → Name & Description → Ingredients → Steps → collapsible `Details & tags` disclosure → sticky bottom Save bar).
- `2026-12-29`: **D6 (Drafts, saving & validation error jump)** — Approved **A**: immediate Stock switches with `Undo` toast; explicit Recipe/Sheet Save with silent `sessionStorage` draft protection; real `border-danger-border` + `aria-invalid` highlights, scroll+focus to first invalid field, and clickable error-jump summary above Save.
- `2026-12-29`: **#336 coordination** — Sibling Orca run `fix-336-inflight-revert` is already fixing `#336` in `shared.tsx`; Wave 1 PRs leave `shared.tsx` untouched and rebase cleanly if `#336` merges mid-wave.

## Next-Wave Notes

*(Populated by the coordinator between waves from `pr-lens-review` `Active Plan` notes; workers treat this file as read-only during parallel waves.)*

## Closeout Distillation Checklist

Before deleting this file in the final PR:
- [ ] Promote durable Stock list, single-Sheet editing, compact recipe rows, inline Ingredient Picker creation, sticky Save bar, and error-jump invariants to `.claude/rules/ui-components.md`
- [ ] Check whether `docs/architecture.md` needs any updates
- [ ] Delete `docs/plans/stock-and-recipe-editing.md` and verify `npm run docs:check` passes
- [ ] Confirm `#243` closes cleanly (`Closes #243`)
