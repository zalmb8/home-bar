// Post-deploy smoke check for the live production deployment (.github/workflows/cd.yml).
// Reads PRODUCTION_APP_ORIGIN when SMOKE_ENVIRONMENT is "production", and APP_ORIGIN when it is unset
// or empty. Any other value fails. It never prints response bodies or credentials: the workflow log of
// this repository is not a safe place for anything a deployment returns.
import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEFAULTS = { deadlineMs: 60_000, attempts: 12, intervalMs: 5_000, timeoutMs: 5_000 };

/**
 * Returns the origin, or throws an error whose message never contains the value.
 * @param {string | undefined} value
 * @param {string} [name] the environment variable the value came from, for the message
 */
export function parseAppOrigin(value, name = "APP_ORIGIN") {
  if (!value) {
    const hint =
      name === "PRODUCTION_APP_ORIGIN"
        ? "Add it as a repository secret under Settings → Secrets and variables → Actions → Secrets."
        : `Set ${name}=https://bar.example.com in the environment.`;
    throw new Error(`${name} is not configured. ${hint}`);
  }
  const problem = `${name} must be a bare https:// origin, such as https://bar.example.com: `;
  if (!value.startsWith("https://")) throw new Error(`${problem}it must start with https://.`);
  if (value.endsWith("/")) throw new Error(`${problem}remove the trailing slash.`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${problem}it is not a valid URL.`);
  }
  if (url.username || url.password) throw new Error(`${problem}it must not contain credentials.`);
  if (url.origin !== value) {
    throw new Error(`${problem}remove any path, query, fragment, default port, uppercase or spaces.`);
  }
  return url.origin;
}

/** @type {[string, (value: string) => boolean][]} */
const SECURITY_HEADERS = [
  ["strict-transport-security", (value) => value.includes("max-age=31536000")],
  ["x-robots-tag", (value) => value === "noindex, nofollow"],
  ["x-content-type-options", (value) => value === "nosniff"],
  ["x-frame-options", (value) => value === "DENY"],
  ["content-security-policy", (value) => value.includes("frame-ancestors 'none'")],
  ["x-request-id", (value) => /^req_[0-9a-f]{32}$/.test(value)],
];

/** Error names and codes only: messages from a failed request can carry addresses. */
function failureReason(error) {
  const reason = error?.cause?.code ?? error?.name;
  return typeof reason === "string" && /^\w{1,40}$/.test(reason) ? reason : "request failed";
}

/**
 * @param {string} origin
 * @param {typeof fetch} fetchImpl
 * @param {typeof DEFAULTS} options
 */
async function checkHealth(origin, fetchImpl, { deadlineMs, attempts, intervalMs, timeoutMs }) {
  const deadline = Date.now() + deadlineMs;
  let detail = "no attempt made";
  let attempt = 0;
  while (attempt < attempts && Date.now() < deadline) {
    attempt += 1;
    try {
      const response = await fetchImpl(`${origin}/api/health`, {
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, deadline - Date.now()))),
      });
      const body = await response.json().catch(() => null);
      const failed = [
        response.status === 200 ? null : `HTTP ${response.status}`,
        body?.status === "ok" ? null : "status is not ok",
        body?.checks?.postgres === "ok" ? null : "checks.postgres is not ok",
        body?.checks?.libheif === "ok" ? null : "checks.libheif is not ok",
      ].filter(Boolean);
      if (failed.length === 0) return { ok: true, detail: `healthy on attempt ${attempt}` };
      detail = failed.join(", ");
    } catch (error) {
      detail = failureReason(error);
    }
    if (attempt >= attempts || Date.now() + intervalMs >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return { ok: false, detail: `${detail} (after ${attempt} attempts)` };
}

/** One request, not following redirects. `inspect` returns the list of problems. */
async function checkOnce(url, fetchImpl, timeoutMs, inspect, success) {
  try {
    const response = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel().catch(() => {});
    const problems = inspect(response);
    return problems.length === 0 ? { ok: true, detail: success } : { ok: false, detail: problems.join(", ") };
  } catch (error) {
    return { ok: false, detail: failureReason(error) };
  }
}

/**
 * Runs every check, even after one fails, so one run reports all the problems.
 * @param {string} appOrigin
 * @param {Partial<typeof DEFAULTS> & { fetchImpl?: typeof fetch }} [options]
 */
export async function runSmoke(appOrigin, { fetchImpl = fetch, ...overrides } = {}) {
  const origin = parseAppOrigin(appOrigin);
  const options = { ...DEFAULTS, ...overrides };

  const health = await checkHealth(origin, fetchImpl, options);
  const gate = await checkOnce(
    `${origin}/gate`,
    fetchImpl,
    options.timeoutMs,
    (response) => [
      ...(response.status === 200 ? [] : [`HTTP ${response.status}`]),
      ...SECURITY_HEADERS.filter(([name, valid]) => !valid(response.headers.get(name) ?? "")).map(
        ([name]) => `${name} missing or wrong`,
      ),
    ],
    "HTTP 200 with all security headers",
  );
  const privacy = await checkOnce(
    `${origin}/api/v1/cocktails`,
    fetchImpl,
    options.timeoutMs,
    (response) => (response.status === 401 ? [] : [`expected HTTP 401, got ${response.status}`]),
    "HTTP 401 without credentials",
  );

  const checks = [
    { name: "GET /api/health", ...health },
    { name: "GET /gate security headers", ...gate },
    { name: "GET /api/v1/cocktails is private", ...privacy },
  ];
  return { ok: checks.every((check) => check.ok), checks };
}

/**
 * Prints the results, appends them to GITHUB_STEP_SUMMARY, and returns the exit code.
 * @param {Record<string, string | undefined>} [env]
 * @param {Parameters<typeof runSmoke>[1]} [options]
 */
export async function main(env = process.env, options = {}) {
  const requested = env.SMOKE_ENVIRONMENT ?? "";
  const environment = requested === "production" ? requested : null;
  // No fallback between variables: a missing one must never test a different origin.
  const variable = environment ? "PRODUCTION_APP_ORIGIN" : "APP_ORIGIN";

  let result;
  try {
    // The message never includes the value, which is untrusted.
    if (requested && !environment) throw new Error('SMOKE_ENVIRONMENT must be "production", empty or unset.');
    result = await runSmoke(parseAppOrigin(env[variable], variable), options);
  } catch (error) {
    result = { ok: false, checks: [{ name: "Configuration", ok: false, detail: error.message }] };
  }

  const lines = [
    `## CD smoke verification${environment ? `: ${environment}` : ""}`,
    "",
    "| Check | Result | Detail |",
    "| :--- | :--- | :--- |",
    ...result.checks.map((check) => `| ${check.name} | ${check.ok ? "pass" : "**FAIL**"} | ${check.detail} |`),
  ];
  console.log(lines.join("\n"));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  return result.ok ? 0 : 1;
}

// Real paths on both sides: run through a symlink, a plain comparison would exit 0 without checking.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
