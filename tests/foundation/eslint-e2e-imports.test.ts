import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const RULE_ID = "@typescript-eslint/no-restricted-imports";
const eslint = new ESLint({ cwd: fileURLToPath(new URL("../..", import.meta.url)) });

/** Lints `code` as if it lived at `filePath`, returning only this rule's messages. */
async function restrictedImports(code: string, filePath = "tests/foo.e2e.spec.ts") {
  const [result] = await eslint.lintText(code, { filePath });
  expect(result?.fatalErrorCount).toBe(0);
  return result!.messages.filter((message) => message.ruleId === RULE_ID);
}

describe("ESLint: E2E specs import test from tests/support/e2e-test.ts", { timeout: 30_000 }, () => {
  it.each([
    ["named", 'import { test } from "@playwright/test";'],
    ["aliased", 'import { test as base } from "@playwright/test";'],
    ["mixed with expect", 'import { expect, test } from "@playwright/test";'],
    ["default", 'import test from "@playwright/test";'],
    ["namespace", 'import * as playwright from "@playwright/test";'],
    ["re-export", 'export { test } from "@playwright/test";'],
  ])("rejects a %s runtime import from @playwright/test", async (_form, code) => {
    const messages = await restrictedImports(code);

    expect(messages).toHaveLength(1);
    expect(messages[0]!.severity).toBe(2);
    expect(messages[0]!.message).toContain("tests/support/e2e-test.ts");
  });

  it("applies to specs in nested test folders", async () => {
    expect(await restrictedImports('import { test } from "@playwright/test";', "tests/a/b/foo.e2e.spec.ts")).toHaveLength(1);
  });

  it.each([
    ["a type import of Page", 'import type { Page } from "@playwright/test";'],
    ["a type import of test", 'import type { test } from "@playwright/test";'],
    ["an inline type import of test", 'import { type test } from "@playwright/test";'],
    ["a runtime import of expect", 'import { expect } from "@playwright/test";'],
    ["the shared fixture", 'import { test, expect } from "../support/e2e-test";'],
  ])("allows %s", async (_form, code) => {
    expect(await restrictedImports(code)).toEqual([]);
  });

  it("allows the shared fixture module itself to import test", async () => {
    expect(await restrictedImports('import { test } from "@playwright/test";', "tests/support/e2e-test.ts")).toEqual([]);
  });
});
