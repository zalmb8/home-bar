# Plan: Printable Guest QR Code (#396)

Ephemeral. Read-only for workers during a wave; the coordinator updates it between waves; the last PR deletes it.

## Objective

A Co-Host prints a QR code once. Each scan gives that guest a normal 24-hour Guest Pass. The code works until a Co-Host revokes it or rotates the House Code. Scope, acceptance criteria and docs to update: #396.

## Waves

| Wave | PR | Scope | Depends on |
| :--- | :--- | :--- | :--- |
| 1 | A. Backend | Table and migration, token, entry route, create/list/revoke API, OpenAPI, tests, security docs | – |
| 1 | B. Invite Link QR | Show a new Invite Link as a QR code on `/admin/access` | – |
| 2 | C. Admin UI and print | Create, view, print and revoke printed codes; dialog warnings; delete this plan | A, B |

A and B share no files. Only A runs `npm run db:generate`. C follows both because it edits `GuestAccessManager.tsx` (B) and calls A's API.

## Shared contract

**Table `printed_guest_codes`:** `id` (UUIDv7), `label` (1 to 80 characters, required), `access_epoch`, `created_by_user_id` (`SET NULL` on profile purge), `created_by_label`, `created_at`, `last_scanned_at`, `revoked_at`.

**Token:** prefix `pq1`, HKDF purpose `printed-code`, strict payload `{ v: 1, id, ep }`. There is no `iat` or `exp`, and it has its own verifier; the existing verifiers keep requiring `exp`. It is deterministic, so the same row always gives the same URL. It is never stored.

**Entry:** `GET /enter/print?t=<token>` through `handleEntry`. Guest Pass `src` is `print`.

**API** (Co-Host browser only; API Tokens refused with a `hardBanReason`):

| Call | Result |
| :--- | :--- |
| `POST /api/v1/access/printed-codes` `{ label }` | `201` with the item; accepts `Idempotency-Key` |
| `GET /api/v1/access/printed-codes?status=&limit=&offset=` | Paginated, newest first; `status` is `active` (default), `revoked`, `ended` or `all` |
| `DELETE /api/v1/access/printed-codes/{id}` | `{ id, status: "revoked", alreadyRevoked, revokedAt }` |

Item: `{ id, label, status, entryUrl, createdAt, createdByLabel, lastScannedAt, revokedAt }`. `status` is `revoked` if revoked, else `ended` if its epoch is not the current one, else `active`. `entryUrl` is `null` unless `active`.

## Decision Log

| Decision | Reason |
| :--- | :--- |
| No expiry; revocable one at a time; rotation ends all of them | Settled in #396 |
| A code with a genuine signature that is revoked or from an old epoch does not count toward the failed-entry limit. Forged or malformed tokens do | It is not a guess. Guests on one Wi-Fi share an IP address, so an old sign could otherwise lock out valid ones. Accepted cost: repeat scans of an old sign are not limited |
| The revocation check fails closed. `last_scanned_at` is best effort and written at most once a minute per code | Recording a scan must never refuse a guest |
| The table is in neither backup format | It is a credential table. A raw restore starts a new epoch, so printed codes end anyway |
| #396 stays open after C until the maintainer scans a real printed sign | Only a person can check this criterion |

## Next-Wave Notes

None yet.

## Closeout

- [ ] Durable facts are in `docs/`, ADR-0002 and `.claude/rules/access-security.md`
- [ ] This file is deleted in PR C
- [ ] Real-phone scan of a printed sign, then close #396
