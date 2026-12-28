// The documentation checker behind `npm run docs:check`.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { checkDocs } from "../../scripts/check-docs.mjs";

const SCRIPT = path.resolve("scripts/check-docs.mjs");
const roots: string[] = [];

const rule = (...globs: string[]) => `---\npaths:\n${globs.map((glob) => `  - "${glob}"\n`).join("")}---\n# Rule\n`;

const VALID: Record<string, string> = {
  "README.md": "# Demo\n\n[Guide](docs/guide.md#set-up) and [below](#more-detail).\n\n## More detail\n",
  "AGENTS.md": "[Decisions](docs/decisions/README.md) [web](https://example.com) [mail](mailto:a@example.com)\n",
  "docs/guide.md": "# Guide\n\n## Set up\n",
  "docs/decisions/README.md": "[ADR-0001](ADR-0001-demo.md)\n",
  "docs/decisions/ADR-0001-demo.md": "# Demo decision\n",
  ".claude/rules/app.md": rule("src/**"),
  "src/index.ts": "",
};

/** A temp repository: the valid fixture with the given files added or replaced. */
function repo(files: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), "check-docs-"));
  roots.push(root);
  for (const [file, content] of Object.entries({ ...VALID, ...files })) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

const errorsFor = (files: Record<string, string>) => checkDocs(repo(files)).errors;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("checkDocs", () => {
  it("passes a valid minimal repository", () => {
    expect(checkDocs(repo())).toEqual({ ok: true, errors: [] });
  });

  it("passes this repository", () => {
    expect(checkDocs(process.cwd()).errors).toEqual([]);
  });

  describe("links and anchors", () => {
    it("reports a broken relative link with its file and line", () => {
      expect(errorsFor({ "docs/guide.md": "## Set up\n\n[gone](missing.md)\n" })).toEqual([
        "docs/guide.md:3: broken link, no such file: missing.md",
      ]);
    });

    it.each(["docs/guide.md#nope", "#nope"])("reports the broken anchor in %s", (target) => {
      expect(errorsFor({ "README.md": `[x](${target})\n` })).toEqual([
        `README.md:1: broken anchor, no matching heading: ${target}`,
      ]);
    });

    it("rejects a link that escapes the repository", () => {
      expect(errorsFor({ "README.md": "[x](../outside.md)\n" })).toEqual([
        "README.md:1: link escapes the repository: ../outside.md",
      ]);
    });

    it("rejects a path spelled with the wrong case", () => {
      expect(errorsFor({ "README.md": "[x](docs/Guide.md)\n" })).toHaveLength(1);
    });

    it("keeps literal angle brackets in a slug but drops HTML tags and comments", () => {
      const headings = '# Map<K, V> cache\n# <a href="x">Link</a><br/> <!-- note -->end\n';
      const links = "[x](h.md#mapk-v-cache) [y](h.md#link-end)\n";
      expect(errorsFor({ "docs/h.md": headings, "docs/links.md": links })).toEqual([]);
    });

    it("slugs headings the way GitHub does", () => {
      const headings = "# `npm ci` & <b>Setup</b>\n# Twice\n# Twice\n# snake_case _word_\nUnder lined\n---\n";
      const links = ["npm-ci--setup", "twice", "twice-1", "snake_case-word", "under-lined"]
        .map((anchor) => `[x](h.md#${anchor})`)
        .join(" ");
      expect(errorsFor({ "docs/h.md": headings, "docs/links.md": links })).toEqual([]);
    });

    it("ignores links and headings inside code", () => {
      const code = [
        "```md\n[a](missing.md)\n```",
        "~~~~\n~~~\n[b](missing.md)\n~~~~",
        "- item\n\n    ```\n    [c](missing.md)\n    ```",
        "Inline `[d](missing.md)` and ``a ` [e](missing.md)`` and `wrapped\n[f](missing.md)`.",
      ].join("\n\n");
      expect(errorsFor({ "docs/code.md": code })).toEqual([]);
      expect(errorsFor({ "docs/code.md": "```\n# Fake\n```\n[x](#fake)\n" })).toHaveLength(1);
    });

    it("still checks a link whose text is code, and one after an unmatched backtick", () => {
      const links = "[`a`](gone-a.md)\n\n- a ` stray\n- [b](gone-b.md) `x`\n\n[c]: gone-c.md\n";
      expect(errorsFor({ "docs/links.md": links })).toHaveLength(3);
    });

    it("reads parentheses in a destination", () => {
      const files = { "src/app/(gate)/page.tsx": "", "docs/p.md": '[x](../src/app/(gate)/page.tsx "Gate")\n' };
      expect(errorsFor(files)).toEqual([]);
    });
  });

  it("fails in a directory that is not the repository root", () => {
    const root = mkdtempSync(path.join(tmpdir(), "check-docs-"));
    roots.push(root);
    expect(checkDocs(root)).toEqual({
      ok: false,
      errors: ["AGENTS.md:1: not found; run from the repository root"],
    });
  });

  describe("rule frontmatter", () => {
    const ruleErrors = (content: string, files: Record<string, string> = {}) =>
      errorsFor({ ...files, ".claude/rules/app.md": content });

    it.each([
      ["no frontmatter", "# Rule\n", "missing `---` frontmatter"],
      ["an unclosed block", "---\npaths:\n  - src/**\n", "missing `---` frontmatter"],
      ["a `globs` typo", '---\nglobs:\n  - "src/**"\n---\n', "unknown frontmatter key `globs`"],
      ["an extra key", '---\npaths: ["src/**"]\nscopes: x\n---\n', "unknown frontmatter key `scopes`"],
      ["an empty list", "---\npaths: []\n---\n", "non-empty list"],
      ["no items", "---\npaths:\n---\n", "non-empty list"],
      ["a scalar", "---\npaths: src/**\n---\n", "must be a list"],
      ["an empty string", '---\npaths:\n  - ""\n---\n', "empty string"],
      ["an unquoted alias", "---\npaths:\n  - **/*.ts\n---\n", "invalid YAML string"],
      ["a dead glob", rule("src/lib/blob*"), "glob matches no file: src/lib/blob*"],
      ["a directory without /**", rule("src"), "glob matches no file: src"],
    ])("rejects %s", (_name, content, message) => {
      expect(ruleErrors(content)).toEqual([expect.stringContaining(message)]);
    });

    it("validates rules in subdirectories", () => {
      expect(errorsFor({ ".claude/rules/web/ui.md": rule("src/gone/**") })).toEqual([
        ".claude/rules/web/ui.md:3: glob matches no file: src/gone/**",
      ]);
    });

    it.each(["src/index.{ts,js}", "src/[id].ts", "src/**}"])("requires quotes around %s in an inline list", (glob) => {
      expect(ruleErrors(`---\npaths: [${glob}]\n---\n`)).toEqual([
        ".claude/rules/app.md:2: quote the glob in a [...] list",
      ]);
    });

    it("accepts a quoted brace glob in an inline list", () => {
      expect(ruleErrors('---\npaths: ["src/index.{ts,js}", src/*.ts]\n---\n')).toEqual([]);
    });

    it("does not let a glob match only local media", () => {
      expect(ruleErrors(rule(".local-media/**"), { ".local-media/a.jpg": "" })).toHaveLength(1);
    });

    it("matches route-group directories literally", () => {
      const files = { "src/app/(gate)/gate/page.tsx": "", "src/app/(admin)/admin/access/page.tsx": "" };
      expect(ruleErrors(rule("src/app/(gate)/**", "src/app/(admin)/admin/access/**"), files)).toEqual([]);
      expect(ruleErrors(rule("src/app/(gate)/**"), { "src/app/gate/page.tsx": "" })).toHaveLength(1);
    });

    it("supports the other glob forms", () => {
      const files = { "src/app/a/promotion/page.tsx": "" };
      const globs = rule("src/app/**/promotion/**", "src/**/index.{js,ts}", "src/inde?.ts", "src/*.ts");
      expect(ruleErrors(globs, files)).toEqual([]);
    });
  });

  it("reports an ADR missing from the index", () => {
    expect(errorsFor({ "docs/decisions/ADR-0002-new.md": "# New\n" })).toEqual([
      "docs/decisions/ADR-0002-new.md:1: ADR is not linked in docs/decisions/README.md",
    ]);
  });

  it("reports an index link to a missing ADR", () => {
    const index = "[1](ADR-0001-demo.md)\n[9](ADR-0009-gone.md)\n";
    expect(errorsFor({ "docs/decisions/README.md": index })).toEqual([
      "docs/decisions/README.md:2: broken link, no such file: ADR-0009-gone.md",
    ]);
  });

  describe("docs/plans", () => {
    const plan = { "docs/plans/active-thing.md": "# Plan\n\n[guide](../guide.md)\n" };

    it.each([
      ["README.md", "docs/plans/active-thing.md"],
      ["docs/guide.md", "./plans/active-thing.md"],
      [".claude/rules/app.md", "../../docs/plans/active-thing.md"],
    ])("rejects a link from %s", (file, target) => {
      const content = `${VALID[file]}\n[plan](${target})\n`;
      expect(errorsFor({ ...plan, [file]: content })).toEqual([
        expect.stringContaining("permanent doc links into ephemeral docs/plans/"),
      ]);
    });

    it("lets a plan link to another plan", () => {
      expect(errorsFor({ ...plan, "docs/plans/other.md": "[x](active-thing.md)\n" })).toEqual([]);
    });
  });
});

describe("check-docs CLI", () => {
  const run = (cwd: string) => spawnSync(process.execPath, [SCRIPT], { cwd, encoding: "utf8" });

  it("exits 0 on a valid repository and 1 with diagnostics otherwise", () => {
    expect(run(repo()).status).toBe(0);
    const failed = run(repo({ "README.md": "[x](gone.md)\n" }));
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("README.md:1: broken link");
  });
});
