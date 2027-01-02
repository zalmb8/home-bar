# ADR-0004: API Conventions, Errors and Promotion Mode Sync

**Status:** Accepted
**Applies To:** `src/lib/`, `src/app/api/v1/`, `src/modules/*/openapi*.ts`, `src/modules/access/{rate-limit,idempotency}.ts`, `src/modules/promotion/`

## Context

Browsers, unattended displays and scripts share one API. Displays must stay fresh for hours on flaky Wi-Fi, without a broker and without a database write on every poll. Server-sent events and WebSockets were rejected: TV browsers and hobby proxies stall long-lived connections.

## Decision

**Conventions**
- API routes MUST live under `/api/v1/` with `camelCase` JSON, ISO-8601 UTC timestamps, and `{ items, pagination }` lists (`limit` 1–100, default 50; `offset`). Out-of-range values MUST be rejected with `422`, never clamped.
- Photo uploads use `multipart/form-data`.
- JSON request bodies MUST reject unknown keys, nested objects included, with `422 VALIDATION_ERROR`: use `z.strictObject`, and `rejectUnknownKeys` in a hand-written parser. Query parameters, responses and identity-provider payloads are not covered.
- Every `/api/v1/` route MUST be registered in the OpenAPI 3.1 document (`GET /api/v1/openapi.json`, API Token or Co-Host only; never live data). It covers, among others, `GET /api/v1/moderation/users` and the `413 PAYLOAD_TOO_LARGE` responses.
- Invite Link `ttlSeconds` MUST be `3600..604800`; outside it, `422 VALIDATION_ERROR` with a field entry carrying `code: "out_of_range"`, `min` and `max`.
- Some mutating `POST` routes accept `Idempotency-Key` (`<= 128` printable ASCII, kept 24 hours); reuse with a different request is `409`. API Token creation does not.

**Errors**
- Every API error MUST be `{ "error": { "code", "message", "retryable", "requestId", "details" } }`. Clients branch on `code`. Messages MUST NOT carry secrets, emails or internals.
- `retryable` is true only for `429` and `5xx`; honor `Retry-After`.
- A display session MUST be validated before scope. `401 DISPLAY_SESSION_{INVALID,REVOKED,EXPIRED}` or `403 PROMOTION_DISPLAY_REQUIRED` (no display cookie, but a sign-in or Guest Pass cookie) means wipe the cache and show pairing. `403 FORBIDDEN_SCOPE` from a healthy display MUST NOT wipe it.
- The code list is in [`errors.ts`](../../src/lib/http/errors.ts).

**Limits and write throttling**
- Failed-guess counters MUST be in PostgreSQL; steady-state quotas are a bounded in-memory map. Values are in [security.md](../security.md#rate-limits).
- Timestamp writes are best-effort and throttled: token `last_used_at` 5 minutes, session `last_seen_at` 15 minutes, display `last_check_in_at` 15 minutes. Revocation and expiry MUST be checked on every request.

**Promotion Mode sync**
- The display polls `GET /api/v1/promotion/deck` every `30s` (±3s) with `If-None-Match`; `200` and `304` are both Check-Ins.
- On network errors, `429` or `5xx` it keeps rotating cached slides, shows no blocking error, and backs off `15 → 30 → 60 → 120s` with jitter.
- Rolling QR Tokens live `45` minutes and are re-minted on a half-life bucket. The display measures expiry with a monotonic clock and MUST hide a code in its last `60s`.
- After `12h` without a Check-In it MUST wipe the deck and media from IndexedDB, the Cache API and memory.
- Cached media is bounded (100 Hero Photos, 100 avatars), and timers MUST be chained `setTimeout`, never overlapping intervals.

## Consequences

- One wire format and error model for every caller.
- Changes appear within about 30 seconds, not instantly.
- "Last used" and "last check-in" times are coarse.
- In-memory quotas reset on restart and are per instance.
