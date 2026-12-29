// Every locked install script has a reviewed allow or deny: npm 12 blocks the ones that do not (#309).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Manifest = {
  allowScripts?: Record<string, unknown>;
  dependencies: Record<string, string>;
  overrides: Record<string, string>;
};
type Lockfile = {
  packages: Record<string, { name?: string; version?: string; hasInstallScript?: boolean }>;
};

const readJson = <T>(path: string): T =>
  JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")) as T;

const manifest = readJson<Manifest>("package.json");
const allowScripts = manifest.allowScripts ?? {};

const exactVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;

// The key forms npm accepts for a registry package: `pkg`, `pkg@1.2.3` or `pkg@1.2.3 || 2.0.0`.
// Ranges and dist-tags are forbidden. Returns undefined for any key that is not one of those forms.
function parsePolicyKey(key: string): { name: string; versions?: string[] } | undefined {
  const match = /^((?:@[^@/\s]+\/)?[^@/\s]+)(?:@(.+))?$/.exec(key);
  if (!match) return undefined;
  const name = match[1]!;
  if (match[2] === undefined) return { name };
  const versions = match[2].split("||").map((version) => version.trim());
  return versions.every((version) => exactVersion.test(version)) ? { name, versions } : undefined;
}

function matches(key: string, name: string, version: string): boolean {
  const policy = parsePolicyKey(key);
  return policy?.name === name && (policy.versions?.includes(version) ?? true);
}

const scripted = Object.entries(readJson<Lockfile>("package-lock.json").packages)
  .filter(([, entry]) => entry.hasInstallScript)
  .map(([path, entry]) => ({
    name: entry.name ?? path.split("node_modules/").at(-1)!,
    version: entry.version!,
  }));

describe("npm install-script policy", () => {
  it("is a non-empty object of booleans with supported keys", () => {
    expect(Object.getPrototypeOf(manifest.allowScripts ?? null)).toBe(Object.prototype);
    expect(Object.keys(allowScripts)).not.toHaveLength(0);
    for (const [key, value] of Object.entries(allowScripts)) {
      expect(parsePolicyKey(key), key).toBeDefined();
      expect(typeof value, key).toBe("boolean");
    }
  });

  it("covers every locked package that has an install script", () => {
    expect(scripted.length).toBeGreaterThan(0);
    const uncovered = scripted
      .filter(
        ({ name, version }) =>
          !Object.keys(allowScripts).some((key) => matches(key, name, version)),
      )
      .map(({ name, version }) => `${name}@${version}`);
    expect(uncovered).toEqual([]);
  });

  it("allows the pinned sharp and esbuild and denies fsevents", () => {
    const sharp = manifest.dependencies.sharp!;
    expect(manifest.overrides.sharp).toBe(sharp);
    expect(allowScripts).toEqual({
      esbuild: true,
      fsevents: false,
      [`sharp@${sharp}`]: true,
    });
  });
});

describe("policy-key matching", () => {
  it.each([
    ["a bare name", "esbuild", "esbuild", "0.28.2"],
    ["an exact version", "sharp@0.33.5", "sharp", "0.33.5"],
    ["an exact disjunction", "esbuild@0.18.20 || 0.28.2", "esbuild", "0.28.2"],
    ["a scoped bare name", "@scope/pkg", "@scope/pkg", "1.0.0"],
    ["a scoped exact version", "@scope/pkg@1.0.0", "@scope/pkg", "1.0.0"],
    ["a prerelease version", "pkg@1.0.0-rc.1", "pkg", "1.0.0-rc.1"],
  ])("matches %s", (_case, key, name, version) => {
    expect(matches(key, name, version)).toBe(true);
  });

  it.each([
    ["another version", "sharp@0.33.5", "sharp", "0.33.4"],
    ["another name", "esbuild", "esbuild-kit", "1.0.0"],
    ["an unscoped key for a scoped package", "pkg", "@scope/pkg", "1.0.0"],
    ["a caret range", "pkg@^1.0.0", "pkg", "1.0.0"],
    ["a tilde range", "pkg@~1.0.0", "pkg", "1.0.0"],
    ["a comparator range", "pkg@>=1.0.0", "pkg", "1.0.0"],
    ["an upper bound", "pkg@<2.0.0", "pkg", "1.0.0"],
    ["a partial version", "pkg@1", "pkg", "1.0.0"],
    ["a range inside a disjunction", "pkg@1.0.0 || ^2.0.0", "pkg", "1.0.0"],
    ["the latest dist-tag", "pkg@latest", "pkg", "1.0.0"],
    ["the next dist-tag", "pkg@next", "pkg", "1.0.0"],
  ])("rejects %s", (_case, key, name, version) => {
    expect(matches(key, name, version)).toBe(false);
  });
});
