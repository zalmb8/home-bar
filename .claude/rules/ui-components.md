---
paths:
  - "src/app/**/*.tsx"
  - "src/app/globals.css"
  - "src/components/**/*.tsx"
  - "src/components/**/*.ts"
---

# Shared UI & Apricot Design System Invariants

All guest and Co-Host screens share the **Apricot** token system in `src/app/globals.css` and zero-dependency primitives in `src/components/ui/` (no external UI or icon libraries per ADR-0001).

## Tokens, Colour Roles & Contrast
- MUST use semantic Apricot tokens (`bg-bg`, `bg-surface`, `bg-surface-raised`, `bg-surface-pressed`, `text-ink`, `text-ink-muted`, `border-border-subtle`, `border-border-control`, `bg-accent`, `text-accent-ink`, `text-accent-2`, `text-ready`, `border-ready-border`, `bg-ready-tint`, `border-warn-border`, `bg-warn-tint`, `text-danger`, `border-danger-border`, `bg-danger-solid`, `text-danger-ink`), never raw Tailwind palette utilities (`neutral-*`, `amber-*`, `emerald-*`, `red-*`).
- `--color-border-control` (`#8a6b5c`, `3.16:1` on `surface`, `3.81:1` on `bg`) meets WCAG 1.4.11 (`>= 3:1`) for inputs, outline buttons, and unselected chips. `--color-danger-solid` (`#c93030`) keeps `#fff5f5` labels `>= 4.5:1` across rest, hover, and pressed states.
- **One primary action:** Solid Apricot (`Button variant="primary"`) is reserved for **at most one primary action per view or sheet**. Selected tabs, status filters, and chips MUST use `SegmentedControl` / `SegmentedNav` (`bg-surface-raised` + subtle accent ring) or `Chip` (`bg-accent/15 border-accent`), never solid primary fill.
- **Badges for exceptions:** In mostly-normal lists (such as moderation), mark only exceptions (`Hidden`, `Out`, `Missing`) and leave the normal state plain. Mark both states only in mixed lists (`All drinks`, matched bottles). Never add fake live dots.
- Avoid placing `Badge tone="danger"` on `bg-surface-raised` (including hovered rows), where text contrast drops to `4.35:1`; render it on `bg-surface` or `bg-bg`.

## Typography, Surfaces, Motion & Alignment
- **Four text sizes outside TV:** Use `textClass` (`title`, `heading`, `body`, `small`) from `@/components/ui`. Do not use all-caps eyebrow labels.
- **One level of card & concentric corners:** Group content in at most one `surfaceCardClass` (`rounded-xl`, `14px`) with `border-border-subtle` dividers inside — never nest bordered boxes inside cards. Inner controls use `rounded-lg` (`10px`).
- **Page frame:** Every header and page `<main>` uses `PAGE_CONTAINER` (`mx-auto w-full max-w-5xl px-4`) so left edges align identically across guest and host views.
- **Icons:** Use inline SVGs from `src/components/ui/icons.tsx` instead of Unicode glyphs (`★ ⚠ ↑ ↓ ← ✕`). Keep arrows only for genuine direction (Back, Reorder, Carousel). *(Promotion Mode TV slides and preview currently retain text stars where E2E specs assert them.)*
- **Loading & motion:** Keep existing content visible on refreshes and use `Skeleton` (paired with `aria-busy` or status text and an error state; use `rounded-full!` for circular placeholders) for empty initial loads. Animate only open/close overlays and press/hover feedback; never add page-wide fade-ins or bypass `prefers-reduced-motion`.

## Interactive Primitives (`Button`, `Sheet`, `Toast`, `Switch`)
- **`Button`:** Pass layout classes only (width, margin, alignment) via `className`; `Button` appends `className` without Tailwind class merging.
- **Never nest `<dialog>` modals (`Sheet` / `ConfirmDialog`):** Use in-place confirmation or swap content inside the same `Sheet` (`onBack` / `backLabel`). On every step swap inside a `Sheet`, move focus to the new step's `tabIndex={-1}` heading or primary control.
- **Focus restoration:** Every confirmation or sheet MUST use `Sheet` / `ConfirmDialog` from `@/components/ui`. Clear any `returnFocusRef` when opening a dialog so a subsequent Cancel/Escape returns focus to the trigger; set `returnFocusRef` (or `fallbackFocusRef`) to a stable heading/action when confirming removes or reloads the triggering row. Always reset `busy` on failure so the user is never trapped.
- **`Toast` / `useToast`:** Show toasts only when they add information (Undo, off-screen/cross-list effect, or post-modal error). Always close any native `<dialog>` *before* calling `toast.show()` (top-layer dialogs sit above fixed toasts), call `toast.dismiss()` when retrying a failed mutation, and catch failures inside `action.onAction` to show an error toast.
- **Toast privacy:** Toasts survive client-side navigation — MUST NOT put House Codes, Invite Links, API Tokens (`hb_tok_*`), or personal emails in toast messages.
- **`Switch`:** Always supply an accessible name (`label` or `aria-label`). In future host lists (`#243`/`#244`), tapping the row opens details while the trailing `Switch` (`stopPropagation`) toggles stock independently.

## Formatting, Copy & Errors
- **Hydration-safe dates:** Always gate `formatHostDateTime(iso)` and `formatGuestDate(iso, new Date())` behind `useHydrated()`, rendering `formatUtcDateTime(iso)` (or `formatGuestDate(iso)` without `now`) until hydrated. Use `tabular-nums` on ratings, counts, and recipe amounts; ratings always show 1 decimal (`formatRatingValue`).
- **Errors:** Use `describeActionError(action, detail)` with safe text (`describeFailure(...)` or fixed strings, never raw errors) naming what failed and the next step. Keep Gate / House Code / auth errors intentionally vague per `docs/security.md`. Keep `src/app/not-found.tsx` and `/promotion` HTML completely free of household data.
- **Cross-epic wording & prose conventions (for `#242`, `#243`, `#244`):** Prefer everyday words on screen ("Ready to make" / "Not tonight", "Drinks", "Stock", "Guests", "TV") while keeping spec terms in code and APIs; show privacy/TV notices contextually when they apply (e.g., review TV notice once rating `>= 4` with a comment) and trim repeated help prose.

## Guest Browsing, Drink Page & Rating
- **Catalog (`/`):** Plain two-column mobile grid (`grid-cols-2`) with `eager={index < 2}`, which protects the `< 2.0s` throttled 4G LCP budget (`T28`). One compact sticky control bar: Search, a `Filter` button and a `Ready to make (N)` / `All drinks (M)` `SegmentedNav`. Key its options by position, never by the live-count label.
- **Filter & sort `Sheet`:** Live disjunctive counts come from `GET /api/v1/cocktails/facets`; keep the `AbortController`, the guard against stale or out-of-order answers and the `15s` timeout. Disable non-selected `0`-count chips. A cleared draft can be applied even at `0`.
- **No real photo:** Catalog cards show a warm Apricot tinted typographic panel (`baseSpirit` + name, no generic martini outline). The drink page omits the photo box entirely, so title and ingredients start at the top.
- **Drink page photos and recipe (`/cocktails/[cocktailId]`):** Photos use a native horizontal scroll-snap strip (`role="group"`, `44px` arrows and pagination dots). Recipe rows are plain and scannable, with bold `tabular-nums` amounts.
- **Unavailable and related drinks:** An unavailable drink gets a quiet inline `Not tonight: we're out of ...` status line below the title block, never suggesting a substitute bottle, then `Other drinks to try`. A Makeable drink ends with `Related drinks`. That optional read degrades to `[]` on failure, while `getCocktailDetail` and `listVisibleReviews` stay fail-closed.
- **Back link origin:** `CatalogCardLink` marks the origin only when `pathname === "/"`.
- **Star rating:** One compact row of 5 inline SVG stars, tap or slide, `1.0`–`5.0` in `0.5` steps. Tapping the same star again gives half a star less (WCAG 2.5.7). Keep `touch-action: pan-y` and the synchronized native `<input type="range">` with its `Enter` submit guard.
- **Review disclosure:** A new Review starts as stars alone; comment and submit appear once rated (or when editing or restoring a draft). Show the Promotion Mode TV notice only when `rating >= 4.0` with a non-empty comment, linked to Submit by `aria-describedby`.
