// #20: Drizzle wraps the driver error, so the SQLSTATE of a failed migration is on `cause.code`.
// #27: the pre-deploy migrator must not hang. #144: it must stop a deploy without `en-x-icu`.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createEphemeralDb,
  createMigratedDb,
  type EphemeralDb,
  withClient,
} from "./helpers/pg-fixtures";

const PREFIX = "homebar_w1_migrate";
// MIGRATION_LOCK_KEY in scripts/migrate.ts, which runs on import and so cannot be imported.
const MIGRATION_LOCK_KEY = "7526676540175443826";

const databases: EphemeralDb[] = [];

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.drop()));
});

async function track(creating: Promise<EphemeralDb>): Promise<EphemeralDb> {
  const database = await creating;
  databases.push(database);
  return database;
}

function runMigrate(databaseUrl: string, overrides: Record<string, string> = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databaseUrl, ...overrides };
  // The kill timeout turns a hang into a failed assertion instead of an orphaned process.
  return promisify(execFile)("node_modules/.bin/tsx", ["scripts/migrate.ts"], {
    env: env as unknown as NodeJS.ProcessEnv,
    timeout: 20_000,
  });
}

describe("scripts/migrate.ts", () => {
  it("applies the migrations to an empty database", async () => {
    const database = await track(createEphemeralDb(PREFIX));
    await expect(runMigrate(database.url)).resolves.toMatchObject({
      stdout: "migrate: migrations applied\n",
      stderr: "",
    });
  });

  it("prints the SQLSTATE of a table collision and nothing else from the error", async () => {
    const database = await track(createEphemeralDb(PREFIX));
    await withClient(database.url, (client) => client.query("CREATE TABLE user_profiles (id int)"));
    await expect(runMigrate(database.url)).rejects.toMatchObject({
      code: 1,
      stderr: "migrate: failed (42P07)\n",
    });
  });

  it("gives up with 55P03 when another transaction holds a lock it needs", async () => {
    const database = await track(createMigratedDb(PREFIX));
    await withClient(database.url, async (client) => {
      await client.query("BEGIN");
      await client.query("LOCK TABLE drizzle.__drizzle_migrations IN ACCESS EXCLUSIVE MODE");
      await expect(runMigrate(database.url, { MIGRATE_LOCK_TIMEOUT_MS: "500" })).rejects.toMatchObject({
        code: 1,
        stderr: "migrate: failed (55P03)\n",
      });
      await client.query("ROLLBACK");
    });
  });

  it("serializes two concurrent runs, and both succeed", async () => {
    const database = await track(createEphemeralDb(PREFIX));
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
  });

  it("gives up with 55P03, without migrating, when the migration lock stays held", async () => {
    const database = await track(createEphemeralDb(PREFIX));
    await withClient(database.url, async (client) => {
      await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      await expect(runMigrate(database.url, { MIGRATE_LOCK_TIMEOUT_MS: "500" })).rejects.toMatchObject({
        code: 1,
        stderr: "migrate: failed (55P03)\n",
      });
      const { rows } = await client.query("SELECT to_regnamespace('drizzle') AS journal");
      expect(rows).toEqual([{ journal: null }]);
    });
  });

  it("keeps lock_timeout bounded when DATABASE_URL asks for none", async () => {
    const database = await track(createEphemeralDb(PREFIX));
    await withClient(database.url, async (client) => {
      await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      const url = new URL(database.url);
      url.searchParams.set("lock_timeout", "0");
      await expect(runMigrate(url.toString(), { MIGRATE_LOCK_TIMEOUT_MS: "500" })).rejects.toMatchObject({
        code: 1,
        stderr: "migrate: failed (55P03)\n",
      });
    });
  });

  it("names a rejected connection timeout override without echoing its value", async () => {
    const database = await track(createEphemeralDb(PREFIX));
    await expect(
      runMigrate(database.url, { MIGRATE_CONNECTION_TIMEOUT_MS: "hunter2" }),
    ).resolves.toMatchObject({
      stderr: "migrate: ignoring invalid MIGRATE_CONNECTION_TIMEOUT_MS; using 10000\n",
    });
  });

  it("gives up on a server that accepts the connection and never answers", async () => {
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

  it("stops before migrating when the en-x-icu collation is missing", async () => {
    const database = await track(createEphemeralDb(PREFIX));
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
  });

  const rejected = "migrate: ignoring invalid MIGRATE_LOCK_TIMEOUT_MS; using 15000\n";

  it.each([
    ["unset", undefined, "15s", ""],
    ["empty", "", "15s", ""],
    ["zero", "0", "15s", rejected],
    ["negative", "-1", "15s", rejected],
    ["not a number", "500ms", "15s", rejected],
    ["above the ceiling", "3600000", "15s", rejected],
    ["valid", "2000", "2s", ""],
  ])("runs DDL under a bounded lock_timeout when the override is %s", async (_case, override, expected, warning) => {
    const database = await track(createEphemeralDb(PREFIX));
    // Records the setting the migrator's own session has while it creates objects.
    await withClient(database.url, (client) =>
      client.query(`
        CREATE TABLE seen_lock_timeout (value text);
        CREATE FUNCTION record_lock_timeout() RETURNS event_trigger LANGUAGE plpgsql AS
          $$ BEGIN INSERT INTO public.seen_lock_timeout VALUES (current_setting('lock_timeout')); END $$;
        CREATE EVENT TRIGGER record_lock_timeout ON ddl_command_end EXECUTE FUNCTION record_lock_timeout();
      `),
    );

    const { stderr } = await runMigrate(
      database.url,
      override === undefined ? {} : { MIGRATE_LOCK_TIMEOUT_MS: override },
    );
    expect(stderr).toBe(warning);

    const { rows } = await withClient(database.url, (client) =>
      client.query("SELECT DISTINCT value FROM seen_lock_timeout"),
    );
    expect(rows).toEqual([{ value: expected }]);
  });
});
