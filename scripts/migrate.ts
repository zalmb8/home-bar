import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import { loggableErrorCode } from "../src/lib/http/errors";

// Resolved from the working directory: the repo root locally, /app in the image.
const MIGRATIONS_DIR = "./drizzle";

// #27: a pre-deploy command that waits forever blocks the deploy, so both waits are bounded.
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;

// Session advisory lock held while migrating, so concurrent runs take turns. Arbitrary and app-specific;
// changing it lets an old and a new release migrate at once.
const MIGRATION_LOCK_KEY = "7526676540175443826";

/** An override counts only as a whole number from 1 to MAX_TIMEOUT_MS, so none can disable a timeout. */
export function parseMigrateTimeoutMs(name: string, fallback: number, env = process.env): number {
  const raw = env[name] ?? "";
  const value = Number(raw);
  if (/^\d+$/.test(raw) && value >= 1 && value <= MAX_TIMEOUT_MS) return value;
  // The name only: a mistyped value could be a secret.
  if (raw) console.error(`migrate: ignoring invalid ${name}; using ${fallback}`);
  return fallback;
}

/** #144: catalog and promotion queries sort with `en-x-icu`, which a PostgreSQL built without ICU lacks. */
async function hasRequiredCollation(client: pg.PoolClient): Promise<boolean> {
  try {
    await client.query(`SELECT 'a' COLLATE "en-x-icu"`);
    return true;
  } catch (error) {
    if (loggableErrorCode(error) === "42704") return false;
    throw error;
  }
}

async function main(): Promise<number> {
  if (!existsSync(`${MIGRATIONS_DIR}/meta/_journal.json`)) {
    console.log("migrate: no migrations yet (drizzle/meta/_journal.json is absent); nothing to do");
    return 0;
  }

  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("migrate: DATABASE_URL is not set");
    return 1;
  }

  let pool: pg.Pool | undefined;
  let client: pg.PoolClient | undefined;
  let locked = false;
  const lockTimeoutMs = parseMigrateTimeoutMs("MIGRATE_LOCK_TIMEOUT_MS", DEFAULT_LOCK_TIMEOUT_MS);
  try {
    pool = new pg.Pool({
      connectionString: url,
      max: 1,
      connectionTimeoutMillis: parseMigrateTimeoutMs("MIGRATE_CONNECTION_TIMEOUT_MS", DEFAULT_CONNECTION_TIMEOUT_MS),
      lock_timeout: lockTimeoutMs,
    });
    // Without a listener, a connection dropped while idle crashes and prints the raw driver error.
    pool.on("error", () => {});
    // The lock belongs to a session, so everything from here runs on this one client.
    client = await pool.connect();
    // A checked-out client has no error listener; an unhandled one would print the raw driver message.
    client.on("error", () => {});
    // Set again in SQL: pg lets a `lock_timeout` in DATABASE_URL override the pool option.
    await client.query("SELECT set_config('lock_timeout', $1, false)", [String(lockTimeoutMs)]);
    if (!(await hasRequiredCollation(client))) {
      console.error("migrate: PostgreSQL lacks required en-x-icu collation (42704)");
      return 1;
    }
    // lock_timeout bounds this wait too.
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    locked = true;
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_DIR });
    console.log("migrate: migrations applied");
    return 0;
  } catch (error) {
    // Only the error code: messages can echo connection details. Drizzle puts it on `cause`.
    const code = loggableErrorCode(error);
    console.error(`migrate: failed${code ? ` (${code})` : ""}`);
    return 1;
  } finally {
    // Closing the connection releases the lock too, so a failed unlock is not an error.
    if (locked) await client?.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {});
    client?.release();
    await pool?.end().catch(() => {});
  }
}

/**
 * True when this file is the script Node was started with, so a unit test can import the parser without
 * migrating. Deliberately not caught: a path that cannot be resolved must fail the pre-deploy, not skip it.
 */
function isEntrypoint(): boolean {
  const script = process.argv[1];
  return script !== undefined && realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
}

if (isEntrypoint()) process.exitCode = await main();
