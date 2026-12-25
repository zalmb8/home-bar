// Builds the standalone server only when the build is out of date. E2E_FORCE_BUILD=1 always builds;
// E2E_SKIP_BUILD=1 never does. Used by the Playwright global setup and by e2e-webserver.mjs.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

export const SERVER = ".next/standalone/server.js";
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

const at = (path) => join(ROOT, path);

export function npmRun(script, env = process.env) {
  const { status, signal, error } = spawnSync("npm", ["run", script], { cwd: ROOT, env, stdio: "inherit" });
  if (status !== 0) throw new Error(`npm run ${script} failed (${error?.message ?? signal ?? `exit ${status}`})`);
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
function buildShape(env) {
  return JSON.stringify({
    inputs: BUILD_INPUTS.filter((path) => fs.existsSync(at(path))).sort(),
    publicEnv: Object.entries(env)
      .filter(([name]) => name.startsWith("NEXT_PUBLIC_"))
      .sort(([a], [b]) => a.localeCompare(b)),
  });
}

function buildIsCurrent(env) {
  if (!BUILD_OUTPUTS.every((path) => fs.existsSync(at(path)))) return false;
  if (fs.readFileSync(at(STAMP), "utf8") !== buildShape(env)) return false;
  const builtAt = fs.statSync(at(STAMP)).mtimeMs;
  return BUILD_INPUTS.every((path) => newestChange(at(path)) < builtAt);
}

function build(env) {
  // A build that fails or is interrupted must not pass for a current one.
  fs.rmSync(at(STAMP), { force: true });
  // Taken before the build, so a file edited while it runs makes the next run build again.
  const startedAt = new Date();
  const shape = buildShape(env);
  npmRun("build", env);
  fs.cpSync(at("public"), at(".next/standalone/public"), { recursive: true, force: true });
  fs.cpSync(at(".next/static"), at(".next/standalone/.next/static"), { recursive: true, force: true });
  fs.writeFileSync(at(STAMP), shape);
  fs.utimesSync(at(STAMP), startedAt, startedAt);
}

/** @param {NodeJS.ProcessEnv} [env] The environment `next build` runs with. */
export function ensureBuild(env = process.env) {
  if (env.E2E_FORCE_BUILD === "1") {
    build(env);
  } else if (env.E2E_SKIP_BUILD === "1") {
    const missing = [SERVER, ...SERVED_DIRS].filter((path) => !fs.existsSync(at(path)));
    if (missing.length > 0) {
      throw new Error(`E2E_SKIP_BUILD=1, but there is no complete build: missing ${missing.join(", ")}. Run once without it.`);
    }
  } else if (buildIsCurrent(env)) {
    console.error("[e2e-build] build is current; skipping npm run build");
  } else {
    build(env);
  }
}
