// VER-004 T29, T30 and T32: Co-Host curation and inventory at 360x800.
import { expect, test as base, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { v7 as uuidv7 } from "uuid";

import {
  addGuestPass,
  closeSeedDb,
  query,
  resetAccessState,
  seedProfile,
  signInCoHost,
} from "../support/sessions";

const PREFIX = "E2E24";
const name = (suffix: string) => `${PREFIX} ${suffix}`;

// Every test fails on a page error or a console error it did not provoke.
const test = base.extend<{ provoke: (status: number) => void; errors: void }>({
  provoke: [
    async ({ page }, use) => {
      const seen: string[] = [];
      const expected: number[] = [];
      page.on("pageerror", (error) => seen.push(error.message));
      page.on("console", (message) => {
        if (message.type() !== "error") return;
        if (!expected.some((status) => message.text().includes(`status of ${status}`))) seen.push(message.text());
      });
      await use((status) => expected.push(status));
      expect(seen).toEqual([]);
    },
    { auto: true },
  ],
});

test.skip(({ viewport }) => viewport?.width !== 360, "360px suite: runs under mobile-360");

async function cleanCatalog() {
  await query("DELETE FROM cocktails WHERE name LIKE $1", [`${PREFIX}%`]);
  await query(
    "DELETE FROM stocked_bottles WHERE ingredient_id IN (SELECT id FROM canonical_ingredients WHERE name LIKE $1)",
    [`${PREFIX}%`],
  );
  await query("DELETE FROM canonical_ingredients WHERE name LIKE $1", [`${PREFIX}%`]);
}

test.beforeEach(async () => {
  await cleanCatalog();
  await resetAccessState();
});

test.afterAll(async () => {
  await cleanCatalog();
  await resetAccessState();
  await closeSeedDb();
});

async function seedIngredient(label: string, bottles: { brand: string; inStock?: boolean; note?: string }[] = []) {
  const id = uuidv7();
  await query("INSERT INTO canonical_ingredients (id, name, category) VALUES ($1, $2, 'spirit')", [id, name(label)]);
  const bottleIds: string[] = [];
  for (const bottle of bottles) {
    const bottleId = uuidv7();
    bottleIds.push(bottleId);
    await query("INSERT INTO stocked_bottles (id, ingredient_id, brand_name, in_stock, note) VALUES ($1,$2,$3,$4,$5)", [
      bottleId,
      id,
      bottle.brand,
      bottle.inStock ?? true,
      bottle.note ?? null,
    ]);
  }
  return { id, bottleIds };
}

async function seedCocktail(label: string, ingredientId: string) {
  const id = uuidv7();
  await query("INSERT INTO cocktails (id, name, preparation_steps) VALUES ($1, $2, ARRAY['Stir'])", [id, name(label)]);
  await query(
    "INSERT INTO recipe_items (id, cocktail_id, ingredient_id, quantity, unit, is_required, display_order) VALUES ($1,$2,$3,2,'oz',true,0)",
    [uuidv7(), id, ingredientId],
  );
  return id;
}

/** No horizontal overflow, and every visible control is a 44px touch target. */
async function assertLayout(page: Page) {
  const report = await page.evaluate(() => {
    const visible = (element: Element) => element.checkVisibility() && element.getBoundingClientRect().width > 0;
    const describe = (element: Element) => `${element.tagName} ${element.textContent?.trim().slice(0, 30)}`;
    const all = [...document.querySelectorAll("body *")].filter(visible);
    return {
      scrollWidth: document.documentElement.scrollWidth,
      overflowing: all.filter((element) => element.getBoundingClientRect().right > 360.5).map(describe),
      small: all
        .filter((element) => element.matches("a[href], button, select, textarea, input"))
        .filter((element) => {
          const box = element.getBoundingClientRect();
          return box.height < 43.5 || box.width < 43.5;
        })
        .map(describe),
    };
  });
  expect(report).toEqual({ scrollWidth: expect.any(Number), overflowing: [], small: [] });
  expect(report.scrollWidth).toBeLessThanOrEqual(360);
}

const draftKeys = (page: Page) =>
  page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("hb_draft:")));

async function pickIngredient(row: Locator, label: string) {
  await row.getByRole("button", { name: /(Choose|Change) ingredient/ }).click();
  await row.getByLabel("Search ingredients").fill(name(label));
  await row.getByRole("button", { name: name(label), exact: true }).click();
}

const card = (page: Page, label: string) =>
  page.getByRole("list", { name: "Cocktails" }).getByRole("listitem").filter({ hasText: name(label) });

test("both pages render nothing for anyone but a Co-Host", async ({ page, context }) => {
  const { id } = await seedIngredient("Secret Gin");
  await seedCocktail("Secret Martini", id);
  for (const path of ["/admin/cocktails", "/admin/inventory"]) {
    const anonymous = await page.request.get(path, { maxRedirects: 0 });
    expect([303, 307]).toContain(anonymous.status());
    expect(anonymous.headers().location).toContain("/gate");
    expect(await anonymous.text()).not.toContain(PREFIX);
  }
  await addGuestPass(context);
  for (const path of ["/admin/cocktails", "/admin/inventory"]) {
    const guest = await page.request.get(path, { maxRedirects: 0 });
    expect([303, 307]).toContain(guest.status());
    expect(await guest.text()).not.toContain(PREFIX);
  }
});

test("T29: pinned bottles, upload guard, gallery and the deletion dialog", async ({ page, context, provoke }) => {
  await signInCoHost(context);
  await seedIngredient("Vodka", [{ brand: "Grey Goose" }, { brand: "Titos" }]);
  await seedIngredient("Gin", [{ brand: "Beefeater" }]);
  await seedIngredient("Syrup");

  await page.goto("/admin/cocktails");
  await page.getByRole("button", { name: "New Cocktail" }).click();
  await expect(page.getByText("Save cocktail first to add photos")).toBeVisible();
  await page.getByLabel("Name").fill(name("Martini"));
  await page.getByRole("textbox", { name: "Step 1" }).fill("Stir with ice.");

  const row = page.getByRole("group", { name: "Ingredient 1" });
  const bottle = row.getByLabel("Pinned Stocked Bottle");
  await pickIngredient(row, "Vodka");
  await expect(bottle.locator("option")).toHaveText(["Any in-stock bottle (generic)", "Grey Goose", "Titos"]);
  await bottle.selectOption({ label: "Titos" });
  await pickIngredient(row, "Gin");
  await expect(bottle.locator("option")).toHaveText(["Any in-stock bottle (generic)", "Beefeater"]);
  await expect(bottle).toHaveValue("");
  await pickIngredient(row, "Syrup");
  await expect(bottle).toBeDisabled();
  await assertLayout(page);

  // Blank quantity is refused for a measured unit and accepted for an unmeasured one.
  await page.getByRole("button", { name: "Save cocktail" }).click();
  await expect(page.getByText(/Enter a quantity above 0/)).toBeVisible();
  await row.getByLabel("Unit").fill("top");
  await page.getByRole("button", { name: "Save cocktail" }).click();
  await expect(page.getByText("Cocktail saved.")).toBeVisible();
  expect(await draftKeys(page)).toEqual([]);

  // A 12 MB file never leaves the browser, and the unsaved edit survives.
  const uploads: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/photos")) uploads.push(request.url());
  });
  await page.getByLabel("Description").fill("Unsaved words");
  const picker = page.getByLabel("Add photos");
  await picker.setInputFiles({ name: "huge.jpg", mimeType: "image/jpeg", buffer: Buffer.alloc(12 * 1024 * 1024) });
  await expect(page.getByText("huge.jpg exceeds the 10 MB limit")).toBeVisible();
  expect(uploads).toEqual([]);
  await expect(page.getByLabel("Description")).toHaveValue("Unsaved words");

  // Backpressure: one request per tap, never an automatic retry.
  const image = await sharp({ create: { width: 600, height: 800, channels: 3, background: { r: 180, g: 90, b: 40 } } })
    .jpeg()
    .toBuffer();
  const file = (label: string) => ({ name: label, mimeType: "image/jpeg", buffer: image });
  provoke(503);
  await page.route("**/photos", (route) =>
    route.fulfill({
      status: 503,
      headers: { "Retry-After": "5" },
      json: { error: { code: "SERVICE_UNAVAILABLE", details: { reason: "image_pipeline_busy" } } },
    }),
  );
  await picker.setInputFiles(file("busy.jpg"));
  await expect(page.getByText("busy.jpg: Image processor busy — retry in 5s")).toBeVisible();
  await page.waitForTimeout(6000);
  expect(uploads).toHaveLength(1);
  await expect(page.getByLabel("Description")).toHaveValue("Unsaved words");
  await assertLayout(page);
  await page.unroute("**/photos");
  await page.getByRole("button", { name: "Retry" }).click();
  const gallery = page.getByRole("list", { name: "Gallery" }).getByRole("listitem");
  await expect(gallery).toHaveCount(1);

  // An oversized file does not stop its valid siblings.
  await picker.setInputFiles([
    { name: "huge.jpg", mimeType: "image/jpeg", buffer: Buffer.alloc(11 * 1024 * 1024) },
    file("two.jpg"),
    file("three.jpg"),
  ]);
  await expect(gallery).toHaveCount(3);
  await expect(page.getByText("3 / 20")).toBeVisible();
  await expect(gallery.nth(0).getByText("Hero Photo")).toBeVisible();

  await gallery.nth(1).getByLabel("Alt text for photo 2").fill("Second shot");
  await gallery.nth(1).getByRole("button", { name: "Save" }).click();
  await gallery.nth(1).getByRole("button", { name: "Set as Hero" }).click();
  await expect(gallery.nth(1).getByText("Hero Photo")).toBeVisible();
  await gallery.nth(1).getByRole("button", { name: "Move Earlier" }).click();
  await expect(gallery.nth(0).getByRole("img", { name: "Second shot" })).toBeVisible();
  await assertLayout(page);
  await gallery.nth(0).getByRole("button", { name: "Delete photo" }).click();
  await expect(gallery).toHaveCount(2);
  await expect(page.getByText("Hero Photo")).toHaveCount(1);
  const [hero] = await query<{ id: string }>(
    "SELECT p.id FROM cocktail_photos p JOIN cocktails c ON c.id = p.cocktail_id WHERE c.name = $1 AND p.is_hero",
    [name("Martini")],
  );
  await expect(gallery.filter({ hasText: "Hero Photo" }).getByRole("img")).toHaveAttribute("src", new RegExp(hero!.id));

  // A review arrives while the dialog is open.
  await page.getByRole("button", { name: "Back to list" }).click();
  await card(page, "Martini").getByRole("button", { name: "Delete" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("remove 0 review(s)");
  await expect(dialog).toContainText("2 photo(s)");
  await assertLayout(page);
  const [cocktail] = await query<{ id: string }>("SELECT id FROM cocktails WHERE name = $1", [name("Martini")]);
  const author = await seedProfile("Robin Reviewer", "e2e-reviewer@example.com");
  await query("INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars) VALUES ($1,$2,$3,8)", [
    uuidv7(),
    cocktail!.id,
    author,
  ]);
  provoke(409);
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  await expect(dialog).toContainText("New review activity detected! Updated count: 1 review(s).");
  await assertLayout(page);
  const confirmed = page.waitForResponse((response) => response.request().method() === "DELETE");
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  const response = await confirmed;
  expect(response.status()).toBe(200);
  expect(new URL(response.url()).search).toBe("?confirmDeleteReviews=true&expectedReviewCount=1");
  await expect(dialog).toHaveCount(0);
  await expect(card(page, "Martini")).toHaveCount(0);
});

test("T30: inventory toggles, last-bottle warning and reference conflicts", async ({ page, context, provoke }) => {
  await signInCoHost(context);
  const syrup = await seedIngredient("Syrup");
  await seedCocktail("Sweet One", syrup.id);
  const vodka = await seedIngredient("Vodka", [{ brand: "Grey Goose", note: "wheat-based" }]);

  await page.goto("/admin/inventory");
  await page.getByLabel("Search ingredients").fill(PREFIX);
  const item = (label: string) => page.getByRole("listitem", { name: name(label), exact: true });
  const toast = page.getByRole("status");

  await expect(item("Syrup").getByText("Direct", { exact: true })).toBeVisible();
  await item("Syrup").getByRole("button", { name: `${name("Syrup")}: Out of Stock` }).click();
  await expect(toast).toHaveText("Stock updated — 1 cocktail changed Makeable status.");
  await expect(item("Syrup").getByRole("button", { name: `${name("Syrup")}: In Stock` })).toBeVisible();

  const card = item("Vodka");
  await expect(card.getByText("Bottle-Derived")).toBeVisible();
  await expect(card.getByText("In Stock — 1 of 1 bottle")).toBeVisible();
  await expect(card.getByText("wheat-based")).toBeVisible();
  // Every change below shows from the mutation response alone: re-reading the ingredient fails.
  const reads: string[] = [];
  await page.route(/\/api\/v1\/ingredients\/[0-9a-f-]+$/, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    reads.push(route.request().url());
    return route.abort();
  });
  await card.getByRole("button", { name: "Grey Goose: In Stock" }).click();
  await expect(toast).toHaveText("Stock updated — 0 cocktails changed Makeable status.");
  await expect(card.getByText("Out of Stock — 0 of 1 bottle")).toBeVisible();
  await expect(card.getByRole("button", { name: "Grey Goose: Out of Stock" })).toBeVisible();

  // A bottle draft reopens after a reload, without a hydration error.
  await card.getByRole("button", { name: "Edit Grey Goose" }).click();
  await card.getByLabel("Note (optional)").fill("half finished");
  await page.reload();
  await expect(card.getByText("Restored unsaved draft")).toBeVisible();
  await expect(card.getByLabel("Note (optional)")).toHaveValue("half finished");
  await card.getByRole("button", { name: "Cancel" }).click();
  expect(await draftKeys(page)).toEqual([]);
  await page.getByLabel("Search ingredients").fill(PREFIX);
  await assertLayout(page);

  await card.getByRole("button", { name: "+ Add Stocked Bottle" }).click();
  await card.getByLabel("Brand name").fill("Titos");
  expect(await draftKeys(page)).toEqual([`hb_draft:inventory:new-bottle:${vodka.id}`]);
  await assertLayout(page);
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByText("In Stock — 1 of 2 bottles")).toBeVisible();
  expect(await draftKeys(page)).toEqual([]);

  await card.getByRole("button", { name: "Delete Titos" }).click();
  await expect(page.getByRole("dialog")).not.toContainText("last bottle");
  await page.getByRole("button", { name: "Delete bottle" }).click();
  await expect(toast).toHaveText("Bottle deleted.");

  await card.getByRole("button", { name: "Delete Grey Goose" }).click();
  await expect(page.getByRole("dialog")).toContainText(
    `Deleting the last bottle under ${name("Vodka")} will revert ${name("Vodka")} to direct tracking and default it to Out of Stock.`,
  );
  await assertLayout(page);
  await page.getByRole("button", { name: "Delete bottle" }).click();
  await expect(toast).toContainText("now tracked directly and Out of Stock");
  await expect(card.getByText("Direct", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: `${name("Vodka")}: Out of Stock` })).toBeVisible();
  expect(reads).toEqual([]);

  provoke(409);
  await item("Syrup").getByRole("button", { name: `Delete ${name("Syrup")}` }).click();
  await page.getByRole("button", { name: "Delete ingredient" }).click();
  await expect(item("Syrup").getByRole("link", { name: name("Sweet One") })).toHaveAttribute("href", "/admin/cocktails");
  await assertLayout(page);
});

test("T30: a draft survives a 401 and is wiped by a 403 and by sign-out", async ({ page, context, provoke }) => {
  await signInCoHost(context);
  provoke(401);
  provoke(403);
  const refuse = (status: number, code: string) =>
    page.route("**/api/v1/cocktails", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status, json: { error: { code } } })
        : route.fallback(),
    );
  const startDraft = async () => {
    await page.goto("/admin/cocktails");
    await page.getByRole("button", { name: "New Cocktail" }).click();
    await page.getByLabel("Name").fill(name("Draft"));
    await page.getByRole("textbox", { name: "Step 1" }).fill("Shake.");
    // Passes the client checks so the request is really sent.
    await page.getByLabel("Unit").fill("top");
    const gin = await seedIngredient("Draft Gin");
    await pickIngredient(page.getByRole("group", { name: "Ingredient 1" }), "Draft Gin");
    return gin;
  };

  await startDraft();
  await refuse(401, "COHOST_SESSION_EXPIRED");
  await page.getByRole("button", { name: "Save cocktail" }).click();
  await expect(page.getByText("Your Co-Host session expired.", { exact: false })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in with Google" })).toHaveAttribute(
    "href",
    "/auth/google/start?returnTo=%2Fadmin%2Fcocktails",
  );
  await assertLayout(page);

  await page.reload();
  await expect(page.getByText("Restored unsaved draft")).toBeVisible();
  await expect(page.getByLabel("Name")).toHaveValue(name("Draft"));
  await expect(page.getByRole("textbox", { name: "Step 1" })).toHaveValue("Shake.");
  await assertLayout(page);
  await page.getByRole("button", { name: "Discard draft" }).click();
  await expect(page.getByLabel("Name")).toHaveValue("");
  expect(await draftKeys(page)).toEqual([]);

  await cleanCatalog();
  await page.unroute("**/api/v1/cocktails");
  await startDraft();
  await page.evaluate(() => sessionStorage.setItem("hb_draft:inventory:new-ingredient", "{}"));
  await refuse(403, "FORBIDDEN_COHOST_REQUIRED");
  await page.getByRole("button", { name: "Save cocktail" }).click();
  await expect(page.getByText("no longer a Household Co-Host", { exact: false })).toBeVisible();
  expect(await draftKeys(page)).toEqual([]);
  await assertLayout(page);

  await cleanCatalog();
  await page.unroute("**/api/v1/cocktails");
  await startDraft();
  expect(await draftKeys(page)).toEqual(["hb_draft:cocktail:new"]);
  // /gate is the next document, on the same origin and tab, so it sees what sign-out left behind.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/gate$/);
  expect(await draftKeys(page)).toEqual([]);
});

test("T32: search and paging reach past the first page", async ({ page, context }) => {
  test.setTimeout(90_000);
  await signInCoHost(context);
  const number = (index: number) => String(index).padStart(3, "0");
  let last = "";
  for (let index = 1; index <= 110; index++) {
    last = (await seedIngredient(`Ingredient ${number(index)}`, index === 110 ? [{ brand: "Last Brand" }] : [])).id;
  }
  for (let index = 1; index <= 60; index++) await seedCocktail(`Cocktail ${number(index)}`, last);

  // Clearing a search on a freshly loaded page brings the full list back.
  for (const [path, label, term, cards] of [
    ["/admin/inventory", "Search ingredients", "Ingredient 007", "Ingredients"],
    ["/admin/cocktails", "Search cocktails", "Cocktail 007", "Cocktails"],
  ] as const) {
    await page.goto(path);
    const items = page.getByRole("list", { name: cards, exact: true }).locator(":scope > li");
    await expect(items).toHaveCount(50);
    await page.getByLabel(label).fill(name(term));
    await expect(items).toHaveCount(1);
    await page.getByLabel(label).fill("");
    await expect(items).toHaveCount(50);
  }

  await page.goto("/admin/inventory");
  await page.getByLabel("Search ingredients").fill(PREFIX);
  await expect(page.getByText("1–50 of 110")).toBeVisible();
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText("51–100 of 110")).toBeVisible();
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("listitem", { name: name("Ingredient 110") })).toBeVisible();
  await assertLayout(page);
  await page.getByLabel("Stock status").selectOption("true");
  await expect(page.getByRole("listitem", { name: name("Ingredient 110") })).toBeVisible();
  await expect(page.getByRole("list", { name: "Ingredients" }).getByRole("listitem", { name: /E2E24/ })).toHaveCount(1);
  await page.getByLabel("Category").selectOption("juice");
  await expect(page.getByText("No ingredients found.")).toBeVisible();

  await page.goto("/admin/cocktails");
  await page.getByLabel("Search cocktails").fill(PREFIX);
  await expect(page.getByText("1–50 of 60")).toBeVisible();
  await page.getByRole("button", { name: "Next" }).click();
  await expect(card(page, "Cocktail 060")).toBeVisible();
  await assertLayout(page);

  // The picker: by search, and by "Load more".
  await page.getByRole("button", { name: "New Cocktail" }).click();
  const row = page.getByRole("group", { name: "Ingredient 1" });
  await row.getByRole("button", { name: "Choose ingredient" }).click();
  await row.getByLabel("Search ingredients").fill(PREFIX);
  const results = row.getByRole("list", { name: "Ingredient results" }).getByRole("listitem");
  await expect(results).toHaveCount(50);
  await row.getByRole("button", { name: "Load more" }).click();
  await expect(results).toHaveCount(100);
  await row.getByRole("button", { name: "Load more" }).click();
  await expect(results).toHaveCount(110);
  await row.getByRole("button", { name: name("Ingredient 110"), exact: true }).click();
  await expect(row.getByLabel("Pinned Stocked Bottle").locator("option")).toHaveText([
    "Any in-stock bottle (generic)",
    "Last Brand",
  ]);
  await assertLayout(page);

  // An existing recipe reads its ingredient by id, though no list page holds it.
  await page.getByLabel("Name", { exact: true }).fill(name("Picked"));
  await page.getByRole("textbox", { name: "Step 1" }).fill("Stir.");
  await row.getByLabel("Unit").fill("top");
  await row.getByLabel("Pinned Stocked Bottle").selectOption({ label: "Last Brand" });
  await page.getByRole("button", { name: "Save cocktail" }).click();
  await expect(page.getByText("Cocktail saved.")).toBeVisible();
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.getByLabel("Search cocktails").fill(name("Picked"));
  await card(page, "Picked").getByRole("button", { name: "Edit" }).click();
  await expect(row.getByLabel("Pinned Stocked Bottle").locator("option:checked")).toHaveText("Last Brand");
});
