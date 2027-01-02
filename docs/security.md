# Security

Home Bar is private by default. Design rationale is in [ADR-0002](decisions/ADR-0002-auth-sessions-and-api-tokens.md); recovery commands are in [operations.md](operations.md). Code: [`src/modules/access/`](../src/modules/access/), [`src/app/auth/google/`](../src/app/auth/google/).

## Credential Classes

| Credential | Holder | Lifetime | Grants |
| :--- | :--- | :--- | :--- |
| `hb_identity` cookie | Google-signed-in Co-Host or Bar Guest | 14 days, 7 days idle | Co-Host: administration. Guest: identity for Reviews only (still needs a Guest Pass) |
| `hb_guest_pass` cookie | Bar Guest | 24 hours, ends on House Code rotation | Gated reads |
| `hb_display` cookie | Paired TV or tablet | Until revoked, 30 days without a Check-In, or 365 days after pairing | Promotion Deck, eligible Hero Photos and avatars, Rolling QR Tokens |
| `Authorization: Bearer hb_tok_*` | API Client | 1 hour to 365 days | API routes within its scope |

**No credential mixing.** A request with a `Bearer` header is evaluated as an API Token only: it never falls back to cookies, even when the token fails. API Tokens in a query string or cookie are rejected. Promotion Mode routes accept only `hb_display`. Routes are default-deny: each declares which principals it admits.

A non-allowlisted Google user without a Guest Pass stays locked out, signed in or not.

## Gate Teaser

The one catalog data open to a visitor with no credential is the teaser for the House Code gate: at most the top 3 Makeable Cocktails of the featured and favourites selection (1 in spotlight mode), with name, base spirit, rating, review count, featured flag, Hero Photo alt text and Hero Photo `thumb`. No descriptions, Co-Host notes, recipes, bottles, review text or reviewer identities. `GET /api/v1/media/gate-preview/[photoId]` serves those thumbnails only; every other id is the same `404`. Paired displays get `403` and API Tokens `403`. A browser may reuse a thumbnail for up to 60 seconds after its drink leaves the teaser.

## Co-Host Allowlist

`COHOST_ALLOWLIST` is a comma-separated list of emails in deployment configuration, read-only at runtime; no page or API edits it. Only an email Google reports as verified can match, and the match is made on **every request**, so removing an account takes effect once the new configuration is live. That account's API Tokens stay active, marked as created by a former Co-Host, until revoked or expired. Displays they paired, Invite Links and printed guest codes they created also stay active, and they still know the House Code. To cut them off fully, revoke those tokens and displays, then rotate the House Code, which ends every printed code.

## API Token Limits

Four hard bans apply to every scope, including `admin`:

1. No API Token management (create, list, revoke). Tokens are created only in a signed-in Co-Host browser.
2. No Promotion Mode, no display pairing approval and no Rolling QR Token minting.
3. No Review authorship (submit, edit, author delete).
4. No printed guest codes (create, list, view, revoke). They are managed only in a signed-in Co-Host browser.

| Scope | Adds |
| :--- | :--- |
| `read` | Catalog, photos, visible Reviews, Promotion Mode settings, OpenAPI |
| `write` | Cocktail and photo curation, ingredients, bottles and stock, Promotion Mode settings, Invite Links |
| `admin` | Cocktail deletion, Review moderation and hidden Reviews, guest profile purge, House Code view and rotation, display revocation |

The portable export (`POST /api/v1/admin/export`) and display pairing approval (`POST /api/v1/promotion/pairings/approve`) accept only a Co-Host browser. Approval re-checks the Co-Host session inside its database transaction, so a sign-out that lands mid-request stops the write.

## House Code

- A custom code is `12..64` characters, counted as Unicode code points after canonicalization. Generated codes are `XXXX-XXXX` from an alphabet without `0`, `O`, `1`, `I`, `L`. The minimum applies when a code is set, not when it is entered.
- Canonical form, in [`crypto.ts`](../src/modules/access/crypto.ts): `trim` → NFC → `toUpperCase` → NFC again, because uppercasing can undo NFC. A code containing a lone UTF-16 surrogate is rejected with `422`, since UTF-8 would turn every one into the same replacement character.
- Stored as a salted `scrypt` hash (`N=16384, r=8, p=1`) for checking, plus an AES-256-GCM ciphertext so Co-Hosts and `admin` tokens can view it.
- Length does not stop guessable codes. Do not use a cocktail name and a year.

## Printed Guest Codes

A Co-Host prints a QR code of `/enter/print?t=…` once; each scan gives a normal 24-hour Guest Pass.

- The token has **no expiry**. It works until it is revoked or the House Code is rotated. Anyone with the sign, or a photo of it, has that access, so keep it indoors and check each code's last scan.
- It is signed with its own subkey over the code's id and Access Epoch. Neither the token nor a hash of it is stored: the server rebuilds the same URL for reprinting.
- Each scan checks the signature, the current epoch, and that the code's row exists, matches that epoch and is not revoked. An unreadable store gets `503`.
- The last scan time is best effort, written at most once a minute per code. A failed write never refuses a guest.

## Rate Limits

Failed-guess limits are stored in PostgreSQL, so restarts do not reset them, and fail closed with `503` if unreadable. Exceeding any limit returns `429` with `Retry-After`. IPv6 clients are counted per `/64`.

| Surface | Limit |
| :--- | :--- |
| Wrong House Code, per IP | 30 per 15 min |
| Wrong Pairing Code, per caller and per IP | 10 per 15 min |
| New pairing codes, per IP | 10 per 15 min |
| Bad Rolling QR, Invite Link or printed code, per IP | 30 per 15 min |
| Bad or revoked API Token, per IP | 20 per 15 min |
| `/auth/google/start` and `/auth/google/callback`, per IP, each | 30 per minute |
| API Token reads | 120 per minute, burst 30 |
| API Token writes | 30 per minute, burst 10 |
| Review writes, per signed-in user | 30 per minute, burst 10 |
| Photo uploads, per token or Co-Host | 10 per minute |
| Portable export, per Co-Host | 2 per 15 min |
| Deck polls, per display | 10 per minute |
| Pairing claim polls, per IP and per pairing browser | 30 per minute |
| Gate preview images, per IP | 60 per minute, burst 30 |

The last nine rows are in memory and reset on restart. At most three House Code checks run at once; further attempts get `503`.

A printed code with a genuine signature that is revoked, from an old epoch or has no row is **not counted**: it is not a guess, and guests on one Wi-Fi share an address, so an old sign could lock out valid ones. The accepted cost is that repeat scans of such a code are not limited, and each costs up to three indexed database reads and no write. Forged and malformed tokens are counted, and an address already over the limit gets `429` first.

### Google sign-in routes

- Over the limit: `429` with a short plain-text message, `Retry-After` and `X-RateLimit-*` headers. It is not a redirect, to avoid a loop. A refused callback leaves the transaction cookie and code unspent, so the same URL works after the wait.
- In a production build, a request without the `TRUSTED_PROXY_IP_HEADER` value gets `503`.
- Other sign-in failures, including Google being unreachable, redirect with a notice instead of returning an error status.

The client IP is the last entry of `TRUSTED_PROXY_IP_HEADER`. Set it to a header your proxy overwrites or appends; a client-controlled one defeats these limits.

## Revocation

| Action | Ends | Keeps |
| :--- | :--- | :--- |
| Rotate the House Code | All Guest Passes, Invite Links, Rolling QR Tokens, printed guest codes | Co-Host sessions, displays, API Tokens |
| Revoke a display (one or all) | That display and every Rolling QR Token it minted | Guest Passes already redeemed |
| Revoke a printed guest code | That code, from the next scan | Guest Passes already redeemed (up to 24 hours) |
| Revoke an API Token (one, all, or `API_TOKEN_GENERATION` bump) | The token or tokens | Invite Links it minted, displays it paired |
| `COHOST_SESSION_GENERATION` bump, or `signout-all-cohosts` CLI | Every Google sign-in session, Co-Host and guest | Guest Passes, displays, API Tokens |

Single Invite Links cannot be revoked.

### Full household lockdown

Work in this order, so that whatever can create new access ends first.

1. If a Co-Host device is lost or stolen, secure its Google account (sign the device out of Google, or remove the address from `COHOST_ALLOWLIST`). Then end every Google session with `signout-all-cohosts`, or by setting `COHOST_SESSION_GENERATION` to a value never used before and redeploying. Sign in again on a trusted device.
2. Revoke all API Tokens (`/admin/tokens`).
3. Revoke all displays (`/admin/displays`).
4. Rotate the House Code (`/admin/access`). This also ends every printed guest code, so reprint the ones you still want.

If no Co-Host can reach the UI, use the [emergency CLI and kill switches](operations.md#emergency-revocation-cli-and-kill-switches). After restoring a database, follow [the restore security step](operations.md#after-a-full-database-or-provider-snapshot-restore).

## Privacy and Browser Protections

- **No email exposure.** Emails are stored only to match the allowlist, never returned in pages or API responses, and left out of both backup formats.
- **No stored OAuth tokens.** Google sign-in uses PKCE `S256` with `openid profile email`; Google's tokens are discarded after the ID token is verified.
- **Not indexed.** `X-Robots-Tag: noindex, nofollow` on responses and a disallow-all `robots.txt`.
- **CSRF.** Cookies are `HttpOnly`, `SameSite=Lax` and `Secure` (except plain-HTTP loopback outside production). State-changing cookie requests must carry an `Origin` (or `Referer`) equal to `APP_ORIGIN`, or they get `400`.
- **Headers.** A Content Security Policy with `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, and HSTS when `APP_ENV=production` ([`src/proxy.ts`](../src/proxy.ts)).
- **Entry tokens** are redirected out of the URL at once, with `no-store` and `no-referrer`.

## Google Avatar Ingestion (SSRF)

Reviewer avatars are copied at sign-in and served from Home Bar, so guest devices and displays never load images from Google. [`avatar-ingest.ts`](../src/modules/media/avatar-ingest.ts):

- Accepts only `https` on port 443, host `lh3`–`lh6.googleusercontent.com`, with no userinfo or IP literal.
- Refuses a host if any resolved address is not public, and connects to the address it checked.
- Follows at most one redirect, re-validated.
- Caps connect time at 2s, the whole download at 5s and the body at 2 MB; accepts still JPEG, PNG or WebP up to `4096x4096`.
- Never fails sign-in.
