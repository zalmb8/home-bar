// Playwright globalTeardown: removes what e2e-global-setup.ts and the workers made. Registered in the
// config, not returned by the setup, so that it also runs when the setup is interrupted or fails.
import { rmSync } from "node:fs";

import { admin, assertDatabaseName, urlForDatabase, withClient } from "../foundation/helpers/pg-fixtures";
import { runState, stopForwardingSigterm } from "./e2e-run-state";

/** Drops the run's template, and the databases of workers that could not drop their own. */
async function dropDatabases(templateName: string): Promise<void> {
  const runId = templateName.slice(templateName.lastIndexOf("_") + 1);
  const errors: unknown[] = [];
  let workerNames: string[] = [];
  try {
    if (!/^[0-9a-f]{8}$/.test(runId)) throw new Error(`unexpected template name: ${templateName}`);
    workerNames = await withClient(urlForDatabase("postgres"), async (client) => {
      const sql = "SELECT datname FROM pg_database WHERE datname ~ $1";
      const { rows } = await client.query<{ datname: string }>(sql, [`^homebar_e2e_w[0-9]+_${runId}[0-9a-f]{8}_test$`]);
      return rows.map((row) => row.datname);
    });
  } catch (error) {
    errors.push(error);
  }
  for (const name of [...workerNames, templateName]) {
    try {
      await admin(`DROP DATABASE IF EXISTS ${assertDatabaseName(name)} WITH (FORCE)`);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `could not drop every database of run ${runId}: ${errors.map(String).join("; ")}`);
  }
}

export default async function teardown(): Promise<void> {
  runState.tearingDown = true;
  try {
    // Otherwise a CREATE DATABASE still in flight could land after the drop. The setup reports its own error.
    await runState.preparing?.catch(() => {});
    const templateName = process.env.E2E_DB_TEMPLATE_NAME;
    const runDir = process.env.E2E_RUN_DIR;
    // Nothing was prepared, as with E2E_BASE_URL.
    if (!runState.preparing || !templateName || !runDir) return;
    try {
      await dropDatabases(templateName);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  } finally {
    stopForwardingSigterm();
    // With --ui, the same process runs the setup again.
    // If the setup has not started yet, the flag stays, so that it creates nothing when it does.
    if (runState.preparing) runState.tearingDown = false;
    runState.preparing = undefined;
    delete process.env.E2E_DB_TEMPLATE_NAME;
    delete process.env.E2E_RUN_DIR;
  }
}
