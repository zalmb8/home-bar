// VER-004 T27, T28 and T31 (STR-023): the Catalog Viewer and Cocktail Detail at 360x800.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import sharp from "sharp";
import { v7 as uuidv7 } from "uuid";

import {
  addGuestPass,
  closeSeedDb,
  ORIGIN,
  query,
  resetAccessState,
  seedDisplay,
  signInLockedGuest,
} from "../support/sessions";

test.skip(({ viewport }) => viewport?.width !== 360, "360px suite: runs under mobile-360");

const MAX_THUMB_BYTES = 150 * 1024;
const LONG_WORD = "Supercalifragilisticexpialidocious".repeat(2);

const mediaDirectories: string[] = [];

async function resetCatalog() {
  await query("DELETE FROM cocktails");
  await query("DELETE FROM stocked_bottles");
  await query("DELETE FROM canonical_ingredients");
}

async function ingredient(name: string, directInStock = true) {
  const id = uuidv7();
  await query("INSERT INTO canonical_ingredients (id, name, category, direct_in_stock) VALUES ($1, $2, 'other', $3)", [
    id,
    name,
    directInStock,
  ]);
  return id;
}

async function bottle(ingredientId: string, brand: string, inStock: boolean, note: string | null = null) {
  const id = uuidv7();
  await query("INSERT INTO stocked_bottles (id, ingredient_id, brand_name, in_stock, note) VALUES ($1, $2, $3, $4, $5)", [
    id,
    ingredientId,
    brand,
    inStock,
    note,
  ]);
  return id;
}

interface Item {
  ingredientId: string;
  pin?: string;
  quantity?: number | null;
  unit?: string;
  required?: boolean;
}

async function cocktail(
  name: string,
  items: Item[],
  extra: { description?: string; baseSpirit?: string; flavors?: string[]; tags?: string[] } = {},
) {
  const id = uuidv7();
  await query(
    `INSERT INTO cocktails (id, name, description, preparation_steps, base_spirit, flavor_profiles, tags)
     VALUES ($1, $2, $3, ARRAY['Stir with ice.', 'Strain.'], $4, $5, $6)`,
    [id, name, extra.description ?? null, extra.baseSpirit ?? null, extra.flavors ?? [], extra.tags ?? []],
  );
  for (const [order, item] of items.entries()) {
    await query(
      `INSERT INTO recipe_items (id, cocktail_id, ingredient_id, pinned_bottle_id, quantity, unit, is_required, display_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        uuidv7(),
        id,
        item.ingredientId,
        item.pin ?? null,
        item.quantity === undefined ? 1.5 : item.quantity,
        item.unit ?? "oz",
        item.required ?? true,
        order,
      ],
    );
  }
  return id;
}

/** Noise does not compress, so this is a photo near the 150 KB thumb ceiling. */
async function heavyWebp(width: number, height: number) {
  const image = sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } });
  for (let quality = 80; ; quality -= 5) {
    const body = await image.clone().webp({ quality }).toBuffer();
    if (body.length <= MAX_THUMB_BYTES) return body;
  }
}

async function photo(cocktailId: string, body: Buffer, order = 0) {
  const id = uuidv7();
  await query(
    `INSERT INTO cocktail_photos (id, cocktail_id, is_hero, display_order, thumb_width, thumb_height, thumb_byte_size,
       detail_width, detail_height, detail_byte_size, display_width, display_height, display_byte_size)
     VALUES ($1, $2, $3, $4, 480, 360, $5, 480, 360, $5, 480, 360, $5)`,
    [id, cocktailId, order === 0, order, body.length],
  );
  const directory = join(process.env.LOCAL_MEDIA_DIR!, "cocktails", cocktailId, id);
  mediaDirectories.push(directory);
  await mkdir(directory, { recursive: true });
  for (const variant of ["thumb", "detail", "display"]) await writeFile(join(directory, `${variant}.webp`), body);
  return id;
}

/** No horizontal overflow (the body clips it, so elements are measured too) and 44px controls. */
async function fitsPhone(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const widest = await page.evaluate(() =>
    Math.max(
      ...[...document.querySelectorAll("body *")]
        // The thumbnail rail scrolls inside its own box.
        .filter((element) => !element.closest('ul[aria-label="Photos"] li'))
        .map((element) => element.getBoundingClientRect().right),
    ),
  );
  expect(widest).toBeLessThanOrEqual(360);
  const controls = page.locator(
    "header a, main a, main button, main select, main summary, main input:not([type=hidden])",
  );
  for (const control of await controls.all()) {
    if (!(await control.isVisible())) continue;
    const box = (await control.boundingBox())!;
    expect(Math.round(box.height), await control.innerText()).toBeGreaterThanOrEqual(44);
    expect(Math.round(box.width), await control.innerText()).toBeGreaterThanOrEqual(44);
  }
}

const cards = (page: Page) => page.getByRole("list", { name: "Cocktails" }).getByRole("heading", { level: 2 });

const brokenImages = (page: Page) =>
  page.evaluate(() => [...document.images].filter((image) => image.complete && image.naturalWidth === 0).length);

/** Fails the test on any page error or console error. */
function watchProblems(page: Page) {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  return problems;
}

const guest = async (context: BrowserContext) => {
  await resetAccessState();
  await addGuestPass(context);
};

test.afterAll(async () => {
  await resetCatalog();
  await closeSeedDb();
  for (const directory of mediaDirectories) await rm(directory, { recursive: true, force: true });
});

test.describe("T27 viewer and detail", () => {
  const ids = { negroni: "", goose: "", mule: "" };

  test.beforeAll(async () => {
    await resetCatalog();
    const gin = await ingredient("Gin");
    await bottle(gin, "Beefeater London Dry", true, "classic juniper-forward");
    await bottle(gin, "Beefeater 24", false);
    const vodka = await ingredient("Vodka");
    const titos = await bottle(vodka, "Tito's", false, "corn-based");
    await bottle(vodka, "Grey Goose", true, "wheat-based");
    const vermouth = await ingredient("Sweet Vermouth");
    const peel = await ingredient("Orange Peel");
    ids.negroni = await cocktail(
      "Negroni",
      [{ ingredientId: gin }, { ingredientId: vermouth }, { ingredientId: peel, quantity: null, unit: "garnish", required: false }],
      { description: "Equal parts, stirred.", baseSpirit: "gin", flavors: ["bitter"], tags: ["classic"] },
    );
    const body = await heavyWebp(480, 360);
    await photo(ids.negroni, body);
    await photo(ids.negroni, body, 1);
    ids.goose = await cocktail(`${LONG_WORD} Martini`, [{ ingredientId: vodka }], { tags: [LONG_WORD.slice(0, 50)] });
    ids.mule = await cocktail("Titos Mule", [{ ingredientId: vodka, pin: titos }]);
  });

  test("shows Makeable cocktails, then all of them with what is missing", async ({ context, page }) => {
    const problems = watchProblems(page);
    await guest(context);
    await page.goto("/");
    await expect(cards(page)).toHaveText(["Negroni", `${LONG_WORD} Martini`]);
    await expect(page.getByText("Be the first to rate!").first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in with Google" })).toBeVisible();
    await fitsPhone(page);

    // 0-photo cards draw the placeholder and request nothing.
    const martini = page.getByRole("listitem").filter({ hasText: "Martini" }).first();
    await expect(martini.getByTestId("photo-placeholder")).toBeVisible();
    await expect(martini.locator("img")).toHaveCount(0);
    const hero = page.getByRole("img", { name: "Negroni" });
    await expect(hero).toHaveAttribute("width", "480");
    await expect(hero).toHaveAttribute("height", "360");
    expect(await brokenImages(page)).toBe(0);

    await page.getByRole("link", { name: "Show All Cocktails" }).click();
    await expect(cards(page)).toHaveCount(3);
    await expect(page.getByText("Missing: Tito's")).toBeVisible();
    await fitsPhone(page);
    expect(problems).toEqual([]);
  });

  test("searches by brand and by text", async ({ context, page }) => {
    await guest(context);
    await page.goto("/?brand=Beefeater");
    await expect(cards(page)).toHaveText(["Negroni"]);
    await expect(page.getByText("Beefeater London Dry · In Stock")).toBeVisible();
    await expect(page.getByText("Beefeater 24")).toHaveCount(0);
    await fitsPhone(page);

    await page.goto("/?brand=Beefeater&makeableOnly=false");
    await expect(page.getByText("Beefeater 24 · Out of Stock")).toBeVisible();
    await page.getByRole("link", { name: "Clear brand filter Beefeater" }).click();
    await expect(cards(page)).toHaveCount(3);
    await expect(page).toHaveURL(`${ORIGIN}/?makeableOnly=false`);

    await page.getByRole("searchbox").pressSequentially("mule", { delay: 30 });
    await expect(cards(page)).toHaveText(["Titos Mule"]);
    await expect(page.getByText("Tito's · Out of Stock · Pinned")).toHaveCount(0);
    await expect(page).toHaveURL(`${ORIGIN}/?makeableOnly=false&q=mule`);
    await expect(page.getByRole("searchbox")).toHaveValue("mule");

    await page.goto("/?q=Tito%27s&makeableOnly=false");
    await expect(page.getByText("Tito's · Out of Stock · Pinned")).toBeVisible();
  });

  test("offers a way out of both empty states", async ({ context, page }) => {
    await guest(context);
    await page.goto("/?q=Mule&offset=abc");
    await expect(page.getByText("No cocktails match your filters.")).toBeVisible();
    await fitsPhone(page);
    await page.getByRole("link", { name: "Search All Cocktails" }).click();
    await expect(cards(page)).toHaveText(["Titos Mule"]);
    await page.goto("/?q=nothing-like-this");
    await page.getByRole("link", { name: "Clear Filters" }).click();
    await expect(cards(page)).toHaveCount(2);
    await expect(page.getByRole("searchbox")).toHaveValue("");

    await query("UPDATE canonical_ingredients SET direct_in_stock = false");
    await query("UPDATE stocked_bottles SET in_stock = false WHERE in_stock RETURNING id");
    try {
      await page.goto("/");
      await expect(page.getByText("No cocktails are currently makeable")).toBeVisible();
      await fitsPhone(page);
      await page.getByRole("main").getByRole("link", { name: "Show All Cocktails" }).last().click();
      await expect(cards(page)).toHaveCount(3);
    } finally {
      await query("UPDATE canonical_ingredients SET direct_in_stock = true");
      await query("UPDATE stocked_bottles SET in_stock = true WHERE brand_name IN ('Beefeater London Dry', 'Grey Goose')");
    }
  });

  test("shows the deleted-cocktail and sign-in notices", async ({ context, page }) => {
    await guest(context);
    for (const path of [`/cocktails/${uuidv7()}`, "/cocktails/not-a-uuid", "/?notice=cocktail_unavailable"]) {
      await page.goto(path);
      await expect(page).toHaveURL(`${ORIGIN}/?notice=cocktail_unavailable`);
      await expect(page.getByRole("status")).toContainText("That cocktail is no longer available.");
      await expect(cards(page)).toHaveCount(2);
      await fitsPhone(page);
    }
    await page.getByRole("link", { name: "Dismiss" }).click();
    await expect(page.getByRole("status")).toHaveCount(0);
    await expect(page).toHaveURL(`${ORIGIN}/`);

    for (const path of ["/?authError=cancelled&makeableOnly=false", `/cocktails/${ids.negroni}?authError=cancelled`]) {
      await page.goto(path);
      await expect(page.getByRole("status")).toContainText("Sign-in was cancelled.");
      for (const link of [page.getByRole("link", { name: "Try again" }), page.getByRole("link", { name: "Sign in with Google" })]) {
        const returnTo = new URL((await link.getAttribute("href"))!, ORIGIN).searchParams.get("returnTo")!;
        expect(returnTo).not.toContain("authError");
        expect(returnTo).toBe(path.replace(/authError=cancelled&?/, "").replace(/\?$/, ""));
      }
      await fitsPhone(page);
    }
  });

  test("renders recipe, bottles, gallery and unavailable state on detail", async ({ context, page }) => {
    const problems = watchProblems(page);
    await guest(context);
    await page.goto(`/cocktails/${ids.negroni}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Negroni");
    await expect(page.getByText("On hand:")).toBeVisible();
    await expect(page.getByText("(classic juniper-forward)")).toBeVisible();
    await expect(page.getByText("Optional")).toBeVisible();
    await expect(page.getByText("Be the first to rate!")).toBeVisible();
    await expect(page.locator('[data-slot="cocktail-reviews"]')).toHaveCount(1);
    const active = page.getByRole("img", { name: "Negroni" });
    const first = await active.getAttribute("src");
    expect(first).toMatch(/\/detail$/);
    await expect(active).toHaveAttribute("width", "480");
    await page.getByRole("button", { name: "Next photo" }).click();
    await expect(active).not.toHaveAttribute("src", first!);
    await page.getByRole("button", { name: "Previous photo" }).click();
    await expect(active).toHaveAttribute("src", first!);
    await page.getByRole("button", { name: "Show photo 2 of 2" }).click();
    await expect(active).not.toHaveAttribute("src", first!);
    await fitsPhone(page);

    await page.goto(`/cocktails/${ids.mule}`);
    await expect(page.getByText("Currently Unavailable")).toBeVisible();
    await expect(page.getByText("Requires bottle:")).toBeVisible();
    await expect(page.getByText("(corn-based)")).toBeVisible();
    await expect(page.getByTestId("photo-placeholder")).toBeVisible();
    await expect(page.locator("main img")).toHaveCount(0);
    await fitsPhone(page);
    await page.getByRole("link", { name: "Back to Makeable Cocktails" }).click();
    await expect(cards(page)).toHaveCount(2);

    await page.goto(`/cocktails/${ids.goose}`);
    await expect(page.getByText("(wheat-based)")).toBeVisible();
    await fitsPhone(page);
    expect(problems).toEqual([]);
  });

  test("keeps both the search and the filter while the server is slow", async ({ context, page }) => {
    const problems = watchProblems(page);
    await guest(context);
    await page.goto("/");
    let hold = 1000;
    await page.route("**/*", async (route) => {
      if (route.request().headers()["rsc"]) await new Promise((resolve) => setTimeout(resolve, hold));
      // A superseded navigation is aborted by the page, so there may be nothing left to continue.
      await route.continue().catch(() => {});
    });
    const searchbox = page.getByRole("searchbox");
    const applied = (expected: Record<string, string>) =>
      expect.poll(() => Object.fromEntries(new URL(page.url()).searchParams)).toEqual(expected);

    // Tapped before the debounce fires.
    await searchbox.pressSequentially("mule");
    await page.getByRole("link", { name: "Show All Cocktails" }).click();
    await applied({ q: "mule", makeableOnly: "false" });
    await expect(cards(page)).toHaveText(["Titos Mule"]);

    // Tapped and sorted while the search request is still in flight.
    await page.getByText("Filters", { exact: true }).click();
    const sent = page.waitForRequest((request) => request.url().includes("q=negroni"));
    await searchbox.fill("negroni");
    await sent;
    await page.getByRole("link", { name: "classic", exact: true }).click();
    await page.getByRole("combobox", { name: "Sort" }).selectOption("-createdAt");
    await applied({ q: "negroni", makeableOnly: "false", tag: "classic", sort: "-createdAt" });
    await expect(cards(page)).toHaveText(["Negroni"]);
    await expect(searchbox).toHaveValue("negroni");

    // A card tapped before the debounce fires is not pulled back by the late search.
    hold = 0;
    await searchbox.pressSequentially("x");
    await page.getByRole("link", { name: /Negroni/ }).click();
    await expect(page).toHaveURL(`${ORIGIN}/cocktails/${ids.negroni}`);
    await page.waitForTimeout(600);
    await expect(page).toHaveURL(`${ORIGIN}/cocktails/${ids.negroni}`);
    expect(problems).toEqual([]);
  });

  test("sends visitors without access to the gate with no catalog data", async ({ context, page }) => {
    const refused: [string, () => Promise<unknown>][] = [
      ["anonymous", async () => {}],
      [
        "revoked Guest Pass",
        async () => {
          await addGuestPass(context);
          await query("UPDATE guest_access_policy SET access_epoch = access_epoch + 1 WHERE id = 1");
        },
      ],
      ["locked guest", () => signInLockedGuest(context)],
      ["paired display", () => seedDisplay("Kitchen", context)],
    ];
    for (const [who, arrive] of refused) {
      await context.clearCookies();
      await resetAccessState();
      await arrive();
      for (const path of ["/?makeableOnly=false", `/cocktails/${ids.negroni}`, "/cocktails/not-a-uuid"]) {
        for (const headers of [{}, { RSC: "1" }] as Record<string, string>[]) {
          const response = await context.request.get(path, { maxRedirects: 0, headers });
          const body = await response.text();
          // HTML is a real redirect; a flight payload is a 200 that carries the redirect.
          if (headers.RSC) {
            expect(response.status(), who).toBe(200);
            expect(body, who).toContain("NEXT_REDIRECT;replace;/gate;");
          } else {
            expect([303, 307], who).toContain(response.status());
            expect(response.headers().location, who).toBe("/gate");
          }
          expect(body, who).not.toMatch(/Negroni|Martini|Titos Mule|Beefeater|\/api\/v1\/media/);
        }
      }
    }
    // A paired display is refused by scope and keeps its cookie.
    await page.goto("/");
    await expect(page).toHaveURL(`${ORIGIN}/gate`);
    await expect(page.getByText("This browser is a paired display.")).toBeVisible();
    expect((await context.cookies()).map((cookie) => cookie.name)).toContain("hb_display");
  });
});

test("T28 the viewer paints within 2s on throttled 4G without shifting", async ({ browser }) => {
  test.setTimeout(120_000);
  await resetCatalog();
  const gin = await ingredient("Gin");
  const body = await heavyWebp(480, 360);
  expect(body.length).toBeGreaterThan(100 * 1024);
  for (let index = 0; index < 24; index += 1) {
    const id = await cocktail(`Drink ${String(index).padStart(2, "0")}`, [{ ingredientId: gin }], {
      description: "A stirred drink over ice.",
      baseSpirit: "gin",
    });
    await photo(id, body);
  }
  await resetAccessState();

  const paints: number[] = [];
  const shifts: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
    await addGuestPass(context);
    const page = await context.newPage();
    // Warms the script and style cache with a view that loads no photo.
    await page.goto(`${ORIGIN}/?q=nothing-like-this`, { waitUntil: "networkidle" });
    await page.addInitScript(() => {
      const seen = { lcp: 0, cls: 0, url: "" };
      Object.assign(window, { seen });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & { url: string })[]) {
          seen.lcp = entry.startTime;
          seen.url = entry.url;
        }
      }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
          if (!entry.hadRecentInput) seen.cls += entry.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    const session = await context.newCDPSession(page);
    await session.send("Network.enable");
    await session.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 150,
      downloadThroughput: 1_600_000 / 8,
      uploadThroughput: 750_000 / 8,
    });
    await page.goto(`${ORIGIN}/`, { waitUntil: "load", timeout: 30_000 });
    const images = page.locator("main img");
    await expect(images).toHaveCount(24);
    // `complete` is also true for a broken image, so the decoded width is checked.
    await expect
      .poll(() => images.first().evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0))
      .toBe(true);
    for (const index of [0, 1]) {
      await expect(images.nth(index)).toHaveAttribute("loading", "eager");
      await expect(images.nth(index)).toHaveAttribute("fetchpriority", "high");
      await expect(images.nth(index)).toHaveAttribute("width", "480");
      await expect(images.nth(index)).toHaveAttribute("height", "360");
    }
    await expect(images.nth(2)).toHaveAttribute("loading", "lazy");
    const seen = await page.evaluate(() => (window as unknown as { seen: { lcp: number; cls: number; url: string } }).seen);
    expect(seen.url).toContain("/api/v1/media/");
    paints.push(seen.lcp);
    shifts.push(seen.cls);
    await context.close();
  }
  console.log(`T28 LCP ms: ${paints.map(Math.round).join(", ")}; CLS: ${shifts.join(", ")}`);
  expect(paints.every((value) => value > 0)).toBe(true);
  expect([...paints].sort((a, b) => a - b)[1]).toBeLessThan(2000);
  expect(Math.max(...shifts)).toBeLessThan(0.05);
});

test("T31 pages through 60 cocktails and filters from the second page", async ({ context, page }) => {
  await resetCatalog();
  const gin = await ingredient("Gin");
  const names = Array.from({ length: 60 }, (_, index) => `Drink ${String(index).padStart(2, "0")}`);
  for (const [index, name] of names.entries()) {
    await cocktail(name, [{ ingredientId: gin }], {
      baseSpirit: index % 2 ? "gin" : "rum",
      flavors: [index % 3 ? "citrus" : "bitter"],
      tags: [index < 5 ? "classic" : "modern"],
    });
  }
  await guest(context);
  await page.goto("/");
  await expect(cards(page)).toHaveCount(50);
  const first = await cards(page).allTextContents();
  await expect(page.getByRole("link", { name: "Previous" })).toHaveCount(0);
  await page.getByRole("link", { name: "Next" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/?offset=50`);
  await expect(cards(page)).toHaveCount(10);
  expect([...first, ...(await cards(page).allTextContents())]).toEqual(names);
  await fitsPhone(page);

  await page.getByText("Filters", { exact: true }).click();
  const group = (name: string) => page.getByRole("group", { name }).getByRole("link");
  await expect(group("Base spirit")).toHaveText(["gin", "rum"]);
  await expect(group("Flavor")).toHaveText(["bitter", "citrus"]);
  await expect(group("Tags")).toHaveText(["classic", "modern"]);
  await fitsPhone(page);
  await group("Base spirit").filter({ hasText: "rum" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/?baseSpirit=rum`);
  await expect(cards(page)).toHaveCount(30);
  await group("Tags").filter({ hasText: "classic" }).click();
  await expect(cards(page)).toHaveText(["Drink 00", "Drink 02", "Drink 04"]);
  await page.getByRole("combobox", { name: "Sort" }).selectOption("-createdAt");
  await expect(cards(page)).toHaveText(["Drink 04", "Drink 02", "Drink 00"]);
  await expect(page).toHaveURL(`${ORIGIN}/?baseSpirit=rum&tag=classic&sort=-createdAt`);

  await page.goto("/?offset=50");
  await page.getByRole("link", { name: "Previous" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);
  // Raw extras, duplicates and mixed case are not copied into links, and the chip switches off.
  await page.goto(`/?baseSpirit=RUM&baseSpirit=rum&junk=x&tag=${"y".repeat(65)}`);
  await page.getByText("Filters (1 active)").click();
  await expect(group("Base spirit").filter({ hasText: "rum" })).toHaveAttribute("href", "/");
  await expect(group("Base spirit").filter({ hasText: "gin" })).toHaveAttribute("href", "/?baseSpirit=rum&baseSpirit=gin");

  await page.goto("/?offset=500");
  await expect(page).toHaveURL(`${ORIGIN}/`);
});
