# ADR-0001: Tech Stack, Hosting and Data Portability

**Status:** Accepted
**Applies To:** `Dockerfile`, `docker-compose.yml`, `src/db/`, `src/lib/media/`, `scripts/`, `src/modules/media/export-service.ts`

## Context

One household, under 500 Cocktails and 50 concurrent guests, on a budget of `$0–$15` a month with no routine server patching. Photo uploads of up to 10 MB are transcoded in process, and paired displays poll all day. Serverless was rejected: request body caps block the uploads, and constant polling defeats scale-to-zero databases. A separate API and single-page app was rejected for its second toolchain and slower mobile first load.

## Decision

- The app MUST be one TypeScript monolith: Next.js `15.5` App Router (`output: "standalone"`), React 19, Tailwind CSS, on Node.js 22.
- Data MUST live in **PostgreSQL 18** through Drizzle ORM, with versioned SQL migrations in `drizzle/`. Invariants belong in database constraints where they can be expressed.
- The app MUST NOT depend on Redis, a message broker or a separate worker.
- Media MUST go through the `MediaBlobStore` interface: a private Cloudflare R2 (S3-compatible) bucket in production, a local directory in development and tests.
- It ships as one Docker image and runs on Railway Hobby. Provider-specific logic MUST NOT enter the code.
- Deployment secrets and the Co-Host allowlist MUST come from environment variables, never from Git or the app UI.
- Data MUST stay portable in two open-format layers:
  1. **Application export** (Co-Host, `/admin/export`): a `.tar.gz` with `manifest.json`, structured JSON and media.
  2. **Raw backup** (`scripts/backup-raw.sh`): SQL for an allowlist of restorable tables plus media, usable when the app is down.
- Both layers MUST NOT contain emails, House Code material, sessions, pairing codes, display credentials, API Token records or deployment secrets.

## Consequences

- One language and one origin keep cookies and validation simple.
- Cost is about `$5–$8.50` a month (Railway Hobby plus usage; media fits R2's free tier). Idle time is not free.
- A single instance: in-memory quotas and concurrency limits are per process, so scaling horizontally needs a new decision.
- Backups are private data: they hold reviewer names, Google account IDs, avatars, reviews and photos.
