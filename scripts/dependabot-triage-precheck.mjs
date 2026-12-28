// Precheck for the daily Orca Bot Dependabot triage automation (docs/operations.md: Dependency Updates).
// Exit 0: at least one open Dependabot PR needs triage, so wake the bot. Exit 1: nothing to do.
// Exit 2: the check itself failed, so the run is skipped rather than started with broken data.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_STALE_HOURS = 3;
const HOUR_MS = 3_600_000;
const PR_FIELDS =
  "author,number,title,url,headRefName,createdAt,updatedAt,mergeable,mergeStateStatus,autoMergeRequest,statusCheckRollup,labels";
const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const PENDING_STATES = new Set(["PENDING", "EXPECTED"]);
const MAJOR_LABEL = /^(?:major|semver[-: ]major|version-update:semver-major)$/i;
// GitHub works out mergeability only when asked, so a first listing often says UNKNOWN.
const MERGEABILITY_RETRIES = 2;
const MERGEABILITY_DELAY_MS = 3_000;

/**
 * The major number of a version or image tag, or null when the text is not one (a SHA, a digest).
 * @param {string} version
 */
function majorOf(version) {
  const tag = version.slice(version.lastIndexOf(":") + 1);
  if (/^[0-9a-f]{7,64}$/i.test(tag)) return null;
  const match = /^[\^~]?v?(\d+)(?=$|[.\-_+,)])/i.exec(tag);
  return match ? Number(match[1]) : null;
}

/** Grouped titles carry no versions, so they never match. */
function isMajorTitle(title) {
  const match = /\b(?:bump|update)s?\b.*?\bfrom\s+(\S+)\s+to\s+(\S+)/i.exec(title);
  if (!match) return false;
  const from = majorOf(match[1]);
  const to = majorOf(match[2]);
  return from !== null && to !== null && to > from;
}

/** A CheckRun has `status` and `conclusion`; a StatusContext has only `state`. */
function isPending(check) {
  return check.status ? check.status !== "COMPLETED" : PENDING_STATES.has(check.state);
}

function olderThan(timestamp, nowMs, hours) {
  return nowMs - Date.parse(timestamp ?? "") > hours * HOUR_MS;
}

/**
 * @param {import("./dependabot-triage-precheck.mjs").DependabotPr} pr
 * @param {number} nowMs
 * @param {{ staleHours?: number }} [options]
 */
export function classifyDependabotPr(pr, nowMs, { staleHours = DEFAULT_STALE_HOURS } = {}) {
  const checks = pr.statusCheckRollup ?? [];
  const failingChecks = checks
    .filter((check) => FAILED.has(check.conclusion) || FAILED.has(check.state))
    .map((check) => check.name ?? check.context ?? "unnamed check");
  const major = isMajorTitle(pr.title ?? "") || (pr.labels ?? []).some((label) => MAJOR_LABEL.test(label.name));

  const reasons = [];
  if (major) reasons.push("major_bump");
  if (failingChecks.length > 0) reasons.push("ci_failed");
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") reasons.push("merge_conflict");
  // Age since opening: a rebase must not hide that auto-merge was never enabled.
  if (!major && !pr.autoMergeRequest && olderThan(pr.createdAt, nowMs, staleHours)) {
    reasons.push("stale_without_automerge");
  }
  const waiting = checks.some(isPending) || ["BLOCKED", "BEHIND"].includes(pr.mergeStateStatus ?? "");
  if (waiting && olderThan(pr.updatedAt, nowMs, staleHours)) reasons.push("stale_with_pending_ci");

  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    needsTriage: reasons.length > 0,
    reasons,
    failingChecks,
  };
}

/** `gh` names the bot `app/dependabot`; a PR without an author relies on the `--author` filter. */
function isDependabot(pr) {
  const login = pr.author?.login;
  return !login || /^(?:app\/)?dependabot(?:\[bot\])?$/.test(login);
}

/**
 * Returns only the PRs that need triage.
 * @param {import("./dependabot-triage-precheck.mjs").DependabotPr[]} prs
 * @param {number} nowMs
 * @param {{ staleHours?: number }} [options]
 */
export function evaluateDependabotPrs(prs, nowMs, options) {
  return prs
    .filter(isDependabot)
    .map((pr) => classifyDependabotPr(pr, nowMs, options))
    .filter((result) => result.needsTriage);
}

function parseOptions(argv, env) {
  const { values } = parseArgs({
    args: argv,
    options: { repo: { type: "string" }, "stale-hours": { type: "string" } },
  });
  const raw = values["stale-hours"] ?? (env.DEPENDABOT_TRIAGE_STALE_HOURS || String(DEFAULT_STALE_HOURS));
  const staleHours = Number(raw);
  if (!raw.trim() || !Number.isFinite(staleHours) || staleHours <= 0) {
    throw new Error("--stale-hours / DEPENDABOT_TRIAGE_STALE_HOURS must be a positive number");
  }
  if (values.repo === "") throw new Error("--repo needs an owner/name value");
  return { repo: values.repo, staleHours };
}

function runGh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // Three calls and two waits stay inside Orca's 60s precheck limit.
    timeout: 15_000,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function fetchPrs(repo, gh, sleep) {
  const args = ["pr", "list", "--author", "app/dependabot", "--state", "open", "--limit", "100", "--json", PR_FIELDS];
  if (repo) args.push("--repo", repo);
  const list = () => {
    const prs = JSON.parse(gh(args));
    if (!Array.isArray(prs)) throw new Error("gh did not return a list of pull requests");
    return prs;
  };
  let prs = list();
  for (let retry = 0; retry < MERGEABILITY_RETRIES && prs.some((pr) => pr.mergeable === "UNKNOWN"); retry += 1) {
    await sleep(MERGEABILITY_DELAY_MS);
    try {
      prs = list();
    } catch {
      break; // A failed retry must not throw away a good listing.
    }
  }
  return prs;
}

/** Prints the outcome and returns the exit code. */
export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  { gh = runGh, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now } = {},
) {
  try {
    const { repo, staleHours } = parseOptions(argv, env);
    const prs = await fetchPrs(repo, gh, sleep);
    const actionable = evaluateDependabotPrs(prs, now(), { staleHours });
    if (actionable.length === 0) {
      console.error(`Skipping: none of ${prs.length} open Dependabot PR(s) needs triage.`);
      return 1;
    }
    const summary = actionable.map(({ number, title, url, reasons, failingChecks }) => ({
      number,
      title,
      url,
      reasons,
      ...(failingChecks.length > 0 && { failingChecks }),
    }));
    console.log(JSON.stringify({ needsTriage: summary }));
    return 0;
  } catch (error) {
    const detail = error.stderr?.toString().trim() || error.message;
    console.error(`Dependabot triage precheck failed: ${detail}`);
    return 2;
  }
}

// Real paths on both sides: run through a symlink, a plain comparison would exit 0 without checking.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
