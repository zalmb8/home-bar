# ADR-0002: Authentication, Sessions and API Tokens

**Status:** Accepted
**Applies To:** `src/modules/access/`, `src/app/auth/`, `src/app/enter/`, `src/app/api/v1/{auth,access,tokens,promotion}/`, `scripts/homebar-cli.ts`

Behaviour, limits and the revocation matrix are described in [security.md](../security.md).

## Context

Four kinds of caller (Google user, unlocked guest, paired display, script) need separate least-privilege credentials with immediate revocation, using only the app and its database. Purely stateless tokens cannot be revoked one at a time; a session store adds a service.

## Decision

**Keys**
- All signing and encryption keys MUST be HKDF-SHA256 subkeys of `APP_SIGNING_SECRET` (at least 32 bytes), one per purpose: OIDC transaction, Guest Pass, Invite Link, Rolling QR, House Code encryption, pairing handoff, printed guest code. An idempotency fingerprint subkey is derived the same way.

**Credential storage**
- Credentials that need individual revocation or audit (user, display and API Token sessions) MUST be random opaque tokens stored only as SHA-256, except a newly approved display token, which is also held AES-256-GCM encrypted until it is claimed or its pairing expires.
- Guest Passes, Invite Links and Rolling QR Tokens are stateless HMAC-signed tokens and MUST be checked against the current access epoch read from the database on every use.

**Google sign-in**
- MUST use the authorization code flow with PKCE `S256`, `state`, `nonce` and a signed 10-minute transaction cookie, and MUST NOT persist Google's tokens.
- MUST store an email only when Google reports it verified. The Co-Host role MUST NOT be cached: it is computed per request from the allowlist.
- `hb_identity` MUST expire after 14 days absolute or 7 days idle.

**Guest access**
- The House Code MUST be stored as a salted **scrypt** hash (`N=16384, r=8, p=1`) plus an AES-256-GCM ciphertext for authorized viewing. No Argon2 binding is shipped.
- A custom code MUST be `12..64` code points after `trim` → NFC → `toUpperCase` → NFC, and input with a lone surrogate MUST be rejected.
- Rotation MUST update the code and increment the access epoch in one transaction.
- Guest Pass: 24 hours. Invite Link: 1 hour to 7 days, default 24 hours. Rolling QR Token: 45 minutes, bound to the epoch and the minting display; redemption MUST also confirm that display is still active.

**Printed guest codes**
- A printed code is an HMAC-signed token over its row id and access epoch, with no expiry. Neither it nor a hash MUST be stored; it is rebuilt from the row.
- Every scan MUST check the signature, the current epoch and an unrevoked row, and fail closed. A genuine but dead code MUST NOT count toward the failed-entry limit.
- Only a Co-Host browser MUST be able to create, view or revoke one.

**Gate teaser (the one unauthenticated catalog exception)**
- `/gate` and `GET /api/v1/media/gate-preview/[photoId]` MAY show a visitor without a credential at most the top 3 Makeable Cocktails of the featured and favourites selection: name, base spirit, rating, review count, featured flag, Hero Photo alt text and the Hero Photo `thumb`. The projection MUST be a strict allowlist; descriptions, notes, recipes, stock and review text stay gated.

**Displays**
- Pairing uses a single-use 8-character code (31-character alphabet, 10 minutes) plus a secret `hb_pair_poll` cookie, so only the requesting browser can claim the session.
- A display session MUST be read-only, expire after 30 days without a Check-In, and be the only credential that renders Promotion Mode or mints Rolling QR Tokens.

**API Tokens**
- Format `hb_tok_<8 base62>_<43 base64url>`; sent only as `Authorization: Bearer`; shown once.
- Lifetime 1 hour to 365 days, default 90 days, no idle expiry. Scopes `read` < `write` < `admin`.
- MUST be created only in a Co-Host browser session. There MUST NOT be a CLI or API way to mint one.
- MUST NOT manage API Tokens or printed guest codes, render Promotion Mode or mint QR tokens, or author Reviews.

**Kill switches**
- Sessions and API Tokens record `COHOST_SESSION_GENERATION` / `API_TOKEN_GENERATION` at creation and MUST be rejected when the value differs. The CLI offers the same revocation without a restart.

**Errors**
- Missing, invalid, expired or revoked credentials are `401`; a valid credential without permission is `403`. An unreadable credential store MUST fail closed. The exception to this split is that a caller who still needs to unlock the bar or sign in gets `401` (`AUTH_REQUIRED`, `GOOGLE_AUTH_REQUIRED`).

## Consequences

- Each authenticated request costs one or two indexed lookups, and revocation has no stale window.
- Changing `APP_SIGNING_SECRET` ends all signed tokens, printed codes included, and makes the stored House Code unreadable until it is rotated. It does not end opaque sessions or API Tokens.
- The first script needs one interactive Co-Host sign-in to get a token.
- Unused tokens live until they expire; Co-Hosts review `last used` and revoke.
