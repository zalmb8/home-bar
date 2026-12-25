// #20: Drizzle wraps the driver error, so the SQLSTATE of a failed migration is on `cause.code`.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createEphemeralDb, type EphemeralDb, withClient } from "./helpers/pg-fixtures";

let database: EphemeralDb;

beforeAll(async () => {
  database = await createEphemeralDb("migrate_script");
  await withClient(database.url, (client) => client.query("CREATE TABLE user_profiles (id int)"));
});

afterAll(async () => {
  await database?.drop();
});

describe("scripts/migrate.ts", () => {
  it("prints the SQLSTATE of a table collision and nothing else from the error", async () => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: database.url };
    const run = promisify(execFile)("node_modules/.bin/tsx", ["scripts/migrate.ts"], {
      env: env as unknown as NodeJS.ProcessEnv,
    });
    await expect(run).rejects.toMatchObject({ code: 1, stderr: "migrate: failed (42P07)\n" });
  });
});
