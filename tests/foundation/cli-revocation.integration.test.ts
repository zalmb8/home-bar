// VER-001 T14 and T15: the emergency revocation CLI, run as a real subprocess.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMigratedDb, type EphemeralDb } from "./helpers/pg-fixtures";

const T0 = "2026-01-02T03:04:05.000Z";
const hash = (value: string) => createHash("sha256").update(value).digest();

let database: EphemeralDb;
let client: pg.Pool;
const userId = randomUUID();

/** Only PATH, HOME and DATABASE_URL: an emergency revocation must not need the app's other secrets. */
function homebar(
  args: string[],
  databaseUrl = database.url,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      // Node's own type stripping: the current source, without tsx's startup cost.
      process.execPath,
      ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "scripts/homebar-cli.ts", ...args],
      {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databaseUrl } as unknown as NodeJS.ProcessEnv,
        timeout: 20_000,
      },
      // A killed or timed-out process has no numeric exit code.
      (error, stdout, stderr) =>
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }),
    );
  });
}

beforeAll(async () => {
  database = await createMigratedDb("ver001_cli");
  // A pool, because the concurrent cases below query at the same time.
  client = new pg.Pool({ connectionString: database.url });
  await client.query(
    "INSERT INTO user_profiles (id, google_sub, display_name, verified_email) VALUES ($1, 'sub-1', 'Co-Host', 'cohost@example.com')",
    [userId],
  );
}, 60_000);

afterAll(async () => {
  await client?.end();
  await database?.drop();
});

describe("T14: auth signout-all-cohosts", () => {
  it("revokes active sessions once and leaves the pre-revoked row at T0", async () => {
    const preRevoked = randomUUID();
    for (const [id, revokedAt] of [[randomUUID(), null], [randomUUID(), null], [preRevoked, T0]] as const) {
      await client.query(
        `INSERT INTO user_sessions (id, user_profile_id, token_hash, deployment_gen, expires_at, revoked_at)
         VALUES ($1, $2, $3, '1', now() + interval '14 days', $4)`,
        [id, userId, hash(id!), revokedAt],
      );
    }

    for (const revokedCount of [2, 0]) {
      const run = await homebar(["auth", "signout-all-cohosts", "--json"]);
      expect(run.code, run.stderr).toBe(0);
      const output = JSON.parse(run.stdout) as Record<string, unknown>;
      expect(output).toMatchObject({ command: "auth.signout-all-cohosts", revokedCount });
      expect(output.executedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(output.nextStep).toContain("COHOST_SESSION_GENERATION");
      expect(run.stdout + run.stderr).not.toMatch(/postgres(ql)?:\/\/|cohost@example\.com/);
    }

    const active = await client.query("SELECT count(*)::int AS n FROM user_sessions WHERE revoked_at IS NULL");
    expect(active.rows[0].n).toBe(0);
    const kept = await client.query("SELECT revoked_at FROM user_sessions WHERE id = $1", [preRevoked]);
    expect((kept.rows[0].revoked_at as Date).toISOString()).toBe(T0);
  });
});

describe("T15: auth revoke-all-api-tokens", () => {
  it("revokes every unrevoked token and preserves the individual revocation", async () => {
    const individual = randomUUID();
    const rows = [
      [randomUUID(), "30 days", null, null],
      [randomUUID(), "30 days", null, null],
      [randomUUID(), "-1 day", null, null],
      [individual, "30 days", T0, "individual"],
    ] as const;
    for (const [id, expiresIn, revokedAt, reason] of rows) {
      await client.query(
        `INSERT INTO api_tokens (id, token_prefix, token_hash, label, scope, deployment_gen, created_by_user_id,
           created_by_display_name, created_at, expires_at, revoked_at, revoked_reason)
         VALUES ($1, 'abcd1234', $2, 'agent', 'admin', '1', $3, 'Co-Host', now() - interval '2 days',
           now() + $4::interval, $5, $6)`,
        [id, hash(id), userId, expiresIn, revokedAt, reason],
      );
    }

    for (const revokedCount of [3, 0]) {
      const run = await homebar(["auth", "revoke-all-api-tokens", "--json"]);
      expect(run.code, run.stderr).toBe(0);
      const output = JSON.parse(run.stdout) as Record<string, unknown>;
      expect(output).toMatchObject({
        command: "auth.revoke-all-api-tokens",
        revokedCount,
        revokedReason: "cli_revoke_all",
      });
      expect(output.nextStep).toContain("API_TOKEN_GENERATION");
      expect(run.stdout + run.stderr).not.toMatch(/postgres(ql)?:\/\/|cohost@example\.com/);
    }

    const summary = await client.query(
      "SELECT revoked_reason, count(*)::int AS n FROM api_tokens WHERE revoked_at IS NOT NULL GROUP BY 1 ORDER BY 1",
    );
    expect(summary.rows).toEqual([
      { revoked_reason: "cli_revoke_all", n: 3 },
      { revoked_reason: "individual", n: 1 },
    ]);
    const kept = await client.query("SELECT revoked_at FROM api_tokens WHERE id = $1", [individual]);
    expect((kept.rows[0].revoked_at as Date).toISOString()).toBe(T0);
  });

  // The cases below write nothing, so they run together. They stay after the revocation test
  // above: its inserts would change the token counts they compare.
  it.concurrent("exits 1 without echoing the connection string when the database is unreachable", async () => {
    const run = await homebar(["auth", "revoke-all-api-tokens", "--json"], "postgresql://u:cli-pw-sentinel@127.0.0.1:1/x");
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("database operation failed");
    expect(run.stdout + run.stderr).not.toContain("cli-pw-sentinel");
    expect(run.stdout + run.stderr).not.toMatch(/postgres(ql)?:\/\//);
  });

  it.concurrent.each(["create-token", "mint-token", "bootstrap-token"])("exits 2 for %s without minting", async (subcommand) => {
    const count = () => client.query("SELECT count(*)::int AS n FROM api_tokens");
    const before = (await count()).rows[0].n;
    const run = await homebar(["auth", subcommand]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("Usage:");
    expect((await count()).rows[0].n).toBe(before);
  });
});
