// The local databases use a committed password, so they must not be reachable from the network (#153).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const compose = readFileSync(resolve(import.meta.dirname, "../../docker-compose.yml"), "utf8")
  .replace(/^[ \t]*(#.*)?\n/gm, "")
  .replace(/[ \t]+#.*$/gm, "");

// The repo has no YAML parser, so read the service's block-style `ports:` list by indentation.
function publishedPorts(service: string): string[] {
  const block = compose.split(new RegExp(`^  ${service}:\\n`, "m"))[1]?.split(/^(?=\S| {2}\S)/m)[0] ?? "";
  const list = /^ {4}ports:\n((?: {6}.*\n)+)/m.exec(block)?.[1] ?? "";
  return [...list.matchAll(/^ {6}- +"?([^"\n]+)"?$/gm)].map((match) => match[1] ?? "");
}

describe("docker-compose.yml database ports", () => {
  it.each([
    ["postgres", "127.0.0.1:5432:5432"],
    ["postgres_test", "127.0.0.1:5433:5432"],
  ])("publishes %s on loopback only", (service, mapping) => {
    expect(publishedPorts(service)).toEqual([mapping]);
  });
});
