// #20: Drizzle wraps the driver error, so the SQLSTATE of a failed migration is on `cause.code`.
// #27: the pre-deploy migrator must not hang. #144: it must stop a deploy without `en-x-icu`.
// Runs the bundle, as the deploy does (`node dist/scripts/migrate.js`). Override parsing is covered
// case by case in migrate-timeout.test.ts.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createEphemeralDb,
  createMigratedDb,
  type EphemeralDb,
  withClient,
} from "./helpers/pg-fixtures";

const PREFIX = "homebar_w1_migrate";
// MIGRATION_LOCK_KEY in scripts/migrate.ts, repeated so that a changed key fails here.
const MIGRATION_LOCK_KEY = "7526676540175443826";

let bundleDir = "";
// Every database a test created: a test that times out may never reach its own drop.
const databases: EphemeralDb[] = [];

// A fresh build with the deploy's own flags, into a private directory: other test files read dist/.
beforeAll(async () => {
  bundleDir = await mkdtemp(path.join(tmpdir(), "homebar-migrate-bundle-"));
  await writeFile(path.join(bundleDir, "package.json"), '{"type":"module"}');
  await promisify(execFile)("npm", ["run", "build:scripts", "--", `--outdir=${bundleDir}`], { timeout: 45_000 });
}, 60_000);

afterAll(async () => {
  await Promise.all(databases.map((database) => database.drop()));
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

/** Each test drops its own database, so the tests can run concurrently. */
async function using(creating: Promise<EphemeralDb>, test: (database: EphemeralDb) => Promise<void>) {
  const database = await creating;
  databases.push(database);
  try {
    await test(database);
  } finally {
    await database.drop();
  }
}

function runMigrate(databaseUrl: string, overrides: Record<string, string> = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databaseUrl, ...overrides };
  // The kill timeout turns a hang into a failed assertion instead of an orphaned process.
  return promisify(execFile)(process.execPath, [path.join(bundleDir, "migrate.js")], {
    env: env as unknown as NodeJS.ProcessEnv,
    timeout: 20_000,
  });
}

describe("scripts/migrate.ts", () => {
  it.concurrent("applies the migrations to an empty database", () =>
    using(createEphemeralDb(PREFIX), async (database) => {
      await expect(runMigrate(database.url)).resolves.toMatchObject({
        stdout: "migrate: migrations applied\n",
        stderr: "",
      });
    }));

  it.concurrent("prints the SQLSTATE of a table collision and nothing else from the error", () =>
    using(createEphemeralDb(PREFIX), async (database) => {
      await withClient(database.url, (client) => client.query("CREATE TABLE user_profiles (id int)"));
      await expect(runMigrate(database.url)).rejects.toMatchObject({
        code: 1,
        stderr: "migrate: failed (42P07)\n",
      });
    }));

  it.concurrent("gives up with 55P03 when another transaction holds a lock it needs", () =>
    using(createMigratedDb(PREFIX), async (database) => {
      await withClient(database.url, async (client) => {
        await client.query("BEGIN");
        await client.query("LOCK TABLE drizzle.__drizzle_migrations IN ACCESS EXCLUSIVE MODE");
        await expect(runMigrate(database.url, { MIGRATE_LOCK_TIMEOUT_MS: "500" })).rejects.toMatchObject({
          code: 1,
          stderr: "migrate: failed (55P03)\n",
        });
        await client.query("ROLLBACK");
      });
    }));

  it.concurrent("serializes two concurrent runs, and both succeed", () =>
    using(createEphemeralDb(PREFIX), async (database) => {
      const runs = await withClient(database.url, async (client) => {
        await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
        const started = [runMigrate(database.url), runMigrate(database.url)];
        // Keeps an early failure from being unhandled while the waiters are polled.
        const settled = Promise.allSettled(started);
        // Both migrators are queued on the lock at once, so their runs overlap for certain.
        await vi.waitFor(
          async () => {
            const { rows } = await client.query(
              `SELECT count(*)::int AS waiting FROM pg_locks
               WHERE locktype = 'advisory' AND NOT granted
                 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
            );
            expect(rows).toEqual([{ waiting: 2 }]);
          },
          { timeout: 10_000, interval: 50 },
        );
        await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
        return settled;
      });

      const success = { status: "fulfilled", value: { stdout: "migrate: migrations applied\n", stderr: "" } };
      expect(runs).toMatchObject([success, success]);

      const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as { entries: unknown[] };
      const { rows } = await withClient(database.url, (client) =>
        client.query("SELECT count(*)::int AS applied FROM drizzle.__drizzle_migrations"),
      );
      expect(rows).toEqual([{ applied: journal.entries.length }]);
    }));

  it.concurrent("gives up with 55P03, without migrating, when the migration lock stays held", () =>
    using(createEphemeralDb(PREFIX), async (database) => {
      await withClient(database.url, async (client) => {
        await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
        await expect(runMigrate(database.url, { MIGRATE_LOCK_TIMEOUT_MS: "500" })).rejects.toMatchObject({
          code: 1,
          stderr: "migrate: failed (55P03)\n",
        });
        const { rows } = await client.query("SELECT to_regnamespace('drizzle') AS journal");
        expect(rows).toEqual([{ journal: null }]);
      });
    }));

  it.concurrent("keeps lock_timeout bounded when DATABASE_URL asks for none", () =>
    using(createEphemeralDb(PREFIX), async (database) => {
      await withClient(database.url, async (client) => {
        await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
        const url = new URL(database.url);
        url.searchParams.set("lock_timeout", "0");
        await expect(runMigrate(url.toString(), { MIGRATE_LOCK_TIMEOUT_MS: "500" })).rejects.toMatchObject({
          code: 1,
          stderr: "migrate: failed (55P03)\n",
        });
      });
    }));

  it.concurrent("names a rejected connection timeout override without echoing its value", () =>
    using(createEphemeralDb(PREFIX), async (database) => {
      await expect(
        runMigrate(database.url, { MIGRATE_CONNECTION_TIMEOUT_MS: "hunter2" }),
      ).resolves.toMatchObject({
        stderr: "migrate: ignoring invalid MIGRATE_CONNECTION_TIMEOUT_MS; using 10000\n",
      });
    }));

  it.concurrent("gives up on a server that accepts the connection and never answers", async () => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(
        runMigrate(`postgresql://user:hunter2@127.0.0.1:${port}/db`, {
          MIGRATE_CONNECTION_TIMEOUT_MS: "500",
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/^migrate: failed \(PG(_POOL)?_CONNECT_TIMEOUT\)\n$/),
      });
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.concurrent("stops before migrating when the en-x-icu collation is missing", () =>
    using(createEphemeralDb(PREFIX), async (database) => {
      // Affects only this database's catalog; it reproduces a server built without ICU.
      await withClient(database.url, (client) => client.query('DROP COLLATION pg_catalog."en-x-icu"'));

      await expect(runMigrate(database.url)).rejects.toMatchObject({
        code: 1,
        stdout: "",
        stderr: "migrate: PostgreSQL lacks required en-x-icu collation (42704)\n",
      });

      const { rows } = await withClient(database.url, (client) =>
        client.query("SELECT to_regnamespace('drizzle') AS journal, to_regclass('user_profiles') AS first_table"),
      );
      expect(rows).toEqual([{ journal: null, first_table: null }]);
    }));

  it.concurrent.each([
    ["valid", "2000", "2s", ""],
    ["rejected", "0", "15s", "migrate: ignoring invalid MIGRATE_LOCK_TIMEOUT_MS; using 15000\n"],
  ])("runs DDL under a bounded lock_timeout when the override is %s", (_case, override, expected, warning) =>
    using(createEphemeralDb(PREFIX), async (database) => {
      // Records the setting the migrator's own session has while it creates objects.
      await withClient(database.url, (client) =>
        client.query(`
          CREATE TABLE seen_lock_timeout (value text);
          CREATE FUNCTION record_lock_timeout() RETURNS event_trigger LANGUAGE plpgsql AS
            $$ BEGIN INSERT INTO public.seen_lock_timeout VALUES (current_setting('lock_timeout')); END $$;
          CREATE EVENT TRIGGER record_lock_timeout ON ddl_command_end EXECUTE FUNCTION record_lock_timeout();
        `),
      );

      const { stderr } = await runMigrate(database.url, { MIGRATE_LOCK_TIMEOUT_MS: override });
      expect(stderr).toBe(warning);

      const { rows } = await withClient(database.url, (client) =>
        client.query("SELECT DISTINCT value FROM seen_lock_timeout"),
      );
      expect(rows).toEqual([{ value: expected }]);
    }));
});
