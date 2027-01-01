# Operations

Running, deploying, revoking, backing up, [importing a catalog](#catalog-importer-cli) and soak-testing Home Bar. Local setup and tests are in the [README](../README.md); access rules are in [security.md](security.md).

## Continuous Integration
[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on every pull request, every push to `main` and on manual dispatch. It runs the `static` (typecheck, lint and docs:check), `unit`, `integration`, `e2e`, `e2e:soak` and `docker` (production image build and container checks) suites in parallel jobs, and publishes each run's per-suite timing table in the GitHub Actions job summary.

## Dependency Updates (Dependabot + Auto-Merge + Triage)
Dependency updates are handled in three layers:

1. **Intake** (`.github/dependabot.yml`): weekly updates for `github-actions`, `npm`, `docker` and `docker-compose`, each with a 7-day cooldown. Minor and patch updates are grouped per ecosystem, except the npm `0.x` packages `drizzle-orm`, `drizzle-kit`, `esbuild` and `uqr`, which get their own PRs; majors are kept separate, and `sharp`, `node-addon-api`, `node`/`@types/node`, `postgres` and `typescript` (`>=7`) have targeted ignore rules.

   `package.json#allowScripts` records an allow or deny for every locked package with an install script, and a unit test fails when one is missing. `sharp` is allowed at its exact pinned version, so review its script and update that key with any version change.
2. **Routine auto-merge** (`.github/workflows/dependabot-auto-merge.yml`): enables squash auto-merge on minor and patch PRs with the token of a minimal GitHub App installed on this repository only (**Contents: Read and write**, **Pull requests: Read and write** and **Workflows: Read and write**, the last for `github-actions` PRs that edit `.github/workflows/*`). Merges made this way trigger `main` CI and the Railway `production` deploy. Set the repository variable `DEPENDABOT_AUTO_MERGE_APP_ID` and the repository secret `DEPENDABOT_AUTO_MERGE_APP_PRIVATE_KEY`, turn on **Allow auto-merge** in the repository settings, and keep the required status checks of the `Protect main` ruleset, which auto-merge waits for. The workflow runs on `pull_request_target`, so it reads these Actions values; no Dependabot secret is needed. GitHub blocks `pull_request_target` by default in public repositories, so also create an active Actions event policy (*Settings → Actions → Policies*) that allows it for `.github/workflows/dependabot-auto-merge.yml` only.
3. **Exception triage** (`scripts/dependabot-triage-precheck.mjs`): a daily Orca Bot automation runs this as its local precheck. It wakes the bot for major bumps, failed CI, merge conflicts and stalled PRs, and otherwise skips the run.

```bash
node scripts/dependabot-triage-precheck.mjs
```

It needs an authenticated GitHub CLI (`gh`) and exits `0` when a PR needs triage, `1` when none does and `2` when the check itself failed. `--repo <owner/name>` checks a repository other than the current one, and `--stale-hours <n>` (or `DEPENDABOT_TRIAGE_STALE_HOURS`, default `3`) sets when a PR counts as stalled.

## Deployment and CD (Railway Production)

There is one Railway environment, `production`. Railway builds and deploys `main`; GitHub only gates and verifies. No `RAILWAY_TOKEN` or other deploy credential is stored in GitHub.

1. **CI gate:** Railway's **Wait for CI** (step 3) holds each deployment until the six CI checks (`static`, `unit`, `integration`, `e2e`, `e2e-soak`, `docker`) are green, including on GitHub Free. This repository is public and the active `Protect main` ruleset also requires those six checks before a merge. A private fork on GitHub Free has no branch protection or rulesets, so there Railway's **Wait for CI** is the only gate unless the fork is on GitHub Pro or Team.
2. **Repository secret:** under *Settings → Secrets and variables → Actions → Secrets*, set `PRODUCTION_APP_ORIGIN` to the deployment's bare `https://` origin with no trailing slash, path or credentials. Storing it as a secret makes GitHub mask the origin in Actions logs. It is a repository secret, not a GitHub Environment secret, so it works on a private repository on GitHub Free.
3. **Railway:** create a `production` environment:

   | Setting | `production` |
   | :--- | :--- |
   | Auto-deploy | **On**, watching `main` |
   | Wait for CI | **On** |
   | App Sleeping | **Off** (always awake) |

   It needs its own PostgreSQL 18 database, its own private Cloudflare R2 bucket (`r2.dev` access disabled) and its own secrets and tokens (the R2 API token scoped to that bucket only). Wait for CI waits for every workflow run on the commit, so a failed CI run skips the deployment. Re-running a failed CI job does not un-skip that deployment: once CI is green, deploy the commit manually with **Deploy Latest Commit**. Railway also keeps that commit's GitHub deployment status as `failure` after the skipped attempt, so `.github/workflows/cd.yml` will not auto-trigger for it; run **CD Smoke Verification** manually from the Actions tab.
4. **Service settings and variables:** set these directly on the service (the last two are service variables; the repository has no Railway config file):

   | Setting | Value |
   | :--- | :--- |
   | Builder | `DOCKERFILE` (`Dockerfile`) |
   | Watch paths | `src/**`, `public/**`, `drizzle/**`, `scripts/migrate.ts`, `scripts/homebar-cli.ts`, `scripts/backup-raw.sh`, `Dockerfile`, `.dockerignore`, `package.json`, `package-lock.json`, `next.config.ts`, `postcss.config.mjs`, `tsconfig.json`: skips production deploys on docs, rules, CI, local-script, and test-only merges |
   | Pre-deploy command | `node dist/scripts/migrate.js`: runs SQL migrations before traffic shifts. Required, because `/api/health`'s database check is only `SELECT 1` and would not catch a missing migration. Before merging a migration that drops or rewrites data, take a [backup](#backups): `production` is the first populated database it runs on. |
   | Healthcheck path | `/api/health` (timeout `60s`) |
   | `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `15`: the graceful shutdown drain window, which must exceed the ~9s shutdown sequence in [`src/instrumentation.ts`](../src/instrumentation.ts) |
   | `TRUSTED_PROXY_IP_HEADER` | `x-real-ip`: Railway's public edge overwrites `X-Real-IP` with the true client IP, whereas `X-Forwarded-For` ends with a Railway edge proxy IP |

[`.github/workflows/cd.yml`](../.github/workflows/cd.yml) runs [`scripts/cd-smoke.mjs`](../scripts/cd-smoke.mjs) after Railway reports a successful `production` deployment (`deployment_status` `success`, environment named `production` or `<project> / production`). It checks `/api/health`, the security headers on `/gate`, and that `/api/v1/cocktails` answers `401` without credentials. It runs after the new version is live, so a failure does not roll the deployment back. To check the deployment at any time, run **CD Smoke Verification** from the Actions tab, or locally:

```bash
APP_ORIGIN=https://bar.example.com node scripts/cd-smoke.mjs
```

### If smoke verification fails

A failed smoke run leaves the new version live. Decide between rolling back and fixing forward (merging a fix to `main`) before you touch Railway:

1. **Check the schema first.** Migrations are forward-only: a rollback does not undo one that the pre-deploy command already applied. If the previous release is incompatible with the new schema, do not roll back; fix forward. A passing smoke run does not prove compatibility, because it does not query application tables.
2. **Check the variables.** A Railway rollback restores both the Docker image and that deployment's service variables. Note every variable changed since that deployment, especially `APP_ORIGIN`, `COHOST_SESSION_GENERATION`, `API_TOKEN_GENERATION`, `APP_SIGNING_SECRET` and `DATABASE_URL`. If an old value must not go live even briefly (such as a pre-revocation generation or signing secret), fix forward instead.
3. **Turn Auto-deploy off.** Otherwise any merge to `main` while rolled back, including a Dependabot auto-merge, redeploys the bad commit.
4. **Roll back** to the previous healthy deployment. Re-apply the current values of the variables you noted, confirm that the rolled-back release is running with them, then run **CD Smoke Verification** again.
5. **Merge a revert or fix PR.** If the bad commit added a migration that production already applied, keep its `drizzle/` files and the matching `src/db/schema` changes in the revert (never delete or edit a migration already on `main`, per [the migration rules](../.claude/rules/database-migrations.md)), and undo the schema change with a new forward migration.
6. **Resume deploys.** Once the fix is on `main` with green CI, turn **Auto-deploy** back on and deploy it with **Deploy Latest Commit** (Command Palette, `Cmd+K`).

### Custom domain

Serve `production` from a dedicated subdomain, such as `bar.example.com`, not an apex such as `example.com`. With `APP_ENV=production`, [`src/proxy.ts`](../src/proxy.ts) sends `Strict-Transport-Security: max-age=31536000; includeSubDomains`, so a subdomain limits HSTS to itself and its own subdomains, while an apex would force HTTPS on every subdomain under it.

`APP_ORIGIN` is the single canonical origin, a bare `https://` origin with no trailing slash. Cookie-authenticated changes must come from it (the CSRF `Origin`/`Referer` check), and the Google `redirect_uri`, Invite Links, display pairing URLs, Rolling QR URLs and printed guest codes are built from it. The `hb_identity`, `hb_guest_pass` and `hb_display` cookies belong to the host that set them, so they do not follow to a new domain.

| Where | Setting |
| :--- | :--- |
| Railway `production` variables | `APP_ORIGIN=https://bar.example.com` |
| GitHub repository secret | `PRODUCTION_APP_ORIGIN`, the same value |
| Railway public networking | Custom domain `bar.example.com` |
| DNS | **DNS-only** CNAME to the target Railway shows, plus any ownership TXT record it requests |
| Google OAuth 2.0 Web Client | Authorized redirect URI `https://bar.example.com/auth/google/callback` |
| Google OAuth consent screen | If authorized domains are configured, include the root domain (`example.com`) |

**The DNS record must be DNS-only while `TRUSTED_PROXY_IP_HEADER=x-real-ip`.** In Cloudflare, the proxy is off (grey cloud), with no orange-cloud proxy or other reverse proxy or WAF in front of Railway. Railway's public edge must terminate TLS itself, because it overwrites `X-Real-IP` with the address that connects to it. Another proxy in front breaks that trust boundary: rate limits collapse onto the proxy's addresses, and restoring the client IP from a forwarded header risks letting clients spoof it.

#### Cutover checklist

The service keeps running, but once the new `APP_ORIGIN` is live the old origin rejects House Code unlocks, sign-ins and other browser changes, and every browser and display starts signed out on the new domain. Printed guest codes carry the old origin and must be reprinted.

**Before the cutover**

1. Attach `bar.example.com` to the Railway service.
2. Create the DNS-only CNAME and any verification TXT record.
3. Wait for DNS to propagate and for Railway to issue a valid TLS certificate.
4. Add the new `/auth/google/callback` URI (and authorized domain) in Google Cloud Console. Keep the old URI for now.

**Cut over**

1. Update `APP_ORIGIN` on Railway `production` and confirm that `APP_ENV=production` and `TRUSTED_PROXY_IP_HEADER=x-real-ip` are still set. Deploy the change so the service restarts.
2. Update the `PRODUCTION_APP_ORIGIN` repository secret.

**Verify on the live domain**

1. Run **CD Smoke Verification** ([`cd.yml`](../.github/workflows/cd.yml)) from the Actions tab.
2. Sign in as a Co-Host with Google. A `503` means the request arrived without the trusted client IP header.
3. In a private window, unlock `/gate` with the House Code. From the signed-in browser, create an Invite Link, then open it in a new private window and confirm that it opens on the new origin.
4. Make a change in the admin pages, which exercises the CSRF check.
5. For each Promotion Mode display, revoke its old pairing at `/admin/displays` while it is still open on the old origin, and wait for its pairing screen, which means its cached deck is wiped. Then open the new origin on it, pair it, and confirm that its Rolling QR codes point there.

**Clean up**

1. Point local scripts, bookmarks and API Clients at the new origin.
2. Check `/admin/displays` for remaining old-origin displays and revoke them while the old domain still answers, so their browsers wipe the cached deck. If old-origin Invite Links are still circulating, rotate the House Code.
3. Reprint every printed guest code from the new origin and replace the old signs. They stop working once the old domain is removed. If someone else could take over the old domain, create new codes and revoke the old ones instead of reprinting.
4. Remove the default `*.up.railway.app` public domain from the Railway service, so only one origin serves the app.
5. Remove the old callback URI from the Google OAuth client.

## Emergency Revocation CLI and Kill Switches
Invalidate all active Co-Host sessions or API Tokens immediately from the shell:
```bash
npm run cli:signout-all-cohosts
npm run cli:revoke-all-api-tokens
```

Deployment-level kill switches are also supported via environment variables (`COHOST_SESSION_GENERATION` and `API_TOKEN_GENERATION`): bumping either value revokes older generations immediately on restart.

In a deployed container the same commands are `homebar auth signout-all-cohosts` and `homebar auth revoke-all-api-tokens` (add `--json` for machine-readable output). The CLI needs only `DATABASE_URL`. `signout-all-cohosts` revokes every Google sign-in session, guests' included.

Set a generation to a value that has never been used: returning to an old value accepts that generation's credentials again, unless they were also marked revoked. See the [revocation matrix](security.md#revocation).

Replacing `APP_SIGNING_SECRET` ends every printed guest code as well as the other signed tokens, so reprint the signs. Take the old signs down: after a secret change their scans count as forged tokens, and 30 in 15 minutes block that network's entry links. Changing `APP_ORIGIN` breaks them too.

## Restoring and Sharing Media Storage
Restore the database before starting the app. Use the newest backup you have: photos added after that backup are not in the restored database, so the sweep can delete the ones older than 24 hours. If you must restore an older backup, copy the media bucket or directory first. A background sweep, first run 60 seconds after startup, deletes stored photos older than 24 hours that the database does not reference. Never share a media bucket or directory between environments.

The sweep judges `cocktails/` and `avatars/` separately. It deletes nothing under one, and logs `media_orphan_sweep_refused`, when the database references nothing there, or when the unreferenced files are both more than 10 and more than 20% of the files there that are at least 24 hours old. These are files, not photos: each cocktail photo is stored as three.

These guards do not make a wrong database safe:

- A database missing only a few photos is still not caught. Unreferenced files are all still deleted when there are 10 or fewer of them, or when they are 20% or less of the old files. The limits apply to each sweep on its own, so missing photos that pass 24 hours old a few at a time are deleted a few at a time, however many there are in total.
- A refusal is not permanent. Referenced files that pass 24 hours old can bring the unreferenced share down to 20% or less, and the next sweep then deletes the unreferenced files. Act on the log line promptly: copy the media bucket or directory, then restore the right database.
- While the sweep refuses, real orphans stay in storage too, such as a leftover avatar of a purged guest. If the database is correct, delete them by hand. An avatar `avatars/<userId>/<hash>.webp` older than 24 hours is an orphan only if no `user_profiles` row has that `id` and `avatar_hash16`.

### Exact guard behaviour

From [`outbox.ts`](../src/modules/media/outbox.ts):

- The sweep runs 60 seconds after startup, then every 6 hours. A prefix is refused when the database references nothing under it, or when unreferenced old files are **more than 10 and more than 20%** of the old files under it (referenced plus unreferenced). Otherwise, exactly 10, or exactly 20%, is deleted. Files with unrecognized names are never deleted and are not counted.
- If the referenced keys cannot be read, nothing is deleted. If a prefix cannot be listed, nothing under it is deleted. Three failed deletes in a row end that prefix's deletes for the pass.
- Each avatar is checked again before deletion while its profile row is share-locked, so it is kept if a profile points at it. Sign-in takes the row lock for update and confirms the upload is still stored before saving the new avatar. A queued deletion of an avatar written in the last 10 minutes is postponed.
- Deletions queued by the app itself are retried every 60 seconds with backoff from 30 seconds up to 1 hour.

## Backups

There are two formats. Both are private data (household names, Google account IDs, reviews, photos); neither contains emails or secrets. Neither holds credential tables such as sessions, API Tokens or printed guest codes.

- **Application export:** a signed-in Co-Host downloads a `.tar.gz` from `/admin/export`. It needs the app running. It is for portability: the repository has no importer. For a restorable backup, use the raw backup.
- **Raw backup:** [`scripts/backup-raw.sh`](../scripts/backup-raw.sh), below. It works when the app is down.

### Offline Raw Database and Media Backup

```bash
./scripts/backup-raw.sh [--output-dir <path>] [--skip-media] [--encrypt-recipient <age-public-key>]
```

It dumps eleven restorable tables from one database snapshot, adds cocktail photos and avatars, and writes `home-bar-raw-backup-<UTC time>.tar.gz` (`.age` when encrypted) to `./backups` by default. It fails, writing nothing, if a referenced media file is missing.

The script must match the migrated schema: `pg_dump` runs with `--strict-names`, so a missing table fails the backup, writing nothing, instead of being skipped. For example, it fails against a database without migration `0006`.

| Requirement | Detail |
| :--- | :--- |
| Always | `bash`, `pg_dump` and `psql`, `tar`, `gzip`, `awk`, `sha256sum` or `shasum`, `DATABASE_URL` (a `postgresql://` URI) |
| Versions | Both `pg_dump` and the server must be major version 18 |
| Media from R2 (the script's default) | `aws` or `rclone`, plus `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` |
| Media from a directory | `MEDIA_STORE_MODE=local` and `LOCAL_MEDIA_DIR` |
| Encryption | `age` and a public key |

### Operator host or container

**Run full Layer-2 backups (R2 media plus `age` encryption) from an operator host**, not the app container. The image ships `postgresql-client-18` and the script, but no `aws`, `rclone` or `age`, and it runs as `USER nextjs` in a root-owned `/app`, so the default `./backups` cannot be created.

In the container, back up the database only, to a writable path:

```bash
/app/scripts/backup-raw.sh --skip-media --output-dir /tmp/homebar-backup
```

That archive is unencrypted, has no photos, and sits on the container's ephemeral disk: copy it off before the next deploy.

On the operator host, point `DATABASE_URL` at the database (keep it out of shell history), set the R2 variables for that environment, and pass `--encrypt-recipient`.

### Restoring a raw backup

1. Migrate an empty database: `DATABASE_URL="$NEW_DATABASE_URL" npm run db:migrate`
2. Extract it into an empty directory: `tar -xzf <archive>`, or for `.age`, `age -d -i <identity-file> <archive> | tar -xzf -`. Verify and load it from the extracted archive root: `shasum -a 256 -c CHECKSUMS.sha256`, then `psql "$NEW_DATABASE_URL" --set ON_ERROR_STOP=1 -f sql/restore.sql`
3. Put `media/` back into the bucket or `LOCAL_MEDIA_DIR` **before** starting the app (see [media restore](#restoring-and-sharing-media-storage)).
4. Start the app. It creates a new House Code and a new time-based access epoch, so old Guest Passes, entry links and printed guest codes stay dead. Sign in, re-pair displays, mint new API Tokens, and create and print new guest codes.

### After a full-database or provider snapshot restore

A full `pg_dump` restore or a provider snapshot (such as a Railway volume or point-in-time restore) is **not** like a raw backup: it brings back the security state as it was then. The `access_epoch` and House Code are old, and revocations made since are undone, so revoked sessions, displays, API Tokens and printed guest codes can work again. A printed code never expires, so it stays usable until step 2 or 4 below ends it.

Before the app starts against the restored database, copy the media bucket or directory (see [media restore](#restoring-and-sharing-media-storage)): the sweep can delete photos added after the snapshot.

Immediately after such a restore you **MUST**:

1. Set `COHOST_SESSION_GENERATION` and `API_TOKEN_GENERATION` to values never used before, and restart. This ends all restored sign-ins and API Tokens.
2. Set a new `APP_SIGNING_SECRET` in the same restart if the House Code was rotated at any time since the snapshot, if you are not sure, or if every signed Guest Pass and entry token must die at once. Rotation only adds one to the restored epoch, so it can land on an epoch used after the snapshot and revive tokens from it. A new secret rules that out.
3. Revoke all displays at `/admin/displays`, then re-pair the ones you still use.
4. Rotate the House Code at `/admin/access`. This ends every printed guest code, including any revoked since the snapshot; create and print new ones. Until then the old code still unlocks the gate, and after a new secret the stored code cannot be displayed (`503`).
5. Create new API Tokens for your scripts.

## Catalog Importer CLI

[`scripts/import-catalog.ts`](../scripts/import-catalog.ts) loads ingredients, bottles, cocktails and cocktail photos from a local JSON manifest and photo folder into a running app through `/api/v1`. It can be re-run: it creates what is missing, updates what differs and skips the rest. It never deletes ingredients, bottles, cocktails or photos, but updating a cocktail replaces its whole recipe, steps and tags with the manifest's. It matches by name, so renaming an ingredient, bottle or cocktail in the manifest creates a new one.

### Private files and content rules

Keep the real manifest, photos and `.import-state.json` under `.local-import/`. It is ignored by Git and kept out of the Docker build context, and [`repo-hygiene.test.ts`](../tests/foundation/repo-hygiene.test.ts) fails if a file there is tracked. Never commit real recipes, inventory, photos, tokens or origins.

The content follows [Domain Rule 10](architecture.md): household specs with original wording for the steps, optional attribution, and household photos of the drinks with no people in them.

### Running an import

1. At `/admin/tokens`, create a `write`-scoped API Token with a short lifetime (a custom lifetime of a few hours is enough).
2. In the shell, set the origin and the token. They are read from the environment only: never pass them as arguments or save them in a committed file. After the `read` line, paste the token and press Enter; nothing is echoed.

   ```bash
   export HOME_BAR_ORIGIN=https://bar.example.com
   read -rs HOME_BAR_API_TOKEN && export HOME_BAR_API_TOKEN
   ```

3. Do a dry run and read the plan. `--silent` stops npm from echoing your local file paths.

   ```bash
   npm run --silent cli:import-catalog -- --file .local-import/catalog.json --dry-run
   ```

4. Run it again without `--dry-run`.
5. In the app, check the catalog, the Makeable state, the Hero Photos and the Deck Preview at `/admin/promotion`.
6. Revoke the token at `/admin/tokens`, `unset HOME_BAR_API_TOKEN`, and take a fresh [raw backup](#offline-raw-database-and-media-backup) (`./scripts/backup-raw.sh`).

| Variable | Value |
| :--- | :--- |
| `HOME_BAR_ORIGIN` | The app's bare origin: `https://`, or `http://` for loopback (`localhost`, `127.0.0.1`, `[::1]`) only. No path, query or credentials. Falls back to `APP_ORIGIN` when unset or blank. |
| `HOME_BAR_API_TOKEN` | A `write`-scoped API Token (`hb_tok_…`). |

| Flag | Effect |
| :--- | :--- |
| `--file <path>` | The manifest. Required. |
| `--dry-run` | Print the planned changes. Writes nothing to the server or the state file, but still reads the server, so it needs both variables. |
| `--create-only` | Create missing items and upload new photos, but never update existing items, or move a Hero Photo or reorder a gallery that already exists. |
| `--state-file <path>` | Photo state file. Default: `.import-state.json` beside the manifest. |
| `--photos-dir <path>` | Directory that photo paths are relative to. Default: the manifest's directory. |
| `-h`, `--help` | Show usage. |

The whole manifest and every photo file are checked offline first. All problems are listed together and nothing is sent until they are fixed.

### Manifest format

The manifest is UTF-8 JSON. Unknown keys are refused. Lengths count characters (code points) after trimming.

| Field | Rule |
| :--- | :--- |
| `version` | `1` |
| `ingredients[]` | `name` (1–100, unique ignoring case); `category`: `spirit`, `liqueur`, `fortified_wine`, `mixer`, `juice`, `syrup`, `bitters`, `garnish` or `other`; optional `inStock`; optional `bottles[]`. |
| `ingredients[].inStock` | **Omit it when `bottles` is not empty**: stock is derived from the bottles (Domain Rule 2). For an ingredient without bottles, omitting it leaves existing stock unchanged; a new ingredient starts out of stock. |
| `bottles[]` | `brandName` (1–120, unique within the ingredient); `inStock` (default `true`); optional `note` (up to 200). |
| `cocktails[]` | `name` (1–120, unique ignoring case); `preparationSteps` (1–30 strings, each 1–500); `recipeItems` (1–50); optional `description` (500), `preparationNotes` (1000), `attribution` (200), `baseSpirit` (50), `flavorProfiles` (up to 10), `tags` (up to 15), `photos` (0–20). Each flavor profile and tag is 1–40. |
| `recipeItems[]` | `ingredient` (a name from `ingredients`); optional `pinnedBottle` (a `brandName` of that ingredient); `quantity` (0.001–9999.999 with at most 3 decimal places, or `null`); `unit` (1–32); optional `preparationNote` (150); `isRequired` (default `true`); `displayOrder` (default: position). `quantity` may be `null` or omitted only for the units `top`, `rinse`, `to taste` and `garnish`. |
| `photos[]` | `file` (relative path that stays inside the photo directory); `isHero` (at most one per cocktail); `displayOrder` (default: position, unique within the cocktail); optional `altText` (200). One cocktail cannot list two files with identical contents (`duplicate_photo_file`). |

Photos must be JPEG, still PNG, still WebP, HEIC or HEIF, at most 10 MB (10,485,760 bytes). The server also refuses, at upload time, an image over 10,000 px on either edge or over 40 megapixels, a multi-image or animated file, and a corrupt one.

A synthetic example, saved as `.local-import/catalog.json` with a `photos/` folder beside it:

```json
{
  "version": 1,
  "ingredients": [
    {
      "name": "Example Gin",
      "category": "spirit",
      "bottles": [{ "brandName": "Placeholder Brand", "note": "Synthetic bottle" }]
    },
    { "name": "Example Syrup", "category": "syrup", "inStock": true },
    { "name": "Example Mint", "category": "garnish", "inStock": true }
  ],
  "cocktails": [
    {
      "name": "Example Highball",
      "description": "A placeholder drink.",
      "preparationSteps": ["Fill a glass with ice.", "Add the liquids and stir."],
      "baseSpirit": "gin",
      "tags": ["example"],
      "recipeItems": [
        { "ingredient": "Example Gin", "pinnedBottle": "Placeholder Brand", "quantity": 2, "unit": "oz" },
        { "ingredient": "Example Syrup", "quantity": 0.5, "unit": "oz", "isRequired": false },
        { "ingredient": "Example Mint", "unit": "garnish" }
      ],
      "photos": [{ "file": "photos/example-highball.jpg", "isHero": true, "altText": "A highball on a plain table" }]
    }
  ]
}
```

### What a re-run changes

**The manifest is authoritative**, so dry-run first. Unless you pass `--create-only`:

- Omitted optional cocktail fields, bottle notes and photo `altText` **clear** the values set in the app.
- An omitted bottle `inStock` means `true`. An omitted ingredient `inStock` leaves direct stock alone.
- When no photo sets `isHero`, the first photo by `displayOrder` becomes the Hero Photo.
- Photos that are not in the manifest stay, after the manifest's photos.

A manifest photo is recognized as already uploaded by the state file (keyed by a hash of the origin, the cocktail and the photo's SHA-256), then by an `altText` that is unique in both the manifest and the gallery. Uploads also carry an `Idempotency-Key`. If a cocktail's gallery holds a photo that neither the state file nor a unique `altText` identifies, and the state file tracks none of its photos, unmatched manifest photos are **not** uploaded and a warning says so, to avoid duplicates.

To replace an image, remove the old photo in the app and run the import again. A new file with the same `altText` is treated as the existing photo and is not uploaded, and changing the `altText` after such a run only relabels the old photo.

### Errors and recovery

The CLI prints created, updated, skipped and failed counts. Output never includes the token or the origin.

| Exit code | Meaning |
| :--- | :--- |
| `0` | No failures. Read any `Warning:` lines: skipped photos do not change the exit code. |
| `1` | Invalid manifest or configuration, refused token, outage, or at least one failed item. |
| `2` | Usage error. |

The CLI paces itself under the server's [rate limits](security.md), so a large first import takes a while (30 writes and 10 photo uploads per minute after a burst of 10). It retries `429`, `503`, `504` and network errors a limited number of times, honoring `Retry-After`.

- **Stops the run:** `401` or `403`, a network failure, and `429`, `503` or `504` once retries run out. Any error while first reading the server also stops it.
- **Fails one item and continues:** Any other error response, such as `404`, `422`, `409`, `413`, `415`, `500` or a proxy `502`, and a `503` with `image_processing_timeout` for one photo. Items that depend on a failed one are skipped.

Fix the cause and run the same command again. After an interrupted or failed photo upload, check that cocktail's gallery. If the gallery's very first upload was interrupted and left a photo that neither the state file nor a unique `altText` identifies, later runs will not upload to it: remove that photo in the app and re-run.

## Real-time Soak Against a 512 MB Container

Start the test database and set the environment first:

```bash
docker compose up -d --wait postgres_test

export TEST_DATABASE_URL="postgresql://homebar:homebar@127.0.0.1:5433/homebar_test"
export APP_SIGNING_SECRET="0000000000000000000000000000000000000000000000000000000000000001"
export COHOST_ALLOWLIST="cohost@example.com"
export LOCAL_MEDIA_DIR="$(mktemp -d)"
```

On Linux, `mktemp -d` makes a directory that the container's user (uid 1001) probably cannot read, so run `chmod 755 "$LOCAL_MEDIA_DIR"` first.

Then, in the same shell:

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

The server variables are explained in the [README's end-to-end test section](../README.md#playwright-end-to-end-tests).
