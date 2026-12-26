// Playwright globalSetup: builds the standalone server if needed, and migrates one template database
// that each worker clones (see e2e-test.ts). e2e-global-teardown.ts removes what this creates.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FullConfig } from "@playwright/test";

import { ensureBuild } from "../../scripts/e2e-build.mjs";
import { admin, assertDatabaseName, provisionCanonicalSchema, urlForDatabase } from "../foundation/helpers/pg-fixtures";
import { assertServerUsesDatabase } from "./e2e-external-server";
import { forwardSigterm, runState } from "./e2e-run-state";
import { sweepStaleLeftovers } from "./e2e-stale-cleanup";
import { EXTERNAL_SERVER, LOCAL_PORT, ORIGIN, portIsTaken } from "./server";
import { serverEnv } from "./server-env";
import { disposableDatabaseUrl } from "./sessions";

export default async function setup(config: FullConfig): Promise<void> {
  // On an early SIGINT the teardown can run before Playwright has even called this.
  if (runState.tearingDown) {
    // That teardown's signal is now honored; a later run in this process (--ui) starts clean.
    runState.tearingDown = false;
    return;
  }
  runState.preparing = run(config);
  await runState.preparing;
}

async function run(config: FullConfig): Promise<void> {
  if (EXTERNAL_SERVER) {
    // --workers on the command line overrides the config's single worker.
    if (config.workers > 1) {
      throw new Error(`E2E_BASE_URL allows one worker, not ${config.workers}: they would share one server and database`);
    }
    // Before the probe, so that a SIGTERM still lets it remove its rows.
    forwardSigterm();
    const databaseUrl = disposableDatabaseUrl();
    await sweepStaleLeftovers(databaseUrl);
    if (runState.tearingDown) return;
    await assertServerUsesDatabase(ORIGIN, databaseUrl);
    return;
  }
  if (Number(LOCAL_PORT) + config.workers - 1 > 65_535) {
    throw new Error(
      `E2E_PORT ${LOCAL_PORT} leaves no room for the ports of ${config.workers} workers: lower it, ` +
        "or set E2E_BASE_URL to test a server that is already running",
    );
  }
  // Before the build, so that a taken port fails the run at once and only once.
  for (let port = Number(LOCAL_PORT); port < Number(LOCAL_PORT) + config.workers; port++) {
    if (await portIsTaken(port)) {
      throw new Error(
        `port ${port} is already in use; stop what is on it, set another E2E_PORT, ` +
          "or set E2E_BASE_URL to test the server already running there",
      );
    }
  }
  if (runState.tearingDown) return;
  // The same guard the seeding helpers apply: only next to a disposable database are any created.
  const databaseUrl = disposableDatabaseUrl();
  forwardSigterm();
  await sweepStaleLeftovers(databaseUrl);
  if (runState.tearingDown) return;
  ensureBuild({ ...process.env, ...serverEnv(databaseUrl) });
  await prepare(config.workers);
}

async function prepare(workers: number): Promise<void> {
  if (runState.tearingDown) return;
  // Unique per run, so concurrent worktrees sharing one Postgres never collide.
  const runId = randomBytes(4).toString("hex");
  const templateName = assertDatabaseName(`homebar_e2etpl_${runId}`);
  const runDir = join(tmpdir(), `home-bar-e2e-${runId}`);
  // Recorded before either exists, so the teardown always knows what to remove. Workers are forked
  // after globalSetup, so they inherit these.
  process.env.E2E_DB_TEMPLATE_NAME = templateName;
  process.env.E2E_RUN_DIR = runDir;

  mkdirSync(runDir, { mode: 0o700 });
  await admin(`CREATE DATABASE ${templateName}`);
  if (runState.tearingDown) return;
  // Closes its pool before returning: a database with open connections cannot be cloned.
  await provisionCanonicalSchema(urlForDatabase(templateName));
  // A log you name is overwritten once per run; a restarted worker then appends to it.
  const log = process.env.E2E_SERVER_LOG;
  if (log) {
    const logs = workers === 1 ? [log] : Array.from({ length: workers }, (_, i) => `${log}.w${i}`);
    for (const path of logs) writeFileSync(path, "");
  }
}
