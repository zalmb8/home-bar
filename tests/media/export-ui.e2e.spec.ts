// VER-003 T26 (STR-017): the Co-Host backup export screen at 360x800.
import { execFileSync } from "node:child_process";

import { expect, test, type Page } from "../support/e2e-test";

import { closeSeedDb, query, signInCoHost } from "../support/sessions";

const BUTTON = "Download backup";

test.skip(({ viewport }) => viewport?.width !== 360, "360px suite: runs under mobile-360");

test.beforeAll(async () => {
  // Rows left by other suites name media this server's store does not hold, which would (rightly)
  // break a real export. `query` refuses any database not named as a test database.
  await query("DELETE FROM cocktail_photos");
  await query("UPDATE user_profiles SET avatar_hash16 = NULL");
});

test.afterAll(closeSeedDb);

test.beforeEach(async ({ context, page }) => {
  await signInCoHost(context);
  await page.goto("/admin/export");
  await expect(page.getByRole("button", { name: BUTTON })).toBeEnabled();
});

const noHorizontalScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

test("T26 warns, issues one POST for a double click and saves the archive", async ({ page }) => {
  await expect(page.getByRole("heading", { name: "This backup is private" })).toBeVisible();
  await expect(page.getByText("email addresses, House Codes")).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Co-Host" }).getByRole("link", { name: "Settings" }),
  ).toHaveAttribute("aria-current", "page");
  await noHorizontalScroll(page);
  for (const control of await page.locator("header a:visible, header button:visible, main button").all()) {
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }

  let posts = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/admin/export", async (route) => {
    posts += 1;
    await held;
    await route.continue();
  });
  const downloading = page.waitForEvent("download");
  const button = page.getByRole("button", { name: BUTTON });
  // Both clicks land before React can re-render the disabled state.
  await button.evaluate((element: HTMLButtonElement) => {
    element.click();
    element.click();
  });
  await expect(button).toBeDisabled();
  await expect(page.getByRole("status")).toHaveText("Preparing and streaming backup...");
  await noHorizontalScroll(page);
  release();

  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^home-bar-backup-.+Z\.tar\.gz$/);
  const names = execFileSync("tar", ["-tzf", await download.path()]).toString().trim().split("\n");
  expect([names[0], names.at(-1)]).toEqual(["data.json", "manifest.json"]);
  await expect(page.getByRole("status")).toHaveText("Backup downloaded.");
  await expect(button).toBeEnabled();
  expect(posts).toBe(1);
});

const failure = (status: number, code: string, details: object | null, retryAfter?: string) => ({
  status,
  headers: (retryAfter ? { "Retry-After": retryAfter } : {}) as Record<string, string>,
  json: { error: { code, message: "x", retryable: status !== 401, requestId: "req_e2e", details } },
});

const CASES = [
  {
    name: "429",
    reply: failure(429, "RATE_LIMITED", { retryAfterSeconds: 412, bucket: "admin_export" }, "412"),
    message: "Try again in 412 seconds.",
  },
  {
    name: "503",
    reply: failure(503, "SERVICE_UNAVAILABLE", { reason: "export_already_in_progress" }, "30"),
    message: "Another backup export is currently running. Retry in 30 seconds.",
  },
  { name: "401", reply: failure(401, "COHOST_SESSION_EXPIRED", null), message: "Session expired" },
  { name: "network", reply: null, message: "The download was interrupted." },
];

for (const { name, reply, message } of CASES) {
  test(`T26 reports a ${name} failure and re-enables the button`, async ({ page }) => {
    await page.route("**/api/v1/admin/export", (route) => (reply ? route.fulfill(reply) : route.abort()));
    const button = page.getByRole("button", { name: BUTTON });
    await button.click();
    await expect(page.getByRole("alert").filter({ hasText: message })).toBeVisible();
    await expect(button).toBeEnabled();
    await noHorizontalScroll(page);
  });
}
