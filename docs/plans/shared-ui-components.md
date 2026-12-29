# Plan: Shared UI Components & Tokens (Apricot)

- **Resolves:** #241 (and consolidated decisions #281–#294, plus #239 review notes `COR-N1`, `COR-N2`, `COR-N3`)
- **Status:** active
- **Created:** 2026-12-29

## Objective & Non-Goals

- **Goal:** Establish one shared **Apricot** design-token system and a small, zero-dependency React + Tailwind v4 UI primitive library (`src/components/ui/`), adopt it across every guest and Co-Host page, fix the `#239` accessibility/feedback follow-ups (`COR-N1`–`COR-N3`), and align page edges — giving epics `#242`, `#243`, and `#244` a consistent foundation.
- **Non-Goals / Out of Scope:**
  - A light theme or third-party component/icon library dependency.
  - Page layout redesigns, host bottom navigation, or guest two-column catalog redesign (owned by `#242`, `#243`, `#244`).
  - Renaming existing page titles, nav labels, or E2E-targeted button labels covered by `#242`/`#244` (internal host jargon & raw validation errors were already replaced in `#240`).
  - Changes to API contracts, database schema, OpenAPI output, or auth/access semantics.

## Shared Seams & Contracts

### 1. Apricot Token System (`src/app/globals.css`)
Defined via Tailwind v4 `@theme` + `:root` CSS custom properties so every component references semantic tokens instead of raw `neutral-*` / `amber-*` / `emerald-*` / `red-*` utilities:

| Role | Token (`--color-*` / CSS var) | Hex / Value | Contrast / Notes |
| :--- | :--- | :--- | :--- |
| Page background | `--color-bg` | `#1A1210` | Deep warm espresso |
| Elevated surface (cards, inputs, sheets) | `--color-surface` | `#30221C` | Paired with `--color-border-subtle` so cards stay crisp on TVs too |
| Secondary surface (selected tab, hover, toast) | `--color-surface-raised` | `#3D2C24` | Hover/pressed/active elevation |
| Pressed surface | `--color-surface-pressed` | `#46332A` | Interactive active row/button fill |
| Primary text | `--color-ink` | `#F7E6D8` | 15.2:1 on `bg`, 12.6:1 on `surface` |
| Muted text | `--color-ink-muted` | `#C2A898` | 7.5:1 on `bg`, 6.2:1 on `surface` |
| Subtle border / divider | `--color-border-subtle` | `#4A362D` | Card hairlines & row dividers |
| Control border (inputs, outline buttons, chips) | `--color-border-control` | `#8A6B5C` | 3.16:1 on `surface`, 3.81:1 on `bg` (WCAG 1.4.11) |
| Primary accent (1 main action per view/sheet) | `--color-accent` | `#FF9A5C` | Dark ink `#1A1210` = 8.8:1; hover `#FFA870`, active `#EB8547` |
| Accent 2 (stars, warning/missing) | `--color-accent-2` | `#FFD27A` | Distinct from `#FF9A5C` accent and crimson danger |
| Ready / in-stock semantic | `--color-ready` | `#5EE38E` | Border `#388757`, tint `rgba(94, 227, 142, 0.12)` |
| Warning / missing tint & border | `--color-warn-border` | `#A8823B` | Tint `rgba(255, 210, 122, 0.12)` |
| Destructive / error semantic | `--color-danger` | `#FF7B7B` | Clearly red/cool vs. Apricot; border `#C44545`, solid `#C93030` w/ `#FFF5F5` ink (4.97:1 rest / 4.52:1 pressed) |

- **Typography scale (`#283`, outside TV):** 4 roles — `title` (`24px` semibold), `heading` (`18px` semibold), `body` (`15px` regular / `14px` medium controls), `small` (`12px` medium muted). No uppercase eyebrow labels.
- **Borders & concentric corners (`#284`):** One level of card (`rounded-xl` / `14px`) with `1px` `border-subtle` dividers inside — never bordered boxes nested inside cards. Inner controls use `rounded-lg` (`10px`) with `border-control` (`>= 3:1`); pills/chips/switches use `rounded-full`.
- **Motion tokens (`#285`):** `--duration-press: 120ms`, `--duration-overlay: 160ms`, `--ease-standard: cubic-bezier(0.2, 0, 0, 1)`. Animate only open/close overlays and press/hover feedback; zero page-wide fade-ins; disable transitions/animations under `@media (prefers-reduced-motion: reduce)`.
- **Scrollbars (`#288`):** Subtle dark `scrollbar-color` / thin scrollbar styling on inner scroll containers.

### 2. Shared Primitive Library (`src/components/ui/`)
All primitives live under `src/components/ui/` with a clean barrel export `src/components/ui/index.ts` (added/updated cleanly across Waves 1–2):

- **Wave 1 (`src/components/ui/icons.tsx`, `Button.tsx`, `format.ts`, `frame.ts`, `src/app/not-found.tsx`):**
  - `icons.tsx` (`#287`): Lightweight inline SVG set (`StarIcon`, `SearchIcon`, `ArrowLeftIcon`, `ChevronUpIcon`, `ChevronDownIcon`, `ChevronLeftIcon`, `ChevronRightIcon`, `CloseIcon`, `CheckIcon`, `AlertTriangleIcon`, `CopyIcon`, `TrashIcon`, `SpinnerIcon`). Arrows only for genuine direction.
  - `Button.tsx` (`#241`, `#291`): `Button` + `buttonClasses({ variant, size })` helper (so `<Link>` / `<a>` stay visually identical) with variants `"primary" | "secondary" | "danger" | "danger-solid" | "ghost"`, `min-h-[44px] min-w-[44px]` touch target, tactile `:active` pressed feedback, and `pending` / `pendingLabel` state (`aria-busy`, spinner, disabled).
  - `format.ts` (`#290`, `#294`):
    - `formatGuestDate(iso, now?)` (relative `< 24h`, else short date like `25 Dec` / `25 Dec 2026`, hydration-safe) and `formatHostDateTime(iso)` (short date + `HH:MM`, no seconds, hydration-safe).
    - `formatRatingValue(average)` (always 1 decimal, e.g. `5.0`, used with `tabular-nums`).
    - `describeActionError(action, detail?)` shared helper naming what failed + next step (preserving intentionally vague auth/House Code errors per `docs/security.md`).
  - `frame.ts` (`#288`): Shared `PAGE_CONTAINER` (`mx-auto w-full max-w-5xl px-4`) + `surfaceCardClass` / `inputFieldClass` / `errorTextClass` constants so `AppHeader`, `AdminShell`, `CatalogHeader`, and catalog pages share the exact left edge.
  - `src/app/not-found.tsx` (`#294`): Styled Apricot 404 screen with a link back to `/`.
- **Wave 2 (`Toast.tsx`, `Sheet.tsx`, `Controls.tsx` — disjoint files built in parallel):**
  - `Toast.tsx` (`#241`, `#281`, `COR-N2`, `COR-N3`): `ToastProvider` mounted in `src/app/layout.tsx` + `useToast()` hook (`toast.show({ message, tone?: "status" | "error", action?: { label, onAction } })`). Fixed in-viewport bottom banner (`role="status"` / `role="alert"` via persistent live region so screen readers announce updates reliably), auto-dismisses non-error toasts (paused on hover/focus; longer timeout when Undo action is present), accessible dismiss button. Rule: fire only when it adds info (Undo, off-screen/cross-list effect, or error after a modal/sheet closes).
  - `Sheet.tsx` (`#241`, `#286`, `COR-N1`): Built on native `<dialog>`:
    - `Sheet`: Bottom sheet on mobile (`< sm`) / centered dialog on desktop, never nests a second `<dialog>`, supports multi-step swap (`step` / `onBack`) and in-place confirmation without stacking modals.
    - `ConfirmDialog`: Built on `Sheet`, with `Cancel` + destructive/primary confirm button (`pending` state supported).
    - **Focus contract (`COR-N1`):** Always calls `dialog.close()` before unmounting/dismissing, captures `document.activeElement` on open, and restores focus to the triggering element on cancel/close (or accepts `returnFocusRef` / deterministic fallback selector when the triggering row was deleted).
  - `Controls.tsx` (`#241`, `#282`, `#285`, `#289`):
    - `Switch`: Accessible `role="switch"` with `aria-checked`, 44px touch target wrapper, green `--color-ready` active track, disabled/pending support, stops row click propagation cleanly.
    - `SegmentedControl`: `role="group"` / link-or-button mode using `surface-raised` + subtle accent ring (never solid primary fill).
    - `Chip`: Pill filter toggle (`aria-pressed` or link `aria-current="true"`), `>= 3:1` unselected border, Apricot accent tint + border when selected, 44px touch target.
    - `Badge`: `tone="neutral" | "ready" | "warn" | "danger"` pill (`#282` rule: exceptions only in mostly-normal lists; both states in mixed lists; no fake live dots).
    - `Skeleton`: Single shared pulse placeholder respecting `prefers-reduced-motion`.

### 3. Promotion Mode Safety Invariant
- `src/app/layout.tsx` remains free of household data; `<ToastProvider>` renders an empty live region shell on `/promotion` and never interferes with the 2-slot slideshow DOM or soak tests.
- Any visual token updates touching `src/components/promotion/**` MUST pass `npm run test:e2e:soak` in addition to `npm run test:e2e` and visual inspection across `1920x1080`, `1280x720`, `960x540`, `1024x768`, `768x1024`.

## Wave DAG (1 Deliverable = 1 Worktree = 1 PR)

### Wave 1 — Foundations (1 PR)
1. **`ui-tokens-foundations`** — Apricot Tailwind v4 tokens in `src/app/globals.css`, `src/app/layout.tsx` body classes, `src/components/ui/{icons,Button,format,frame}.tsx`, `src/app/not-found.tsx`, header/content left-edge alignment (`AppHeader`, `AdminShell`, `CatalogHeader`, `src/app/(catalog)/page.tsx`, `src/app/(catalog)/cocktails/[cocktailId]/page.tsx`), plus unit tests.
   - **Target files:** `src/app/globals.css`, `src/app/layout.tsx`, `src/app/not-found.tsx`, `src/components/ui/{icons.tsx,Button.tsx,format.ts,frame.ts,index.ts}`, `src/components/shell/AppHeader.tsx`, `src/components/access/admin-shell.tsx`, `src/components/catalog/CatalogHeader.tsx`, `src/app/(catalog)/page.tsx`, `src/app/(catalog)/cocktails/[cocktailId]/page.tsx`, `tests/foundation/ui-foundations.test.ts`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `E2E_PORT=3110 npm run test:e2e`, `npm run docs:check`

### Wave 2 — Shared Primitives (3 Parallel PRs, Disjoint Files)
2. **`ui-toast`** — Always-in-view `Toast` + `ToastProvider` + `useToast` hook with optional Undo and accessible live regions (`COR-N2`/`COR-N3` contract), mounted in `src/app/layout.tsx`, plus unit tests.
   - **Target files:** `src/components/ui/Toast.tsx`, `src/app/layout.tsx`, `tests/foundation/ui-toast.test.ts`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `E2E_PORT=3120 npm run test:e2e`
3. **`ui-sheet-dialog`** — Native `<dialog>` `Sheet` + `ConfirmDialog` with proper `close()` focus restoration (`COR-N1`) and non-nesting step-swap / in-place confirm support, plus unit tests.
   - **Target files:** `src/components/ui/Sheet.tsx`, `tests/foundation/ui-sheet.test.ts`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`
4. **`ui-controls`** — `Switch`, `SegmentedControl`, `Chip`, `Badge`, and `Skeleton` primitives in `src/components/ui/Controls.tsx`, plus unit tests.
   - **Target files:** `src/components/ui/Controls.tsx`, `tests/foundation/ui-controls.test.ts`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`
*(Coordinator re-exports `Toast`, `Sheet`, `Controls` cleanly via `src/components/ui/index.ts` or each PR exports directly and Wave 3 / Wave 2 sweep updates `index.ts` cleanly without merge conflicts.)*

### Wave 3 — Adoption & Consolidation (2 Parallel PRs by Surface)
5. **`adopt-ui-guest`** — Adopt Apricot tokens & shared primitives (`Button`, `SegmentedControl`, `Chip`, `Badge`, `Toast`, `icons`, `format`) across guest catalog, filter bar, cocktail detail, reviews, and gate; retire duplicate style strings in `src/components/catalog/styles.ts`; keep existing E2E-targeted labels intact; update Promotion Mode TV palette tokens if needed and run soak + visual matrix.
   - **Target files:** `src/components/catalog/**` (excluding `admin/**`), `src/components/reviews/CocktailReviewsSection.tsx`, `src/components/reviews/ReviewForm.tsx`, `src/components/reviews/ReviewDraftBanner.tsx`, `src/components/reviews/ReviewerAvatar.tsx`, `src/components/access/GateUnlockForm.tsx`, `src/app/(gate)/gate/page.tsx`, `src/app/(catalog)/**`, `src/components/promotion/PromotionDisplayShell.tsx`, `src/components/promotion/PairingScreen.tsx`, `tests/catalog/**`, `tests/reviews/**`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `E2E_PORT=3130 npm run test:e2e`, `E2E_PORT=3135 npm run test:e2e:soak` (if `promotion/` touched), plus Orca browser / Playwright visual pass (360px mobile, 1280px desktop, 960x540/1920x1080 TV)
6. **`adopt-ui-admin`** — Adopt Apricot tokens & shared primitives (`Button`, `Sheet`, `ConfirmDialog`, `Toast`, `SegmentedControl`, `Switch`, `Badge`, `Skeleton`, `icons`, `format`) across all Co-Host admin views (`access`, `displays`, `tokens`, `cocktails`, `inventory`, `moderation`, `promotion` admin, `export`); retire duplicated style strings & old `Modal`/`ConfirmModal` in `src/components/access/ui.tsx` and `Badge` in `src/components/catalog/admin/shared.tsx`; resolve `COR-N1` (focus restore on confirm/cancel), `COR-N2` (House Code rotation toast + visibility), and `COR-N3` (error toasts with `role="alert"` after modal close); ensure at most 1 primary button per view/sheet.
   - **Target files:** `src/components/access/**` (excluding `GateUnlockForm.tsx`), `src/components/catalog/admin/**`, `src/components/reviews/ModerationDashboard.tsx`, `src/components/promotion/PromotionSettingsManager.tsx`, `src/components/promotion/PromotionDeckPreview.tsx`, `src/components/media/ExportBackupClient.tsx`, `src/app/(admin)/**`, `tests/access/**`, `tests/promotion/admin-promotion-ui.e2e.spec.ts`, `tests/media/export-ui.e2e.spec.ts`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `E2E_PORT=3140 npm run test:e2e`, plus Orca browser visual pass (360px mobile & 1280px desktop across admin screens)

### Wave 4 — Closeout & Distillation (1 PR)
7. **`closeout-ui-docs`** — Promote durable Apricot token, primitive, accessibility, copy, and cross-epic design rules (`#281`–`#294`) into `.claude/rules/ui-components.md` and `docs/architecture.md`; delete `docs/plans/shared-ui-components.md`; verify `npm run docs:check` passes; PR body includes `Closes #241`.

## Decision Log

- `2026-12-29`: **Palette (#241)** — Approved **Apricot** (`#1A1210` bg, `#30221C` surface, `#F7E6D8` text, `#FF9A5C` accent, `#FFD27A` accent-2) with semantic companions: muted `#C2A898`, control border `#8A6B5C` (`3.16:1` on surface, `3.81:1` on bg), green ready `#5EE38E`, gold accent-2 missing/warning `#FFD27A`, crimson danger `#FF7B7B`/`#C93030` (`>= 4.5:1` across rest/hover/pressed).
- `2026-12-29`: **Prototype gate (#241)** — Reviewed side-by-side HTML mockups directly; execute Waves 1–3 with automated E2E + visual passes (no separate prototype route).
- `2026-12-29`: **Toasts (#281, COR-N2, COR-N3)** — Always-in-view fixed `Toast` with live regions; show only when it adds info (Undo, off-screen/cross-list effect, or modal-close error).
- `2026-12-29`: **Color roles & badges (#282, #291)** — Solid Apricot strictly for at most 1 primary button per view/sheet; selected controls use `surface-raised` + subtle ring. Badges mark exceptions only in mostly-normal lists, both states in mixed lists; no fake live dots. Button labels name the object unless immediately adjacent to it.
- `2026-12-29`: **Typography (#283)** — 4 sizes outside TV (`title`, `heading`, `body`, `small`); no uppercase eyebrow labels.
- `2026-12-29`: **Borders & corners (#284)** — One level of card with thin inner dividers (no nested boxes); `>= 3:1` control borders; concentric radii (`14px` card → `10px` control, `999px` pills).
- `2026-12-29`: **Loading & motion (#285)** — Keep existing content during refreshes + 1 shared `Skeleton` for initial empty loads; animate only open/close & press states; always respect `prefers-reduced-motion`.
- `2026-12-29`: **Two-step sheets (#286, COR-N1)** — Never nest `<dialog>` modals; confirm destructive actions in-place or swap steps inside the same `Sheet`; always call `close()` and restore trigger focus (or deterministic fallback if trigger row was removed).
- `2026-12-29`: **Icons, arrows & separators (#287)** — Small zero-dependency inline SVG set in `src/components/ui/icons.tsx`; arrows only for true direction; middle dots only for compact inline facts.
- `2026-12-29`: **Page frame & scrollbars (#288)** — Fix header/content left-edge alignment now across guest and host pages + subtle dark scrollbar styling; keep guest (photo-led) vs. host (title+action-led) frames distinct for `#242`/`#244`.
- `2026-12-29`: **Row tap behavior (#289)** — Row tap opens/edits with hover & pressed states; trailing `Switch` toggles independently (host list conversions land in `#243`/`#244`).
- `2026-12-29`: **Dates, times & numbers (#290)** — `tabular-nums` for amounts/counts; 1-decimal ratings; relative `< 24h` then short date for guests; short date + `HH:MM` (no seconds) for hosts.
- `2026-12-29`: **Explanatory text & everyday words (#292, #293)** — `#240` already replaced internal host jargon & raw errors; record remaining plain-word glossary & contextual privacy notice rules in `.claude/rules/ui-components.md` for `#242`/`#243`/`#244` while keeping existing labels stable in `#241`.
- `2026-12-29`: **Errors & 404 (#294)** — Shared error helper naming what failed + next step (keeping auth/House Code vague per `docs/security.md`) + styled Apricot `src/app/not-found.tsx`.

## Next-Wave Notes

### From Wave 1 (`#340` `ui-tokens-foundations`)
- **`COR-N1` (Hydration-safe dates):** `formatHostDateTime`, and `formatGuestDate` with `now`, use the viewer's local time zone. Wave 3 client callers MUST gate behind `useHydrated()` and render `formatUtcDateTime` (or `formatGuestDate` without `now`) until hydrated.
- **`COR-N2` (`Button` `className`):** `Button` appends `className` without Tailwind class merging. Wave 3 callers MUST pass layout classes only (width, margin, self-alignment), never overriding padding, text size, or color.
- **`DI-N1` (Retire local date formatters):** Move `LocalTime` (`src/components/access/ui.tsx`), `ReviewDraftBanner.tsx`, and `RestoredBanner` (`src/components/catalog/admin/shared.tsx`) to the shared `src/components/ui/format.ts` helpers in Wave 3.
- **`SEC-N1` (`describeActionError` detail):** Pass only safe text (`describeFailure(...)` output or fixed strings) as `detail`, never raw errors or stack messages; keep auth and House Code failures intentionally vague per `docs/security.md`.

### From Wave 2 (`#341` `ui-controls`, `#343` `ui-sheet-dialog`, `#344` `ui-toast`)
- **`ui-controls` (`COR-N1`, `COR-N2`, `COR-N3`, `RES-N1`, `RES-N2`):**
  - `Skeleton` defaults to `rounded-lg`; use `rounded-full!` if a circular skeleton is ever needed.
  - Every `Switch` adoption site MUST supply an accessible name (`label` or `aria-label`).
  - Avoid placing `Badge tone="danger"` directly on `bg-surface-raised` (including hovered rows), where text contrast is `4.35:1`; render it on `bg-surface` or `bg-bg`.
  - `Switch` uses native `disabled` while `pending`; verify keyboard focus behavior when adopting.
  - `Skeleton` is `aria-hidden="true"` — pair with `aria-busy` or status text and an error state.
- **`ui-sheet-dialog` (`COR-N1`, `COR-N2`, `COR-N3`, `COR-N5`, `RES-N1`, `RES-N2`):**
  - On step swaps (`onBack` / next step) inside `Sheet`, focus the new step's heading or first input so screen readers know the step changed.
  - When a view closes a `ConfirmDialog` and *then* reloads its list (deleting the triggering row asynchronously, e.g., `DisplaysManager`), pass a stable `returnFocusRef` or `fallbackFocusRef` (e.g., list heading or section action).
  - React `autoFocus` on children inside `Sheet` is superseded by native `<dialog>` initial focus (Close button); check `IngredientPicker` if moved into a `Sheet`.
  - `onDismiss` MUST always close the `Sheet`; `busy` removes dismissal paths, so adopters MUST reset `busy` on failure and bound requests.
  - Wave 3 E2E specs SHOULD verify `Sheet` open, Escape close, and delete-row focus restoration (`COR-N1`).
- **`ui-toast` (`DI-N1`, `DI-N2`, `SEC-N1`, `COR-N1`, `COR-N2`, `COR-N3`, `RES-N1`):**
  - Toast `action.onAction` rejections are swallowed by `ToastProvider`; callers MUST catch failures inside `onAction` and call `toast.show({ tone: "error", ... })`, and bound Undo requests.
  - Toasts survive client-side navigation — **NEVER** put House Codes, Invite Links, API Tokens (`hb_tok_*`), or personal emails in toast messages!
  - Always show toasts *after* closing any native `<dialog>` `Sheet`/`ConfirmDialog` (native top-layer dialogs sit above fixed `z-50` toasts).
  - In `adopt-ui-admin`, replace `InventoryManager`'s existing inline/local toast rather than running two toast systems side by side.
  - Note: one active toast replaces any prior toast (including an unused Undo or unread error).

## Closeout Distillation Checklist

Before deleting this file in the final PR:
- [ ] Promote durable Apricot token, primitive, accessibility, formatting, and cross-epic UX rules (`#281`–`#294`) to `.claude/rules/ui-components.md`
- [ ] Update `docs/architecture.md` with any durable UI/module map entries (`src/components/ui/`)
- [ ] Verify whether any ADR is needed or affected (none reversed; no external UI dependency added per ADR-0001)
- [ ] Delete `docs/plans/shared-ui-components.md` and verify `npm run docs:check` passes
- [ ] Confirm `#241` closes cleanly (`Closes #241`) and update `#241` labels/summary as needed
