// VER-001 T16, T17 and T18.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { decryptHouseCode, verifyHouseCode } from "@/modules/access/crypto";

import {
  admin,
  createMigratedDb,
  EXCLUDED_TABLES,
  RESTORABLE_TABLES,
  withClient,
  type EphemeralDb,
} from "./helpers/pg-fixtures";

const exec = promisify(execFile);
const SCRIPT = path.resolve("scripts/backup-raw.sh");
const EMAILS = ["cohost@example.com", "guest@example.com"];
const CONCURRENT_EMAIL = "late-guest@example.com";
const COMMENT = "Ask friend@example.org about the words api_tokens verified_email";
const hash = (value: string) => createHash("sha256").update(value).digest();

const id = {
  cohost: randomUUID(),
  guest: randomUUID(),
  lateGuest: randomUUID(),
  token: randomUUID(),
  display: randomUUID(),
  gin: randomUUID(),
  tonic: randomUUID(),
  bottle: randomUUID(),
  cocktail: randomUUID(),
  cocktail2: randomUUID(),
  photo: randomUUID(),
  review: randomUUID(),
  hiddenReview: randomUUID(),
  lateReview: randomUUID(),
  apiHide: randomUUID(),
  cohostHide: randomUUID(),
  lateHide: randomUUID(),
};

const MEDIA = {
  [`cocktails/${id.cocktail}/${id.photo}/thumb.webp`]: "RIFF-thumb",
  [`cocktails/${id.cocktail}/${id.photo}/detail.webp`]: "RIFF-detail",
  [`cocktails/${id.cocktail}/${id.photo}/display.webp`]: "RIFF-display",
  [`avatars/${id.guest}/0123456789abcdef.webp`]: "RIFF-avatar",
};

async function seed(client: pg.Client): Promise<void> {
  const run = (text: string, values: unknown[] = []) => client.query(text, values);
  await run(
    `INSERT INTO user_profiles (id, google_sub, display_name, verified_email, avatar_hash16) VALUES
       ($1, 'google-sub-cohost', 'Casey Co-Host', $3, NULL),
       ($2, 'google-sub-guest', 'Gale Guest', $4, '0123456789abcdef')`,
    [id.cohost, id.guest, ...EMAILS],
  );
  await run(
    `INSERT INTO user_sessions (id, user_profile_id, token_hash, deployment_gen, expires_at)
     VALUES ($1, $2, $3, '1', now() + interval '14 days')`,
    [randomUUID(), id.cohost, hash("session")],
  );
  await run(
    `INSERT INTO guest_access_policy (id, access_epoch, house_code_hash, house_code_ciphertext, house_code_nonce,
       rotated_by_actor_type, rotated_by_label)
     VALUES (1, 4, 'house-code-hash-sentinel', $1, $2, 'bootstrap', 'System Bootstrap')`,
    [Buffer.from("house-code-ciphertext-sentinel"), Buffer.alloc(12, 7)],
  );
  await run(
    `INSERT INTO promotion_display_sessions (id, token_hash, paired_by_actor_type, paired_by_label)
     VALUES ($1, $2, 'cohost_browser', 'Casey')`,
    [id.display, hash("display")],
  );
  await run(
    `INSERT INTO display_pairing_codes (id, code_hash, poll_secret_hash, status, expires_at)
     VALUES ($1, $2, $3, 'pending', now() + interval '10 minutes')`,
    [randomUUID(), hash("code"), hash("poll")],
  );
  await run(
    `INSERT INTO api_tokens (id, token_prefix, token_hash, label, scope, deployment_gen, created_by_user_id,
       created_by_display_name, expires_at)
     VALUES ($1, 'abcd1234', $2, 'moderator', 'admin', '1', $3, 'Casey', now() + interval '30 days')`,
    [id.token, hash("api-token"), id.cohost],
  );
  await run(
    `INSERT INTO printed_guest_codes (id, label, access_epoch, created_by_user_id, created_by_label)
     VALUES ($1, 'printed-code-sentinel', 4, $2, 'Casey')`,
    [randomUUID(), id.cohost],
  );
  await run("INSERT INTO rate_limit_buckets (bucket_key, count, window_start) VALUES ('entry:192.0.2.1', 1, now())");
  await run(
    `INSERT INTO idempotency_keys (actor_key, idempotency_key, method, path, request_sha256, status_code,
       response_body, expires_at)
     VALUES ('actor', 'key', 'POST', '/api/v1/x', $1, 200, '{}', now() + interval '1 day')`,
    [hash("request")],
  );
  await run(
    `INSERT INTO media_deletion_outbox (id, object_key) VALUES ($1, 'cocktails/outbox-sentinel.webp')`,
    [randomUUID()],
  );
  await run(
    `INSERT INTO canonical_ingredients (id, name, category, direct_in_stock) VALUES
       ($1, 'Gin', 'spirit', false), ($2, 'Tonic Water', 'mixer', true)`,
    [id.gin, id.tonic],
  );
  await run("INSERT INTO stocked_bottles (id, ingredient_id, brand_name, note) VALUES ($1, $2, 'Empress', 'floral')", [
    id.bottle,
    id.gin,
  ]);
  await run(
    `INSERT INTO cocktails (id, name, description, preparation_steps, base_spirit, flavor_profiles, tags) VALUES
       ($1, 'Gin & Tonic', E'Line one\\nTab\\there \\\\ backslash', ARRAY['Build over ice', 'Stir, "gently"'], 'gin',
        ARRAY['bitter'], ARRAY['highball']),
       ($2, 'Tonic Only', NULL, ARRAY['Pour'], NULL, '{}', '{}')`,
    [id.cocktail, id.cocktail2],
  );
  await run(
    `INSERT INTO recipe_items (id, cocktail_id, ingredient_id, pinned_bottle_id, quantity, unit, is_required, display_order)
     VALUES ($1, $5, $7, $8, 2.000, 'oz', true, 0), ($2, $5, $9, NULL, NULL, 'top', true, 1),
            ($3, $6, $9, NULL, 4.500, 'oz', true, 0), ($4, $6, $9, NULL, NULL, 'garnish', false, 1)`,
    [randomUUID(), randomUUID(), randomUUID(), randomUUID(), id.cocktail, id.cocktail2, id.gin, id.bottle, id.tonic],
  );
  await run(
    `INSERT INTO cocktail_photos (id, cocktail_id, is_hero, display_order, thumb_width, thumb_height, thumb_byte_size,
       detail_width, detail_height, detail_byte_size, display_width, display_height, display_byte_size)
     VALUES ($1, $2, true, 0, 640, 480, 10, 1200, 900, 20, 2048, 1536, 30)`,
    [id.photo, id.cocktail],
  );
  await run(
    `INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars, comment, visibility) VALUES
       ($1, $3, $5, 9, $7, 'visible'), ($2, $4, $5, 3, 'hidden one', 'hidden'),
       ($8, $3, $6, 10, NULL, 'visible')`,
    [id.review, id.hiddenReview, id.cocktail, id.cocktail2, id.guest, id.cohost, COMMENT, randomUUID()],
  );
  // One hide by an api_token (on a live review) and one retained tombstone by a Co-Host with no review.
  await run(
    `INSERT INTO review_hides (id, cocktail_id, author_user_id, hidden_by_actor_type, hidden_by_user_id,
       hidden_by_api_token_id, reason)
     VALUES ($1, $3, $4, 'api_token', NULL, $6, 'spam'), ($2, $3, $5, 'cohost', $5, NULL, NULL)`,
    [id.apiHide, id.cohostHide, id.cocktail2, id.guest, id.cohost, id.token],
  );
  // A fixed updated_at, unlike the one source and restore target both cloned, so T17 proves it is restored.
  await run(
    `UPDATE promotion_mode_settings SET slide_duration_seconds = 42, rotate_comments_within_slide = false,
       updated_at = '2026-01-02T03:04:05Z'`,
  );
  await run(
    `INSERT INTO promotion_cocktail_overrides (cocktail_id, override_type, pin_order) VALUES
       ($1, 'pinned', 0), ($2, 'excluded', NULL)`,
    [id.cocktail, id.cocktail2],
  );
  await run(
    `UPDATE catalog_feature_settings SET featured_cocktail_id = $1, featured_note = 'Try it with a twist',
       show_favourites_shelf = false, updated_at = '2026-01-02T03:04:05Z'`,
    [id.cocktail],
  );
}

type Snapshot = Record<string, Record<string, unknown>[]>;

async function snapshot(client: pg.Client): Promise<Snapshot> {
  const result: Snapshot = {};
  for (const table of RESTORABLE_TABLES) {
    const key = table === "promotion_cocktail_overrides" ? "cocktail_id" : "id";
    const { rows } = await client.query(`SELECT to_jsonb(t) AS row FROM public.${table} t ORDER BY ${key}`);
    result[table] = rows.map((r) => r.row as Record<string, unknown>);
  }
  return result;
}

async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
}

/** A staging parent of the caller's own, so concurrent tests can each assert theirs is left empty. */
const stagingDir = () => mkdtemp(path.join(work, "tmp-"));

interface Run {
  code: number | null;
  output: string;
}

function backup(databaseUrl: string, args: string[], extraEnv: Record<string, string>): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databaseUrl, ...extraEnv } as unknown as NodeJS.ProcessEnv,
      timeout: 90_000,
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

let work: string;
let extracted: string;
let source: EphemeralDb;
let restored: EphemeralDb | undefined;
let before: Snapshot;
let result: Run;
let archives: string[];

beforeAll(async () => {
  work = await mkdtemp(path.join(tmpdir(), "ver001-backup-"));
  extracted = path.join(work, "extracted");
  const mediaDir = path.join(work, "media");
  const outputDir = path.join(work, "out");
  const stagingParent = path.join(work, "tmp");
  await Promise.all([mkdir(extracted), mkdir(stagingParent)]);
  for (const [key, bytes] of Object.entries(MEDIA)) {
    await mkdir(path.dirname(path.join(mediaDir, key)), { recursive: true });
    await writeFile(path.join(mediaDir, key), bytes);
  }

  source = await createMigratedDb("ver001_backup");
  await withClient(source.url, seed);
  before = await withClient(source.url, snapshot);

  // The writer locks user_profiles, so the first export (01-user-profiles.sql) blocks after the
  // snapshot is taken and before pg_dump starts. Rows committed then are visible to any reader
  // that does not import that snapshot, so dropping --snapshot from the script fails T17.
  await withClient(source.url, async (writer) => {
    await writer.query("BEGIN");
    await writer.query("LOCK TABLE user_profiles IN ACCESS EXCLUSIVE MODE");
    const running = backup(source.url, ["--output-dir", outputDir], {
      MEDIA_STORE_MODE: "local",
      LOCAL_MEDIA_DIR: mediaDir,
      TMPDIR: stagingParent,
    });
    try {
      let finished: Run | undefined;
      void running.then((run) => (finished = run));
      await withClient(source.url, async (observer) => {
        for (let tries = 0; ; tries++) {
          const waiting = await observer.query(
            "SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'public.user_profiles'::regclass",
          );
          if (waiting.rows.length > 0) return;
          if (finished || tries > 300) throw new Error(`the backup never blocked: ${finished?.output ?? "timeout"}`);
          await new Promise((r) => setTimeout(r, 100));
        }
      });
      await writer.query(
        "INSERT INTO user_profiles (id, google_sub, display_name, verified_email) VALUES ($1, 'google-sub-late', 'Late', $2)",
        [id.lateGuest, CONCURRENT_EMAIL],
      );
      await writer.query(
        `INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars, visibility)
         VALUES ($1, $2, $3, 8, 'hidden')`,
        [id.lateReview, id.cocktail, id.lateGuest],
      );
      await writer.query(
        `INSERT INTO review_hides (id, cocktail_id, author_user_id, hidden_by_actor_type, hidden_by_user_id)
         VALUES ($1, $2, $3, 'cohost', $4)`,
        [id.lateHide, id.cocktail, id.lateGuest, id.cohost],
      );
      await writer.query("COMMIT");
      result = await running;
    } catch (error) {
      // Releasing the lock lets the script finish, so no backup is left running during teardown.
      await writer.query("ROLLBACK").catch(() => {});
      await running.catch(() => {});
      throw error;
    }
  });

  archives = (await readdir(outputDir)).map((name) => path.join(outputDir, name));
  if (result.code === 0) await exec("tar", ["-xzf", archives[0]!, "-C", extracted]);
}, 120_000);

afterAll(async () => {
  try {
    await restored?.drop();
  } finally {
    try {
      await source?.drop();
    } finally {
      if (work) await rm(work, { recursive: true, force: true });
    }
  }
});

describe("T16: raw backup archive", () => {
  it("exits 0 and writes exactly one private archive", async () => {
    expect(result.code, result.output).toBe(0);
    expect(archives).toHaveLength(1);
    expect(archives[0]).toMatch(/home-bar-raw-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.tar\.gz$/);
    expect((await stat(archives[0]!)).mode & 0o777).toBe(0o600);
    // The staging directory is gone and nothing sensitive was logged.
    expect(await readdir(path.join(work, "tmp"))).toEqual([]);
    expect(result.output).not.toMatch(/postgres(ql)?:\/\/|[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
  });

  it("contains the SQL files, media and valid checksums", async () => {
    const files = await filesUnder(extracted);
    expect(files).toEqual(
      [
        "CHECKSUMS.sha256",
        "sql/01-user-profiles.sql",
        "sql/02-domain-tables.sql",
        "sql/03-review-hides.sql",
        "sql/restore.sql",
        ...Object.keys(MEDIA).map((key) => `media/${key}`),
      ].sort(),
    );
    const [command, args] = existsSync("/usr/bin/sha256sum")
      ? ["sha256sum", ["-c", "CHECKSUMS.sha256"]]
      : ["shasum", ["-a", "256", "-c", "CHECKSUMS.sha256"]];
    const { stdout } = await exec(command as string, args as string[], { cwd: extracted });
    expect(stdout.trim().split("\n")).toHaveLength(files.length - 1);
    expect(stdout.trim().split("\n").every((line) => line.endsWith(": OK"))).toBe(true);
    for (const [key, bytes] of Object.entries(MEDIA)) {
      expect(await readFile(path.join(extracted, "media", key), "utf8")).toBe(bytes);
    }
  });

  it("copies only the 10 restorable tables and omits verified_email", async () => {
    let sql = "";
    for (const name of ["01-user-profiles.sql", "02-domain-tables.sql", "03-review-hides.sql"]) {
      sql += await readFile(path.join(extracted, "sql", name), "utf8");
    }
    const headers = [...sql.matchAll(/^COPY public\.([a-z0-9_]+) \(([^)]*)\) FROM stdin;$/gm)];
    expect(headers.map((header) => header[1]).sort()).toEqual([...RESTORABLE_TABLES].sort());
    for (const table of EXCLUDED_TABLES) expect(headers.map((header) => header[1])).not.toContain(table);
    for (const [, , columns] of headers) expect(columns).not.toContain("verified_email");
    expect(sql).toContain(COMMENT);
  });

  it("leaks no verified email, token id or excluded-table data anywhere", async () => {
    const forbidden = [
      ...EMAILS,
      CONCURRENT_EMAIL,
      id.token,
      "house-code-hash-sentinel",
      "outbox-sentinel",
      "192.0.2.1",
      "abcd1234",
      Buffer.from("house-code-ciphertext-sentinel").toString("hex"),
      ...["session", "display", "api-token", "code", "poll", "request"].map((value) => hash(value).toString("hex")),
    ];
    for (const file of await filesUnder(extracted)) {
      const content = await readFile(path.join(extracted, file), "utf8");
      for (const value of forbidden) expect(content, `${file} contains ${value}`).not.toContain(value);
    }
  });

  it("leaves no archive or staging directory behind when the export fails", async () => {
    const broken = await createMigratedDb("ver001_broken");
    try {
      await withClient(broken.url, (client) => client.query("DROP TABLE promotion_cocktail_overrides"));
      const outputDir = path.join(work, "failed-out");
      const run = await backup(broken.url, ["--output-dir", outputDir, "--skip-media"], {
        TMPDIR: path.join(work, "tmp"),
      });
      expect(run.code, run.output).toBe(1);
      expect(run.output).toContain("pg_dump failed");
      expect(run.output).not.toMatch(/postgres(ql)?:\/\//);
      expect(await readdir(outputDir)).toEqual([]);
      expect(await readdir(path.join(work, "tmp"))).toEqual([]);
    } finally {
      await broken.drop();
    }
  }, 60_000);
});

describe("T17: fresh-database restore", () => {
  beforeAll(async () => {
    restored = await createMigratedDb("homebar_restore_test");
    // Exactly the documented command, from the archive root. A failure rejects with psql's stderr.
    await exec("psql", [restored.url, "--set", "ON_ERROR_STOP=1", "-f", "sql/restore.sql"], { cwd: extracted, timeout: 45_000 });
  }, 60_000);

  it("restores all 10 tables row for row, minus emails and the token reference", async () => {
    const after = await withClient(restored!.url, snapshot);
    const expected: Snapshot = {
      ...before,
      user_profiles: before.user_profiles!.map((row) => ({ ...row, verified_email: null })),
      review_hides: before.review_hides!.map((row) => ({ ...row, hidden_by_api_token_id: null })),
    };
    for (const table of RESTORABLE_TABLES) {
      expect(after[table], table).toEqual(expected[table]);
      expect(after[table]!.length, table).toBeGreaterThan(0);
    }
  });

  it("keeps the concurrent profile and review atomic (both after the snapshot)", async () => {
    const counts = (url: string) =>
      withClient(url, async (client) => {
        const { rows } = await client.query(
          `SELECT (SELECT count(*)::int FROM user_profiles WHERE id = $1) AS profile,
                  (SELECT count(*)::int FROM reviews WHERE id = $2) AS review,
                  (SELECT count(*)::int FROM review_hides WHERE id = $3) AS hide`,
          [id.lateGuest, id.lateReview, id.lateHide],
        );
        return rows[0];
      });
    expect(await counts(source.url)).toEqual({ profile: 1, review: 1, hide: 1 });
    expect(await counts(restored!.url)).toEqual({ profile: 0, review: 0, hide: 0 });
  });

  it("preserves google_sub and the api_token moderation record", async () => {
    await withClient(restored!.url, async (client) => {
      const profiles = await client.query("SELECT google_sub, verified_email FROM user_profiles ORDER BY google_sub");
      expect(profiles.rows).toEqual([
        { google_sub: "google-sub-cohost", verified_email: null },
        { google_sub: "google-sub-guest", verified_email: null },
      ]);
      const hide = await client.query(
        "SELECT hidden_by_actor_type, hidden_by_api_token_id, hidden_by_user_id FROM review_hides WHERE id = $1",
        [id.apiHide],
      );
      expect(hide.rows).toEqual([
        { hidden_by_actor_type: "api_token", hidden_by_api_token_id: null, hidden_by_user_id: null },
      ]);
    });
  });

  it("has no orphaned foreign keys", async () => {
    await withClient(restored!.url, async (client) => {
      const { rows: keys } = await client.query(
        `SELECT conname, conrelid::regclass::text AS child, confrelid::regclass::text AS parent,
           (SELECT string_agg(format('c.%I = p.%I', a.attname, f.attname), ' AND ')
              FROM unnest(conkey, confkey) AS k(child_no, parent_no)
              JOIN pg_attribute a ON a.attrelid = conrelid AND a.attnum = k.child_no
              JOIN pg_attribute f ON f.attrelid = confrelid AND f.attnum = k.parent_no) AS on_clause,
           (SELECT string_agg(format('c.%I IS NOT NULL', a.attname), ' AND ')
              FROM unnest(conkey) AS n(child_no)
              JOIN pg_attribute a ON a.attrelid = conrelid AND a.attnum = n.child_no) AS present
         FROM pg_constraint WHERE contype = 'f'`,
      );
      expect(keys.length).toBeGreaterThanOrEqual(13);
      for (const key of keys) {
        const orphans = await client.query(
          `SELECT count(*)::int AS n FROM ${key.child} c WHERE ${key.present}
             AND NOT EXISTS (SELECT 1 FROM ${key.parent} p WHERE ${key.on_clause})`,
        );
        expect(orphans.rows[0].n, key.conname).toBe(0);
      }
    });
  });

  it("leaves all 9 excluded tables empty", async () => {
    await withClient(restored!.url, async (client) => {
      for (const table of EXCLUDED_TABLES) {
        const { rows } = await client.query(`SELECT count(*)::int AS n FROM public.${table}`);
        expect(rows[0].n, table).toBe(0);
      }
    });
  });

  it("T18: bootstraps GuestAccessPolicy once after the restore", async () => {
    vi.stubEnv("DATABASE_URL", restored!.url);
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("APP_ORIGIN", "http://127.0.0.1:3000");
    vi.stubEnv("APP_SIGNING_SECRET", "11".repeat(32));
    vi.stubEnv("GOOGLE_CLIENT_ID", "test-client");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-secret");
    resetEnvForTest();
    const pool = new pg.Pool({ connectionString: restored!.url, max: 1 });
    try {
      const db = drizzle(pool, { schema });
      const read = async () => (await pool.query("SELECT * FROM guest_access_policy")).rows;
      expect(await read()).toEqual([]);

      const now = new Date();
      const accessEpoch = now.getTime();
      expect(await bootstrapGuestAccessPolicy(db, now)).toEqual({ bootstrapped: true, accessEpoch });
      const seeded = await read();
      expect(seeded).toHaveLength(1);
      expect(seeded[0]).toMatchObject({ id: 1, rotated_by_actor_type: "bootstrap" });
      const code = decryptHouseCode(seeded[0].house_code_ciphertext, seeded[0].house_code_nonce);
      expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
      expect(await verifyHouseCode(code, seeded[0].house_code_hash)).toBe(true);

      expect(await bootstrapGuestAccessPolicy(db)).toEqual({ bootstrapped: false, accessEpoch });
      expect(await read()).toEqual(seeded);
    } finally {
      await pool.end();
      vi.unstubAllEnvs();
      resetEnvForTest();
    }
  });
});

describe("#10: the database password never reaches argv", () => {
  // Every character class that needs percent-decoding or password-file escaping.
  const password = "p@ss:w/rd \\ #?%&=+'\"$(x) é";
  const role = `homebar_w3_backup_${randomBytes(6).toString("hex")}`;
  let database: EphemeralDb;
  let shims: string;

  beforeAll(async () => {
    database = await createMigratedDb("homebar_w3_backup");
    await admin(`CREATE ROLE ${role} LOGIN PASSWORD '${password.replaceAll("'", "''")}'`);
    await admin(`GRANT pg_read_all_data TO ${role}`);
    shims = path.join(work, "shims");
    await mkdir(shims);
    for (const tool of ["psql", "pg_dump"]) {
      const real = (await exec("sh", ["-c", `command -v ${tool}`])).stdout.trim();
      const shim = path.join(shims, tool);
      await writeFile(shim, `#!/bin/sh\nprintf '%s\\n' ${tool} "$@" >>"$ARGV_LOG"\nexec '${real}' "$@"\n`);
      await chmod(shim, 0o755);
    }
  }, 60_000);

  afterAll(async () => {
    try {
      await database?.drop();
    } finally {
      await admin(`DROP ROLE IF EXISTS ${role}`);
    }
  });

  function roleUrl(secret: string, placement: "userinfo" | "query"): string {
    const { host, pathname } = new URL(database.url);
    const encoded = encodeURIComponent(secret);
    return placement === "userinfo"
      ? `postgresql://${role}:${encoded}@${host}${pathname}?sslmode=disable&application_name=backup%20test`
      : `postgresql://${role}@${host}${pathname}?sslmode=disable&password=${encoded}`;
  }

  async function run(url: string, name: string) {
    const staging = await stagingDir();
    const log = path.join(work, `${name}.argv`);
    const finished = await backup(url, ["--skip-media", "--output-dir", path.join(work, name)], {
      PATH: `${shims}:${process.env.PATH}`,
      ARGV_LOG: log,
      // An ambient password must not win over the one in the URL.
      PGPASSWORD: "ambient-wrong-password",
      TMPDIR: staging,
    });
    return { ...finished, argv: await readFile(log, "utf8"), staging };
  }

  it.concurrent.each(["userinfo", "query"] as const)(
    "authenticates with a password from the URL %s",
    async (placement) => {
      const finished = await run(roleUrl(password, placement), `argv-${placement}`);
      expect(finished.code, finished.output).toBe(0);
      expect(finished.argv).toMatch(/^pg_dump$/m);
      expect(finished.argv).toMatch(/^psql$/m);
      expect(finished.argv).toContain("sslmode=disable");
      for (const secret of [password, encodeURIComponent(password), "password="]) {
        expect(finished.argv).not.toContain(secret);
      }
      expect(await readdir(finished.staging)).toEqual([]);
    },
    60_000,
  );

  it.concurrent.each([
    ["an empty userinfo password", (url: string) => url.replace("@", ":@")],
    ["an empty password parameter", (url: string) => `${url}&password=`],
  ])("treats %s as no password and still writes a backup", async (name, withEmpty) => {
    const { host, pathname } = new URL(database.url);
    const outputDir = path.join(work, `empty-${name.replaceAll(" ", "-")}`);
    const url = withEmpty(`postgresql://${role}@${host}${pathname}?sslmode=disable`);
    const finished = await backup(url, ["--skip-media", "--output-dir", outputDir], { PGPASSWORD: password });
    expect(finished.code, finished.output).toBe(0);
    expect(await readdir(outputDir)).toHaveLength(1);
  }, 60_000);

  it.concurrent.each([
    ["an IPv6 host", "postgresql://u:s3cret@[::1]:5433/db", "postgresql://u@[::1]:5433/db"],
    ["several hosts", "postgresql://u:s3cret@h1:5432,[::1],h2:/db", "postgresql://u@h1:5432,[::1],h2:/db"],
    ["a socket host", "postgresql://u:s3cret@%2Fnonexistent:5432/db", "postgresql://u@%2Fnonexistent:5432/db"],
    ["an @ in a parameter", "postgresql://u:s3cret@h/db?application_name=a@b", "postgresql://u@h/db?application_name=a@b"],
    ["a trailing &", "postgresql://u:s3cret@h/db?sslmode=disable&", "postgresql://u@h/db?sslmode=disable"],
  ])("passes a URL with %s on to psql", async (name, url, stripped) => {
    const bin = path.join(work, `stub-${name.replace(/\W+/g, "-")}`);
    await mkdir(bin);
    await writeFile(path.join(bin, "psql"), "#!/bin/sh\nprintf '%s\\n' \"$@\" >\"$ARGV_LOG\"\nexit 2\n");
    await chmod(path.join(bin, "psql"), 0o755);
    const log = path.join(bin, "argv");
    const finished = await backup(url, ["--skip-media", "--output-dir", path.join(bin, "out")], {
      PATH: `${bin}:${process.env.PATH}`,
      ARGV_LOG: log,
    });
    expect(finished.code, finished.output).toBe(1);
    expect((await readFile(log, "utf8")).split("\n")[0]).toBe(stripped);
  });

  it.concurrent("fails with a wrong password, so the server does check it", async () => {
    const finished = await run(roleUrl("wrong-password", "userinfo"), "argv-wrong");
    expect(finished.code, finished.output).toBe(1);
    expect(finished.output).toContain("could not connect");
    expect(finished.output + finished.argv).not.toContain("wrong-password");
    expect(await readdir(finished.staging)).toEqual([]);
  }, 60_000);

  it.concurrent.each([
    ["a keyword connection string", "host=127.0.0.1 password=s3cretvalue"],
    ["an unencoded @ in the password", "postgresql://u:s3cret@value@127.0.0.1/db"],
    ["an unencoded / in the password", "postgresql://u:s3cret/value@127.0.0.1/db"],
    ["an sslpassword", "postgresql://u@127.0.0.1/db?sslpassword=s3cretvalue"],
    ["a bad percent-encoding", "postgresql://u:s3cretvalue%zz@127.0.0.1/db"],
    ["a password with / and ?", "postgresql://u:s3cret/K?E@h/db"],
    ["a password with @ and ?", "postgresql://u:s3cret@K?E@h/db"],
    ["a password read as a port", "postgresql://u:s3cret/db"],
    ["an @ in a password parameter", "postgresql://h?user=u&password=s3cret@KE"],
  ])("rejects %s before running any client", async (_, url) => {
    const dir = await mkdtemp(path.join(work, "rejected-"));
    const outputDir = path.join(dir, "out");
    const bin = path.join(dir, "tripwire");
    const invoked = path.join(bin, "invoked");
    await mkdir(bin);
    for (const tool of ["psql", "pg_dump"]) {
      // Records that a client was started.
      await writeFile(path.join(bin, tool), `#!/bin/sh\n: >'${invoked}'\nexit 1\n`);
      await chmod(path.join(bin, tool), 0o755);
    }
    const finished = await backup(url, ["--skip-media", "--output-dir", outputDir], {
      PATH: `${bin}:${process.env.PATH}`,
    });
    expect(finished.code, finished.output).toBe(2);
    expect(finished.output).not.toMatch(/s3cret/);
    expect(existsSync(invoked)).toBe(false);
    expect(existsSync(outputDir)).toBe(false);
  });
});

describe("#11: referenced media must be in the archive", () => {
  async function expectNoArchive(env: Record<string, string>, code: number) {
    const staging = await stagingDir();
    const outputDir = path.join(await mkdtemp(path.join(work, "media-out-")), "out");
    const finished = await backup(source.url, ["--output-dir", outputDir], { TMPDIR: staging, ...env });
    expect(finished.code, finished.output).toBe(code);
    expect(existsSync(outputDir) ? await readdir(outputDir) : []).toEqual([]);
    expect(await readdir(staging)).toEqual([]);
    expect(finished.output).not.toContain(id.guest);
    return finished.output;
  }

  const local = (mediaDir: string) => ({ MEDIA_STORE_MODE: "local", LOCAL_MEDIA_DIR: mediaDir });

  it("fails when LOCAL_MEDIA_DIR is missing or is a file", async () => {
    const file = path.join(work, "not-a-directory");
    await writeFile(file, "");
    for (const mediaDir of [path.join(work, "mistyped"), file]) {
      expect(await expectNoArchive(local(mediaDir), 2)).toContain("LOCAL_MEDIA_DIR does not exist");
    }
  });

  it("accepts an empty directory only when the database refers to no media", async () => {
    const empty = path.join(work, "empty-media");
    await mkdir(empty);
    expect(await expectNoArchive(local(empty), 1)).toContain("4 media file(s) referenced");

    const bare = await createMigratedDb("homebar_w3_backup");
    try {
      const finished = await backup(bare.url, ["--output-dir", path.join(work, "bare-out")], local(empty));
      expect(finished.code, finished.output).toBe(0);
      expect(finished.output).toContain("0 media");
    } finally {
      await bare.drop();
    }
  }, 60_000);

  it.concurrent.each(Object.keys(MEDIA).map((key) => [key.replace(/[0-9a-f-]{36}/g, "<id>"), key]))(
    "fails when %s is missing",
    async (_, key) => {
      const partial = await mkdtemp(path.join(work, "partial-"));
      await cp(path.join(work, "media"), partial, { recursive: true });
      await rm(path.join(partial, key));
      expect(await expectNoArchive(local(partial), 1)).toContain("1 media file(s) referenced");
    },
    60_000,
  );

  it("archives the files behind symlinked directories and photos", async () => {
    const original = path.join(work, "media");
    const linked = path.join(work, "linked-media");
    const [leaf, ...rest] = Object.keys(MEDIA);
    await cp(original, linked, { recursive: true });
    await rm(path.join(linked, "avatars", id.guest), { recursive: true });
    await symlink(path.join(original, "avatars", id.guest), path.join(linked, "avatars", id.guest));
    await rm(path.join(linked, leaf!));
    await symlink(path.join(original, leaf!), path.join(linked, leaf!));

    const outputDir = path.join(work, "linked-out");
    const finished = await backup(source.url, ["--output-dir", outputDir], local(linked));
    expect(finished.code, finished.output).toBe(0);
    const unpacked = path.join(work, "linked-extracted");
    await mkdir(unpacked);
    await exec("tar", ["-xzf", path.join(outputDir, (await readdir(outputDir))[0]!), "-C", unpacked]);
    // filesUnder lists regular files only, so a link in the archive would be absent.
    expect(await filesUnder(path.join(unpacked, "media"))).toEqual([leaf, ...rest].sort());
  }, 60_000);

  it("applies the same check to a bucket sync", async () => {
    const bin = path.join(work, "fake-aws");
    await mkdir(bin);
    // A sync that succeeds and downloads nothing.
    await writeFile(path.join(bin, "aws"), "#!/bin/sh\nexit 0\n");
    await chmod(path.join(bin, "aws"), 0o755);
    const output = await expectNoArchive(
      {
        PATH: `${bin}:${process.env.PATH}`,
        MEDIA_STORE_MODE: "r2",
        S3_ENDPOINT: "http://127.0.0.1:1",
        S3_BUCKET: "bucket",
        S3_ACCESS_KEY_ID: "key",
        S3_SECRET_ACCESS_KEY: "secret",
      },
      1,
    );
    expect(output).toContain("4 media file(s) referenced");
  }, 60_000);
});
