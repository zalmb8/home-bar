import { existsSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import { loggableErrorCode } from "../src/lib/http/errors";

// Resolved from the working directory: the repo root locally, /app in the image.
const MIGRATIONS_DIR = "./drizzle";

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
    pool = new pg.Pool({ connectionString: url, max: 1 });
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
