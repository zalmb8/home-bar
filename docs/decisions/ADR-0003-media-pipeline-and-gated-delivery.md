# ADR-0003: Media Pipeline and Gated Delivery

**Status:** Accepted
**Applies To:** `src/modules/media/`, `src/lib/media/blob-store.ts`, `src/modules/catalog/photo-service.ts`, `src/app/api/v1/media/`, `Dockerfile`

## Context

Phone photos, often HEIC with location metadata, must become small web images served only to unlocked callers. Public URLs, shared CDN caches and presigned URLs were rejected: they stay readable after access is revoked.

## Decision

**Storage**
- Objects MUST live in a private bucket or local directory behind `MediaBlobStore`, under immutable keys: `cocktails/{cocktailId}/{photoId}/{variant}.webp` and `avatars/{userId}/{hash16}.webp`.
- Raw uploads MUST NOT be stored.

**Upload processing** (synchronous, in process)
- Uploads MUST be `<= 10 MB`, identified by magic bytes: still JPEG, PNG, WebP or HEIC/HEIF. SVG, AVIF, animations and everything else MUST be rejected. HEIC/HEIF MUST be judged by the codec of its coded items (HEVC only), not by its `ftyp` brands.
- Images over 10,000 px on an edge or 40 MP MUST be rejected before decoding.
- `sharp` runs with at most two transforms at once. Progressive, interlaced, and lossless or alpha WebP images over 12 MP run alone. The image builds it against `libheif`, and startup and `/api/health` check that HEIC decodes.
- Output MUST be upright sRGB WebP with all metadata removed:

| Variant | Box | Size target |
| :--- | :--- | :--- |
| `thumb` | 640 px, fit inside | 150 KB |
| `detail` | 1200 px, fit inside | 300 KB |
| `display` | 2048 px, fit inside | 600 KB |
| `avatar` | 128 px square | 25 KB (hard limit) |

- A failed upload MUST delete what it already stored.

**Avatars**
- Copied from Google at sign-in through the [SSRF-safe fetch](../security.md#google-avatar-ingestion-ssrf). Failure MUST NOT block sign-in.
- Before the profile points at a new avatar, sign-in MUST confirm, with the profile row locked, that the object is still stored; otherwise the previous avatar is kept.

**Delivery** (`/api/v1/media/...`, same origin)
- Authorization MUST run before any cache check or storage read.
- A display gets only the `display` variant of the Hero Photo of an eligible deck Cocktail, and avatars of its High-Rater Comment authors; anything else is `403`, which does not unpair it.
- Responses use `Cache-Control: private, max-age=900, must-revalidate` and a strong `ETag`, and stream without buffering.
- Clients MUST NOT depend on `Content-Length`: Next.js 15 drops it from route-handler responses and sends them chunked, so `HEAD` reports no length.

**Gate preview** (`GET /api/v1/media/gate-preview/[photoId]`, the one route that serves media without a credential)
- MUST serve only the `thumb` of a Hero Photo now in the [gate teaser](ADR-0002-auth-sessions-and-api-tokens.md#decision), judged on one database snapshot.
- Every other id, malformed ones included, MUST get the same `404`, before any `304` or storage read.
- Responses use `Cache-Control: private, max-age=60, must-revalidate` and are rate limited per IP. An unreadable database or store, including a missing object, is `503`.
- API Tokens and Promotion Display Sessions are refused. The other media routes stay authenticated.

**Deletion**
- Deleting rows MUST enqueue their object keys in `media_deletion_outbox` in the same transaction; deletes run after commit and are retried with backoff.
- An avatar MUST NOT be deleted while its profile references it.
- A periodic sweep removes unreferenced objects older than 24 hours, and MUST refuse a prefix that looks like the wrong database. Thresholds and limits are in [operations.md](../operations.md#restoring-and-sharing-media-storage).

## Consequences

- No worker or queue; an upload holds its request open while encoding.
- Re-encoding at higher resolution later is impossible without re-uploading.
- A browser may reuse a cached image for up to 15 minutes after revocation; any new fetch is refused.
- Media streams through the app, which is fine at household scale.
