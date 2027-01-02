# Plan: Access, Auth & API Hardening Pass (#315)

- **Resolves:** #315
- **Status:** active
- **Created:** 2027-01-02

Ephemeral execution plan. Read-only for workers during parallel waves; the coordinator updates Decision Log and Next-Wave Notes between waves; the final PR deletes this file after promoting durable facts into `docs/`, `docs/decisions/`, and `.claude/rules/`.

## Objective & Non-Goals

- **Goal:** Ship the maintainer-approved Access, Auth, Review, Admin Draft, and API strictness hardening items from #315 (consolidating #38, #51, #90, #98, #126, plus PR #387 `RES-N1` and PR #388 `SEC-N1`) across three isolated, independently reviewable PRs.
- **Already shipped on `main` (verified before Wave 1):**
  - `RoutePolicy` `requiredApiTokenScope` type-level and runtime fail-closed enforcement (`src/modules/access/types.ts`, `src/modules/access/auth-middleware.ts`).
  - IPv6 `/64` rate-limit keying with IPv4-mapped normalization (`src/modules/access/rate-limit.ts`).
  - `/gate` sign-out `clearDrafts()` sweep (`src/components/access/GateUnlockForm.tsx`).
- **Non-Goals / Out of Scope:**
  - Adopting `__Host-` cookie prefixes (`hb_*` cookie names are kept as-is per maintainer decision).
  - Adding a global or `/48` House Code failure bucket (rejected to avoid cross-guest DoS lockouts).
  - Changing server-side Co-Host auth status codes (`401`/`403` protocol stays unchanged; admin draft distinction is handled cleanly on the client via `/api/v1/auth/session`).
  - Caching gate teaser data beyond in-flight single-flight coalescing (no TTL staleness window).

## Shared Seams & Contracts

- **Rate-limit bucket union (`src/modules/access/types.ts` + `rate-limit.ts` + `auth-middleware.ts`):**
  - Add `"review_mutation"` to `QUOTAS` (`limit: 30, windowSeconds: 60, burst: 10`) and `RoutePolicyBase["rateLimitBucket"]`.
  - Apply `review_mutation` in `browserQuota()` for `COHOST_BROWSER` and `BAR_GUEST_AUTH_UNLOCKED` keyed by `auth.userProfileId` (never charging `GUEST_PASS`, which the handler rejects with `401 GOOGLE_AUTH_REQUIRED`).
  - Assign `rateLimitBucket: "review_mutation"` on `AUTHOR_REVIEW_MUTATION_POLICY` in `src/modules/reviews/openapi-reviews.ts`.
- **House Code failure limit & lockout UX:**
  - Raise `HC_LIMIT` from `10` to `30` (still per IP / IPv6 `/64`, `900s` PostgreSQL window, serialized per key).
  - Update `/gate` lockout copy in `src/components/access/GateUnlockForm.tsx` to show minutes remaining (when >= 60s, or seconds when under 1 minute) plus a fallback hint to scan the bar's QR code or ask a host for an invite link.
- **Gate teaser single-flight coalescing (`src/modules/catalog/read-service.ts`):**
  - Coalesce concurrent in-flight `getCatalogDiscovery()` calls only when `txOrDb === db` (default pool) for `getGateTeaser()` and `getGatePreviewMediaEligibility()`, clearing the in-flight promise in `finally` so failed or completed reads are never cached. Explicit transactions always run uncoalesced on their own executor.
- **Admin draft refusal helper:**
  - Extract a shared client helper (reused by catalog admin, `/admin/promotion`, and `/admin/moderation`) implementing the `confirmRefusal()` check against `GET /api/v1/auth/session`: on `403 FORBIDDEN_COHOST_REQUIRED`, keep `hb_draft:*` and show session-expired UI when `user === null`; clear drafts and show de-allowlisted UI only when `user.isCoHost === false`; treat transient/unknown responses as retryable without wiping drafts.
- **Strict JSON request body policy (Wave 2):**
  - All JSON request body schemas (`openapi-tokens.ts`, `openapi-access.ts`, `openapi-catalog-write.ts` including nested `recipeItem`, `openapi-reviews.ts`, `openapi-moderation.ts`) and manual JSON body parsers (`parseReviewBody` in `src/app/api/v1/cocktails/[cocktailId]/reviews/me/route.ts`, `parseHideRequestBody` in `src/modules/reviews/moderation-service.ts`) MUST reject unknown keys with `422 VALIDATION_ERROR`.
  - Document this binding rule in `docs/decisions/ADR-0004-api-conventions-errors-and-promotion-sync.md`.
- **Wave ordering seam:** Wave 1A (`access-limits-teaser-coalesce`) and Wave 2 (`strict-json-request-schemas`) both edit `src/modules/reviews/openapi-reviews.ts`, so Wave 2 branches after Wave 1 merges.

## Wave DAG (1 Deliverable = 1 Worktree = 1 PR)

### Wave 1 (Parallel, Disjoint Target Files)

1. **`access-limits-teaser-coalesce`** — House Code `30 / 15 min` + `/gate` lockout UX (#126), browser `review_mutation` LRU bucket (#98), single-flight gate teaser / `gate-preview` discovery coalescing (`RES-N1` + `SEC-N1`), and living-doc updates.
   - **Target files:**
     - `src/modules/access/access-service.ts`
     - `src/modules/access/rate-limit.ts`
     - `src/modules/access/auth-middleware.ts`
     - `src/modules/access/types.ts`
     - `src/modules/reviews/openapi-reviews.ts` (policy bucket only)
     - `src/modules/catalog/read-service.ts` (gate teaser / gate-preview coalescing only)
     - `src/components/access/GateUnlockForm.tsx`
     - `docs/security.md`
     - `.claude/rules/access-security.md`
     - Relevant unit/integration/E2E tests under `tests/access/`, `tests/reviews/`, `tests/catalog/`, `tests/e2e/`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm run docs:check`, `npm test`, targeted integration tests (`tests/access`, `tests/reviews`, `tests/catalog`), targeted gate E2E + visual check on `/gate` lockout state.

2. **`admin-draft-refusal`** — Shared `confirmRefusal()` helper applied consistently across catalog admin, `/admin/promotion`, and `/admin/moderation` (#90 `SEC-N2` + PR #264).
   - **Target files:**
     - `src/components/catalog/admin/shared.tsx` (and/or new shared helper under `src/components/access/`)
     - `src/components/promotion/admin-session.ts`
     - `src/components/promotion/PromotionSettingsManager.tsx`
     - `src/components/promotion/PromotionDeckPreview.tsx`
     - `src/components/reviews/ModerationDashboard.tsx`
     - Relevant unit/E2E tests under `tests/promotion/`, `tests/reviews/`, `tests/catalog/`, `tests/e2e/`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm test`, targeted E2E tests for catalog/promotion/moderation admin draft handling + visual check if UI notices change.

### Wave 2 (After Wave 1 Merges)

3. **`strict-json-request-schemas`** — API-wide strict JSON request body validation (`z.strictObject()` + strict review/moderation body parsers), ADR-0004 update, and plan closeout (#51, `Closes #315`).
   - **Target files:**
     - `src/modules/access/openapi-tokens.ts`
     - `src/modules/access/openapi-access.ts`
     - `src/modules/catalog/openapi-catalog-write.ts`
     - `src/modules/reviews/openapi-reviews.ts`
     - `src/modules/reviews/openapi-moderation.ts`
     - `src/app/api/v1/cocktails/[cocktailId]/reviews/me/route.ts`
     - `src/modules/reviews/moderation-service.ts`
     - Any client/test call sites found sending stray keys
     - `docs/decisions/ADR-0004-api-conventions-errors-and-promotion-sync.md`
     - Delete `docs/plans/access-hardening-315.md`
     - Regression tests across `tests/access/`, `tests/catalog/`, `tests/reviews/`
   - **Verification:** `npm run typecheck`, `npm run lint`, `npm run docs:check`, `npm test`, `npm run build`, full integration test suite, targeted E2E smoke.

## Decision Log

- `2027-01-02`: Keep `hb_*` cookie names (skip `__Host-` prefixes) — single dedicated origin without untrusted sibling subdomains; avoids env-conditional names and live dual-read session/display cutover risk.
- `2027-01-02`: No global House Code bucket; raise per-IP limit to `30 / 15 min` + clearer `/gate` lockout copy — prevents shared home Wi-Fi false lockouts while custom codes already enforce `>= 12` chars and generated codes remain high-entropy.
- `2027-01-02`: Add in-memory `review_mutation` LRU bucket (`30 / min`, burst `10`, keyed by `userProfileId`) — closes the OpenAPI/CTR-005 mismatch and protects advisory-locked review writes.
- `2027-01-02`: Standardize `/admin/promotion` and `/admin/moderation` on catalog's `confirmRefusal()` check — preserves drafts on Co-Host session expiry with an active Guest Pass while still wiping `hb_draft:*` on confirmed de-allowlisting.
- `2027-01-02`: Switch JSON request body schemas/parsers API-wide to reject unknown keys (`422 VALIDATION_ERROR`) — matches newer strict schemas (`updateSettingsBody`, `reorderPhotosBody`, `updateCatalogFeatureBody`) and catches misspelled optional fields.
- `2027-01-02`: Coalesce concurrent in-flight gate teaser / `gate-preview` discovery reads on the default pool — shields the 10-connection pool during arrival bursts with zero cache staleness.

## Next-Wave Notes

*(Populated by the coordinator between waves from `pr-lens-review` `Active Plan` notes; workers treat this file as read-only during parallel waves.)*

## Closeout Distillation Checklist

Before deleting this file in the final PR:
- [ ] Promote updated rate limits (`30 / 15 min` House Code, `review_mutation` `30 / min, burst 10`) into `docs/security.md` and `.claude/rules/access-security.md`
- [ ] Record strict JSON request body rejection (`422 VALIDATION_ERROR` on unknown keys) in `docs/decisions/ADR-0004-api-conventions-errors-and-promotion-sync.md`
- [ ] Delete `docs/plans/access-hardening-315.md` and verify `npm run docs:check` passes
- [ ] Confirm parent issue #315 closes cleanly (`Closes #315`)
