// Runs the standalone server by hand: migrate, build only when the build is out of date (see
// e2e-build.mjs), then serve. Playwright does not use this; it starts one server per worker.
// The database is DATABASE_URL, or TEST_DATABASE_URL if that is unset; its name must end in _test.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { constants } from "node:os";

import { ensureBuild, npmRun, ROOT, SERVER } from "./e2e-build.mjs";
import { assertTestDatabaseUrl } from "./test-database-url.mjs";

process.chdir(ROOT);

function fail(message) {
  console.error(`[e2e-webserver] ${message}`);
  process.exit(1);
}

try {
  const { DATABASE_URL, TEST_DATABASE_URL } = process.env;
  // Set for the migration and the server alike. Left unset, drizzle-kit could read it from .env.
  process.env.DATABASE_URL = assertTestDatabaseUrl(
    DATABASE_URL || TEST_DATABASE_URL,
    DATABASE_URL ? "DATABASE_URL" : "TEST_DATABASE_URL",
  );
  npmRun("db:migrate");
  ensureBuild();
} catch (error) {
  fail(error.message);
}

// The leak scan reads this log while the server runs, so each chunk is written as it arrives.
const logPath = process.env.E2E_SERVER_LOG;
if (logPath) fs.writeFileSync(logPath, "");
const log = logPath ? fs.openSync(logPath, "a") : undefined;

const server = spawn(process.execPath, [SERVER], {
  // Loopback unless you ask otherwise: the server's own default is every interface.
  env: { ...process.env, HOSTNAME: process.env.HOSTNAME || "127.0.0.1" },
  stdio: ["inherit", "pipe", "pipe"],
});
// However this process ends, the server must not outlive it and keep the port.
process.on("exit", () => server.kill());
for (const [from, to] of [
  [server.stdout, process.stdout],
  [server.stderr, process.stderr],
]) {
  // Whoever reads our output may go away first; the server's output still belongs in the log.
  to.on("error", () => {});
  from.on("data", (chunk) => {
    try {
      if (log !== undefined) fs.writeSync(log, chunk);
    } catch (error) {
      // A log with gaps would let the leak scan pass on output it never saw.
      fail(`could not write ${logPath}: ${error.message}`);
    }
    to.write(chunk);
  });
}

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => server.kill(signal));
server.on("error", (error) => fail(`could not start ${SERVER}: ${error.message}`));
// "close" comes after both streams have ended. Setting exitCode lets our own output flush.
server.on("close", (code, signal) => {
  process.exitCode = code ?? 128 + constants.signals[signal];
});
