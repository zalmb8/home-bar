// #385: the fanned teaser on /gate and the Gather & Deal unlock, at 360x800 and 1920x1080.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test, type Page } from "../support/e2e-test";
import sharp from "sharp";
import { v7 as uuidv7 } from "uuid";

import {
  closeSeedDb,
  houseCode,
  ORIGIN,
  query,
  resetAccessState,
  seedDisplay,
  seedProfile,
  signInLockedGuest,
} from "../support/sessions";

const OVERLAY = "gate-transition-overlay";
let gin = "";
let raters = 0;

async function resetCatalog() {
  await query(
    `INSERT INTO catalog_feature_settings (id, featured_cocktail_id, featured_note, show_favourites_shelf)
     VALUES (1, NULL, NULL, true)
     ON CONFLICT (id) DO UPDATE SET featured_cocktail_id = NULL, featured_note = NULL, show_favourites_shelf = true`,
  );
  await query("DELETE FROM cocktails");
  await query("DELETE FROM stocked_bottles");
  await query("DELETE FROM canonical_ingredients");
}

async function drink(name: string, { rating, photo }: { rating?: number; photo?: string } = {}) {
  const id = uuidv7();
  await query("INSERT INTO cocktails (id, name, preparation_steps, base_spirit) VALUES ($1, $2, ARRAY['Stir'], 'gin')", [
    id,
    name,
  ]);
  await query(
    `INSERT INTO recipe_items (id, cocktail_id, ingredient_id, quantity, unit, is_required, display_order)
     VALUES ($1, $2, $3, 1.5, 'oz', true, 0)`,
    [uuidv7(), id, gin],
  );
  if (rating !== undefined) {
    raters += 1;
    const author = await seedProfile(`Rater ${raters}`, `e2e-teaser-${raters}@example.com`);
    await query("INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars) VALUES ($1, $2, $3, $4)", [
      uuidv7(),
      id,
      author,
      rating * 2,
    ]);
  }
  if (photo) await addPhoto(id, photo);
  return id;
}

async function addPhoto(cocktailId: string, background: string) {
  const body = await sharp({ create: { width: 480, height: 360, channels: 3, background } }).webp().toBuffer();
  const id = uuidv7();
  await query(
    `INSERT INTO cocktail_photos (id, cocktail_id, is_hero, display_order, thumb_width, thumb_height, thumb_byte_size,
       detail_width, detail_height, detail_byte_size, display_width, display_height, display_byte_size)
     VALUES ($1, $2, true, 0, 480, 360, $3, 480, 360, $3, 480, 360, $3)`,
    [id, cocktailId, body.length],
  );
  const directory = join(process.env.LOCAL_MEDIA_DIR!, "cocktails", cocktailId, id);
  await mkdir(directory, { recursive: true });
  await Promise.all(["thumb", "detail", "display"].map((variant) => writeFile(join(directory, `${variant}.webp`), body)));
}

const feature = (id: string) => query("UPDATE catalog_feature_settings SET featured_cocktail_id = $1", [id]);

/** A featured drink without a photo among the favourites, plus a fourth favourite past the fan. */
async function seedShelf() {
  await feature(await drink("Amber Sour", { photo: "#b4561f" }));
  await drink("Basil Smash", { rating: 5, photo: "#3f7d45" });
  await drink("Cedar Fizz", { rating: 4.5 });
  await drink("Dusk Collins", { rating: 4, photo: "#4a3f8f" });
}

const fanCards = (page: Page) => page.getByTestId("gate-fan").getByRole("listitem");

/**
 * Remembers whether the flight overlay was ever mounted, and whether a card was ever dealt: only a
 * real handoff shimmers, while the safety timeout restores the page without one. The soft navigation
 * keeps the observer.
 */
const watchOverlay = (page: Page) =>
  page.addInitScript((id) => {
    new MutationObserver(() => {
      if (document.querySelector(`[data-testid="${id}"]`)) Object.assign(window, { sawOverlay: true });
      if (document.querySelector(".gate-shimmer")) Object.assign(window, { sawDeal: true });
    }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }, OVERLAY);
const saw = (page: Page, flag: "sawOverlay" | "sawDeal") =>
  page.evaluate((name) => Boolean((window as unknown as Record<string, boolean>)[name]), flag);

async function expectInsideViewport(page: Page) {
  const width = page.viewportSize()!.width;
  const report = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll("body *")]
      .filter((element) => element.checkVisibility())
      .map((element) => element.getBoundingClientRect())
      .filter((box) => box.width > 0);
    return {
      scrollWidth: document.documentElement.scrollWidth,
      left: Math.min(...boxes.map((box) => box.left)),
      right: Math.max(...boxes.map((box) => box.right)),
    };
  });
  expect(report.scrollWidth).toBeLessThanOrEqual(width);
  expect(report.left).toBeGreaterThanOrEqual(0);
  expect(report.right).toBeLessThanOrEqual(width);
}

async function unlock(page: Page) {
  await page.getByLabel("House Code").fill(await houseCode());
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);
}

let pageErrors: string[] = [];

test.beforeEach(async ({ page }) => {
  pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await resetCatalog();
  await resetAccessState();
  gin = uuidv7();
  await query("INSERT INTO canonical_ingredients (id, name, category, direct_in_stock) VALUES ($1, 'Gin', 'spirit', true)", [
    gin,
  ]);
  await watchOverlay(page);
});

test.afterEach(() => expect(pageErrors).toEqual([]));

test.afterAll(async () => {
  await resetCatalog();
  await resetAccessState();
  await closeSeedDb();
});

test("shelf: three fanned cards deal into the favourites shelf", async ({ page }) => {
  await seedShelf();
  const previews: number[] = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname.startsWith("/api/v1/media/gate-preview/")) previews.push(response.status());
  });

  await page.goto("/gate", { waitUntil: "networkidle" });
  await expect(fanCards(page)).toHaveCount(3);
  await expect(fanCards(page).first()).toContainText("Amber Sour");
  await expect(fanCards(page).first()).toContainText("Drink of the week");
  await expect(page.getByTestId("gate-fan").getByText("Drink of the week")).toHaveCount(1);
  await expect(page.getByTestId("gate-fan").locator("img")).toHaveCount(2);
  await expect(page.getByTestId("gate-fan").getByTestId("photo-placeholder")).toHaveCount(1);
  expect(previews).toEqual([200, 200]);
  await expectInsideViewport(page);

  await unlock(page);
  const slots = page.getByTestId("favourites-shelf").getByRole("listitem");
  await expect(slots).toHaveCount(4);
  await expect(page.getByTestId(OVERLAY)).toHaveCount(0);
  for (const slot of await slots.all()) await expect(slot).toHaveCSS("opacity", "1");
  await expect(page.getByRole("list", { name: "Drinks" })).toBeVisible();
  expect(await saw(page, "sawOverlay")).toBe(true);
  await expect.poll(() => saw(page, "sawDeal")).toBe(true);
});

test("spotlight: one centred card lands on the Cocktail of the week", async ({ page }) => {
  await feature(await drink("Amber Sour", { photo: "#b4561f" }));

  await page.goto("/gate", { waitUntil: "networkidle" });
  await expect(fanCards(page)).toHaveCount(1);
  await expect(fanCards(page)).toContainText("Drink of the week");
  const box = (await fanCards(page).boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - page.viewportSize()!.width / 2)).toBeLessThanOrEqual(1);
  await expectInsideViewport(page);

  await unlock(page);
  const spotlight = page.getByRole("article").filter({ hasText: "Cocktail of the week" });
  await expect(spotlight).toBeVisible();
  await expect(page.getByTestId(OVERLAY)).toHaveCount(0);
  await expect(spotlight.locator("..")).toHaveCSS("opacity", "1");
  expect(await saw(page, "sawOverlay")).toBe(true);
  await expect.poll(() => saw(page, "sawDeal")).toBe(true);
});

test("none: no fan and no flight", async ({ page }) => {
  await drink("Amber Sour", { rating: 5 });

  await page.goto("/gate", { waitUntil: "networkidle" });
  await expect(page.getByLabel("House Code")).toBeVisible();
  await expect(page.getByTestId("gate-fan")).toHaveCount(0);
  await unlock(page);
  await expect(page.getByRole("list", { name: "Drinks" })).toBeVisible();
  expect(await saw(page, "sawOverlay")).toBe(false);
});

test("a signed-in guest without a Guest Pass still sees the fan", async ({ page, context }) => {
  await seedShelf();
  await signInLockedGuest(context);

  await page.goto("/gate");
  await expect(fanCards(page)).toHaveCount(3);
  await expect(page.getByText("Signed in as Riley Guest.")).toBeVisible();
  await expect(page.getByLabel("House Code")).toBeVisible();
  await expectInsideViewport(page);
});

test("a paired display gets no fan", async ({ page, context }) => {
  await seedShelf();
  await seedDisplay("Kitchen Tablet", context);

  await page.goto("/gate");
  await expect(page.getByText("This browser is a paired display.")).toBeVisible();
  await expect(page.getByTestId("gate-fan")).toHaveCount(0);
});

test("reduced motion goes straight to the catalog", async ({ page }) => {
  await seedShelf();
  await page.emulateMedia({ reducedMotion: "reduce" });

  await page.goto("/gate");
  await expect(fanCards(page)).toHaveCount(3);
  await unlock(page);
  await expect(page.getByTestId("favourites-shelf")).toBeVisible();
  for (const slot of await page.getByTestId("favourites-shelf").getByRole("listitem").all()) {
    await expect(slot).toHaveCSS("opacity", "1");
  }
  expect(await saw(page, "sawOverlay")).toBe(false);
});

test("a failed preview falls back to the panel and is not retried", async ({ page }) => {
  await seedShelf();
  let requests = 0;
  await page.route("**/api/v1/media/gate-preview/*", (route) => {
    requests += 1;
    return route.fulfill({ status: 503 });
  });

  await page.goto("/gate", { waitUntil: "networkidle" });
  const fan = page.getByTestId("gate-fan");
  await expect(fan.getByTestId("photo-placeholder")).toHaveCount(3);
  await expect(fan.locator("img")).toHaveCount(0);
  await unlock(page);
  await expect(page.getByTestId("favourites-shelf")).toBeVisible();
  await expect(page.getByTestId(OVERLAY)).toHaveCount(0);
  expect(requests).toBe(2);
});
