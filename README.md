# Home Bar

**Home Bar** is a private, mobile-first (`360px`+) household cocktail menu, inventory tracker, guest review platform, and unattended TV/tablet Promotion Mode display application built as a self-hosted Next.js + PostgreSQL monolith.

Every route is private-by-default (`X-Robots-Tag: noindex, nofollow`), protecting household catalog data, photos, reviews, and guest profiles behind layered access controls:

- **Bar Guests:** Unlock via a household **House Code** (`/gate`), a time-bounded **Invite Link** (`/enter/invite`), or a rotating **Rolling QR Code** (`/enter/qr`) minted by a paired display. Optionally sign in with **Google OIDC (PKCE `S256`)** to leave cocktail reviews without exposing email addresses.
- **Household Co-Hosts:** Allowlisted Google accounts (`COHOST_ALLOWLIST`) with admin screens for Guest Access (`/admin/access`), Paired Displays (`/admin/displays`), and Co-Host API Tokens (`/admin/tokens`).
- **Paired Displays:** Unattended TV/tablet displays paired via short-lived `XXXX-XXXX` codes (`/admin/displays/pair?code=...`) with isolated `hb_display` sessions that survive House Code rotations.
- **API Tokens:** Scoped Bearer tokens (`hb_tok_*`, `read` / `write` / `admin`) for automation and backup tooling, with strict hard bans (no API token self-management, no Promotion Mode / Rolling QR minting, no review authorship).

---

## Architecture & Module Layout

Single-deployable **Next.js App Router** standalone server with PostgreSQL 18 (via Drizzle ORM) and provider-agnostic media storage (local filesystem in dev/test, Cloudflare R2 / S3-compatible in production):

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

#### Real-time soak against a 512 MB container

Run this after the `export` lines above, in the same shell:

```bash
DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate
docker build -t home-bar-soak .

# Published on loopback only: the signing secret above is public.
# --memory-swap equal to --memory allows no swap, so outgrowing 512 MB kills the server.
# Attach to the postgres_test Compose network so the container reaches it by service name.
soak_net="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$(docker compose ps -q postgres_test)")"
docker run -d --name home-bar-soak --memory=512m --memory-swap=512m \
  --network "$soak_net" \
  -p 127.0.0.1:3100:3000 \
  -e DATABASE_URL="${TEST_DATABASE_URL/127.0.0.1:5433/postgres_test:5432}" \
  -e APP_SIGNING_SECRET -e COHOST_ALLOWLIST \
  -e GOOGLE_CLIENT_ID=test-client -e GOOGLE_CLIENT_SECRET=test-secret \
  -e APP_ENV=test -e APP_ORIGIN=http://127.0.0.1:3100 \
  -e MEDIA_STORE_MODE=local -e TRUSTED_PROXY_IP_HEADER=x-forwarded-for \
  -v "$LOCAL_MEDIA_DIR":/var/lib/homebar/media -e LOCAL_MEDIA_DIR=/var/lib/homebar/media \
  home-bar-soak
curl -sf -o /dev/null --retry 30 --retry-delay 1 --retry-all-errors http://127.0.0.1:3100/robots.txt

E2E_BASE_URL=http://127.0.0.1:3100 SOAK_REALTIME_MINUTES=480 \
  npx playwright test tests/promotion/display-soak.e2e.spec.ts --project=display-soak -g "real-time soak"

# Run the rest whether the soak passed or failed.
# Expect "false 0 true": not killed for memory, never restarted, still running.
docker inspect -f '{{.State.OOMKilled}} {{.RestartCount}} {{.State.Running}}' home-bar-soak
# Removing the container deletes its log, so save it first. A failed save keeps the container.
soak_log="$(mktemp)"
docker logs home-bar-soak > "$soak_log" 2>&1 && docker rm -f home-bar-soak
echo "Server log: $soak_log"
```

The soak polls `GET /api/health` every 5 seconds and once more at the end, and fails if the server does not answer `200`.

On Linux, `mktemp -d` makes a directory that the container's user (uid 1001) probably cannot read, so run `chmod 755 "$LOCAL_MEDIA_DIR"` first.

### Continuous Integration
[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every pull request, every push to `main` and on manual dispatch. It runs the `static` (typecheck and lint), `unit`, `integration`, `e2e`, `e2e:soak` and `docker` (production image build and container checks) suites in parallel jobs, and publishes each run's per-suite timing table in the GitHub Actions job summary.

### Dependency Updates (Dependabot + Auto-Merge + Triage)
Dependency updates are handled in three layers:

1. **Intake** (`.github/dependabot.yml`): weekly updates for `github-actions`, `npm`, `docker` and `docker-compose`, each with a 7-day cooldown. Minor and patch updates are grouped per ecosystem, except the npm `0.x` packages `drizzle-orm`, `drizzle-kit`, `esbuild` and `uqr`, which get their own PRs; majors are kept separate, and `sharp`, `node-addon-api`, `node`/`@types/node` and `postgres` have targeted ignore rules.
2. **Routine auto-merge** (`.github/workflows/dependabot-auto-merge.yml`): enables squash auto-merge on minor and patch PRs with the token of a minimal GitHub App installed on this repository only (**Contents: Read and write**, **Pull requests: Read and write** and **Workflows: Read and write**, the last for `github-actions` PRs that edit `.github/workflows/*`). Merges made this way trigger `main` CI and the Railway `staging` deploy. Set the repository variable `DEPENDABOT_AUTO_MERGE_APP_ID` and the repository secret `DEPENDABOT_AUTO_MERGE_APP_PRIVATE_KEY`, turn on **Allow auto-merge** in the repository settings, and keep the required status checks of the `Protect main` ruleset, which auto-merge waits for. The workflow runs on `pull_request_target`, so it reads these Actions values; no Dependabot secret is needed. GitHub blocks `pull_request_target` by default in public repositories, so also create an active Actions event policy (*Settings → Actions → Policies*) that allows it for `.github/workflows/dependabot-auto-merge.yml` only.
3. **Exception triage** (`scripts/dependabot-triage-precheck.mjs`): a daily Orca Bot automation runs this as its local precheck. It wakes the bot for major bumps, failed CI, merge conflicts and stalled PRs, and otherwise skips the run.

```bash
node scripts/dependabot-triage-precheck.mjs
```

It needs an authenticated GitHub CLI (`gh`) and exits `0` when a PR needs triage, `1` when none does and `2` when the check itself failed. `--repo <owner/name>` checks a repository other than the current one, and `--stale-hours <n>` (or `DEPENDABOT_TRIAGE_STALE_HOURS`, default `3`) sets when a PR counts as stalled.

### Database Schema Migrations
After modifying any Drizzle schema under `src/db/schema/`:
```bash
npm run db:generate
npm run db:migrate
```

---

## Deployment & CD (Railway Staging + Production)

Railway builds `main`; GitHub only gates and verifies. No `RAILWAY_TOKEN` or other deploy credential is stored in GitHub. `staging` deploys automatically and `production` is promoted by hand (step 3).

1. **CI gate:** Railway's **Wait for CI** (step 3) holds each `staging` deployment until the six CI checks (`static`, `unit`, `integration`, `e2e`, `e2e-soak`, `docker`) are green, including on GitHub Free. This repository is public and the active `Protect main` ruleset also requires those six checks before a merge. A private fork on GitHub Free has no branch protection or rulesets, so there Railway's **Wait for CI** is the only gate unless the fork is on GitHub Pro or Team.
2. **Repository variables:** under *Settings → Secrets and variables → Actions → Variables*, set `STAGING_APP_ORIGIN` and `PRODUCTION_APP_ORIGIN`, each the deployment's bare `https://` origin with no trailing slash, path or credentials. These are repository variables, not GitHub Environment variables, so they work on a private repository on GitHub Free.
3. **Railway:** create a `staging` and a `production` environment:

   | Setting | `staging` | `production` |
   | :--- | :--- | :--- |
   | Auto-deploy | **On**, watching `main` | **Off**: promote with the Command Palette (`Cmd+K`) → **Deploy Latest Commit**, after confirming that the head of `main` has green CI and is the commit verified on `staging`. **Redeploy** re-runs the selected deployment's existing code. |
   | Wait for CI | **On** | Not applicable (manual promotion) |
   | App Sleeping | **On** | **Off** (always awake) |

   Each environment needs its own PostgreSQL 18 database, its own private Cloudflare R2 bucket (`r2.dev` access disabled) and its own secrets and tokens (each R2 API token scoped to that environment's bucket only); never share a database or bucket between them. Wait for CI waits for every workflow run on the commit, so a failed CI run skips the deployment.
4. **Service settings and variables:** set these directly on each environment's service (the last two are service variables; the repository has no Railway config file):

   | Setting | Value |
   | :--- | :--- |
   | Builder | `DOCKERFILE` (`Dockerfile`) |
   | Pre-deploy command | `node dist/scripts/migrate.js`: runs SQL migrations before traffic shifts. Required, because `/api/health`'s database check is only `SELECT 1` and would not catch a missing migration. |
   | Healthcheck path | `/api/health` (timeout `60s`) |
   | `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `15`: the graceful shutdown drain window, which must exceed the ~9s shutdown sequence in [`src/instrumentation.ts`](src/instrumentation.ts) |
   | `TRUSTED_PROXY_IP_HEADER` | `x-real-ip`: Railway's public edge overwrites `X-Real-IP` with the true client IP, whereas `X-Forwarded-For` ends with a Railway edge proxy IP |

[`.github/workflows/cd.yml`](.github/workflows/cd.yml) runs [`scripts/cd-smoke.mjs`](scripts/cd-smoke.mjs) after Railway reports a successful deployment to either environment (named `staging`, `production`, or `<project> / staging|production`). It checks `/api/health`, the security headers on `/gate`, and that `/api/v1/cocktails` answers `401` without credentials. It runs after the new version is live, so a failure does not roll the deployment back. To check an environment at any time, run **CD Smoke Verification** from the Actions tab, or locally:

```bash
APP_ORIGIN=https://bar.example.com node scripts/cd-smoke.mjs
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
Restore the database before starting the app. Use the newest backup you have: photos added after that backup are not in the restored database, so the sweep can delete the ones older than 24 hours. If you must restore an older backup, copy the media bucket or directory first. A background sweep, first run 60 seconds after startup, deletes stored photos older than 24 hours that the database does not reference. Never share a media bucket or directory between environments.

The sweep judges `cocktails/` and `avatars/` separately. It deletes nothing under one, and logs `media_orphan_sweep_refused`, when the database references nothing there, or when the unreferenced files are both more than 10 and more than 20% of the files there that are at least 24 hours old. These are files, not photos: each cocktail photo is stored as three.

These guards do not make a wrong database safe:

- A database missing only a few photos is still not caught. Unreferenced files are all still deleted when there are 10 or fewer of them, or when they are 20% or less of the old files. The limits apply to each sweep on its own, so missing photos that pass 24 hours old a few at a time are deleted a few at a time, however many there are in total.
- A refusal is not permanent. Referenced files that pass 24 hours old can bring the unreferenced share down to 20% or less, and the next sweep then deletes the unreferenced files. Act on the log line promptly: copy the media bucket or directory, then restore the right database.
- While the sweep refuses, real orphans stay in storage too, such as a leftover avatar of a purged guest. If the database is correct, delete them by hand. An avatar `avatars/<userId>/<hash>.webp` older than 24 hours is an orphan only if no `user_profiles` row has that `id` and `avatar_hash16`.

### Offline Raw Database & Media Backup
```bash
./scripts/backup-raw.sh [--output-dir <path>] [--skip-media] [--encrypt-recipient <age-public-key>]
```

### OpenAPI 3.1 Specification
When authenticated as a Co-Host (`COHOST_BROWSER`) or via a valid `API_TOKEN`, fetch the live machine-readable API contract at:
```text
GET /api/v1/openapi.json
```

---

## Companion Design Hub

System architecture, ADRs, domain models, API contracts, epics, stories, and verification harnesses live in the companion Docs-as-Code repository (`home-bar-design-hub`).
