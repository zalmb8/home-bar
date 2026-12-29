// Every dependency ecosystem gets the same intake guardrails: weekly, cooled down, majors kept apart.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../../.github/dependabot.yml", import.meta.url), "utf8");

type Yaml = string | number | Yaml[] | { [key: string]: Yaml };

// The repo has no YAML parser, so read the block-style subset this file uses and reject anything else.
function parseYaml(text: string): Yaml {
  const lines = text
    .split("\n")
    .filter((line) => !/^\s*(#|$)/.test(line))
    .map((line) => line.replace(/\s+#.*$/, "").trimEnd());
  let next = 0;

  const scalar = (value: string): Yaml => {
    if (value.startsWith("[")) return JSON.parse(value) as string[];
    const quoted = /^"([^"]*)"$/.exec(value);
    if (quoted) return quoted[1]!;
    if (/["']/.test(value)) throw new Error(`unsupported or unbalanced quotes: ${value}`);
    return /^\d+$/.test(value) ? Number(value) : value;
  };

  const indentOf = (line: string | undefined): number => line?.search(/\S/) ?? -1;

  function block(indent: number): Yaml {
    const list: Yaml[] = [];
    const map: { [key: string]: Yaml } = {};
    while (indentOf(lines[next]) === indent) {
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
      if (Object.hasOwn(map, key!)) throw new Error(`duplicate key: ${key}`);
      next += 1;
      if (value) {
        map[key!] = scalar(value);
      } else {
        const childIndent = indentOf(lines[next]);
        if (childIndent <= indent) throw new Error(`key without a value: ${key}`);
        map[key!] = block(childIndent);
      }
    }
    const isMap = Object.keys(map).length > 0;
    if (isMap && list.length > 0) throw new Error("block mixes list items and mapping keys");
    return isMap ? map : list;
  }

  const document = block(0);
  if (next !== lines.length) throw new Error(`unexpected indentation: ${lines[next]}`);
  return document;
}

const guardrails = {
  directory: "/",
  schedule: { interval: "weekly" },
  // `default-days` alone: Dependabot rejects `semver-*-days` outside ecosystems such as npm.
  cooldown: { "default-days": 7 },
  groups: { "minor-and-patch": { "update-types": ["minor", "patch"] } },
};

describe("Dependabot intake guardrails", () => {
  it("is exactly the agreed policy for all four ecosystems", () => {
    expect(parseYaml(source)).toEqual({
      version: 2,
      updates: [
        { "package-ecosystem": "github-actions", ...guardrails },
        {
          "package-ecosystem": "npm",
          ...guardrails,
          "open-pull-requests-limit": 10,
          ignore: [
            // Newer sharp minors need a newer libvips than the Docker base image ships.
            {
              "dependency-name": "sharp",
              "update-types": ["version-update:semver-major", "version-update:semver-minor"],
            },
            // Newer node-addon-api does not compile with sharp's C++ standard.
            {
              "dependency-name": "node-addon-api",
              "update-types": ["version-update:semver-major", "version-update:semver-minor"],
            },
            { "dependency-name": "@types/node", "update-types": ["version-update:semver-major"] },
            // typescript-eslint does not support TypeScript 7 yet (#317).
            { "dependency-name": "typescript", versions: [">=7.0.0"] },
          ],
          groups: {
            "minor-and-patch": {
              ...guardrails.groups["minor-and-patch"],
              "exclude-patterns": ["drizzle-orm", "drizzle-kit", "esbuild", "uqr"],
            },
          },
        },
        {
          "package-ecosystem": "docker",
          ...guardrails,
          ignore: [{ "dependency-name": "node", "update-types": ["version-update:semver-major"] }],
        },
        {
          "package-ecosystem": "docker-compose",
          ...guardrails,
          ignore: [
            { "dependency-name": "postgres", "update-types": ["version-update:semver-major"] },
          ],
        },
      ],
    });
  });
});

describe("Dependabot config parser", () => {
  it("keeps quoted digits as strings and reads unquoted digits as numbers", () => {
    expect(parseYaml('a: 7\nb: "7"')).toEqual({ a: 7, b: "7" });
  });

  it.each([
    ["a list mixed into a mapping", "a: 1\n- b: 2", /mixes/],
    ["a mapping key after list items", "- a: 1\nb: 2", /mixes/],
    ["a key with no value at the end", "a:", /without a value/],
    ["a child that is not indented", "a:\nb: 1", /without a value/],
    ["a list that is not indented", "a:\n- b: 1", /without a value/],
    ["an over-indented sibling", "a: 1\n  b: 2", /unexpected indentation/],
    ["a dedent to no open block", "a:\n    b: 1\n  c: 2", /unexpected indentation/],
    ["a missing closing quote", 'a: "weekly', /quotes/],
    ["a missing opening quote", 'a: weekly"', /quotes/],
    ["an unbalanced quote in a flow list", 'a: ["minor]', SyntaxError],
    ["a duplicate key", "a: 1\na: 2", /duplicate key/],
  ])("rejects %s", (_case, yaml, error) => {
    expect(() => parseYaml(yaml)).toThrow(error);
  });
});
