import {
  addGuestPass,
  closeSeedDb,
  resetAccessState,
  seedFormerCoHostToken,
  signInCoHost,
  signInLockedGuest,
  ORIGIN,
} from "../support/sessions";
import { expect, test, type Page } from "../support/e2e-test";

test.beforeEach(resetAccessState);
test.afterAll(closeSeedDb);

const nav = (page: Page) => page.getByRole("navigation", { name: "Co-Host" });
const tabbar = (page: Page) => page.locator("[data-host-tabbar]");

const noOverflow = async (page: Page, width: number) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

const PLACES = [
  ["/admin/cocktails", "Drinks"],
  ["/admin/inventory", "Stock"],
  ["/admin/access", "Guests"],
  ["/admin/moderation", "Guests"],
  ["/admin/promotion", "TV"],
  ["/admin/displays", "TV"],
  ["/admin/settings", "Settings"],
  ["/admin/tokens", "Settings"],
  ["/admin/export", "Settings"],
] as const;

for (const width of [360, 390]) {
  test(`the five-tab bar marks each route's place at ${width}px`, async ({ context, page }) => {
    await page.setViewportSize({ width, height: 844 });
    await signInCoHost(context);
    for (const [path, place] of PLACES) {
      await page.goto(path);
      await expect(tabbar(page).getByRole("link")).toHaveText(["Drinks", "Stock", "Guests", "TV", "Settings"]);
      await expect(nav(page).locator('[aria-current="page"]')).toHaveText(place);
      // The one heading is in the header; the page body's own is hidden.
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await expect(page.locator("header").getByRole("heading", { level: 1 })).toBeVisible();
      expect((await page.locator("header").boundingBox())!.height).toBeLessThanOrEqual(52);
      await expect(page.locator("header").getByRole("link", { name: "Guest menu" })).toHaveAttribute("href", "/");
      await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(path === "/admin/settings" ? 1 : 0);
      for (const link of await tabbar(page).getByRole("link").all()) {
        expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await noOverflow(page, width);
    }
  });
}

test("the desktop bar holds the places and Sign out in one row", async ({ context, page }) => {
  await signInCoHost(context);
  for (const width of [768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/admin/tokens");
    await expect(tabbar(page)).toBeHidden();
    await expect(nav(page).getByRole("link")).toHaveCount(5);
    await expect(nav(page).locator('[aria-current="page"]')).toHaveText("Settings");
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(page.locator("main").getByRole("heading", { level: 1 })).toHaveText("API Tokens");
    await expect(page.locator("header").getByText("Home Bar")).toBeVisible();
    await expect(page.locator("header").getByRole("button", { name: "Sign out" })).toBeVisible();
    expect((await page.locator("header").boundingBox())!.height).toBeLessThanOrEqual(60);
    await noOverflow(page, width);
  }
});

test("Guests switches between Invite and Reviews, and Settings pages lead back", async ({ context, page }) => {
  await signInCoHost(context);
  await page.goto("/admin/access");
  const views = page.getByRole("navigation", { name: "Guests views" });
  await views.getByRole("link", { name: "Reviews" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/admin/moderation`);
  await expect(views.getByRole("link", { name: "Reviews" })).toHaveAttribute("aria-current", "true");
  await views.getByRole("link", { name: "Invite" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/admin/access`);

  await tabbar(page).getByRole("link", { name: "Settings" }).click();
  await expect(views).toHaveCount(0);
  await page.getByRole("navigation", { name: "Settings pages" }).getByRole("link", { name: "API Tokens" }).click();
  await page.locator("main").getByRole("link", { name: "Settings" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/admin/settings`);
});

test("Settings is Co-Host only", async ({ context, page }) => {
  await seedFormerCoHostToken("Hidden integration", "former@example.com");
  const blocked = async (destination: string) => {
    const response = await page.request.get("/admin/settings", { maxRedirects: 0 });
    expect(response.status()).toBe(307);
    expect(response.headers()["location"]).toBe(destination);
    expect(await response.text()).not.toContain("Full Household Lockdown");
  };
  await blocked("/gate");
  await addGuestPass(context);
  await blocked("/");
  await context.clearCookies();
  await signInLockedGuest(context);
  await blocked("/");
});

test("Settings links out, reports a failed sign-out, then signs out and clears drafts", async ({ context, page }) => {
  await signInCoHost(context);
  await page.goto("/admin/settings");
  for (const [name, href] of [
    ["API Tokens", "/admin/tokens"],
    ["Backup Export", "/admin/export"],
    ["View guest menu", "/"],
    ["Revoke all API Tokens", "/admin/tokens"],
    ["Revoke all displays", "/admin/displays"],
    ["Rotate the House Code", "/admin/access#rotate-code"],
  ] as const) {
    const link = page.locator("main").getByRole("link", { name, exact: true });
    await expect(link).toHaveAttribute("href", href);
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await noOverflow(page, 360);
  await page.evaluate(() => sessionStorage.setItem("hb_draft:test", "x"));

  await page.route("**/api/v1/auth/logout", (route) =>
    route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR" } } }),
  );
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("Sign out failed.");
  expect(await page.evaluate(() => Object.keys(sessionStorage))).toContain("hb_draft:test");
  await page.unroute("**/api/v1/auth/logout");

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/gate$/);
  expect(await page.evaluate(() => Object.keys(sessionStorage))).not.toContain("hb_draft:test");
});

test("editing a recipe hides the tab bar, leaving Save flush with the bottom", async ({ context, page }) => {
  await signInCoHost(context);
  await page.goto("/admin/cocktails");
  await expect(tabbar(page)).toBeVisible();
  await page.getByRole("button", { name: /^(New|Add) cocktail/i }).click();
  await expect(tabbar(page)).toBeHidden();
  const save = page.locator("[data-hide-host-tabbar]");
  const box = (await save.boundingBox())!;
  expect(Math.round(box.y + box.height)).toBe(page.viewportSize()!.height);
});

test("a larger default font keeps the tab bar rules in step with md", async ({ context, page }) => {
  await signInCoHost(context);
  const session = await context.newCDPSession(page);
  await session.send("Page.setFontSizes", { fontSizes: { standard: 20 } });
  // 800px is below 48rem at a 20px root size.
  await page.setViewportSize({ width: 800, height: 800 });
  await page.goto("/admin/cocktails");
  await expect(tabbar(page)).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingBottom)).not.toBe("auto");
  await page.getByRole("button", { name: "New cocktail" }).click();
  await expect(tabbar(page)).toBeHidden();
});

test("printing a host page leaves out the tab bar", async ({ context, page }) => {
  await signInCoHost(context);
  await page.goto("/admin/settings");
  await expect(tabbar(page)).toBeVisible();
  await page.emulateMedia({ media: "print" });
  await expect(tabbar(page)).toBeHidden();
});
