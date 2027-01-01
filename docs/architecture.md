# Architecture

Home Bar is a private web application for one household bar. Co-Hosts keep the cocktails they make, with normalized ingredient specs, preparation steps, photos and on-hand stock. Invited guests unlock the menu, see what can be poured tonight and leave ratings. A paired TV or tablet rotates those drinks in Promotion Mode. Household scripts and agents use the same API with scoped API Tokens.

It is one Next.js server with PostgreSQL and private media storage. See [security.md](security.md) for access rules, [operations.md](operations.md) for running it, and [decisions/](decisions/README.md) for why it is built this way.

## Out of Scope

- Multi-tenant or public bar hosting, self-serve signup, a search-indexed catalog.
- Verbatim third-party book prose, third-party photos, recipe scraping.
- Network or IP-based access bypasses (home Wi-Fi does not unlock the gate).
- Bottle volume tracking, substitution graphs, reordering, ordering or point of sale.
- Guest photo uploads, social features, per-user review bans.
- Native mobile apps.
- Editing the Co-Host allowlist inside the app.

## Domain Rules

1. **Makeable.** A Cocktail is Makeable only if it has at least one Recipe Item and every **Required** item is available. A pinned Stocked Bottle must be `In Stock`; otherwise the Canonical Ingredient must be `In Stock`. Optional items never block it.
2. **Bottle-derived stock.** A Stocked Bottle belongs to exactly one Canonical Ingredient, and a pinned bottle must belong to the item's ingredient. While an ingredient has bottles, its stock is derived from them (`In Stock` if any bottle is) and cannot be set directly. Deleting the last bottle returns it to direct toggling, `Out of Stock`.
3. **One active Review per user per Cocktail**, whether or not the Cocktail is Makeable. Submitting again updates it. A Co-Host hide belongs to the (author, Cocktail) pair and is retained: an edit stays hidden, and so does a resubmission after the author deletes the hidden Review.
4. **Publish immediately, moderate after.** A new Review is visible at once unless a retained hide applies. **Hide** excludes it from guest views, ratings and Promotion Mode until un-hidden. **Delete** removes it and clears the hide.
5. **High-Rater Comment.** Only a visible Review rated `>= 4.0` with a non-empty comment can appear in Promotion Mode.
6. **Hero Photo.** A Cocktail with photos has exactly one Hero Photo. A Cocktail with none stays browsable (a tinted typographic card in the catalog, and no empty photo box on its drink page) but is left out of Promotion Mode.
7. **One bar.** All data and settings belong to a single household managed jointly by its Co-Hosts.
8. **Promotion Deck.** Only Makeable Cocktails with a Hero Photo. Co-Hosts can exclude one, or pin it to show first in each cycle. A pin is kept while the Cocktail is ineligible and takes effect again when it becomes eligible.
9. **Private, guest-gated.** Catalog pages, API data, Reviews and photos need a Guest Pass, a Co-Host session, an API Token in scope, or (Promotion Mode reads only) a paired display. The one exception is the gate teaser: without any of these, `/gate` may show at most the top 3 Makeable Cocktails of rule 11's selection, limited to name, base spirit, rating, review count, featured flag, Hero Photo alt text and Hero Photo `thumb`, never notes, descriptions, recipes or review text. Rotating the House Code ends every Guest Pass, Invite Link, Rolling QR Token and printed guest code.
10. **Original specs and photos.** Recipes are structured specs with household-written steps and optional attribution. Photos are household-uploaded drink imagery without people.
11. **Featured and favourites.** Co-Hosts can set one Cocktail of the Week, with an optional short note, and switch the automatic House Favourites shelf on or off. The shelf needs at least 3 Makeable Cocktails whose visible Reviews average `>= 4.0`. Guests see only Makeable drinks there; an unmakeable Cocktail of the Week stays saved and hidden. The first 3 of that selection (1 when only the Cocktail of the Week shows) are also public as the rule 9 gate teaser.

## Glossary

| Term | Meaning |
| :--- | :--- |
| **Household Co-Host** | Google-signed-in administrator whose verified email is on the deployment allowlist. |
| **Bar Guest** | Visitor who unlocked the bar; signs in with Google only to review. |
| **API Client / API Token** | A script or agent, and the labeled, scoped (`read`, `write`, `admin`), expiring credential it uses. |
| **House Code** | The single household code for the gate. Rotating it is the guest kill switch. |
| **Access Epoch** | Server counter that Guest Passes and entry tokens are bound to; rotation increments it. |
| **Guest Pass** | 24-hour signed browser session for a Bar Guest. |
| **Invite Link** | Shareable entry URL, default 24 hours, at most 7 days. |
| **Rolling QR Token** | Short-lived entry token minted only for a paired display, shown as a QR code. |
| **Printed Guest Code** | Entry URL a Co-Host prints as a QR code; no expiry, ends when revoked or on rotation. |
| **Pairing Code** | Single-use code (10 minutes) a Co-Host approves to pair a display. |
| **Promotion Display Session** | Persistent, read-only TV or tablet session. |
| **Check-In** | A display's successful deck poll. |
| **Canonical Ingredient** | Normalized ingredient shared across Cocktails. Brand-defined products are ingredients too. |
| **Stocked Bottle** | Optional specific brand of a Canonical Ingredient with its own stock flag and note. |
| **Recipe Item** | Cocktail-to-ingredient line: quantity, unit, Required or Optional, optional pinned bottle. |
| **On-Hand Inventory** | Binary stock state of ingredients and bottles. |
| **Hero Photo** | A Cocktail's primary photo. |
| **Aggregate Rating** | Mean of visible Reviews, one decimal, with count. |
| **Promotion Mode / Deck** | The unattended slideshow, and the set of slides it reads. |

## Module and Contract Map

| Path | Responsibility |
| :--- | :--- |
| [`src/modules/access/`](../src/modules/access/) | Cryptography, Google OIDC, authorization middleware, rate limits, idempotency, pairing, API Tokens, guest profile purge |
| [`src/modules/catalog/`](../src/modules/catalog/) | Cocktails, ingredients, bottles, photo gallery, Makeable computation, search and flavor facets, Cocktail of the Week and House Favourites |
| [`src/modules/media/`](../src/modules/media/) | Image pipeline, avatar ingestion, gated media streaming, deletion outbox and orphan sweeper, portable export |
| [`src/modules/promotion/`](../src/modules/promotion/) | Deck and settings services, display polling client and offline store |
| [`src/modules/reviews/`](../src/modules/reviews/) | Reviews, retained hides, moderation |
| [`src/components/ui/`](../src/components/ui/) | Shared Apricot design primitives (`Button`, `Toast`, `Sheet`, `ConfirmDialog`, `Switch`, `SegmentedControl`, `Chip`, `Badge`, `Skeleton`, `icons`, `format`, `frame`) |
| [`src/db/schema/`](../src/db/schema/) | Tables and constraints (the field-level source of truth); SQL migrations in [`drizzle/`](../drizzle/) |
| [`src/lib/`](../src/lib/) | Error envelope, headers, cookies, pagination, OpenAPI registry, media blob store (local and R2) |

The HTTP contract is executable: the Zod schemas generate OpenAPI 3.1 at `GET /api/v1/openapi.json` (API Token of any scope, or a Co-Host session). Read it for endpoints and payloads; this repository keeps no separate endpoint tables.

## Non-Functional Budgets

| Budget | Target |
| :--- | :--- |
| Mobile layout | Usable from `360px` with no horizontal scrolling |
| Catalog load, 4G mobile, warm script cache | LCP `< 2.0s` |
| Image derivatives | thumb `<= 150 KB`, detail `<= 300 KB`, display `<= 600 KB` (WebP) |
| Upload size | `<= 10 MB` per photo |
| Promotion Mode freshness | `<= 60s` (the display polls every `30s`) |
| Unattended display | `>= 8h` without reload, stable memory |
| Offline display | Cached content wiped after `12h` without a Check-In |
| Container memory | `1 GB` target; the real-time soak runs at `512 MB` |
| Steady-state hosting | `$0–$15` per month |

The derivative sizes are targets: the encoder steps quality down to a floor and keeps the last result even if it is still larger. The upload cap is enforced.

## Promotion Mode Displays

### Supported sizes

The layout is tested at these CSS viewport sizes, with worst-case names, descriptions, ingredients and comments ([`tests/promotion/display-client.e2e.spec.ts`](../tests/promotion/display-client.e2e.spec.ts)):

| Viewport | Typical of |
| :--- | :--- |
| `1920x1080` | 1080p TV |
| `1280x720` | 720p, and what many TV browsers report on 1080p or 4K panels |
| `960x540` | Scaled TV browsers |
| `1024x768` | 4:3 tablet, landscape |
| `768x1024` | 4:3 tablet, portrait |

Other sizes may work but are untested. Treat `960x540` as the smallest supported landscape screen. The long-run soak runs at `1920x1080` only.

### QR code size and scanning

- The slide QR code is a square of **28% of the viewport height**, and the layout test fails below that: about `302px` at `1080`, `202px` at `720`, `151px` at `540`. The square includes the 4-module quiet zone.
- The pairing screen and the empty-deck standby screen draw a larger code, `min(44vh, 70vw)`.
- The test reads the slide code back from a screenshot at every size above. That proves it renders sharply, not that a phone can read it across a room.
- **Reading distance has not been measured with real phones.** As a rule of thumb, a phone camera reads a code from about 10 times its printed width. On a 55-inch TV the slide code is roughly 19 cm, so expect about 1.5 to 2 m. On a tablet it is a few centimetres, so guests need to be within arm's reach. Check with a phone before a gathering, and use a larger screen or an Invite Link if guests cannot get close.
- Turn off TV overscan or "zoom" picture modes so the QR card is not cropped.
- When the display is offline and its token has expired, it shows "Ask a host for the House Code" in place of the code.
