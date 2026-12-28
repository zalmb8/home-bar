// The precheck that decides whether the daily Dependabot triage bot wakes (docs/operations.md: Dependency Updates).
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  classifyDependabotPr,
  type DependabotPr,
  evaluateDependabotPrs,
  main,
} from "../../scripts/dependabot-triage-precheck.mjs";

const NOW = Date.parse("2030-01-10T12:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const PASSING = { name: "unit", status: "COMPLETED", conclusion: "SUCCESS" };
const RUNNING = { name: "e2e", status: "IN_PROGRESS", conclusion: "" };

/** A fresh patch PR with auto-merge enabled, which needs no triage. */
function pr(overrides: Partial<DependabotPr> = {}): DependabotPr {
  return {
    number: 1,
    title: "chore(deps): bump example from 4.4.0 to 4.4.1",
    url: "https://github.example/owner/repo/pull/1",
    author: { login: "app/dependabot" },
    createdAt: hoursAgo(1),
    updatedAt: hoursAgo(1),
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    autoMergeRequest: { mergeMethod: "SQUASH" },
    statusCheckRollup: [PASSING, RUNNING],
    labels: [{ name: "dependencies" }],
    ...overrides,
  };
}

const reasons = (overrides: Partial<DependabotPr> = {}) => classifyDependabotPr(pr(overrides), NOW).reasons;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("classifyDependabotPr", () => {
  it.each([
    "chore(deps): bump example from 4.4.0 to 4.4.1",
    "chore(deps): bump example from 4.4.0 to 4.5.0",
    "chore(deps): bump the minor-and-patch group with 4 updates",
    "chore(deps): bump the minor-and-patch group across 1 directory with 2 updates",
  ])("leaves a fresh auto-merging PR alone: %s", (title) => {
    expect(classifyDependabotPr(pr({ title }), NOW)).toMatchObject({ needsTriage: false, reasons: [] });
  });

  it.each([
    "chore(deps): bump actions/checkout from 4.4.0 to 7.0.1",
    "chore(deps): bump actions/checkout from v4.4.0 to v7.0.1",
    "chore(deps): bump node from 22-trixie-slim to 24-trixie-slim",
    "chore(deps): bump node from node:22-trixie-slim to node:24-trixie-slim in /docker",
    "Update example requirement from ^4.0.0 to ^5.0.0",
  ])("flags a major bump: %s", (title) => {
    expect(reasons({ title })).toEqual(["major_bump"]);
  });

  it("flags a major bump from its label", () => {
    expect(reasons({ labels: [{ name: "major" }] })).toEqual(["major_bump"]);
  });

  it.each([
    "",
    "bump example",
    "bump example from to",
    "bump example from latest to newest",
    "bump example from 1a2b3c4 to 9f8e7d6",
    "bump example from 1234567 to 7654321",
    "bump example from 8ab12cd to 9f8e7d6",
  ])("does not read a major bump into %j", (title) => {
    expect(reasons({ title })).toEqual([]);
  });

  it.each(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"])(
    "flags %s from a check run or a status context",
    (result) => {
      const run = pr({ statusCheckRollup: [PASSING, { name: "e2e", status: "COMPLETED", conclusion: result }] });
      const context = pr({ statusCheckRollup: [{ context: "deploy", state: result }] });

      expect(classifyDependabotPr(run, NOW)).toMatchObject({ reasons: ["ci_failed"], failingChecks: ["e2e"] });
      expect(classifyDependabotPr(context, NOW)).toMatchObject({ reasons: ["ci_failed"], failingChecks: ["deploy"] });
    },
  );

  it.each([{ mergeable: "CONFLICTING" }, { mergeStateStatus: "DIRTY" }])("flags a conflict: %o", (overrides) => {
    expect(reasons(overrides)).toEqual(["merge_conflict"]);
  });

  it("flags an old PR that never got auto-merge, even after a recent rebase", () => {
    const stale = { autoMergeRequest: null, mergeStateStatus: "CLEAN", statusCheckRollup: [PASSING] };

    expect(reasons({ ...stale, createdAt: hoursAgo(4) })).toEqual(["stale_without_automerge"]);
    expect(reasons({ ...stale, createdAt: hoursAgo(2) })).toEqual([]);
  });

  it.each([
    { mergeStateStatus: "BLOCKED", statusCheckRollup: [PASSING] },
    { mergeStateStatus: "BEHIND", statusCheckRollup: [PASSING] },
    { mergeStateStatus: "UNKNOWN", statusCheckRollup: [RUNNING] },
    { mergeStateStatus: "UNKNOWN", statusCheckRollup: [{ context: "deploy", state: "PENDING" }] },
  ])("flags a stalled PR: %o", (overrides) => {
    expect(reasons({ ...overrides, updatedAt: hoursAgo(4) })).toEqual(["stale_with_pending_ci"]);
    expect(reasons(overrides)).toEqual([]);
  });

  it("honours a different stale threshold", () => {
    const old = pr({ updatedAt: hoursAgo(4) });

    expect(classifyDependabotPr(old, NOW, { staleHours: 6 }).needsTriage).toBe(false);
  });
});

describe("evaluateDependabotPrs", () => {
  it("has nothing to do in a quiet repository", () => {
    expect(evaluateDependabotPrs([], NOW)).toEqual([]);
  });

  it("returns only the actionable Dependabot PRs, drafts included", () => {
    const result = evaluateDependabotPrs(
      [
        pr({ number: 1 }),
        pr({ number: 2, statusCheckRollup: [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE" }] }),
        pr({ number: 3, title: "bump example from 1.0.0 to 2.0.0", isDraft: true } as Partial<DependabotPr>),
        pr({ number: 4, mergeable: "CONFLICTING", author: { login: "someone" } }),
      ],
      NOW,
    );

    expect(result.map((item) => [item.number, item.reasons])).toEqual([
      [2, ["ci_failed"]],
      [3, ["major_bump"]],
    ]);
  });
});

describe("main", () => {
  function run(argv: string[], gh: (args: string[]) => string, env: Record<string, string> = {}) {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const sleep = vi.fn(async () => {});
    return { code: main(argv, env, { gh, sleep, now: () => NOW }), log, error, sleep };
  }

  it("exits 0 with a JSON summary, passing --repo to gh as its own argument", async () => {
    const gh = vi.fn((args: string[]) => {
      void args;
      return JSON.stringify([pr({ title: "bump example from 1.0.0 to 2.0.0" })]);
    });
    const { code, log } = run(["--repo", "owner/name"], gh);

    expect(await code).toBe(0);
    expect(gh.mock.calls[0]?.[0].slice(-2)).toEqual(["--repo", "owner/name"]);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      needsTriage: [
        {
          number: 1,
          title: "bump example from 1.0.0 to 2.0.0",
          url: "https://github.example/owner/repo/pull/1",
          reasons: ["major_bump"],
        },
      ],
    });
  });

  it("exits 1 when nothing needs triage", async () => {
    const { code, log, error } = run([], () => "[]");

    expect(await code).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Skipping"));
  });

  it("takes the threshold from the flag before the environment", async () => {
    const list = () => JSON.stringify([pr({ updatedAt: hoursAgo(4) })]);
    const env = { DEPENDABOT_TRIAGE_STALE_HOURS: "6" };

    expect(await run([], list, env).code).toBe(1);
    expect(await run(["--stale-hours", "2"], list, env).code).toBe(0);
  });

  it("asks again while GitHub is still working out mergeability", async () => {
    const gh = vi
      .fn<(args: string[]) => string>()
      .mockReturnValueOnce(JSON.stringify([pr({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" })]))
      .mockReturnValue(JSON.stringify([pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" })]));
    const { code, sleep } = run([], gh);

    expect(await code).toBe(0);
    expect(gh).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("keeps the first listing when a mergeability retry fails", async () => {
    const first = pr({ title: "bump example from 1.0.0 to 2.0.0", mergeable: "UNKNOWN" });
    const gh = vi
      .fn<(args: string[]) => string>()
      .mockReturnValueOnce(JSON.stringify([first]))
      .mockImplementation(() => {
        throw new Error("network down");
      });
    const { code, log } = run([], gh);

    expect(await code).toBe(0);
    expect(gh).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ needsTriage: [{ number: 1 }] });
  });

  it("stops asking after two retries", async () => {
    const gh = vi.fn(() => JSON.stringify([pr({ mergeable: "UNKNOWN" })]));

    expect(await run([], gh).code).toBe(1);
    expect(gh).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["gh fails", [], () => { throw Object.assign(new Error("Command failed"), { stderr: "not logged in" }); }],
    ["gh returns invalid JSON", [], () => "oops"],
    ["gh returns something other than a list", [], () => "{}"],
    ["the threshold is zero", ["--stale-hours", "0"], () => "[]"],
    ["the threshold is not a number", ["--stale-hours", "soon"], () => "[]"],
    ["the threshold is infinite", ["--stale-hours", "Infinity"], () => "[]"],
    ["a flag is unknown", ["--nope"], () => "[]"],
  ] as [string, string[], () => string][])("exits 2 when %s", async (_name, argv, gh) => {
    const { code, error } = run(argv, gh);

    expect(await code).toBe(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("precheck failed"));
  });
});
