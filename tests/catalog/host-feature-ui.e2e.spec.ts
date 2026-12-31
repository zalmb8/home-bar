// #351 at 360x800: the Co-Host "Featured on menu" bar and Sheet on /admin/cocktails.
import { expect, test, type Page } from "../support/e2e-test";

import { assertLayout, resetPromotion, seedCocktail } from "../promotion/support/admin-helpers";
import { addGuestPass, closeSeedDb, query, signInCoHost } from "../support/sessions";

test.skip(({ viewport }) => viewport?.width !== 360, "360px suite: runs under mobile-360");

const problems: string[] = [];

test.beforeEach(async ({ context, page }) => {
  await resetPromotion();
  await query("DELETE FROM catalog_feature_settings");
  problems.length = 0;
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  await signInCoHost(context);
});

test.afterAll(async () => {
  await resetPromotion();
  await query("DELETE FROM catalog_feature_settings");
  await closeSeedDb();
});

const bar = (page: Page) => page.getByRole("region", { name: "Featured on menu" });
const sheet = (page: Page) => page.getByRole("dialog", { name: "Featured on menu" });
const choice = (page: Page, name: string) =>
  sheet(page).getByRole("group", { name: "Cocktail choices" }).getByRole("button", { name: new RegExp(`^${name}`) });
const note = (page: Page) => sheet(page).getByLabel("Short host note (optional)");
const pinSwitch = (page: Page) => sheet(page).getByRole("switch", { name: "Also pin #1 on TV" });
const shelfSwitch = (page: Page) => sheet(page).getByRole("switch", { name: "Show auto Favourites shelf" });

async function openSheet(page: Page, trigger: "Change" | "Pick drink") {
  await bar(page).getByRole("button", { name: trigger }).click();
  await expect(sheet(page)).toBeVisible();
}

async function save(page: Page) {
  await sheet(page).getByRole("button", { name: "Save" }).click();
  await expect(sheet(page)).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: "Featured on menu saved." })).toBeVisible();
}

const settings = async () =>
  (
    await query<{ id: string | null; note: string | null; shelf: boolean }>(
      "SELECT featured_cocktail_id AS id, featured_note AS note, show_favourites_shelf AS shelf FROM catalog_feature_settings",
    )
  )[0];

const pins = () =>
  query<{ id: string; order: number }>(
    `SELECT cocktail_id AS id, pin_order AS "order" FROM promotion_cocktail_overrides
     WHERE override_type = 'pinned' ORDER BY pin_order`,
  );

/** Features a drink straight in the database, for tests that start from a saved state. */
const feature = (id: string) =>
  query(
    `INSERT INTO catalog_feature_settings (id, featured_cocktail_id) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET featured_cocktail_id = $1`,
    [id],
  );

test("picks a drink with a note and pins it first on TV", async ({ page }) => {
  const other = await seedCocktail("Alpha Sour");
  await query("INSERT INTO promotion_cocktail_overrides (cocktail_id, override_type, pin_order) VALUES ($1, 'pinned', 0)", [
    other,
  ]);
  const id = await seedCocktail("Bravo Spritz");
  await page.goto("/admin/cocktails");

  await expect(bar(page)).toContainText("No Cocktail of the week set · Auto favourites: On");
  await assertLayout(page);

  await openSheet(page, "Pick drink");
  await expect(note(page)).toBeDisabled();
  await expect(pinSwitch(page)).toBeDisabled();
  await expect(pinSwitch(page)).toHaveAttribute("aria-checked", "false");
  await expect(shelfSwitch(page)).toHaveAttribute("aria-checked", "true");
  await choice(page, "Bravo Spritz").click();
  await expect(choice(page, "Bravo Spritz")).toHaveAttribute("aria-pressed", "true");
  await note(page).fill("  <b>Bright</b> and fizzy  ");
  await expect(sheet(page)).toContainText("27 / 120");
  await pinSwitch(page).click();
  await assertLayout(page);
  await save(page);

  await expect(bar(page)).toContainText("Bravo Spritz");
  await expect(bar(page).getByText("<b>Bright</b> and fizzy", { exact: true })).toBeVisible();
  await expect(bar(page)).toContainText("Pinned #1 on TV · Auto favourites: On");
  await expect(bar(page).getByRole("button", { name: "Change" })).toBeFocused();
  await assertLayout(page);
  expect(await settings()).toEqual({ id, note: "<b>Bright</b> and fizzy", shelf: true });
  expect(await pins()).toEqual([
    { id, order: 0 },
    { id: other, order: 1 },
  ]);

  await openSheet(page, "Change");
  await expect(sheet(page)).toContainText("Already pinned #1 on TV");
  await expect(pinSwitch(page)).toHaveAttribute("aria-checked", "false");
  await expect(note(page)).toHaveValue("<b>Bright</b> and fizzy");
  // The saved note belongs to the saved drink, so it does not follow to another one.
  await choice(page, "Alpha Sour").click();
  await expect(note(page)).toHaveValue("");
  await choice(page, "Bravo Spritz").click();
  await expect(note(page)).toHaveValue("<b>Bright</b> and fizzy");
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toBeHidden();
  await expect(bar(page).getByRole("button", { name: "Change" })).toBeFocused();
  expect(problems).toEqual([]);
});

test("after browser Back, a shelf-only save keeps the drink and note", async ({ page }) => {
  const id = await seedCocktail("Alpha Sour");
  await page.goto("/admin/cocktails");
  await openSheet(page, "Pick drink");
  await choice(page, "Alpha Sour").click();
  await note(page).fill("Keep me");
  await save(page);

  // Client-side, so Back renders the page from the props it was first loaded with.
  await page.getByRole("link", { name: "Inventory", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/inventory$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/cocktails$/);

  await openSheet(page, "Change");
  await shelfSwitch(page).click();
  await save(page);
  expect(await settings()).toEqual({ id, note: "Keep me", shelf: false });
  expect(problems).toEqual([]);
});

test("the Sheet cannot open until the latest settings are read", async ({ page }) => {
  await feature(await seedCocktail("Alpha Sour"));
  await page.route("**/api/v1/catalog/feature", (route) =>
    route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE" } } }),
  );
  await page.goto("/admin/cocktails");
  await expect(bar(page).getByRole("alert")).toContainText("Couldn’t load the latest featured drink.");
  await expect(bar(page).getByRole("button", { name: "Change" })).toBeDisabled();

  await page.unroute("**/api/v1/catalog/feature");
  await bar(page).getByRole("button", { name: "Try again" }).click();
  await openSheet(page, "Change");
  expect(problems.filter((problem) => !problem.includes("status of 503"))).toEqual([]);
});

test("the button does nothing while the first read is pending", async ({ page }) => {
  await feature(await seedCocktail("Alpha Sour"));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/catalog/feature", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/admin/cocktails");

  const change = bar(page).getByRole("button", { name: "Change" });
  await expect(change).toHaveAttribute("aria-disabled", "true");
  // Hydrated, so only the pending read is holding the button back.
  await expect(change).toHaveJSProperty("disabled", false);
  // Forced, as Playwright would otherwise wait for the button to be enabled.
  await change.click({ force: true });
  await expect(sheet(page)).toBeHidden();

  release();
  await expect(change).not.toHaveAttribute("aria-disabled");
  await openSheet(page, "Change");
  expect(problems).toEqual([]);
});

test("an expired session with a Guest Pass keeps unsaved drafts", async ({ context, page }) => {
  await addGuestPass(context);
  await seedCocktail("Alpha Sour");
  await page.goto("/admin/cocktails");
  await openSheet(page, "Pick drink");
  await choice(page, "Alpha Sour").click();
  const draft = () => page.evaluate(() => sessionStorage.getItem("hb_draft:ingredient:new"));
  await page.evaluate(() => sessionStorage.setItem("hb_draft:ingredient:new", "unsaved"));
  await query("UPDATE user_sessions SET expires_at = NOW() - INTERVAL '1 minute'");
  const notice = page.getByText("Your Co-Host session expired.");

  const attempt = async (status: number) => {
    const answered = page.waitForResponse((response) => response.request().method() === "PUT");
    await sheet(page).getByRole("button", { name: "Save" }).click();
    expect((await answered).status()).toBe(status);
    await expect(sheet(page).getByRole("alert")).toContainText("Your session expired.");
    await page.keyboard.press("Escape");
    await expect(notice).toBeVisible();
    expect(await draft()).toBe("unsaved");
  };

  // The first refusal clears the identity cookie, so the next one is refused as a guest.
  await attempt(401);
  await openSheet(page, "Pick drink");
  await choice(page, "Alpha Sour").click();
  await attempt(403);
  await expect(page.getByText("no longer a Household Co-Host")).toBeHidden();
  expect(problems.filter((problem) => !/status of 40[13]/.test(problem))).toEqual([]);
});

test("a session that expired before the Sheet opened keeps unsaved drafts", async ({ context, page }) => {
  await addGuestPass(context);
  await seedCocktail("Alpha Sour");
  await page.goto("/admin/cocktails");
  await expect(bar(page).getByRole("button", { name: "Pick drink" })).not.toHaveAttribute("aria-disabled");
  const draft = () => page.evaluate(() => sessionStorage.getItem("hb_draft:ingredient:new"));
  await page.evaluate(() => sessionStorage.setItem("hb_draft:ingredient:new", "unsaved"));
  await query("UPDATE user_sessions SET expires_at = NOW() - INTERVAL '1 minute'");

  // The guest-readable picker list clears the dead cookie without ever answering 401.
  await openSheet(page, "Pick drink");
  await choice(page, "Alpha Sour").click();
  const attempt = async () => {
    const answered = page.waitForResponse((response) => response.request().method() === "PUT");
    await sheet(page).getByRole("button", { name: "Save" }).click();
    expect((await answered).status()).toBe(403);
  };

  // While the session cannot be checked, nothing is concluded from the refusal.
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE" } } }),
  );
  await attempt();
  await expect(sheet(page).getByRole("alert")).toHaveText("Something went wrong. Please try again.");
  expect(await draft()).toBe("unsaved");
  await page.unroute("**/api/v1/auth/session");

  await attempt();
  await expect(sheet(page).getByRole("alert")).toContainText("Your session expired.");
  await expect(page.getByText("Your Co-Host session expired.")).toBeVisible();
  await expect(page.getByText("no longer a Household Co-Host")).toBeHidden();
  expect(await draft()).toBe("unsaved");
  expect(problems.filter((problem) => !/status of (403|503)/.test(problem))).toEqual([]);
});

test("a drink without a Hero Photo cannot be pinned, but can be featured", async ({ page }) => {
  await seedCocktail("Alpha Sour");
  const id = await seedCocktail("Plain Punch", { photo: false });
  await page.goto("/admin/cocktails");
  await openSheet(page, "Pick drink");

  // A choice made for a drink with a photo does not carry over to one without.
  await choice(page, "Alpha Sour").click();
  await pinSwitch(page).click();
  await sheet(page).getByLabel("Find a cocktail").fill("punch");
  await expect(choice(page, "Alpha Sour")).toBeHidden();
  await expect(choice(page, "Plain Punch")).toContainText("No photo");
  await choice(page, "Plain Punch").click();
  await expect(pinSwitch(page)).toBeDisabled();
  await expect(pinSwitch(page)).toHaveAttribute("aria-checked", "false");
  await expect(sheet(page)).toContainText("Requires a Hero Photo for TV");
  await save(page);

  await expect(bar(page)).toContainText("Plain Punch");
  await expect(bar(page)).not.toContainText("Pinned #1 on TV");
  expect(await settings()).toEqual({ id, note: null, shelf: true });
  expect(await pins()).toEqual([]);
  expect(problems).toEqual([]);
});

test("turning the Favourites shelf off and clearing the drink both persist", async ({ page }) => {
  const id = await seedCocktail("Alpha Sour");
  await feature(id);
  await query("UPDATE catalog_feature_settings SET featured_note = 'Stays put'");
  await page.goto("/admin/cocktails");

  await openSheet(page, "Change");
  await shelfSwitch(page).click();
  await save(page);
  expect(await settings()).toEqual({ id, note: "Stays put", shelf: false });
  await page.reload();
  await expect(bar(page)).toContainText("Alpha Sour");
  await expect(bar(page)).toContainText("Auto favourites: Off");

  await openSheet(page, "Change");
  await note(page).fill("Going soon");
  await sheet(page).getByRole("button", { name: "Clear" }).click();
  await expect(note(page)).toHaveValue("");
  await expect(note(page)).toBeDisabled();
  await expect(sheet(page).getByLabel("Find a cocktail")).toBeFocused();
  await save(page);
  await page.reload();
  await expect(bar(page)).toContainText("No Cocktail of the week set · Auto favourites: Off");
  await expect(bar(page).getByRole("button", { name: "Pick drink" })).toBeVisible();
  expect(await settings()).toEqual({ id: null, note: null, shelf: false });
  expect(problems).toEqual([]);
});

test("warns when the featured drink is out of stock", async ({ page }) => {
  await feature(await seedCocktail("Alpha Sour", { inStock: false }));
  await page.goto("/admin/cocktails");
  await expect(bar(page)).toContainText("Not tonight · Out of stock — hidden from guests until restocked");
  await assertLayout(page);
  await openSheet(page, "Change");
  await expect(choice(page, "Alpha Sour")).toContainText("Not tonight");
  expect(problems).toEqual([]);
});

test("deleting the featured cocktail empties the bar", async ({ page }) => {
  await feature(await seedCocktail("Alpha Sour"));
  await page.goto("/admin/cocktails");
  await expect(bar(page)).toContainText("Alpha Sour");

  await page.getByRole("list", { name: "Cocktails" }).getByRole("button", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await expect(bar(page)).toContainText("No Cocktail of the week set");
  expect(problems).toEqual([]);
});

test("a failed save keeps the Sheet open and can be retried", async ({ page }) => {
  const id = await seedCocktail("Alpha Sour");
  await page.goto("/admin/cocktails");
  await openSheet(page, "Pick drink");
  await choice(page, "Alpha Sour").click();

  await page.route("**/api/v1/catalog/feature", (route) =>
    route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE" } } }),
  );
  await sheet(page).getByRole("button", { name: "Save" }).click();
  await expect(sheet(page).getByRole("alert")).toHaveText("Something went wrong. Please try again.");
  await expect(sheet(page).getByRole("button", { name: "Save" })).toBeEnabled();
  await page.unroute("**/api/v1/catalog/feature");

  // Dismissing after a failure re-reads the settings, and focus still returns to the trigger.
  const reread = page.waitForResponse("**/api/v1/catalog/feature");
  await page.keyboard.press("Escape");
  await reread;
  await expect(bar(page).getByRole("button", { name: "Pick drink" })).toBeFocused();
  await openSheet(page, "Pick drink");
  await choice(page, "Alpha Sour").click();
  await save(page);
  expect((await settings())!.id).toBe(id);
  // Only the refused request may have reached the console.
  expect(problems.filter((problem) => !problem.includes("status of 503"))).toEqual([]);
});
