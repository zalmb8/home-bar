// The workflow runs on pull_request_target with access to secrets, so its security and policy rules are pinned here.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The repo has no YAML parser, so drop comment lines and read the block-style layout by indentation.
const workflow = readFileSync(
  resolve(import.meta.dirname, "../../.github/workflows/dependabot-auto-merge.yml"),
  "utf8",
)
  .replace(/^[ \t]*(#.*)?\n/gm, "");

const steps = workflow.split(/^(?= {6}- )/m).slice(1);

function step(marker: string): string {
  const matches = steps.filter((block) => block.includes(marker));
  expect(matches).toHaveLength(1);
  return matches[0] ?? "";
}

function runScripts(): string[] {
  const lines = workflow.split("\n");
  return lines.flatMap((line, index) => {
    const match = /^([ \t]*(?:- )?)run:(.*)$/.exec(line);
    if (!match) return [];
    const indent = match[1]?.length ?? 0;
    const rest = lines.slice(index + 1);
    const end = rest.findIndex((next) => next.search(/\S/) <= indent);
    return [[match[2], ...rest.slice(0, end === -1 ? rest.length : end)].join("\n")];
  });
}

const eligible =
  "if: steps.metadata.outputs.update-type == 'version-update:semver-patch' || steps.metadata.outputs.update-type == 'version-update:semver-minor'\n";

describe("Dependabot auto-merge workflow", () => {
  it("runs on pull_request_target without checking out any code", () => {
    expect(workflow).toMatch(/^on:\n {2}pull_request_target:\n {4}types: \[opened, reopened, synchronize, ready_for_review\]$/m);
    expect(workflow).not.toContain("actions/checkout");
    expect(workflow).not.toMatch(/\bgit (clone|fetch|checkout)\b|\bgh pr checkout\b/);
  });

  it("grants the workflow token nothing beyond reading pull requests", () => {
    expect(workflow).toMatch(/^permissions: \{\}$/m);
    expect(workflow).toMatch(/^ {4}permissions:\n {6}pull-requests: read\n {4}steps:$/m);
  });

  it("guards the job on Dependabot as both actor and PR author", () => {
    expect(workflow).toMatch(
      /^ {4}if: github\.actor == 'dependabot\[bot\]' && github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'$/m,
    );
  });

  it("enables auto-merge for patch and minor updates only", () => {
    expect(step("create-github-app-token")).toContain(eligible);
    expect(step("gh pr merge")).toContain(eligible);
    expect(step("gh pr merge")).toContain('gh pr merge --auto --squash --match-head-commit "$HEAD_SHA" "$PR_URL"');
    expect(step("gh pr merge")).toContain("HEAD_SHA: ${{ github.event.pull_request.head.sha }}");
    expect(workflow).not.toContain("semver-major");
  });

  it("merges with the GitHub App token, never the workflow token", () => {
    const mint = step("create-github-app-token");
    expect(mint).toContain("client-id: ${{ vars.DEPENDABOT_AUTO_MERGE_APP_ID }}");
    expect(mint).toContain("private-key: ${{ secrets.DEPENDABOT_AUTO_MERGE_APP_PRIVATE_KEY }}");
    expect(mint.match(/permission-[\w-]+: \w+/g)).toEqual([
      "permission-contents: write",
      "permission-pull-requests: write",
      "permission-workflows: write",
    ]);
    expect(step("gh pr merge")).toContain("GH_TOKEN: ${{ steps.app-token.outputs.token }}");
    expect(step("gh pr merge")).not.toMatch(/GITHUB_TOKEN|github\.token/);
  });

  it("keeps expressions out of run scripts", () => {
    expect(runScripts()).toHaveLength(3);
    for (const script of runScripts()) expect(script).not.toContain("${{");
  });
});
