# Home Bar

**Home Bar** is a private, mobile-first (`360px`+) household cocktail menu, inventory tracker, guest review platform, and unattended TV/tablet Promotion Mode display application built as a self-hosted Next.js + PostgreSQL monolith.

Every route is private-by-default (`X-Robots-Tag: noindex, nofollow`), protecting household catalog data, photos, reviews, and guest profiles behind layered access controls:

- **Bar Guests:** Unlock via a household **House Code** (`/gate`), a time-bounded **Invite Link** (`/enter/invite`), a rotating **Rolling QR Code** (`/enter/qr`) minted by a paired display, or a **printed guest code** (`/enter/print`). Optionally sign in with **Google OIDC (PKCE `S256`)** to leave cocktail reviews without exposing email addresses.
- **Household Co-Hosts:** Allowlisted Google accounts (`COHOST_ALLOWLIST`) with admin screens for Guest Access (`/admin/access`), Paired Displays (`/admin/displays`), and Co-Host API Tokens (`/admin/tokens`).
- **Paired Displays:** Unattended TV/tablet displays paired via short-lived `XXXX-XXXX` codes (`/admin/displays/pair?code=...`) with isolated `hb_display` sessions that survive House Code rotations.
- **API Tokens:** Scoped Bearer tokens (`hb_tok_*`, `read` / `write` / `admin`) for automation and backup tooling, with strict hard bans (no API token self-management, no Promotion Mode / Rolling QR minting, no review authorship, no printed guest codes).

---

## Architecture & Module Layout

Single-deployable **Next.js App Router** standalone server with PostgreSQL 18 (via Drizzle ORM) and provider-agnostic media storage (local filesystem in dev/test, Cloudflare R2 / S3-compatible in production):

```text
src/
├── app/
│   ├── (gate)/gate/                 # Zero-data locked House Code gate UI
│   ├── (admin)/admin/               # Co-Host UI: /access, /displays, /displays/pair, /tokens
│   ├── auth/google/{start,callback}/# Google OIDC PKCE flow + out-of-tx avatar handoff
│   ├── enter/{qr,invite,print}/     # Rolling QR, Invite Link & printed code entry redirects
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
docs/                                # Architecture, security, operations and decision records
drizzle/                             # Sequential SQL migrations managed by drizzle-kit
scripts/                             # Emergency revocation CLI, migration runner, raw backup script
tests/                               # Unit, PostgreSQL 18 integration, and Playwright E2E suites
```

---

## Technology Stack

| Layer | Technology |
| :--- | :--- |
| **Runtime & Language** | Node.js `26.x` LTS (`>=26 <27`), TypeScript `5.9` (strict ESM) |
| **Web Framework** | Next.js `16.5` (App Router, `output: "standalone"`), React `19.3` |
| **Styling** | Tailwind CSS `4.3` (mobile-first `360px`+ responsive layouts) |
| **Database & ORM** | PostgreSQL `18` (`pg_trgm`), Drizzle ORM `0.45`, `drizzle-kit`, `pg` |
| **Auth & Cryptography** | Node `crypto` (HKDF-SHA256 subkey isolation, `scrypt`, AES-256-GCM), `jose` `6` (OIDC/JWKS) |
| **Validation & API Docs** | Zod `4` + `@asteasolutions/zod-to-openapi` (OpenAPI `3.1.0` at `/api/v1/openapi.json`) |
| **Media & Storage** | `sharp` `0.33.5` (with `libheif` in Docker image), `@aws-sdk/client-s3` (Cloudflare R2 / S3), `tar-stream` |
| **Testing & Quality** | Vitest `4` (`unit` & `integration` projects), Playwright `1.66` (`mobile-360`, `display-1080p` & `display-soak`), ESLint `10` |
| **Deployment** | Multi-stage Docker (`1 GB` memory target), Railway |

---

## Developer Quickstart

### Prerequisites
- **Node.js `26.x` LTS** (`node -v`)
- **Docker** (for local PostgreSQL 18 dev/test instances and optional container builds)
- **PostgreSQL 18 client tools** (`psql`, `pg_dump`) on `PATH`, for the integration tests and `scripts/backup-raw.sh`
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

### 2. Start PostgreSQL 18 & Run Migrations
All checkouts and git worktrees share one Compose project (`home-bar`), so `docker compose` commands from any of them act on the same containers, `home-bar-app` image and dev database volume.

Upgrading from PostgreSQL 16: an old `pg_data` volume stops PostgreSQL 18 from starting. Dump anything you want to keep with a PostgreSQL 16 container first. Then run `docker compose down -v`, which deletes the local dev database and its API tokens, start `postgres` again and rerun the migrations.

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
npm run docs:check
npm run build
```

### Unit Tests (No DB Required)
```bash
npm test
# Equivalent: npx vitest run --project unit
```

### PostgreSQL 18 Integration Tests
Start the disposable tmpfs test database (`127.0.0.1:5433`, db `homebar_test`):
```bash
docker compose up -d --wait postgres_test
npm run build  # the standalone-server suites read .next/standalone
DATABASE_URL="postgresql://homebar:homebar@127.0.0.1:5433/homebar_test" \
  TEST_DATABASE_URL="postgresql://homebar:homebar@127.0.0.1:5433/homebar_test" \
  npm run test:integration
```

### Playwright End-to-End Tests
Playwright builds the standalone server if the build is out of date, then runs test files in parallel. Each worker gets its own server, media directory, server log and database, cloned from a template migrated once per run and dropped afterwards. `TEST_DATABASE_URL` must name a `_test`-suffixed PostgreSQL database (non-`_test` databases are refused as a safety guard), on a server where that user can create databases. A run that is killed outright cannot clean up, so each run first removes `homebar_e2etpl_*` and `homebar_e2e_w*` databases and `home-bar-e2e-*` temporary directories that are more than 24 hours old (a database only if nothing is connected to it). Databases are only removed if the user is a superuser or may execute `pg_stat_file`.
```bash
docker compose up -d --wait postgres_test

export TEST_DATABASE_URL="postgresql://homebar:homebar@127.0.0.1:5433/homebar_test"
export APP_SIGNING_SECRET="0000000000000000000000000000000000000000000000000000000000000001"
export COHOST_ALLOWLIST="cohost@example.com"
export LOCAL_MEDIA_DIR="$(mktemp -d)"  # used with E2E_BASE_URL; otherwise each worker makes its own

# Mobile 360x800 access UI suite
npx playwright test tests/access/access-ui.e2e.spec.ts --project=mobile-360

# Default fast suite (mobile-360 + display-1080p)
# For one project, use npx playwright test --project=<name>; a --project passed to this script adds to its two.
npm run test:e2e

# Soaks only (display-soak): the T22 8-hour virtual-clock soak, plus the real-time soak if opted in
npm run test:e2e:soak

# Everything (all three projects)
npm run test:e2e:all
```

These optional variables change which server the tests use:

| Variable | Effect |
| :--- | :--- |
| `E2E_WORKERS` | Number of parallel workers, each with its own server and database (default `3`, or `2` when `CI` is set). Always `1` with `E2E_BASE_URL`. |
| `E2E_PORT` | Port of the first server Playwright starts (default `3000`); workers use `E2E_PORT` to `E2E_PORT + E2E_WORKERS - 1`, which must all be free. To run worktrees at once, give each its own range. |
| `E2E_FORCE_BUILD` | Set to `1` to build even when the build looks current. A build is reused until a file in `src/`, `public/`, `scripts/`, `drizzle/`, a build config file or a `.env` file (`.env`, `.env.local`, `.env.production`, `.env.production.local`) is changed, added or removed, or a `NEXT_PUBLIC_*` variable differs. |
| `E2E_SKIP_BUILD` | Set to `1` to serve the existing build without checking its age; the run fails if there is none. `E2E_FORCE_BUILD=1` wins over it. |
| `E2E_BASE_URL` | Test a server that is already running at this address, and start none. |
| `E2E_SERVER_LOG` | File holding the server's output, which the access UI leak scan reads. Set it for an `E2E_BASE_URL` server, or those tests fail. For servers Playwright starts, leave it unset to use temporary files that are removed afterwards. A file you name is overwritten and kept; with more than one worker, each writes its own file, named with `.w0`, `.w1` and so on appended. |

```bash
E2E_PORT=3100 npm run test:e2e
```

A server named by `E2E_BASE_URL` must already be running and migrated, share the media directory, and have these variables:

| Server variable | Value |
| :--- | :--- |
| `DATABASE_URL` | The tests' `TEST_DATABASE_URL` database. Before any test runs, a session is seeded there and the run stops if the server does not see it. |
| `LOCAL_MEDIA_DIR` | The same directory as the tests' `LOCAL_MEDIA_DIR`. |
| `APP_SIGNING_SECRET`, `COHOST_ALLOWLIST` | The same values as the tests. So must `COHOST_SESSION_GENERATION` and `API_TOKEN_GENERATION`, if set. |
| `APP_ENV` | `test` |
| `APP_ORIGIN` | Equal to `E2E_BASE_URL`. |
| `MEDIA_STORE_MODE` | `local` |
| `TRUSTED_PROXY_IP_HEADER` | `x-forwarded-for` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Any placeholders, such as `test-client` and `test-secret`. |

The access UI tests also need `E2E_SERVER_LOG`: a file that the server's output is being written to while they run (for a container, `docker logs -f <name> > server.log 2>&1 &`). The leak scan makes the server log a request and fails if that line never reaches the file.

The opt-in real-time soak against a 512 MB container is in [docs/operations.md](docs/operations.md#real-time-soak-against-a-512-mb-container).

### Catalog Import
`npm run --silent cli:import-catalog -- --file .local-import/catalog.json --dry-run` previews loading a private catalog through `/api/v1`. See [Catalog Importer CLI](docs/operations.md#catalog-importer-cli).

### Database Schema Migrations
After modifying any Drizzle schema under `src/db/schema/`:
```bash
npm run db:generate
npm run db:migrate
```

---

### OpenAPI 3.1 Specification
When authenticated as a Co-Host (`COHOST_BROWSER`) or via a valid `API_TOKEN`, fetch the live machine-readable API contract at:
```text
GET /api/v1/openapi.json
```

---

## Documentation & Operations

- [docs/architecture.md](docs/architecture.md): purpose, domain rules, glossary, module map, budgets and supported display sizes.
- [docs/security.md](docs/security.md): credentials, API Token limits, rate limits, revocation and lockdown.
- [docs/operations.md](docs/operations.md): CI, Dependabot, deployment, emergency CLI, catalog importer, backup, restore and the real-time soak.
- [docs/decisions/README.md](docs/decisions/README.md): architecture decision records.
