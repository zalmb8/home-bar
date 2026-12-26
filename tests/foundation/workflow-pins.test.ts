import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const workflows = new URL("../../.github/workflows/", import.meta.url);

describe("GitHub Actions pinning", () => {
  it("pins every `uses:` to a full commit SHA with its release in a comment", () => {
    const uses = readdirSync(workflows)
      .filter((file) => /\.ya?ml$/.test(file))
      .flatMap((file) =>
        readFileSync(new URL(file, workflows), "utf8")
          .split("\n")
          .filter((line) => /^(?!\s*#).*\buses["']?\s*:/.test(line))
          .map((line) => `${file}: ${line.trim()}`),
      );

    expect(uses.length).toBeGreaterThan(0);
    const unpinned = uses.filter(
      (line) => !/^[^:]+: (- )?uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line),
    );
    expect(unpinned).toEqual([]);
  });
});
