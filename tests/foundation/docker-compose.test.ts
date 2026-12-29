// The local databases use a committed password, so they must not be reachable from the network (#153).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const compose = readFileSync(resolve(import.meta.dirname, "../../docker-compose.yml"), "utf8")
  .replace(/^[ \t]*(#.*)?\n/gm, "")
  .replace(/[ \t]+#.*$/gm, "");

// The repo has no YAML parser, so read a service's block-style keys by indentation.
function serviceBlock(service: string): string {
  return compose.split(new RegExp(`^  ${service}:\\n`, "m"))[1]?.split(/^(?=\S| {2}\S)/m)[0] ?? "";
}

function publishedPorts(service: string): string[] {
  const block = serviceBlock(service);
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

describe("docker-compose.yml restart policies (#30)", () => {
  it.each([
    ["postgres", "unless-stopped"],
    ["postgres_test", '"no"'],
    ["migrate", '"no"'],
    ["app", "unless-stopped"],
  ])("sets an explicit restart policy on %s", (service, policy) => {
    expect(serviceBlock(service)).toMatch(new RegExp(`^ {4}restart: ${policy}$`, "m"));
  });
});

describe("docker-compose.yml container migrate step (#30)", () => {
  it("runs the built migration script once, in the container profile, after postgres is healthy", () => {
    const migrate = serviceBlock("migrate");
    expect(migrate).toMatch(/^ {4}profiles: \["container"\]$/m);
    expect(migrate).toMatch(/^ {4}command: \["node", "dist\/scripts\/migrate\.js"\]$/m);
    expect(migrate).toMatch(/^ {6}postgres:\n {8}condition: service_healthy$/m);
  });

  it("uses the app's image and database", () => {
    for (const pattern of [/^ {4}image: .+$/m, /^ {6}DATABASE_URL: .+$/m]) {
      const line = pattern.exec(serviceBlock("app"))?.[0];
      expect(line).toBeDefined();
      expect(pattern.exec(serviceBlock("migrate"))?.[0]).toBe(line);
    }
  });

  it.each(["migrate", "app"])("never pulls the locally built image for %s", (service) => {
    expect(serviceBlock(service)).toMatch(/^ {4}pull_policy: never$/m);
  });

  it("holds the app back until the migration has succeeded", () => {
    const app = serviceBlock("app");
    expect(app).toMatch(/^ {6}postgres:\n {8}condition: service_healthy$/m);
    expect(app).toMatch(/^ {6}migrate:\n {8}condition: service_completed_successfully$/m);
  });
});

describe("docker-compose.yml project name (#320)", () => {
  // Without it the project is named after the directory, so each worktree starts its own postgres_test on 5433.
  it("is fixed, so every worktree shares one project", () => {
    expect(compose).toMatch(/^name: home-bar$/m);
  });

  // Compose sets COMPOSE_PROJECT_NAME for interpolation from the resolved project name, exported or not.
  it.each(["migrate", "app"])("names the %s image after the project", (service) => {
    expect(serviceBlock(service)).toMatch(/^ {4}image: \$\{COMPOSE_PROJECT_NAME(:-home-bar)?\}-app$/m);
  });
});
