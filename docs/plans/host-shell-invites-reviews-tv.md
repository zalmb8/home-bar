# Plan: Host Menu, Invites, Reviews and TV (#244)

Ephemeral. Read-only for workers during a wave; the coordinator updates it between waves; the final PR deletes it after promoting durable facts into `.claude/rules/ui-components.md` and `docs/`.

## Objective

Make every Co-Host task usable one-handed on a `390x844` phone and polish the unattended TV display:

1. Replace the 3-row 157px host header with a 5-place mobile bottom tab bar (`Drinks`, `Stock`, `Guests`, `TV`, `Settings`) and compact desktop bar while keeping all existing `/admin/*` URLs alive.
2. Turn `/admin/access` into a fast door-entry screen (1-tap door QR + native `Share` + compact House Code + tucked Printed QR signs and Rotate disclosures), building on `#396`.
3. Collapse 5–6 buttons per review card into one `···` action `Sheet` with instant Hide, 8s `Undo`, and `Add reason`.
4. Unify `/admin/promotion` and `/admin/displays` into one TV experience (`Deck | Screens | Preview`) with compact drink rows and a sticky bottom Save bar.
5. Eliminate the ~40% empty void on comment-free TV slides and resolve `#117` (`COR-N1`, `COR-N5`, `COR-N6`, `COR-N7`, plus Linux DejaVu extreme-text regressions).

Parent issue: #244 (consolidates #117).

## Waves

| Wave | PR | Scope | Depends on |
| :--- | :--- | :--- | :--- |
| 1 | A. `host-nav-settings` | 5-place nav shell (`AppHeader`, `AdminShell`, mobile bottom tab bar, desktop nav), `/admin/settings` hub, `Guests` sub-nav, `Toast` `secondaryAction` + bottom-bar clearance, `RecipeSaveBar` tab-bar hide seam, new SVG icons | – |
| 1 | B. `door-invite-screen` | Door-ready `/admin/access` (`GuestAccessManager`, `PrintedCodesManager` disclosure, native `Share`, compact House Code, tucked Rotate with `#rotate-code` auto-open) | – |
| 1 | C. `tv-slide-layout` | Comment-free TV slide editorial layout (steady 50/50 split) + `#117` fixes (measured overflow fit, `+N more` badges, `32vh` portrait photo floor, `overflow-hidden` QR card, `--u` comment, DejaVu regression tests + soak) | – |
| 2 | D. `reviews-menu-undo` | Compact `ModerationDashboard` (`···` action `Sheet`, instant Hide with 8s `Add reason` + `Undo` toast) | A |
| 2 | E. `unified-tv-admin` | Unified TV admin (`Deck | Screens | Preview`, compact drink rows, sticky bottom Save bar, `/admin/displays/pair` deep link) + closeout (distill durable rules, delete this plan, close #244) | A, C |

Wave 1 deliverables A, B, and C have completely disjoint editable files.

## Settled Decisions (Approved)

| ID | Choice | Key Contract |
| :--- | :--- | :--- |
| D1 | **A** — 5-tab mobile bottom bar + keep existing `/admin/*` URLs alive | Places: **Drinks** (`/admin/cocktails`), **Stock** (`/admin/inventory`), **Guests** (`/admin/access`, `/admin/moderation`), **TV** (`/admin/promotion`, `/admin/displays`), **Settings** (`/admin/settings`, `/admin/tokens`, `/admin/export`). Slim mobile header (`48px` target) with page title + `Guest menu` (`/`). Sign out moves to Settings on mobile (stays in desktop bar too). |
| D2 | **A** — 1-tap `Show door QR` (24h default, selectable `1h–7d`) + native `Share` + compact House Code | Never auto-mint an Invite Link on page load (single Invite Links cannot be revoked). Hide raw monospace URL behind copy/fallback. Keep `#396` Printed QR signs & `PrintSign` (`ecc="Q"`) intact; auto-open Rotate disclosure when `location.hash === "#rotate-code"`. |
| D3 | **A** — Single `···` action `Sheet` + instant Hide with 8s `Add reason` + `Undo` toast | Hiding calls `POST /api/v1/reviews/:id/hide` with `{ reason: null }`, closes the Sheet first, reloads, and shows a Toast with `secondaryAction` (`Add reason` -> opens reason Sheet) and `action` (`Undo` -> calls `/unhide`). |
| D4 | **A** — Unified TV screen (`Deck \| Screens \| Preview`) + top screen-status pill | One client shell rendered on `/admin/promotion` (default `deck`) and `/admin/displays` (default `screens`, preserving `?code=XXXX-XXXX` pre-fill from `/admin/displays/pair`). Desktop (`>= lg`) may keep Preview beside Deck. |
| D5 | **A** — Sticky bottom Save bar + compact drink rows | Preserves `PUT /api/v1/promotion/settings` optimistic concurrency (`expectedUpdatedAt` / `409 CONFLICT`) and `sessionStorage` draft recovery. Exception badges only (`Out`, `No photo`) + filter chips (`All`, `Pinned`, `Excluded`). |
| D6 | **A** — Steady 50/50 landscape split + expanded editorial stack when no comment | Zero horizontal seam jump during cross-fades. Without a comment, drop the empty `flex-1` container, allow up to 5 description lines with balanced spacing above the bottom-anchored `28vh` QR card, and label the QR card `"Scan for recipe & rating"` when unrated. |
| D7 | **A** — Runtime free-space measurement (`ResizeObserver`) + `+N more` badge + `32vh` portrait photo floor | Plus `#117` fixes: `overflow-hidden` on `qr-card` (`COR-N7`), fix `--u` comment (`COR-N6`), and add the 2 DejaVu extreme-text regression cases (`COR-N3`) to `LAYOUT_CASES`. Must pass `npm run test:e2e:soak`. |

## Shared Seams (Wave 1 -> Wave 2)

- **Host bottom tab bar (`data-host-tabbar`):** Rendered by `AppHeader` / `AdminShell` on `< md` (`fixed inset-x-0 bottom-0 z-30`). `AdminShell` `<main>` reserves `pb-24 md:pb-6` so content clears it.
- **Hide tab bar during full-screen editing (`data-hide-host-tabbar`):** Set on `RecipeSaveBar` so CSS in `src/app/globals.css` hides `[data-host-tabbar]` on `< md` while editing a recipe, leaving `RecipeSaveBar` flush at `bottom-0`.
- **Sticky bar above tab bar (`data-above-host-tabbar`):** Available for Wave 2's TV sticky Save bar so it sits cleanly above `[data-host-tabbar]` on `< md` and at `bottom-0` on `md+`.
- **Toast clearance (`data-toast-container`):** `ToastProvider` wrapper lifts above `[data-host-tabbar]` on `< md` whenever `[data-host-tabbar]` is present and `[data-hide-host-tabbar]` is absent.
- **Toast `secondaryAction`:** `ToastOptions` in `src/components/ui/Toast.tsx` gains optional `secondaryAction?: ToastAction` (styled quietly next to the primary accent `action`) for Wave 2's `Add reason` + `Undo` hide toast.
- **`Guests` sub-nav in `AdminShell`:** `AdminShell` renders a `SegmentedNav` (`Invite` -> `/admin/access`, `Reviews` -> `/admin/moderation`) when the active path is `/admin/access` or `/admin/moderation`, and a back link to `/admin/settings` when on `/admin/tokens` or `/admin/export`.
- **`CatalogHeader` (`Host tools`):** Stays linked to `/admin/access` (preserving existing E2E navigation assertions and landing Co-Hosts directly on the door Invite screen).

## Decision Log

| Decision | Reason |
| :--- | :--- |
| Keep all existing `/admin/*` URLs alive alongside `/admin/settings` | Avoids breaking bookmarks, `docs/security.md` / `docs/operations.md` lockdown runbooks, `/admin/displays/pair` TV QR codes, and existing E2E navigation |
| Never auto-mint Invite Links on page open | Single Invite Links cannot be revoked (`docs/security.md`); 1-tap `Show door QR` keeps door entry fast without minting dead tokens |
| Keep 50/50 split on comment-free TV slides | Prevents jarring horizontal photo-seam jumps during 500ms cross-fades between commented and uncommented slides |

## Next-Wave Notes

- **PR E (`unified-tv-admin`, from PR #412 `RES-N1`):** `[data-above-host-tabbar]` in `src/app/globals.css` is currently unlayered (so Tailwind utilities like `lg:static` cannot override it) and `[data-toast-container]` / `scroll-padding-bottom` clear only `[data-host-tabbar]`. When wiring the TV sticky Save bar in PR E, layer `[data-above-host-tabbar]` (e.g. `@layer components`) and ensure toasts and scroll-padding also clear it while visible.
- **Closeout (from PR #407 `COR-N3`):** Promote into `.claude/rules/ui-components.md`: never auto-mint an Invite Link on page load, and `#rotate-code` must auto-open the Rotate disclosure.
- **Closeout (from PR #408 `COR-N2`):** Promote into `.claude/rules/promotion-display.md`: `fitSlide` owns inline clamp/font-size/`hidden` on `data-fit` elements, the observed `<article>` must never be sized by its content, and the `ResizeObserver` disconnects on unmount.
- **Closeout (from PR #412 `COR-N1`):** Promote into `.claude/rules/ui-components.md`: `data-host-tabbar`, `data-hide-host-tabbar`, `data-above-host-tabbar`, `data-toast-container`, `Toast` `secondaryAction`, and the mobile header single-`<h1>` rule below `md`.

## Closeout

- [ ] Durable UI & navigation invariants promoted into `.claude/rules/ui-components.md` (and `docs/` if any operational/architecture wording changed)
- [ ] `docs/plans/host-shell-invites-reviews-tv.md` deleted in the final PR
- [ ] `npm run docs:check`, unit, integration, E2E, and `test:e2e:soak` pass on clean `main`
- [ ] Issue #244 closed via `Closes #244`
