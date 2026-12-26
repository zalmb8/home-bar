// The `test` every e2e spec imports: each Playwright worker gets its own database, media directory,
// server log and standalone server, so workers never see each other's rows. With E2E_BASE_URL the
// specs use the server that is already running and none of this happens.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test as base, type WorkerInfo } from "@playwright/test";

import { ROOT, SERVER } from "../../scripts/e2e-build.mjs";
import { cloneDatabase } from "../foundation/helpers/pg-fixtures";
import { EXTERNAL_SERVER, LOCAL_PORT, ORIGIN, portIsTaken } from "./server";
import { serverEnv } from "./server-env";
import { closeSeedDb } from "./sessions";

export { expect } from "@playwright/test";
export type * from "@playwright/test";

const READY_TIMEOUT_MS = 60_000;
// The server gives itself 9s to shut down (src/instrumentation.ts).
const STOP_TIMEOUT_MS = 10_000;

const hasExited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

async function startServer(env: NodeJS.ProcessEnv, logPath: string) {
  // Otherwise the readiness check below could be answered by someone else's server.
  if (await portIsTaken(Number(LOCAL_PORT))) {
    throw new Error(`port ${LOCAL_PORT} is already in use; stop what is on it or set another E2E_PORT`);
  }

  // Appended: after a failed test, the next worker in this slot continues the same log.
  const log = openSync(logPath, "a");
  const child = spawn(process.execPath, [join(ROOT, SERVER)], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const kill = () => void child.kill("SIGKILL");
  // However this worker ends, the server must not outlive it and keep the port.
  process.on("exit", kill);

  let stderr = "";
  let logError: Error | undefined;
  let spawnError: Error | undefined;
  child.on("error", (error) => (spawnError = error));
  for (const stream of [child.stdout, child.stderr]) {
    // The leak scan reads this log while the server runs, so each chunk is written as it arrives.
    stream.on("data", (chunk: Buffer) => {
      if (stream === child.stderr) {
        process.stderr.write(chunk);
        stderr = (stderr + chunk.toString("utf8")).slice(-4_000);
      }
      try {
        if (!logError) writeSync(log, chunk);
      } catch (error) {
        // A log with gaps would let the leak scan pass on output it never saw.
        logError = new Error(`could not write ${logPath}`, { cause: error });
        kill();
      }
    });
  }
  // "close" comes after both streams have ended.
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  async function stop() {
    child.kill("SIGTERM");
    const timer = setTimeout(kill, STOP_TIMEOUT_MS);
    await closed;
    clearTimeout(timer);
    process.off("exit", kill);
    closeSync(log);
    if (logError) throw logError;
  }

  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const status = await fetch(`${ORIGIN}/robots.txt`, { signal: AbortSignal.timeout(2_000) }).then(
      (response) => response.status,
      () => undefined,
    );
    if (status === 200 && !hasExited(child)) return { stop };
    const failure = spawnError || hasExited(child) ? "exited before it was ready" : undefined;
    if (failure || Date.now() > deadline) {
      await stop().catch((error) => console.error(error));
      const why = failure ?? `did not answer within ${READY_TIMEOUT_MS / 1000}s`;
      throw new Error(`the server on port ${LOCAL_PORT} ${why}\n${spawnError?.message ?? stderr}`);
    }
    await sleep(100);
  }
}

/** Runs `use` with this worker's own server and state, then removes all of it. */
async function withWorkerServer(workerInfo: WorkerInfo, run: (logPath: string) => Promise<void>) {
  const template = process.env.E2E_DB_TEMPLATE_NAME;
  const runDir = process.env.E2E_RUN_DIR;
  if (!template || !runDir) throw new Error("e2e-global-setup.ts did not run: use playwright.config.ts");

  const index = workerInfo.parallelIndex;
  // The run's id is in the name, so the global teardown can find it if this worker dies.
  const runId = template.slice(template.lastIndexOf("_") + 1);
  const dir = mkdtempSync(join(runDir, `w${index}-`));
  // What the run or an earlier step has to undo, newest first.
  const cleanups: (() => unknown)[] = [() => rmSync(dir, { recursive: true, force: true })];
  // In the order they happened, so that a failed cleanup never hides what went wrong first.
  const errors: unknown[] = [];
  try {
    const db = await cloneDatabase(template, `homebar_e2e_w${index}_${runId}${randomBytes(4).toString("hex")}_test`);
    cleanups.unshift(() => db.drop());

    const mediaDir = mkdtempSync(join(dir, "media-"));
    const named = process.env.E2E_SERVER_LOG;
    // One log per server, so the leak scan of one worker never reads another's.
    const logPath = !named ? join(dir, "server.log") : workerInfo.config.workers === 1 ? named : `${named}.w${index}`;
    // The specs and their helpers read these in this worker process.
    Object.assign(process.env, {
      TEST_DATABASE_URL: db.url,
      DATABASE_URL: db.url,
      LOCAL_MEDIA_DIR: mediaDir,
      E2E_SERVER_LOG: logPath,
    });
    cleanups.unshift(closeSeedDb);

    const server = await startServer(
      { ...process.env, ...serverEnv(db.url), HOSTNAME: "127.0.0.1", PORT: LOCAL_PORT },
      logPath,
    );
    cleanups.unshift(server.stop);
    await run(logPath);
  } catch (error) {
    errors.push(error);
  }
  // Every step runs even when an earlier one fails.
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    // Playwright reports the message and cause, not the list.
    const message = `worker ${index} failed, then did not clean up: ${errors.map(String).join("; ")}`;
    throw new AggregateError(errors, message, { cause: errors[0] });
  }
}

export const test = base.extend<{ failureLog: void }, { workerServer: string | undefined }>({
  // Provides the log of this worker's server, or nothing for a server started separately.
  workerServer: [
    async ({}, use, workerInfo) => {
      if (EXTERNAL_SERVER) return use(undefined);
      await withWorkerServer(workerInfo, use);
    },
    { scope: "worker", auto: true, timeout: 120_000 },
  ],
  // The worker's directory is removed with the worker, so a failed test takes a copy of the log. As an
  // automatic fixture it is torn down after a spec's own, and so sees a failure from their teardown.
  failureLog: [
    async ({ workerServer }, use, testInfo) => {
      await use();
      if (workerServer && testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach("server.log", { path: workerServer, contentType: "text/plain" });
      }
    },
    { auto: true },
  ],
});
