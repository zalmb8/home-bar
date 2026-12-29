// Guards the public repository against accidental commits of local paths, personal emails, or secrets.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

const FORBIDDEN_FILENAMES = [/^\.env\.local$/, /^\.local-media\//, /^\.local-import\//, /\.(?:pem|key|p12|pfx)$/i];

const PERSONAL_EMAIL_PROVIDERS = ["gmail", "icloud", "yahoo", "outlook", "hotmail", "proton", "protonmail"];

const FORBIDDEN_CONTENT: Array<{ name: string; pattern: RegExp }> = [
  {
    name: "absolute macOS/Linux user home path",
    pattern: new RegExp(`(?:\\/${"Users"}|\\/${"home"})\\/[A-Za-z0-9._-]+\\/`),
  },
  {
    name: "personal email address",
    pattern: new RegExp(`[A-Za-z0-9._%+-]+@(?:${PERSONAL_EMAIL_PROVIDERS.join("|")})\\.[a-z]{2,}`, "i"),
  },
  {
    name: "Google OAuth client ID",
    pattern: /\b\d{12}-[a-z0-9]{32}\.apps\.googleusercontent\.com\b/,
  },
  {
    name: "GitHub personal access token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/,
  },
  {
    name: "PEM private key",
    pattern: new RegExp(`-----BEGIN (?:RSA |EC |OPENSSH )?${"PRIVATE KEY"}-----`),
  },
];

function trackedFiles(): string[] {
  const output = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" });
  return output.split("\0").filter(Boolean);
}

describe("public repository privacy hygiene", () => {
  it("tracks no local env, local media, or private key files", () => {
    const violations = trackedFiles().filter((file) => FORBIDDEN_FILENAMES.some((pat) => pat.test(file)));
    expect(violations).toEqual([]);
  });

  it("contains no absolute user paths, personal emails, or real credentials in tracked text files", () => {
    const violations: string[] = [];
    for (const file of trackedFiles()) {
      const buf = readFileSync(resolve(REPO_ROOT, file));
      // Skip binary assets (images, fonts, etc.).
      if (buf.includes(0)) continue;
      const text = buf.toString("utf8");
      for (const { name, pattern } of FORBIDDEN_CONTENT) {
        if (pattern.test(text)) {
          violations.push(`${file}: ${name}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
