---
paths:
  - "src/modules/promotion/**"
  - "src/components/promotion/**"
  - "src/app/**/promotion/**"
---

# Promotion Mode invariants

The display runs unattended. Exemplars: `src/modules/promotion/client/polling.ts`, `client/offline-store.ts`, `src/components/promotion/display-slideshow.ts`.

## Who may display
- Only a paired Promotion Display Session (`hb_display`) may render Promotion Mode or mint Rolling QR Tokens.
- Guest Pass and Co-Host requests to promotion routes get `403`; API Tokens are hard-banned (`403`).
- The Co-Host preview MUST NOT mint QR tokens (`qrUrl: null`).
- `/promotion` HTML MUST carry no household data: the service worker copy survives wipes and revocation.

## Wipe signals
- `401 DISPLAY_SESSION_{INVALID,REVOKED,EXPIRED}` and `403 PROMOTION_DISPLAY_REQUIRED` MUST immediately wipe IndexedDB, Cache API and memory, and show the pairing screen.
- `403 FORBIDDEN_SCOPE` MUST only log a diagnostic. It MUST NOT wipe a healthy display.
- Network errors, `429`, `503` and uncoded responses MUST back off and keep the cache.

## Unattended stability (8 hours or more)
- MUST keep the fixed, recycled 2-slot DOM.
- MUST revoke retired `ObjectURL`s. At most 2 Hero Photo URLs may be live; the soak allows 4 URLs in total with avatars.
- Timers MUST be chained `setTimeout`, never `setInterval`. Requests MUST be abortable (`AbortController`).
- The media cache MUST stay bounded: 100 Hero Photos and 100 avatars.
- The QR watchdog MUST use the monotonic clock and hide a code with 60s or less remaining. A backward clock jump counts as expired. No expired code may ever show.
- After 12h without a successful check-in, the offline cache MUST be wiped, including on cold boot.
- Only the fields of `PersistedPromoCacheRecord` may be persisted: no credentials, no `performance.now()` values.
- Client modules under `modules/promotion/client` MUST NOT import server, Node or database code.

## Verify
- `npm test`
- `npm run test:e2e` (environment setup: `README.md`)
- MUST also run `npm run test:e2e:soak` after changing `src/components/promotion/**` or `src/modules/promotion/client/**`.
