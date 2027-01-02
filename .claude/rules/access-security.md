---
paths:
  - "src/modules/access/**"
  - "src/app/auth/**"
  - "src/app/enter/**"
  - "src/app/(gate)/**"
  - "src/app/(admin)/admin/access/**"
  - "src/app/(admin)/admin/tokens/**"
  - "src/app/api/v1/auth/**"
  - "src/app/api/v1/access/**"
  - "src/app/api/v1/tokens/**"
  - "src/app/api/v1/promotion/pairings/**"
  - "src/app/api/v1/promotion/displays/**"
  - "src/proxy.ts"
---

# Access and security invariants

Read `src/modules/access/auth-middleware.ts` first: it is the default-deny entry point.

## Principals
- A request with `Authorization: Bearer` (even an empty token) MUST be evaluated as an API Token only. It MUST NOT fall back to cookies.
- An `api_token` query parameter or `hb_api_token` cookie MUST be rejected with `401`.
- Every route except `/api/health` and `/auth/google/{start,callback}` MUST declare a `RoutePolicy`. A policy that admits `API_TOKEN` MUST set `requiredApiTokenScope`.
- Co-Host status MUST be checked server-side on every request: the verified email against `COHOST_ALLOWLIST`. Never cache it in a cookie or session.
- An unreadable credential store MUST fail closed (`503`), never count as "no credential".

- The gate teaser (`projectGateTeaser`) is the only catalog data for callers without a credential. It MUST stay an explicit field allowlist of at most 3 Makeable Cocktails.

## Secrets and PII
- Email addresses and raw OAuth tokens MUST NOT reach HTML, API payloads, cookies, logs or exports. An email-like name MUST NOT become a display name.
- Raw session and API tokens MUST NOT be stored; store their SHA-256.
- Log fixed reason codes and error codes only (`logDbWarning`), never driver or provider messages.

## API Token hard bans
API Tokens MUST NOT, whatever their scope:
1. Manage API tokens (`openapi-tokens.ts`).
2. Use Promotion Mode, approve a display pairing or mint Rolling QR Tokens (`src/modules/promotion/openapi-promotion.ts`, `openapi-access.ts`).
3. Author reviews (`src/modules/reviews/openapi-reviews.ts`).
4. Manage printed guest codes (`PRINTED_CODE_POLICY`, `openapi-access.ts`).

Express a ban with `hardBanReason` in the route policy. Keep the existing ones (also admin export and browser-only auth, pairing and entry routes).

## House Code
- MUST canonicalize with `canonicalizeHouseCode` (`crypto.ts`): trim, NFC, uppercase, NFC again; lone surrogates rejected.
- A new custom code MUST be 12 to 64 code points (`HOUSE_CODE_LENGTH`, `house-code.ts`). Unlocking still accepts older, shorter codes.
- The public unlock path MUST verify against the `scrypt` hash with a constant-time compare, inside the concurrency cap, and MUST NOT decrypt the stored ciphertext.
- Guest Pass epoch MUST be read on every request so rotation takes effect at once.

## Printed guest codes
- The `pq1` token has no `exp` and its own verifier. MUST NOT loosen the other verifiers to accept tokens without one.
- Token and entry URL MUST NOT be stored or logged, including in `idempotency_keys`.
- Redemption MUST check signature, current epoch, then an unrevoked row with that epoch, and fail closed. A genuine dead code MUST NOT be counted against the entry bucket.
- Writing `last_scanned_at` MUST NOT refuse a guest.

## Requests
- Browser mutations that carry a session cookie or send an `Origin` header MUST pass the `Origin` (or `Referer`) check against `APP_ORIGIN`.
- Responses MUST carry `X-Robots-Tag: noindex, nofollow`. `src/proxy.ts` sets it, but skips the photo upload path.
- Authentication and rate limits MUST run before any side effect or outbound call.
- Brute-force buckets (House Code, token `401`s, pairing create and approve, entry links) MUST be database-backed and fail closed (`rate-limit.ts`, `access-service.ts`). Pairing claim uses the in-process `pairing_claim` quota, and the gate preview images the in-process per-IP `gate_preview_media` quota.
- Browser Review writes take the in-process `review_mutation` quota (30 per minute, burst 10) per `userProfileId`. A `GUEST_PASS` MUST NOT be charged; the handler answers it `GOOGLE_AUTH_REQUIRED`.
- House Code and pairing-approve check-then-count MUST stay serialized per key (`serialized`).
- Wrong House Codes are limited to 30 per 15 minutes per client address (`HC_LIMIT`). Other values are in `docs/security.md`.
- JSON request bodies MUST reject unknown keys with `422` (ADR-0004).
- Rate-limit addresses MUST come from `extractClientIp`.
- `/auth/google/{start,callback}` MUST call `refuseOidcRequest` first. That quota is in-process, not in the database.
- `returnTo` MUST go through `sanitizeReturnTo` (`oidc.ts`).

## Verify
- `npm test`
- `docker compose up -d --wait postgres_test && npm run build`
- `TEST_DATABASE_URL="postgresql://homebar:homebar@127.0.0.1:5433/homebar_test" DATABASE_URL="postgresql://homebar:homebar@127.0.0.1:5433/homebar_test" npm run test:integration -- tests/access`
