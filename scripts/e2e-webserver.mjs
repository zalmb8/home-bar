// The web server Playwright starts (see playwright.config.ts): migrate, build only when the build is
// out of date, then run the standalone server. E2E_FORCE_BUILD=1 always builds; E2E_SKIP_BUILD=1
// never does.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const SERVER = ".next/standalone/server.js";
const SERVED_DIRS = [".next/standalone/.next/static", ".next/standalone/public"];
// Written only after a build and both copies have succeeded, and dated when that build started.
const STAMP = ".next/e2e-build-stamp.json";
const BUILD_OUTPUTS = [SERVER, ".next/BUILD_ID", ...SERVED_DIRS, "dist/scripts/migrate.js", "dist/scripts/homebar-cli.js", STAMP];
const BUILD_INPUTS = [
  "src",
  "public",
  "scripts",
  "drizzle",
  "next.config.ts",
  "tsconfig.json",
  "package.json",
  "package-lock.json",
  "postcss.config.mjs",
  // Read by `next build`.
  ".env",
  ".env.local",
  ".env.production",
  ".env.production.local",
];

function fail(message) {
  console.error(`[e2e-webserver] ${message}`);
  process.exit(1);
}

function npmRun(script) {
  const { status, signal, error } = spawnSync("npm", ["run", script], { stdio: "inherit" });
  if (status !== 0) fail(`npm run ${script} failed (${error?.message ?? signal ?? `exit ${status}`})`);
}

/**
 * The latest change at or under a path. The change time counts too, because `cp -p` and `mv` keep an
 * old modification time. Directories count, so deletions and renames inside them do.
 */
function newestChange(path) {
  const stat = fs.statSync(path, { throwIfNoEntry: false });
  if (!stat) return 0;
  const own = Math.max(stat.mtimeMs, stat.ctimeMs);
  if (!stat.isDirectory()) return own;
  return fs.readdirSync(path).reduce((newest, name) => Math.max(newest, newestChange(join(path, name))), own);
}

/**
 * What a build was made from, apart from file contents: the inputs that exist, since a deleted root
 * file leaves no newer time behind, and the variables `next build` inlines into the client bundle.
 */
function buildShape() {
  return JSON.stringify({
    inputs: BUILD_INPUTS.filter((path) => fs.existsSync(path)).sort(),
    publicEnv: Object.entries(process.env)
      .filter(([name]) => name.startsWith("NEXT_PUBLIC_"))
      .sort(([a], [b]) => a.localeCompare(b)),
  });
}

function buildIsCurrent() {
  if (!BUILD_OUTPUTS.every((path) => fs.existsSync(path))) return false;
  if (fs.readFileSync(STAMP, "utf8") !== buildShape()) return false;
  const builtAt = fs.statSync(STAMP).mtimeMs;
  return BUILD_INPUTS.every((path) => newestChange(path) < builtAt);
}

function build() {
  // A build that fails or is interrupted must not pass for a current one.
  fs.rmSync(STAMP, { force: true });
  // Taken before the build, so a file edited while it runs makes the next run build again.
  const startedAt = new Date();
  const shape = buildShape();
  npmRun("build");
  fs.cpSync("public", ".next/standalone/public", { recursive: true, force: true });
  fs.cpSync(".next/static", ".next/standalone/.next/static", { recursive: true, force: true });
  fs.writeFileSync(STAMP, shape);
  fs.utimesSync(STAMP, startedAt, startedAt);
}

npmRun("db:migrate");

if (process.env.E2E_FORCE_BUILD === "1") {
  build();
} else if (process.env.E2E_SKIP_BUILD === "1") {
  const missing = [SERVER, ...SERVED_DIRS].filter((path) => !fs.existsSync(path));
  if (missing.length > 0) {
    fail(`E2E_SKIP_BUILD=1, but there is no complete build: missing ${missing.join(", ")}. Run once without it.`);
  }
} else if (buildIsCurrent()) {
  console.error("[e2e-webserver] build is current; skipping npm run build");
} else {
  build();
}

// The leak scan reads this log while the server runs, so each chunk is written as it arrives.
const logPath = process.env.E2E_SERVER_LOG;
if (logPath) fs.writeFileSync(logPath, "");
const log = logPath ? fs.openSync(logPath, "a") : undefined;

const server = spawn(process.execPath, [SERVER], { stdio: ["inherit", "pipe", "pipe"] });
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
