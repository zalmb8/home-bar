import { existsSync } from "node:fs";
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

/** An override counts only as a whole number from 1 to MAX_TIMEOUT_MS, so none can disable a timeout. */
function timeoutMs(name: string, fallback: number): number {
  const raw = process.env[name] ?? "";
  const value = Number(raw);
  return /^\d+$/.test(raw) && value >= 1 && value <= MAX_TIMEOUT_MS ? value : fallback;
}

/** #144: catalog and promotion queries sort with `en-x-icu`, which a PostgreSQL built without ICU lacks. */
async function hasRequiredCollation(pool: pg.Pool): Promise<boolean> {
  try {
    await pool.query(`SELECT 'a' COLLATE "en-x-icu"`);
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
  try {
    pool = new pg.Pool({
      connectionString: url,
      max: 1,
      connectionTimeoutMillis: timeoutMs("MIGRATE_CONNECTION_TIMEOUT_MS", DEFAULT_CONNECTION_TIMEOUT_MS),
      lock_timeout: timeoutMs("MIGRATE_LOCK_TIMEOUT_MS", DEFAULT_LOCK_TIMEOUT_MS),
    });
    if (!(await hasRequiredCollation(pool))) {
      console.error("migrate: PostgreSQL lacks required en-x-icu collation (42704)");
      return 1;
    }
    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS_DIR });
    console.log("migrate: migrations applied");
    return 0;
  } catch (error) {
    // Only the error code: messages can echo connection details. Drizzle puts it on `cause`.
    const code = loggableErrorCode(error);
    console.error(`migrate: failed${code ? ` (${code})` : ""}`);
    return 1;
  } finally {
    await pool?.end().catch(() => {});
  }
}

process.exitCode = await main();
