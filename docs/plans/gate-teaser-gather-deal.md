# Plan: Gate Teaser Fan & Gather-and-Deal Unlock Transition

- **Resolves:** #385
- **Status:** active
- **Created:** 2026-12-31

## Objective & Non-Goals

- **Goal:** Upgrade the guest House Code gate (`/gate`) to display a strictly bounded fanned teaser of tonight's featured drinks (Drink of the Week centered with 2 House Favourites fanned behind it in `shelf` mode, or 1 centered card in `spotlight` mode) backed by a narrow, `thumb`-only unauthenticated preview route (`GET /api/v1/media/gate-preview/[photoId]`), and animate those cards via a root-level **Gather & Deal** coaster transition directly into `FavouritesShelf` (or `Spotlight`) on `/` when the House Code unlocks.
- **Non-Goals / Out of Scope:**
  - Opening or relaxing `/api/v1/media/cocktails/[photoId]/[variant]` or `/api/v1/media/avatars/[userId]/[avatarHash16]` (must remain 100% authenticated and unchanged).
  - Exposing descriptions, Co-Host `featuredNote`, recipes/ingredients, stocked bottles, review comments, reviewer names/avatars, emails, or any unmakeable / 4th+ cocktail on `/gate` or via `/api/v1/media/gate-preview/[photoId]`.
  - Showing the teaser fan in `pairedDisplay` state or when `mode === "none"`.
  - Running the Gather & Deal flight animation under `prefers-reduced-motion: reduce`.
  - Adding external animation or UI libraries (ADR-0001).

## Shared Seams & Contracts

All code, tests, docs, PRs, and screenshots must follow repository public privacy hygiene (`AGENTS.md`): synthetic placeholders only, no real personal data or live origins, no local absolute paths.

### 1. Gate Teaser Projection (`src/modules/catalog/read-service.ts`)
- `GATE_TEASER_MAX_CARDS = 3`
- Types (also re-exported type-only from `src/components/catalog/types.ts` for Wave 2 client components):
  - `GateTeaserHeroPhoto`: `{ id: string; altText: string | null; width: number; height: number; previewUrl: string }` where `previewUrl` is `/api/v1/media/gate-preview/${id}` and `width`/`height` are `thumbWidth`/`thumbHeight`.
  - `GateTeaserCard`: `{ id: string; name: string; baseSpirit: string | null; featured: boolean; aggregateRating: { averageRating: number | null; reviewCount: number }; heroPhoto: GateTeaserHeroPhoto | null }`.
  - `GateTeaser`: `{ mode: "none" | "spotlight" | "shelf"; cards: GateTeaserCard[] }`.
- `projectGateTeaser(discovery: CatalogDiscovery): GateTeaser`:
  - Pure strict-allowlist projection over `getCatalogDiscovery()`.
  - `mode === "none"` → `{ mode: "none", cards: [] }`.
  - `mode === "spotlight"` → at most 1 card; `mode === "shelf"` → at most 3 cards (already ordered `[featured-or-#1, next, next]` by `getCatalogDiscovery()`).
  - Copies only the allowlisted fields above; never copies `description`, `featuredNote`, `flavorProfiles`, `tags`, `matchedBottles`, `missingRequiredItems`, `createdAt`, `updatedAt`, or `/api/v1/media/cocktails/...` URLs.
- `getGateTeaser(txOrDb?: DbExecutor, requestId?: string): Promise<GateTeaser>`:
  - Calls `getCatalogDiscovery(txOrDb, requestId)` and returns `projectGateTeaser(discovery)`.
  - **Fail-soft for `/gate` SSR:** catches transient DB/review read failures (`error instanceof AppError && error.status === 503` or `isDatabaseFailure(error)`), logs via `logDbWarning("gate_teaser_unavailable", error, requestId)`, and returns `{ mode: "none", cards: [] }` so a catalog hiccup never blocks unlocking `/gate`.
- `getGatePreviewMediaEligibility(photoId: string, txOrDb?: DbExecutor, requestId?: string): Promise<{ photoId: string; cocktailId: string; key: string; byteSize: number } | null>`:
  - Runs in a single repeatable-read snapshot (`onSnapshot`).
  - Evaluates `projectGateTeaser(await getCatalogDiscovery(tx, requestId))`, checks whether `photoId` matches `card.heroPhoto?.id` in the live top-3 teaser set, and if matched resolves `{ key, byteSize }` for the `thumb` derivative via `getMediaEligibility(photoId, tx)` (confirming `isHero && isMakeable`).
  - **Fail-closed:** does NOT swallow DB/review errors; caller maps failures to `503`.

### 2. Dedicated Narrow Media Route (`GET /api/v1/media/gate-preview/[photoId]`)
- **Rate-limit bucket (`gate_preview_media`):**
  - Added to `QUOTAS` in `src/modules/access/rate-limit.ts` (`limit: 60, windowSeconds: 60, burst: 30`), `RoutePolicy["rateLimitBucket"]` in `src/modules/access/types.ts`, and `browserQuota()` in `src/modules/access/auth-middleware.ts` keyed by `ip:${extractClientIp(request.headers, requestId)}`.
- **Policy (`GATE_PREVIEW_MEDIA_ROUTE_POLICY` in `src/modules/media/media-streaming.ts`):**
  - `allowedPrincipals: ["ANONYMOUS", "BAR_GUEST_AUTH_LOCKED", "GUEST_PASS", "BAR_GUEST_AUTH_UNLOCKED", "COHOST_BROWSER"]`
  - Excludes `DISPLAY_SESSION` (`403 FORBIDDEN_SCOPE` for healthy paired displays; `401` for revoked/expired displays) and `API_TOKEN` (`403 API_TOKEN_ACTION_FORBIDDEN`).
  - `isPromotionRoute: false`, `isCheckIn: false`, `rateLimitBucket: "gate_preview_media"`, `failureMode: "api_json"`.
- **Handler (`handleGatePreviewMediaRequest` in `src/modules/media/media-streaming.ts`, routed from `src/app/api/v1/media/gate-preview/[photoId]/route.ts`):**
  - Authenticates and applies IP rate limit via `authenticateRequest(request, GATE_PREVIEW_MEDIA_ROUTE_POLICY)` first.
  - Validates `photoId` against `UUID_V7`. Any invalid UUID, unknown ID, non-hero photo, 4th+ favourite, or unmakeable cocktail throws `notFound()` (`404 NOT_FOUND`) **before** `If-None-Match` (`304`) or storage reads (uniform `404`, no probing).
  - Unreadable DB or thrown storage read error fails closed with `503 SERVICE_UNAVAILABLE` (missing blob on an eligible teaser photo also fails closed or returns `404`; storage read exceptions always return `503` without leaking storage hostnames).
  - Streams only the `thumb` WebP derivative (`640px`, EXIF/GPS-stripped) with ETag `"gp-${photoId}-thumb"`.
  - Response headers via `buildGatedMediaHeaders(..., { maxAgeSeconds: 60 })`:
    - `Cache-Control: private, max-age=60, must-revalidate`
    - `X-Robots-Tag: noindex, nofollow`
    - `X-Content-Type-Options: nosniff`
    - `Vary: Cookie, Authorization`, `ETag`, `Content-Type: image/webp`, `Content-Disposition: inline`, `X-Request-Id`, `X-RateLimit-*`.
- **OpenAPI:** Register `GET /api/v1/media/gate-preview/{photoId}` in `src/modules/media/openapi-media.ts` alongside the existing media routes.

### 3. Gate Fan Showcase & Cross-Route "Gather & Deal" Transition (Wave 2)
- **Root-level provider (`src/components/access/GateTransitionProvider.tsx` mounted in `src/app/layout.tsx`):**
  - Holds in-memory flight state (`idle` → `gathering` → `dealing` → `settling` → `idle`) so the fixed overlay survives the App Router `router.replace("/")` navigation.
  - Honors `prefers-reduced-motion: reduce`: skips overlay/flight completely and runs immediate `router.replace("/")`.
  - Safety timeout (`~1.5s`) and `usePathname()` / unmount cleanup ensure the overlay can never get stuck on screen (e.g. if `/` lands in `mode === "none"`, redirects, or errors).
- **Gate UI (`src/app/(gate)/gate/page.tsx`, `src/components/access/GateFanShowcase.tsx`, `src/components/access/GateUnlockForm.tsx`):**
  - `/gate` calls fail-soft `getGateTeaser(undefined, auth?.requestId)` only when `!pairedDisplay`.
  - `mode === "shelf"` renders 3 fanned cards (center `cards[0]` elevated at `0°` with `border-accent/65` and `Drink of the week` pill when `featured`, flanked left `~-12°..-14°` and right `~+12°..+14°` by `cards[1]` and `cards[2]`); `mode === "spotlight"` renders 1 centered card; `mode === "none"` or `pairedDisplay` omits the fan.
  - `BAR_GUEST_AUTH_LOCKED` keeps the fan above the signed-in guest banner and House Code form.
  - Strict `360px` mobile safety: `documentElement.scrollWidth <= 360` and every rotated card bounding box strictly within `0..360px`.
  - Reuses the Apricot `GlassPlaceholder` from `src/components/catalog/CocktailCard.tsx` for cards without a Hero Photo.
  - On `POST /api/v1/auth/house-code` success: ~160ms validate beat (`--color-ready` input highlight + `CheckIcon`), then Gather + `router.replace("/")`.
- **Catalog landing (`src/components/catalog/FavouritesShelf.tsx`, optional light settle hook in `src/app/(catalog)/page.tsx`):**
  - Registers destination slot refs/rects on mount (matching by `card.id` for Slots 1–3 or Spotlight), temporarily hides live destination slots (`opacity: 0`) during flight, plays warm gold shimmer on the Drink of the Week card on settle, reveals extra shelf cards (Slots 4+) and catalog grid smoothly, and waits briefly for live thumb decode/load before removing overlay to avoid preview→thumb blink.
  - Preserves `T28` `< 2.0s` LCP budget (normal `/` loads keep `<= 2` eager grid images untouched).

## Wave DAG

### Wave 1 — Backend Gate Teaser & Narrow Media Boundary (1 PR)
1. **`gate-teaser-media`** *(build tier, port budget `3110..3119`, DB prefix `homebar_gate_media_*`)*
   - **Editable files:**
     - `src/modules/catalog/read-service.ts`
     - `src/modules/access/types.ts`
     - `src/modules/access/rate-limit.ts`
     - `src/modules/access/auth-middleware.ts`
     - `src/lib/http/headers.ts`
     - `src/modules/media/media-streaming.ts`
     - `src/modules/media/openapi-media.ts`
     - `src/app/api/v1/media/gate-preview/[photoId]/route.ts` (new)
     - `tests/catalog/gate-teaser.test.ts` (new unit tests)
     - `tests/media/media-streaming.integration.test.ts` (add gate-preview integration tests + update OpenAPI route assertion)
     - `docs/decisions/ADR-0002-auth-sessions-and-api-tokens.md`
     - `docs/decisions/ADR-0003-media-pipeline-and-gated-delivery.md`
     - `docs/architecture.md`
     - `docs/security.md`
     - `.claude/rules/media-storage.md`
     - `.claude/rules/access-security.md`
   - **Out of scope:** `src/app/layout.tsx`, `src/app/(gate)/**`, `src/app/(catalog)/**`, `src/components/**`, `src/app/globals.css`, `.claude/rules/ui-components.md`, `docs/plans/gate-teaser-gather-deal.md` (read-only).
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm run docs:check`, `npm test`, `npm run build`, `npm run test:integration -- tests/media tests/catalog/feature-and-discovery tests/access`.

### Wave 2 — Gate Fan UI, Gather & Deal Transition, E2E & Closeout (1 PR, after Wave 1 merges)
2. **`gate-fan-ui`** *(build tier, port budget `3120..3129`, DB prefix `homebar_gate_ui_*`)*
   - **Editable files:**
     - `src/app/layout.tsx`
     - `src/app/globals.css`
     - `src/app/(gate)/gate/page.tsx`
     - `src/app/(catalog)/page.tsx`
     - `src/components/access/GateTransitionProvider.tsx` (new)
     - `src/components/access/GateFanShowcase.tsx` (new)
     - `src/components/access/GateUnlockForm.tsx`
     - `src/components/catalog/CocktailCard.tsx` (export `GlassPlaceholder` if reused directly)
     - `src/components/catalog/FavouritesShelf.tsx`
     - `src/components/catalog/types.ts` (type-only re-export of `GateTeaser` / `GateTeaserCard`)
     - `tests/access/gate-teaser-ui.e2e.spec.ts` (new Playwright E2E for `360x800` + desktop)
     - `tests/access/gate-teaser-transition.test.ts` (optional unit test for pure fan/transition state helpers if extracted)
     - `.claude/rules/ui-components.md`
     - Delete `docs/plans/gate-teaser-gather-deal.md`
   - **Out of scope:** `src/modules/media/**`, `src/modules/access/**`, `src/app/api/v1/media/**`, `tests/access/access-ui.e2e.spec.ts` (keep T25 untouched), `tests/foundation/root-shell.e2e.spec.ts` (keep T6 untouched).
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm run docs:check`, `npm test`, `npm run build`, Playwright E2E (`gate-teaser-ui`, `access-ui`, `root-shell`, `catalog-ui`), Orca embedded browser visual pass at `360x800` and desktop (`1280x800`), `Closes #385`.

## Decision Log

- `2026-12-31`: **D1 (2-wave split)** — Split #385 into Wave 1 (Backend teaser projection, narrow media route, IP rate limiting, ADRs/security/media docs) and Wave 2 (Gate fan showcase, Gather & Deal root overlay, `FavouritesShelf` landing, E2E, visual pass, UI rules, plan deletion).
- `2026-12-31`: **D2 (Gate preview IP rate limit)** — In-process per-IP bucket `gate_preview_media` (`60 req/min`, burst `30`, IPv6 `/64` via `extractClientIp`) enforced in `browserQuota` (`auth-middleware.ts`) and documented in `docs/security.md`.
- `2026-12-31`: **D3 (Paired display refusal)** — `DISPLAY_SESSION` is excluded from `GATE_PREVIEW_MEDIA_ROUTE_POLICY`, so healthy paired displays get `403 FORBIDDEN_SCOPE` and revoked/expired displays get `401` (matching `pairedDisplay` gate state and T18/T19).
- `2026-12-31`: **D4 (Uniform 404 anti-probing)** — Invalid UUIDs, unknown IDs, non-hero photos, 4th+ favourites, and unmakeable cocktails all return uniform `404 NOT_FOUND` on `GET /api/v1/media/gate-preview/[photoId]` before `304` or storage reads.

## Next-Wave Notes

*(Populated by the coordinator between waves from `pr-lens-review` `Active Plan` notes; workers treat this file as read-only during parallel waves.)*

## Closeout Distillation Checklist

Before deleting this file in Wave 2:
- [ ] `ADR-0002`, `ADR-0003`, `docs/architecture.md`, `docs/security.md`, `.claude/rules/media-storage.md`, and `.claude/rules/access-security.md` updated in Wave 1
- [ ] `.claude/rules/ui-components.md` updated in Wave 2 with gate fan, Gather & Deal transition, and `prefers-reduced-motion` invariants
- [ ] Delete `docs/plans/gate-teaser-gather-deal.md` in Wave 2 and verify `npm run docs:check` passes
- [ ] Close `#385` via `Closes #385` in the Wave 2 PR
