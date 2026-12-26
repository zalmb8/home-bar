// Every dependency ecosystem gets the same intake guardrails: weekly, cooled down, majors kept apart.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../../.github/dependabot.yml", import.meta.url), "utf8");

type Yaml = string | Yaml[] | { [key: string]: Yaml };

// The repo has no YAML parser, so read the block-style subset this file uses and reject anything else.
function parseYaml(text: string): Yaml {
  const lines = text
    .split("\n")
    .filter((line) => !/^\s*(#|$)/.test(line))
    .map((line) => line.replace(/\s+#.*$/, "").trimEnd());
  let next = 0;

  const scalar = (value: string): Yaml =>
    value.startsWith("[") ? (JSON.parse(value) as string[]) : value.replace(/^"(.*)"$/, "$1");

  function block(indent: number): Yaml {
    const list: Yaml[] = [];
    const map: { [key: string]: Yaml } = {};
    while (next < lines.length && lines[next]!.search(/\S/) === indent) {
      const line = lines[next]!.slice(indent);
      if (line.startsWith("- ")) {
        // Re-read the item's first key at the column where its sibling keys sit.
        lines[next] = " ".repeat(indent + 2) + line.slice(2);
        list.push(block(indent + 2));
        continue;
      }
      const match = /^([\w-]+):(?: +(.+))?$/.exec(line);
      if (!match) throw new Error(`unsupported YAML: ${line}`);
      const [, key, value] = match;
      if (key! in map) throw new Error(`duplicate key: ${key}`);
      next += 1;
      map[key!] = value ? scalar(value) : block(lines[next]?.search(/\S/) ?? 0);
    }
    return list.length > 0 ? list : map;
  }

  const document = block(0);
  if (next !== lines.length) throw new Error(`unexpected indentation: ${lines[next]}`);
  return document;
}

interface Update {
  "package-ecosystem": string;
  directory: string;
  schedule: { interval: string };
  cooldown: Record<string, string>;
  groups: Record<string, { "update-types": string[] }>;
}

const config = parseYaml(source) as unknown as { version: string; updates: Update[] };
const ecosystems = ["github-actions", "npm", "docker", "docker-compose"];

function updateFor(ecosystem: string): Update {
  const update = config.updates.find((entry) => entry["package-ecosystem"] === ecosystem);
  if (!update) throw new Error(`no update entry for ${ecosystem}`);
  return update;
}

describe("Dependabot intake guardrails", () => {
  it("uses config version 2 and covers exactly the four ecosystems", () => {
    expect(config.version).toBe("2");
    expect(config.updates.map((entry) => entry["package-ecosystem"]).sort()).toEqual([...ecosystems].sort());
  });

  it.each(ecosystems)("checks %s weekly at the repository root", (ecosystem) => {
    expect(updateFor(ecosystem).directory).toBe("/");
    expect(updateFor(ecosystem).schedule.interval).toBe("weekly");
  });

  // `default-days` alone: Dependabot rejects `semver-*-days` outside ecosystems such as npm.
  it.each(ecosystems)("holds %s releases back for 7 days", (ecosystem) => {
    expect(updateFor(ecosystem).cooldown).toEqual({ "default-days": "7" });
  });

  it.each(ecosystems)("groups only minor and patch updates for %s", (ecosystem) => {
    const { groups } = updateFor(ecosystem);
    expect(groups["minor-and-patch"]?.["update-types"]).toEqual(["minor", "patch"]);
    for (const group of Object.values(groups)) {
      expect(group["update-types"]).not.toContain("major");
    }
  });
});
