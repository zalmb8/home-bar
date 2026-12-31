---
paths:
  - "src/modules/media/**"
  - "src/lib/media/**"
  - "src/app/api/v1/media/**"
  - "src/app/api/v1/admin/export/**"
  - "src/modules/catalog/photo-service.ts"
  - "src/app/api/v1/cocktails/*/photos/**"
  - "src/app/auth/google/callback/**"
---

# Media storage invariants

## Storage
- All blob access MUST go through `MediaBlobStore` (`src/lib/media/blob-store.ts`). MUST NOT expose bucket URLs; clients get `/api/v1/media/...` paths.
- Only WebP derivatives are stored. Originals, EXIF and GPS MUST NOT be kept (`photo-pipeline.ts`).
- Uploads MUST be capped at 10 MiB, identified by magic bytes (not filename or `Content-Type`), and limited to 10,000 px per edge and 40 MP.
- All `sharp` decoding and encoding of uploads and avatars MUST run inside `withSharpSlot` (`semaphore.ts`), outside database transactions. Header-only `metadata()` may run first to choose `exclusive`. MUST NOT nest slots.
- Every `sharp` decode or encode pipeline MUST set `.timeout()`; the slot itself has no deadline.
- The in-flight upload cap (`photo-service.ts`) MUST refuse excess uploads, not queue them.

## Delivery (`media-streaming.ts`)
- Authentication MUST run before `If-None-Match`/`ETag` (`304`), database lookups and blob reads.
- Eligibility and visibility checks MUST also run before any `304`.
- Gated media MUST send `Cache-Control: private`, `X-Robots-Tag: noindex, nofollow` and `X-Content-Type-Options: nosniff` (`buildGatedMediaHeaders`).
- Display sessions MUST get only eligible Hero Photos (`display` variant; Makeable, not excluded) and avatars of High-Rater comment authors in the deck.
- Revoked or expired display: `401`. Healthy display asking for anything else: `403 FORBIDDEN_SCOPE`, the same whether or not it exists.
- `gate-preview/[photoId]` is the only route serving media without a credential. It MUST serve only the `thumb` of a Hero Photo in the current gate teaser (`getGatePreviewMediaEligibility`), answer every other id (malformed too) with the same `404` before any `304` or blob read, send `max-age=60`, and return `503` on a database or storage failure or a missing object. MUST NOT widen it or the other media routes' policies.

## Google avatars (`avatar-ingest.ts`)
- MUST stay SSRF-safe: HTTPS to `lh[3-6].googleusercontent.com` only, every resolved IP public and pinned, redirects revalidated, size and time bounded.
- Ingestion MUST NOT throw or block sign-in.
- Before recording a new avatar hash, sign-in MUST confirm the object is still stored (`checkStoredAvatar`) while holding the profile row `FOR UPDATE`.

## Deletion (`outbox.ts`)
- MUST enqueue into `media_deletion_outbox` in the same transaction as the database change, then delete after commit. Deletes MUST be idempotent.
- An avatar MUST be re-checked under the profile row lock before deletion: its key can become live again.
- The orphan sweep MUST keep its 24h grace window and MUST fail closed if referenced keys cannot be read.
- `cocktails/` and `avatars/` are judged separately. MUST refuse a prefix with no database references, or whose old unreferenced files are both more than 10 and more than 20%.

## Export (`export-service.ts`)
- Co-Host browser only. MUST NOT include emails, credentials or outbox rows.
- Rows MUST come from one repeatable-read snapshot.
- Any failure, including a missing blob, MUST fail the whole export.
- Exports MUST stay streamed, one at a time, with the stall timeout.
- Errors and logs MUST NOT carry storage messages, hostnames or user IDs in keys.

## Verify
- `npm test`
- `npm run build`, then `npm run test:integration -- tests/media tests/catalog/photo` with a `_test` database (see `README.md`).
