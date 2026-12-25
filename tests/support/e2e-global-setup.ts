// Playwright globalSetup: builds the standalone server if needed, and migrates one template database
// that each worker clones (see e2e-test.ts). The teardown it returns also removes whatever a worker
// that died left behind.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FullConfig } from "@playwright/test";

import { ensureBuild } from "../../scripts/e2e-build.mjs";
import {
  admin,
  assertDatabaseName,
  provisionCanonicalSchema,
  urlForDatabase,
  withClient,
} from "../foundation/helpers/pg-fixtures";
import { EXTERNAL_SERVER } from "./server";
import { serverEnv } from "./server-env";
import { disposableDatabaseUrl } from "./sessions";

export default async function setup(config: FullConfig): Promise<void | (() => Promise<void>)> {
  if (EXTERNAL_SERVER) return;
  // The same guard the seeding helpers apply: only next to a disposable database are any created.
  const databaseUrl = disposableDatabaseUrl();
  ensureBuild({ ...process.env, ...serverEnv(databaseUrl) });

  // Unique per run, so concurrent worktrees sharing one Postgres never collide.
  const runId = randomBytes(4).toString("hex");
  const templateName = assertDatabaseName(`homebar_e2etpl_${runId}`);
  const runDir = mkdtempSync(join(tmpdir(), "home-bar-e2e-"));

  async function teardown() {
    try {
      // A worker drops its own database; these are the ones of workers that could not.
      const leftovers = await withClient(urlForDatabase("postgres"), async (client) => {
        const sql = "SELECT datname FROM pg_database WHERE datname LIKE $1";
        return (await client.query<{ datname: string }>(sql, [`homebar_e2e_w%_${runId}%_test`])).rows;
      });
      for (const name of [...leftovers.map((row) => row.datname), templateName]) {
        await admin(`DROP DATABASE IF EXISTS ${assertDatabaseName(name)} WITH (FORCE)`);
      }
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  }

  try {
    await admin(`CREATE DATABASE ${templateName}`);
    // Closes its pool before returning: a database with open connections cannot be cloned.
    await provisionCanonicalSchema(urlForDatabase(templateName));
    // A log you name is overwritten once per run; a restarted worker then appends to it.
    const log = process.env.E2E_SERVER_LOG;
    if (log) {
      const logs = config.workers === 1 ? [log] : Array.from({ length: config.workers }, (_, i) => `${log}.w${i}`);
      for (const path of logs) writeFileSync(path, "");
    }
  } catch (error) {
    await teardown().catch((cleanup) => console.error("cleanup failed", cleanup));
    throw error;
  }

  // Workers are forked after globalSetup, so they inherit these.
  process.env.E2E_DB_TEMPLATE_NAME = templateName;
  process.env.E2E_RUN_DIR = runDir;
  return teardown;
}
