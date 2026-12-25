# Home Bar

**Home Bar** is a private, mobile-first (`360px`+) household cocktail menu, inventory tracker, guest review platform, and unattended TV/tablet Promotion Mode display application built as a self-hosted Next.js + PostgreSQL monolith.

Every route is private-by-default (`X-Robots-Tag: noindex, nofollow`), protecting household catalog data, photos, reviews, and guest profiles behind layered access controls:

- **Bar Guests:** Unlock via a household **House Code** (`/gate`), a time-bounded **Invite Link** (`/enter/invite`), or a rotating **Rolling QR Code** (`/enter/qr`) minted by a paired display. Optionally sign in with **Google OIDC (PKCE `S256`)** to leave cocktail reviews without exposing email addresses.
- **Household Co-Hosts:** Allowlisted Google accounts (`COHOST_ALLOWLIST`) with admin screens for Guest Access (`/admin/access`), Paired Displays (`/admin/displays`), and Co-Host API Tokens (`/admin/tokens`).
- **Paired Displays:** Unattended TV/tablet displays paired via short-lived `XXXX-XXXX` codes (`/admin/displays/pair?code=...`) with isolated `hb_display` sessions that survive House Code rotations.
- **API Tokens:** Scoped Bearer tokens (`hb_tok_*`, `read` / `write` / `admin`) for automation and backup tooling, with strict hard bans (no API token self-management, no Promotion Mode / Rolling QR minting, no review authorship).

---

## Architecture & Module Layout

Single-deployable **Next.js App Router** standalone server with PostgreSQL 16 (via Drizzle ORM) and provider-agnostic media storage (local filesystem in dev/test, Cloudflare R2 / S3-compatible in production):

```text
src/
├── app/
│   ├── (gate)/gate/                 # Zero-data locked House Code gate UI
│   ├── (admin)/admin/               # Co-Host UI: /access, /displays, /displays/pair, /tokens
│   ├── auth/google/{start,callback}/# Google OIDC PKCE flow + out-of-tx avatar handoff
│   ├── enter/{qr,invite}/           # Stateless Rolling QR & Invite Link entry redirects
│   └── api/v1/                      # Gated JSON API + /api/v1/openapi.json (OpenAPI 3.1)
├── components/
│   ├── shell/AppHeader.tsx          # Shared admin navigation, logout, draft cleanup registry
│   ├── access/                      # Interactive gate & admin client components
│   ├── catalog/                     # Cocktail browsing UI; admin cocktail & inventory managers
│   ├── media/                       # Export backup client
│   ├── promotion/                   # Display pairing screen & slideshow shell, promotion settings
│   └── reviews/                     # Cocktail review section & form, moderation dashboard
├── db/                              # DB pool (index.ts) and Drizzle schemas (schema/)
├── modules/
│   ├── access/                      # HKDF crypto, OIDC, auth middleware, rate limits,
│   │                                # idempotency, pairing, API tokens, guest purge, OpenAPI
│   ├── media/                       # Sharp+libheif photo pipeline,
│   │                                # SSRF-safe Google avatar ingest, transactional deletion outbox
│   ├── catalog/                     # Catalog & inventory services, makeable & brand search projections
│   ├── reviews/                     # Review & retained moderation hide services and projections
│   └── promotion/                   # Promotion deck service & projections, display offline store
│                                    # and polling client, OpenAPI
├── lib/                             # Error envelopes, headers, OpenAPI manifest,
│                                    # blob store adapters (local/R2)
├── env.ts                           # Environment variable validation
└── instrumentation.ts               # Fail-fast startup checks, bootstrap, background sweepers
drizzle/                             # Sequential SQL migrations managed by drizzle-kit
scripts/                             # Emergency revocation CLI, migration runner, raw backup script
tests/                               # Unit, PostgreSQL 16 integration, and Playwright E2E suites
```

---

## Technology Stack

| Layer | Technology |
| :--- | :--- |
| **Runtime & Language** | Node.js `22.x` (`>=22 <23`), TypeScript `5.9` (strict ESM) |
| **Web Framework** | Next.js `15.5` (App Router, `output: "standalone"`), React `19.3` |
| **Styling** | Tailwind CSS `4.3` (mobile-first `360px`+ responsive layouts) |
| **Database & ORM** | PostgreSQL `16` (`pg_trgm`), Drizzle ORM `0.45`, `drizzle-kit`, `pg` |
| **Auth & Cryptography** | Node `crypto` (HKDF-SHA256 subkey isolation, `scrypt`, AES-256-GCM), `jose` `6` (OIDC/JWKS) |
| **Validation & API Docs** | Zod `4` + `@asteasolutions/zod-to-openapi` (OpenAPI `3.1.0` at `/api/v1/openapi.json`) |
| **Media & Storage** | `sharp` `0.33.5` (with `libheif` in Docker image), `@aws-sdk/client-s3` (Cloudflare R2 / S3), `tar-stream` |
| **Testing & Quality** | Vitest `4` (`unit` & `integration` projects), Playwright `1.66` (`mobile-360` & `display-1080p`), ESLint `9` |
| **Deployment** | Multi-stage Docker (`1 GB` memory target), `railway.toml` |

---

## Developer Quickstart

### Prerequisites
- **Node.js `22.x`** (`node -v`)
- **Docker** (for local PostgreSQL 16 dev/test instances and optional container builds)
- **Playwright Chromium** (installed via `npx playwright install chromium` for E2E tests)

### 1. Install Dependencies & Configure Environment
```bash
npm ci
cp .env.example .env.local
```

Edit `.env.local` and set at least:
- `APP_SIGNING_SECRET` — 32+ random bytes (e.g. `openssl rand -hex 32`)
- `COHOST_ALLOWLIST` — comma-separated Google-verified email address(es) for Co-Hosts
- `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET` — Google OAuth 2.0 Web Client credentials (authorized redirect URI: `http://localhost:3000/auth/google/callback`)
- `SKIP_STARTUP_CHECKS=true` — optional on local dev machines without a system `libheif` decoder (full HEIC decoding is verified inside the Docker container image)

### 2. Start PostgreSQL 16 & Run Migrations
```bash
docker compose up -d --wait postgres
npm run db:migrate
```

PostgreSQL listens on `127.0.0.1:5432` (`homebar` / `homebar` / db `homebar`).

### 3. Run the Development Server
```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) (unauthenticated visitors unlock at `/gate`; on first boot, a random `XXXX-XXXX` House Code is bootstrapped in `guest_access_policy` and can be viewed/rotated by a Co-Host at `/admin/access`).

### Production Build Locally (Standalone or Docker)
```bash
# Local standalone build (Next.js + bundled CLI/migration scripts)
npm run build
npm run start

# Or run the full 1 GB container stack (includes libheif)
docker compose --profile container up --build
```

---

## Common Scripts & Verification

### Typecheck, Lint & Build
```bash
npm run typecheck
npm run lint
npm run build
```

### Unit Tests (No DB Required)
```bash
npm test
# Equivalent: npx vitest run --project unit
```

### PostgreSQL 16 Integration Tests
Start the disposable tmpfs test database (`127.0.0.1:5433`, db `homebar_test`):
```bash
docker compose up -d --wait postgres_test
DATABASE_URL="postgresql://homebar:homebar@127.0.0.1:5433/homebar_test" npm run test:integration
```

### Playwright End-to-End Tests
Playwright builds and starts the standalone server against a `_test`-suffixed PostgreSQL database (refusing non-`_test` databases as a safety guard):
```bash
docker compose up -d --wait postgres_test

export TEST_DATABASE_URL="postgresql://homebar:homebar@127.0.0.1:5433/homebar_test"
export APP_SIGNING_SECRET="0000000000000000000000000000000000000000000000000000000000000001"
export COHOST_ALLOWLIST="cohost@example.com"
export LOCAL_MEDIA_DIR="$(mktemp -d)"

# Mobile 360x800 access UI suite
npx playwright test tests/access/access-ui.e2e.spec.ts --project=mobile-360

# Full E2E suite (mobile-360 + display-1080p)
npm run test:e2e
```

### Database Schema Migrations
After modifying any Drizzle schema under `src/db/schema/`:
```bash
npm run db:generate
npm run db:migrate
```

---

## Operations, Emergency CLI & Backups

### Emergency Revocation CLI
Invalidate all active Co-Host sessions or API Tokens immediately from the shell:
```bash
npm run cli:signout-all-cohosts
npm run cli:revoke-all-api-tokens
```

Deployment-level kill switches are also supported via environment variables (`COHOST_SESSION_GENERATION` and `API_TOKEN_GENERATION`): bumping either value revokes older generations immediately on restart.

### Restoring and Sharing Media Storage
Restore the database before starting the app. Use the newest backup you have: photos added after that backup are not in the restored database, so the sweep deletes the ones older than 24 hours. If you must restore an older backup, copy the media bucket or directory first. A background sweep, first run 60 seconds after startup, deletes stored photos older than 24 hours that the database does not reference. Never share a media bucket or directory between environments.

The sweep leaves `cocktails/` or `avatars/` untouched, and logs `media_orphan_sweep_refused`, when the database references nothing there. This guard cannot detect a wrong database that has some references of its own: under `cocktails/` or `avatars/`, wherever it has any, every other photo older than 24 hours is still deleted.

### Offline Raw Database & Media Backup
```bash
./scripts/backup-raw.sh --help
```

### OpenAPI 3.1 Specification
When authenticated as a Co-Host (`COHOST_BROWSER`) or via a valid `API_TOKEN`, fetch the live machine-readable API contract at:
```text
GET /api/v1/openapi.json
```

---

## Companion Design Hub

System architecture, ADRs, domain models, API contracts, epics, stories, and verification harnesses live in the companion Docs-as-Code repository (`home-bar-design-hub`).
