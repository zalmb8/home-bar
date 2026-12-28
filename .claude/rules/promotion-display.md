---
paths:
  - "src/modules/promotion/**"
  - "src/components/promotion/**"
  - "src/app/**/promotion/**"
  - "public/promotion-sw.js"
---

# Promotion Mode invariants

The display runs unattended. Exemplars: `src/modules/promotion/client/polling.ts`, `client/offline-store.ts`, `src/components/promotion/display-slideshow.ts`.

## Who may display
- Only a paired Promotion Display Session (`hb_display`) may render Promotion Mode or mint Rolling QR Tokens.
- `GET /api/v1/promotion/deck` admits only a display session: Guest Pass and Co-Host requests get `403 PROMOTION_DISPLAY_REQUIRED`, and API Tokens are hard-banned (`403`). `/promotion` shows them the pairing screen.
- Preview is Co-Host browser only; settings and display management admit Co-Hosts and scoped API Tokens.
- The Co-Host preview MUST NOT mint QR tokens (`qrUrl: null`).
- `/promotion` HTML MUST carry no household data: the service worker copy survives wipes and revocation.

## Wipe signals
- `401 DISPLAY_SESSION_{INVALID,REVOKED,EXPIRED}` and `403 PROMOTION_DISPLAY_REQUIRED` MUST immediately wipe IndexedDB, the display media cache and memory (the app-shell cache survives on purpose), and show the pairing screen.
- `403 FORBIDDEN_SCOPE` MUST only log a diagnostic. It MUST NOT wipe a healthy display.
- Network errors, `429`, `503` and uncoded responses MUST back off and keep the cache.
- After every `await`, client code MUST re-check the wipe `generation`, `runId` or `epoch` before storing or rendering.

## Unattended stability (8 hours or more)
- MUST keep the fixed, recycled 2-slot DOM.
- MUST revoke retired `ObjectURL`s. At most 2 Hero Photo URLs may be live; the soak's two-reviewer slides allow 4 URLs in total with avatars (not a general cap).
- Timers MUST be chained `setTimeout`, never `setInterval`. Requests MUST have a deadline and be abortable (`AbortController`).
- The media cache MUST stay bounded: 100 Hero Photos and 100 avatars.
- The QR watchdog MUST use the monotonic clock and hide a code with 60s or less remaining. A backward clock jump detected at cold boot counts as expired (a running display uses the monotonic clock). No expired code may ever show.
- After 12h without a successful check-in, the offline cache MUST be wiped, including on cold boot.
- Only the fields of `PersistedPromoCacheRecord` may be persisted: no credentials, no `performance.now()` values.
- Client modules under `modules/promotion/client` MUST NOT import server, Node or database code.

## Verify
- `npm test`
- `npm run test:integration -- tests/promotion` with a `_test` database (see `README.md`)
- `npm run test:e2e` (environment setup: `README.md`)
- MUST also run `npm run test:e2e:soak` after changing `src/components/promotion/**` or `src/modules/promotion/client/**`.
