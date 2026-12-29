---
paths:
  - "tests/**"
  - "playwright.config.ts"
  - "vitest.config.ts"
---

# Testing invariants

Files: `*.test.ts` (unit), `*.integration.test.ts` (integration), `*.e2e.spec.ts` (Playwright).

## Databases and isolation
- `TEST_DATABASE_URL` MUST name a database ending in `_test`. MUST NOT point tests at the dev `homebar` database, or weaken `scripts/test-database-url.mjs`.
- Each parallel worktree MUST use its own port range: `E2E_PORT` to `E2E_PORT + E2E_WORKERS - 1`.
- All worktrees share one `postgres_test` server on port `5433`, because `docker-compose.yml` fixes the Compose project name to `home-bar`. Integration and Playwright runs create their own uniquely named databases. An `E2E_BASE_URL` run (including the real-time soak) uses the database in `TEST_DATABASE_URL` itself, so give it its own `*_test` database if another such run may be active.
- MUST NOT run `docker compose down` from a worktree: it acts on the shared project, and `down -v` also deletes the dev database volume. The dev `postgres` service, its volume and the `container` profile are shared too: `--profile container up` from a worktree replaces the shared `app` and runs that branch's migrations on the dev database.
- `docker compose up` recreates `postgres_test`, wiping every run's data, if this branch defines it differently from the running container. Add `--no-recreate` when other runs may be using it.
- MUST NOT drop databases, stop servers or delete temp directories that your own run did not create.
- E2E specs MUST import `test` from `tests/support/e2e-test.ts`, which gives each worker its own server, database and media directory.
- With `E2E_BASE_URL`, `LOCAL_MEDIA_DIR` MUST be set to that server's media directory, and `E2E_SERVER_LOG` MUST name the file that server is writing to, or the access leak scan fails. MUST NOT bypass the scan.
- A spec that only applies to one viewport belongs in `MOBILE_ONLY` or `DISPLAY_ONLY` in `playwright.config.ts`.

## Public repository hygiene (`AGENTS.md`)
- MUST use only `@example.com` / `@example.test` emails, `.example` / `.invalid` hosts and synthetic images.
- MUST NOT commit real personal data, tokens, screenshots of real data or home-directory paths.

## Commands
Environment for the database-backed suites:

```bash
docker compose up -d --wait postgres_test
export TEST_DATABASE_URL="postgresql://homebar:homebar@127.0.0.1:5433/homebar_test"
export APP_SIGNING_SECRET="0000000000000000000000000000000000000000000000000000000000000001"
export COHOST_ALLOWLIST="cohost@example.com"
```

```bash
npm test                      # unit, no database
npm run build                 # integration's standalone-server suites read .next/standalone
DATABASE_URL="$TEST_DATABASE_URL" npm run test:integration
E2E_PORT=3100 npm run test:e2e        # mobile-360 and display-1080p
E2E_PORT=3100 npm run test:e2e:soak   # display-soak; not part of test:e2e
```

- Playwright needs `npx playwright install chromium` once.
- Integration tests need the PostgreSQL 18 client tools `psql` and `pg_dump` on `PATH`.
- Run the soak whenever `src/components/promotion/**` or `src/modules/promotion/client/**` changes.
