// VER-004 T27-T32 at 360x800: the Catalog Viewer and Cocktail Detail (STR-023), then Co-Host
// curation and inventory (STR-024).
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type Request } from "../support/e2e-test";
import sharp from "sharp";
import { v7 as uuidv7 } from "uuid";

import {
  addGuestPass,
  closeSeedDb,
  ORIGIN,
  query,
  resetAccessState,
  seedDisplay,
  seedProfile,
  signInCoHost,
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

let heavy: Promise<Buffer> | undefined;

/** Noise does not compress, so this is a photo near the 150 KB thumb ceiling. Encoded once per file. */
const heavyPhoto = () => (heavy ??= heavyWebp(480, 360));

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
  await writeVariants(cocktailId, id, body);
  return id;
}

async function writeVariants(cocktailId: string, id: string, body: Buffer) {
  const directory = join(process.env.LOCAL_MEDIA_DIR!, "cocktails", cocktailId, id);
  mediaDirectories.push(directory);
  await mkdir(directory, { recursive: true });
  await Promise.all(["thumb", "detail", "display"].map((variant) => writeFile(join(directory, `${variant}.webp`), body)));
}

/** No horizontal overflow (the body clips it, so elements are measured too) and 44px controls. */
async function fitsPhone(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const widest = await page.evaluate(() =>
    Math.max(
      ...[...document.querySelectorAll("body *")]
        // Off-screen items scroll inside these rails; each rail itself is measured.
        .filter(
          (element) =>
            !element.closest(
              '[data-testid="photo-strip"] > *, [data-testid="favourites-shelf"] > *, [data-testid="quick-mood-chips"] > *',
            ),
        )
        .map((element) => element.getBoundingClientRect().right),
    ),
  );
  expect(widest).toBeLessThanOrEqual(360);
  const controls = page.locator(
    "header a, main a, main button, main select, main summary, main input:not([type=hidden]), dialog button",
  );
  for (const control of await controls.all()) {
    if (!(await control.isVisible())) continue;
    const box = (await control.boundingBox())!;
    expect(Math.round(box.height), await control.innerText()).toBeGreaterThanOrEqual(44);
    expect(Math.round(box.width), await control.innerText()).toBeGreaterThanOrEqual(44);
  }
}

const cards = (page: Page) => page.getByRole("list", { name: "Drinks" }).getByRole("heading", { level: 2 });

const sheet = (page: Page) => page.getByRole("dialog", { name: "Filter & sort" });
const filterButton = (page: Page) => page.getByRole("button", { name: /^Filter/ });
const openSheet = async (page: Page) => {
  await filterButton(page).click();
  await expect(sheet(page)).toBeVisible();
};
/** A facet chip; its accessible name is the value, then its live count. */
const chip = (page: Page, group: string, value: string) =>
  sheet(page).getByRole("group", { name: group }).getByRole("button", { name: new RegExp(`^${value}( \\d+)?$`) });
const showButton = (page: Page) => sheet(page).getByRole("button", { name: /^(Show|No matching)/ });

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

/** The colour of the pixel that `point` picks in a screenshot of `target`, given the image's size. */
async function screenshotPixel(target: Locator, point: (width: number, height: number) => [x: number, y: number]) {
  const { data, info } = await sharp(await target.screenshot()).raw().toBuffer({ resolveWithObject: true });
  const [x, y] = point(info.width, info.height);
  const start = (y * info.width + x) * info.channels;
  return [...data.subarray(start, start + 3)];
}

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
    const body = await heavyPhoto();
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
    // Two columns: the first two cards share a row.
    const rows = page.getByRole("list", { name: "Drinks" }).getByRole("listitem");
    const [left, right] = [await rows.nth(0).boundingBox(), await rows.nth(1).boundingBox()];
    expect(Math.round(right!.y)).toBe(Math.round(left!.y));
    expect(right!.x).toBeGreaterThan(left!.x + left!.width);
    await expect(page.getByRole("link", { name: "Ready to make (2)" })).toHaveAttribute("aria-current", "true");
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

    await page.getByRole("link", { name: "All drinks (3)" }).click();
    await expect(cards(page)).toHaveCount(3);
    await expect(page.getByText("Not tonight · Missing: Tito's")).toBeVisible();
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
    await expect(page.getByText("No drinks match your filters.")).toBeVisible();
    await fitsPhone(page);
    await page.getByRole("link", { name: "Search all drinks" }).click();
    await expect(cards(page)).toHaveText(["Titos Mule"]);
    await page.goto("/?q=nothing-like-this");
    await page.getByRole("link", { name: "Clear filters" }).click();
    await expect(cards(page)).toHaveCount(2);
    await expect(page.getByRole("searchbox")).toHaveValue("");

    await query("UPDATE canonical_ingredients SET direct_in_stock = false");
    await query("UPDATE stocked_bottles SET in_stock = false WHERE in_stock RETURNING id");
    try {
      await page.goto("/");
      await expect(page.getByText("No drinks are ready to make")).toBeVisible();
      await fitsPhone(page);
      await page.getByRole("main").getByRole("link", { name: "All drinks", exact: true }).click();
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
      await expect(page.getByRole("status")).toContainText("That drink is no longer available.");
      await expect(cards(page)).toHaveCount(2);
      await fitsPhone(page);
    }
    await page.getByRole("link", { name: "Dismiss" }).click();
    await expect(page.getByRole("status")).toHaveCount(0);
    await expect(page).toHaveURL(`${ORIGIN}/`);

    for (const path of ["/?authError=cancelled&makeableOnly=false", `/cocktails/${ids.negroni}?authError=cancelled`]) {
      await page.goto(path);
      await expect(page.getByRole("status")).toContainText("Sign-in was cancelled.");
      for (const link of [page.getByRole("link", { name: "Try again" }), page.getByRole("link", { name: "Sign in with Google", exact: true })]) {
        const returnTo = new URL((await link.getAttribute("href"))!, ORIGIN).searchParams.get("returnTo")!;
        expect(returnTo).not.toContain("authError");
        expect(returnTo).toBe(path.replace(/authError=cancelled&?/, "").replace(/\?$/, ""));
      }
      await fitsPhone(page);
    }
  });

  test("ends a Makeable drink with related drinks", async ({ context, page }) => {
    const [gin] = await query<{ id: string }>("SELECT id FROM canonical_ingredients WHERE name = 'Gin'");
    const gimlet = await cocktail("Gimlet", [{ ingredientId: gin!.id }], { baseSpirit: "gin" });
    try {
      await guest(context);
      // Without the API the back link trusts the card tap's mark, so this covers CatalogCardLink's guard.
      await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
      await page.goto(`/cocktails/${ids.negroni}`);
      const related = page.getByRole("region", { name: "Related drinks" });
      await expect(related.getByRole("heading", { level: 2 })).toHaveText(["Related drinks", "Gimlet"]);
      const reviews = (await page.locator('[data-slot="cocktail-reviews"]').boundingBox())!;
      expect((await related.boundingBox())!.y).toBeGreaterThanOrEqual(reviews.y + reviews.height);
      await fitsPhone(page);
      await related.getByRole("link", { name: /Gimlet/ }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Gimlet");
      // The back link leads to the catalog, not to the drink just left.
      await page.getByRole("link", { name: "Drinks", exact: true }).click();
      await expect(page).toHaveURL(`${ORIGIN}/`);
    } finally {
      await query("DELETE FROM cocktails WHERE id = $1", [gimlet]);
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
    await expect(page.getByText("Be the first to rate!")).toHaveCount(2);
    await expect(page.locator('[data-slot="cocktail-reviews"]')).toHaveCount(1);
    const slides = page.getByTestId("photo-strip").getByRole("img", { name: "Negroni" });
    await expect(slides).toHaveCount(2);
    await expect(slides.first()).toHaveAttribute("src", /\/detail$/);
    await expect(slides.first()).toHaveAttribute("width", "480");
    const dot = (n: number) => page.getByRole("button", { name: `Show photo ${n} of 2` });
    const showing = async (n: 1 | 2) => {
      await expect(dot(n)).toHaveAttribute("aria-current", "true");
      await expect(dot(3 - n)).not.toHaveAttribute("aria-current");
      await expect(slides.nth(n - 1)).toBeInViewport({ ratio: 0.9 });
      await expect(slides.nth(2 - n)).not.toBeInViewport({ ratio: 0.1 });
    };
    await showing(1);
    await page.getByRole("button", { name: "Next photo" }).click();
    await showing(2);
    await page.getByRole("button", { name: "Previous photo" }).click();
    await showing(1);
    await dot(2).click();
    await showing(2);
    // A swipe scrolls the strip natively; the dot follows.
    await page.getByTestId("photo-strip").hover();
    await page.mouse.wheel(-400, 0);
    await showing(1);
    await fitsPhone(page);

    await page.goto(`/cocktails/${ids.mule}`);
    const title = page.getByRole("heading", { level: 1 });
    const notice = page.getByRole("status").filter({ hasText: "Not tonight:" });
    await expect(notice).toHaveText("Not tonight: we're out of Tito's.");
    expect((await notice.boundingBox())!.y).toBeGreaterThan((await title.boundingBox())!.y);
    await expect(page.getByText("Currently Unavailable")).toHaveCount(0);
    await expect(page.getByText(/substitut|instead/i)).toHaveCount(0);
    const others = page.getByRole("region", { name: "Other drinks to try" });
    await expect(others.getByRole("heading", { level: 2 })).toHaveText([
      "Other drinks to try",
      // Shares the mule's vodka, so it ranks above the fill-in.
      `${LONG_WORD} Martini`,
      "Negroni",
    ]);
    await expect(page.getByText("Requires bottle:")).toBeVisible();
    await expect(page.getByText("(corn-based)")).toBeVisible();
    await expect(page.getByText("Out of stock", { exact: true })).toBeVisible();
    // No photo, so no empty box above the title (the related cards may draw their own).
    await expect(page.getByTestId("photo-strip")).toHaveCount(0);
    await expect(page.getByTestId("photo-placeholder")).toHaveCount(await others.getByTestId("photo-placeholder").count());
    await fitsPhone(page);
    await page.getByRole("link", { name: "Drinks", exact: true }).click();
    await expect(cards(page)).toHaveCount(2);

    await page.goto(`/cocktails/${ids.goose}`);
    await expect(page.getByText("(wheat-based)")).toBeVisible();
    await expect(page.getByTestId("photo-placeholder")).toHaveCount(0);
    // Nothing shares anything with it, so there is no related section.
    await expect(page.getByRole("region", { name: "Related drinks" })).toHaveCount(0);
    await fitsPhone(page);
    expect(problems).toEqual([]);
  });

  test("keeps both the search and the filter while the server is slow", async ({ context, page }) => {
    const problems = watchProblems(page);
    await guest(context);
    await page.goto("/");
    // RSC responses stay pending from stall() to release(), so the taps in the first two steps land before the server answers.
    let release = () => {};
    let held = Promise.resolve();
    const stall = () => {
      held = new Promise((resolve) => (release = resolve));
    };
    await page.route("**/*", async (route) => {
      if (route.request().headers()["rsc"]) await held;
      // A superseded navigation is aborted by the page, so there may be nothing left to continue.
      await route.continue().catch(() => {});
    });
    const searchbox = page.getByRole("searchbox");
    const applied = (expected: Record<string, string>) =>
      expect.poll(() => Object.fromEntries(new URL(page.url()).searchParams)).toEqual(expected);

    // Tapped before the debounce fires.
    stall();
    await searchbox.pressSequentially("mule");
    const tapped = page.waitForRequest((request) => request.url().includes("makeableOnly=false"));
    await page.getByRole("link", { name: /^All drinks/ }).click();
    await tapped;
    // Twice the 200ms debounce, so a search the tap failed to cancel is sent before any answer.
    await page.waitForTimeout(400);
    release();
    await applied({ q: "mule", makeableOnly: "false" });
    await expect(cards(page)).toHaveText(["Titos Mule"]);

    // Tapped and sorted while the search request is still in flight.
    stall();
    const sent = page.waitForRequest((request) => request.url().includes("q=negroni"));
    await searchbox.fill("negroni");
    await sent;
    await openSheet(page);
    await chip(page, "Tags", "classic").click();
    await sheet(page).getByRole("button", { name: "Newest" }).click();
    await showButton(page).click();
    release();
    await applied({ q: "negroni", makeableOnly: "false", tag: "classic", sort: "-createdAt" });
    await expect(cards(page)).toHaveText(["Negroni"]);
    await expect(searchbox).toHaveValue("negroni");

    // A card tapped before the debounce fires is not pulled back by the late search.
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
          // Without `_rsc`, Next 16 answers a flight request with a redirect that only adds it.
          const url = headers.RSC ? `${path}${path.includes("?") ? "&" : "?"}_rsc` : path;
          const response = await context.request.get(url, { maxRedirects: 0, headers });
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

test.describe("#351 featured drink, house favourites and quick flavor chips", () => {
  let gin = "";
  let empty = "";
  let raters = 0;

  const shelf = (page: Page) => page.getByTestId("favourites-shelf");
  const shelfNames = (page: Page) => shelf(page).getByRole("heading", { level: 3 });
  const chips = (page: Page) => page.getByTestId("quick-mood-chips").getByRole("link");
  const spotlight = (page: Page) => page.getByRole("article").filter({ hasText: "Cocktail of the week" });
  const allReady = (page: Page) => page.getByRole("heading", { level: 2, name: "All ready to make" });
  const eagerImages = (page: Page) => page.locator('main img[loading="eager"]');

  async function rate(cocktailId: string, rating: number, visibility = "visible") {
    raters += 1;
    const author = await seedProfile(`Rater ${raters}`, `e2e-rater-${raters}@example.com`);
    await query(
      "INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars, visibility) VALUES ($1, $2, $3, $4, $5)",
      [uuidv7(), cocktailId, author, rating * 2, visibility],
    );
  }

  const feature = (id: string | null, note: string | null = null) =>
    query("UPDATE catalog_feature_settings SET featured_cocktail_id = $1, featured_note = $2", [id, note]);

  const drink = (name: string, extra: Parameters<typeof cocktail>[2] = {}, ingredientId = gin) =>
    cocktail(name, [{ ingredientId }], extra);

  test.beforeEach(async ({ context }) => {
    await resetCatalog();
    await feature(null);
    gin = await ingredient("Gin");
    empty = await ingredient("Absinthe", false);
    await guest(context);
  });

  test("shows a plain grid until there is something to feature", async ({ page }) => {
    const first = await drink("Alpha");
    const second = await drink("Bravo");
    await drink("Charlie");
    for (const rated of [0, 2]) {
      if (rated === 2) {
        await rate(first, 5);
        await rate(second, 4);
      }
      await page.goto("/");
      await expect(cards(page)).toHaveText(["Alpha", "Bravo", "Charlie"]);
      await expect(shelf(page)).toHaveCount(0);
      await expect(spotlight(page)).toHaveCount(0);
      await expect(allReady(page)).toHaveCount(0);
      // No flavors or tags, so no chips either.
      await expect(page.getByTestId("quick-mood-chips")).toHaveCount(0);
      await fitsPhone(page);
    }
  });

  test("draws the spotlight card's focus ring over its photo panel", async ({ page }) => {
    await feature(await drink("Alpha"));
    await page.goto("/");
    const link = spotlight(page).getByRole("link");
    // Tabbing away and back makes the focus a keyboard one, so `:focus-visible` applies.
    await link.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    // The photo panel is on the left: 1px inside the left edge, and 1px inside the top edge above it.
    const edges = async () => [
      await screenshotPixel(link, (_, height) => [1, Math.floor(height / 2)]),
      await screenshotPixel(link, () => [50, 1]),
    ];
    // --color-accent; polled until the ring is painted.
    await expect.poll(edges).toEqual([
      [255, 154, 92],
      [255, 154, 92],
    ]);
  });

  test("spotlights the featured drink with its note as plain text", async ({ page }) => {
    const problems = watchProblems(page);
    await photo(await drink("Alpha"), await heavyPhoto());
    const featured = await drink("Bravo", { description: "Not shown while there is a note." });
    await photo(featured, await heavyPhoto());
    const other = await drink("Charlie");
    await photo(other, await heavyPhoto());
    const note = '<img src=x onerror="alert(1)"> Bright, sharp and cold.';
    await feature(featured, note);

    await page.goto("/", { waitUntil: "networkidle" });
    await expect(spotlight(page)).toContainText(note);
    await expect(spotlight(page)).not.toContainText("Not shown while");
    await expect(spotlight(page).getByRole("heading", { level: 2 })).toHaveText("Bravo");
    await expect(spotlight(page)).toContainText("Be the first to rate!");
    await expect(allReady(page)).toBeVisible();
    await expect(shelf(page)).toHaveCount(0);
    await expect(cards(page)).toHaveText(["Alpha", "Bravo", "Charlie"]);
    // Full width, and only the spotlight and the first grid card load eagerly.
    expect((await spotlight(page).boundingBox())!.width).toBe(328);
    await expect(eagerImages(page)).toHaveCount(2);
    await expect(spotlight(page).locator("img")).toHaveAttribute("loading", "eager");
    await expect(page.getByRole("img", { name: "Alpha" })).toHaveAttribute("loading", "eager");
    await fitsPhone(page);

    await spotlight(page).getByRole("link").click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Bravo");
    await page.getByRole("link", { name: "Drinks", exact: true }).click();
    await expect(page).toHaveURL(`${ORIGIN}/`);
    await expect(spotlight(page)).toBeVisible();
    expect(problems).toEqual([]);

    await feature(featured);
    await page.reload();
    await expect(spotlight(page)).toContainText("Not shown while there is a note.");
  });

  test("hides an out-of-stock featured drink but keeps it saved", async ({ page }) => {
    await drink("Alpha");
    const featured = await drink("Bravo", {}, empty);
    await feature(featured, "Back soon.");
    await page.goto("/");
    await expect(cards(page)).toHaveText(["Alpha"]);
    await expect(spotlight(page)).toHaveCount(0);
    await expect(allReady(page)).toHaveCount(0);
    await expect(page.getByText("Back soon.")).toHaveCount(0);
    expect(await query("SELECT featured_cocktail_id FROM catalog_feature_settings")).toEqual([
      { featured_cocktail_id: featured },
    ]);
  });

  test("shelves the house favourites, with the featured drink first", async ({ page }) => {
    const ids: Record<string, string> = {};
    for (const name of ["Alpha", "Bravo", "Charlie", "Delta", "Echo"]) ids[name] = await drink(name);
    ids.Zulu = await drink("Zulu", {}, empty);
    const body = await heavyPhoto();
    await photo(ids.Alpha!, body);
    await photo(ids.Charlie!, body);
    await photo(ids.Bravo!, body);
    await rate(ids.Alpha!, 4);
    await rate(ids.Bravo!, 4.5);
    await rate(ids.Charlie!, 5);
    await rate(ids.Zulu!, 5);
    // A hidden review counts for nothing.
    await rate(ids.Delta!, 5, "hidden");

    await page.goto("/");
    await expect(page.getByRole("region", { name: "House favourites" })).toBeVisible();
    await expect(shelfNames(page)).toHaveText(["Charlie", "Bravo", "Alpha"]);
    await expect(shelf(page).getByText("Drink of the week")).toHaveCount(0);

    await feature(ids.Bravo!, "Shown only on the spotlight.");
    await page.goto("/", { waitUntil: "networkidle" });
    await expect(page.getByRole("region", { name: "Featured & favourites" })).toBeVisible();
    await expect(shelfNames(page)).toHaveText(["Bravo", "Charlie", "Alpha"]);
    const first = shelf(page).getByRole("listitem").first();
    await expect(first).toContainText("Drink of the week");
    await expect(shelf(page).getByText("Drink of the week")).toHaveCount(1);
    expect((await first.boundingBox())!.width).toBe(148);
    await expect(allReady(page)).toBeVisible();
    await expect(cards(page)).toHaveText(["Alpha", "Bravo", "Charlie", "Delta", "Echo"]);
    // Both eager photos are the grid's first two; the shelf's wait.
    await expect(eagerImages(page)).toHaveCount(2);
    await expect(page.getByRole("list", { name: "Drinks" }).locator('img[loading="eager"]')).toHaveCount(2);
    await expect(shelf(page).locator("img")).toHaveCount(3);
    await fitsPhone(page);

    await first.getByRole("link").click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Bravo");
  });

  test("keeps the featured block to the default first page", async ({ page }) => {
    for (let n = 1; n <= 52; n++) {
      const id = await drink(`House ${String(n).padStart(2, "0")}`, { baseSpirit: "gin", flavors: ["sour"], tags: ["house"] });
      if (n <= 3) await rate(id, 5);
    }
    await page.goto("/");
    await expect(shelfNames(page)).toHaveCount(3);
    for (const path of [
      "/?q=House",
      "/?makeableOnly=false",
      "/?sort=-rating",
      "/?baseSpirit=gin",
      "/?tag=house",
      "/?flavorProfile=sour",
      "/?offset=50",
    ]) {
      await page.goto(path);
      await expect(cards(page).first()).toBeVisible();
      await expect(page).toHaveURL(`${ORIGIN}${path}`);
      await expect(shelf(page), path).toHaveCount(0);
      await expect(allReady(page), path).toHaveCount(0);
    }
  });

  test("filters by a flavor in one tap", async ({ page }) => {
    const problems = watchProblems(page);
    const flavors = [["sour"], ["sour", "bitter"], ["sour", "sweet"], ["sweet"], ["herbaceous"], ["smoky"], ["tropical"]];
    for (const [index, list] of flavors.entries()) await drink(`Drink ${index}`, { flavors: list, tags: ["house"] });
    await drink("Unmade", { flavors: ["bitter", "salty"] }, empty);

    await page.goto("/");
    await expect(chips(page)).toHaveText(["sour", "sweet", "bitter", "herbaceous", "smoky", "tropical"]);
    await fitsPhone(page);

    await chips(page).filter({ hasText: "sweet" }).click();
    await expect(page).toHaveURL(`${ORIGIN}/?flavorProfile=sweet`);
    await expect(cards(page)).toHaveText(["Drink 2", "Drink 3"]);
    await expect(filterButton(page)).toHaveText("Filter (1)");
    await expect(chips(page).filter({ hasText: "sweet" })).toHaveAttribute("aria-current", "true");
    await expect(chips(page)).toHaveCount(6);
    await fitsPhone(page);

    await chips(page).filter({ hasText: "sour" }).click();
    await expect(page).toHaveURL(`${ORIGIN}/?flavorProfile=sour`);
    await chips(page).filter({ hasText: "sour" }).click();
    await expect(page).toHaveURL(`${ORIGIN}/`);
    await expect(cards(page)).toHaveCount(7);
    await expect(filterButton(page)).toHaveText("Filter");

    await page.goto("/?sort=-createdAt");
    await chips(page).filter({ hasText: "sour" }).click();
    await expect(page).toHaveURL(`${ORIGIN}/?flavorProfile=sour&sort=-createdAt`);

    for (const path of ["/?tag=house", "/?q=Drink", "/?makeableOnly=false", "/?baseSpirit=gin"]) {
      await page.goto(path);
      await expect(filterButton(page)).toBeVisible();
      await expect(page.getByTestId("quick-mood-chips"), path).toHaveCount(0);
    }
    expect(problems).toEqual([]);
  });

  test("falls back to tag chips when there are too few flavors", async ({ page }) => {
    await drink("Alpha", { flavors: ["sour"], tags: ["classic", "brunch"] });
    await drink("Bravo", { flavors: ["sour"], tags: ["classic"] });

    await page.goto("/");
    await expect(chips(page)).toHaveText(["classic", "brunch"]);
    await chips(page).filter({ hasText: "brunch" }).click();
    await expect(page).toHaveURL(`${ORIGIN}/?tag=brunch`);
    await expect(cards(page)).toHaveText(["Alpha"]);
    await chips(page).filter({ hasText: "brunch" }).click();
    await expect(page).toHaveURL(`${ORIGIN}/`);

    await page.goto("/?flavorProfile=sour");
    await expect(filterButton(page)).toBeVisible();
    await expect(page.getByTestId("quick-mood-chips")).toHaveCount(0);
  });
});

test.describe("#399 the scroll-aware edge fade on horizontal strips", () => {
  const chipStrip = (page: Page) => page.getByTestId("quick-mood-chips");
  const shelfStrip = (page: Page) => page.getByTestId("favourites-shelf");

  /** Both strips overflow a 360px screen with this seed; the chips alone fit when there are only two. */
  async function seed(flavors = ["sour", "sweet", "bitter", "herbaceous", "smoky", "tropical"]) {
    await resetCatalog();
    await query("UPDATE catalog_feature_settings SET featured_cocktail_id = NULL, featured_note = NULL");
    const gin = await ingredient("Gin");
    const author = await seedProfile("Fade Rater", "e2e-fade-rater@example.com");
    for (const [index, flavor] of flavors.entries()) {
      const id = await cocktail(`Fade Drink ${index}`, [{ ingredientId: gin }], { flavors: [flavor] });
      if (index < 5) {
        await query("INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars) VALUES ($1, $2, $3, 10)", [
          uuidv7(),
          id,
          author,
        ]);
      }
    }
  }

  /** The two fade widths as computed, and whether a mask is applied at all. */
  const fade = (strip: Locator) =>
    strip.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        start: style.getPropertyValue("--scroll-fade-start"),
        end: style.getPropertyValue("--scroll-fade-end"),
        masked: style.maskImage.startsWith("linear-gradient"),
      };
    });

  const scrollTo = (strip: Locator, fraction: number) =>
    strip.evaluate((element, at) => {
      element.scrollLeft = (element.scrollWidth - element.clientWidth) * at;
    }, fraction);

  const overflow = (strip: Locator) => strip.evaluate((element) => element.scrollWidth - element.clientWidth);

  async function expectFadesByPosition(strip: Locator) {
    expect(await overflow(strip)).toBeGreaterThan(80);
    for (const [fraction, start, end] of [
      [0, "0px", "32px"],
      [0.5, "32px", "32px"],
      [1, "32px", "0px"],
      [0, "0px", "32px"],
    ] as const) {
      await scrollTo(strip, fraction);
      await expect.poll(() => fade(strip), `at ${fraction}`).toEqual({ start, end, masked: true });
    }
  }

  test.beforeEach(async ({ context }) => {
    await resetCatalog();
    await guest(context);
  });

  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    test(`fades only the edges with more beyond them (motion: ${reducedMotion})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion });
      await seed();
      await page.goto("/");
      await expectFadesByPosition(chipStrip(page));
      await expectFadesByPosition(shelfStrip(page));
      await fitsPhone(page);
    });
  }

  test("fades nothing when everything fits", async ({ page }) => {
    await seed(["sour", "sweet"]);
    await page.goto("/");
    expect(await overflow(chipStrip(page))).toBe(0);
    await expect.poll(() => fade(chipStrip(page))).toMatchObject({ start: "0px", end: "0px" });

    await seed();
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.goto("/");
    for (const strip of [chipStrip(page), shelfStrip(page)]) {
      expect(await overflow(strip)).toBe(0);
      await expect.poll(() => fade(strip)).toMatchObject({ start: "0px", end: "0px" });
    }
  });

  test("hides the scrollbar on a touch screen", async ({ page }) => {
    await seed();
    await page.goto("/");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    for (const strip of [chipStrip(page), shelfStrip(page)]) {
      await expect(strip).toHaveCSS("scrollbar-width", "none");
      await expect(strip).toHaveCSS("padding-bottom", "4px");
    }
  });

  test("keeps a thin scrollbar clear of the content for a mouse", async ({ browser, context: signedIn }) => {
    await seed();
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: false, isMobile: false });
    // Signing in again would reset the access state under the reviews just seeded.
    await context.addCookies(await signedIn.cookies());
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/`);
    for (const strip of [chipStrip(page), shelfStrip(page)]) {
      await expect(strip).toHaveCSS("scrollbar-width", "thin");
      await expect(strip).toHaveCSS("padding-bottom", "10px");
    }
    await expectFadesByPosition(chipStrip(page));
    await context.close();
  });

  test("draws a shelf card's focus ring over its photo panel", async ({ page }) => {
    await seed();
    await page.goto("/");
    const link = shelfStrip(page).getByRole("link").first();
    await shelfStrip(page).getByRole("link").nth(1).focus();
    await page.keyboard.press("Shift+Tab");
    await expect(link).toBeFocused();
    /** The colour 1px inside the card's top edge, where the photo panel is. */
    const topEdge = () => screenshotPixel(link, (width) => [Math.floor(width / 2), 1]);
    // --color-accent; polled until the ring is painted.
    await expect.poll(topEdge).toEqual([255, 154, 92]);
  });

  /** Focuses the link at `index` by keyboard. Load with `networkidle` first: the focus scroll needs hydration. */
  async function tabTo(page: Page, links: Locator, index: number) {
    await links.nth(1).focus();
    await page.keyboard.press("Shift+Tab");
    for (let step = 0; step < index; step++) await page.keyboard.press("Tab");
    await expect(links.nth(index)).toBeFocused();
  }

  test("still scrolls by wheel while an item has keyboard focus", async ({ page }) => {
    await seed();
    await page.goto("/", { waitUntil: "networkidle" });
    for (const strip of [chipStrip(page), shelfStrip(page)]) {
      await tabTo(page, strip.getByRole("link"), 0);
      const box = (await strip.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(150, 0);
      const position = () => strip.evaluate((element) => element.scrollLeft);
      await expect.poll(position).toBeGreaterThan(50);
      // A snap back would come after the wheel settles.
      await page.waitForTimeout(500);
      expect(await position()).toBeGreaterThan(50);
    }
  });

  test("opens a cut-off card clicked after keyboard focus", async ({ page }) => {
    await seed();
    await page.goto("/", { waitUntil: "networkidle" });
    const links = shelfStrip(page).getByRole("link");
    await tabTo(page, links, 3);
    // The card before the focused one that the left edge cuts through.
    let cut: { link: Locator; y: number; right: number } | undefined;
    for (const link of (await links.all()).slice(0, 3)) {
      const box = (await link.boundingBox())!;
      if (box.x < 0 && box.x + box.width > 4) cut = { link, y: box.y + box.height / 2, right: box.x + box.width };
    }
    expect(cut, "a card is cut off on the left").toBeDefined();
    const href = (await cut!.link.getAttribute("href"))!;
    await page.mouse.click(cut!.right / 2, cut!.y);
    await expect(page).toHaveURL(`${ORIGIN}${href}`);
  });

  test("never fades or clips a keyboard-focused item", async ({ page }) => {
    await seed();
    await page.goto("/", { waitUntil: "networkidle" });
    for (const strip of [chipStrip(page), shelfStrip(page)]) {
      const links = strip.getByRole("link");
      const count = await links.count();
      // Reach the first link by keyboard, so focus is visible from the start.
      await links.nth(1).focus();
      await page.keyboard.press("Shift+Tab");
      for (const [key, order] of [
        ["Tab", [...Array(count).keys()]],
        ["Shift+Tab", [...Array(count).keys()].reverse()],
      ] as const) {
        for (const [step, index] of order.entries()) {
          if (step > 0) await page.keyboard.press(key);
          const link = links.nth(index);
          await expect(link).toBeFocused();
          await expect(strip).toHaveCSS("mask-image", "none");
          // The nearer edge's margin; 4px is the chips' focus ring, outside the link.
          await expect
            .poll(async () => {
              const [box, frame] = await Promise.all([link.boundingBox(), strip.boundingBox()]);
              return Math.min(box!.x - frame!.x, frame!.x + frame!.width - (box!.x + box!.width));
            }, `${key} ${index}`)
            .toBeGreaterThanOrEqual(4);
        }
      }
      await links.first().blur();
      await expect.poll(() => fade(strip)).toMatchObject({ masked: true });
    }
  });
});

/** Loads `/` three times on throttled 4G: median LCP under 2s and no layout shift to speak of. */
async function measurePaint(browser: Browser, label: string, shelfCount: number) {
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
    const images = page.getByRole("list", { name: "Drinks" }).locator("img");
    await expect(images).toHaveCount(24);
    await expect(page.getByTestId("favourites-shelf").locator("img")).toHaveCount(shelfCount);
    // `complete` is also true for a broken image, so the decoded width is checked.
    for (const index of [0, 1]) {
      await expect
        .poll(() => images.nth(index).evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0))
        .toBe(true);
    }
    for (const index of [0, 1]) {
      await expect(images.nth(index)).toHaveAttribute("loading", "eager");
      await expect(images.nth(index)).toHaveAttribute("fetchpriority", "high");
      await expect(images.nth(index)).toHaveAttribute("width", "480");
      await expect(images.nth(index)).toHaveAttribute("height", "360");
    }
    await expect(images.nth(2)).toHaveAttribute("loading", "lazy");
    const seen = await page.evaluate(() => (window as unknown as { seen: { lcp: number; cls: number; url: string } }).seen);
    // The final LCP element is one of the grid's eager photos.
    const eager = await Promise.all([0, 1].map((index) => images.nth(index).evaluate((i: HTMLImageElement) => i.currentSrc)));
    expect(eager).toContain(seen.url);
    paints.push(seen.lcp);
    shifts.push(seen.cls);
    await context.close();
  }
  console.log(`T28 ${label} LCP ms: ${paints.map(Math.round).join(", ")}; CLS: ${shifts.join(", ")}`);
  expect(paints.every((value) => value > 0)).toBe(true);
  expect([...paints].sort((a, b) => a - b)[1]).toBeLessThan(2000);
  expect(Math.max(...shifts)).toBeLessThan(0.05);
}

test("T28 the viewer paints within 2s on throttled 4G without shifting", async ({ browser }) => {
  test.setTimeout(120_000);
  await resetCatalog();
  const gin = await ingredient("Gin");
  const body = await heavyPhoto();
  expect(body.length).toBeGreaterThan(100 * 1024);
  const drinks = Array.from({ length: 24 }, (_, index) => ({
    id: uuidv7(),
    name: `Drink ${String(index).padStart(2, "0")}`,
    photoId: uuidv7(),
  }));
  const drinkIds = drinks.map((drink) => drink.id);
  await query(
    `INSERT INTO cocktails (id, name, description, preparation_steps, base_spirit)
     SELECT id, name, 'A stirred drink over ice.', ARRAY['Stir with ice.', 'Strain.'], 'gin'
     FROM unnest($1::uuid[], $2::text[]) AS drink(id, name)`,
    [drinkIds, drinks.map((drink) => drink.name)],
  );
  await query(
    `INSERT INTO recipe_items (id, cocktail_id, ingredient_id, quantity, unit, is_required, display_order)
     SELECT id, cocktail_id, $3, 1.5, 'oz', true, 0 FROM unnest($1::uuid[], $2::uuid[]) AS item(id, cocktail_id)`,
    [drinks.map(() => uuidv7()), drinkIds, gin],
  );
  await query(
    `INSERT INTO cocktail_photos (id, cocktail_id, is_hero, display_order, thumb_width, thumb_height, thumb_byte_size,
       detail_width, detail_height, detail_byte_size, display_width, display_height, display_byte_size)
     SELECT id, cocktail_id, true, 0, 480, 360, $3, 480, 360, $3, 480, 360, $3
     FROM unnest($1::uuid[], $2::uuid[]) AS photo(id, cocktail_id)`,
    [drinks.map((drink) => drink.photoId), drinkIds, body.length],
  );
  await Promise.all(drinks.map((drink) => writeVariants(drink.id, drink.photoId, body)));
  await resetAccessState();

  await measurePaint(browser, "plain grid", 0);

  // Eight rated drinks from further down the list put the shelf above the same 24 drinks.
  const shelved = drinkIds.slice(10, 18);
  for (const [index, id] of shelved.entries()) {
    const author = await seedProfile(`Rater ${index}`, `e2e-t28-rater-${index}@example.com`);
    await query("INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars) VALUES ($1, $2, $3, 10)", [
      uuidv7(),
      id,
      author,
    ]);
  }
  await measurePaint(browser, "shelf", shelved.length);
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
  // The controls stay at the top of the viewport while the list scrolls under them.
  const controls = page.getByRole("search").locator("xpath=../..");
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect(Math.round((await controls.boundingBox())!.y)).toBe(0);
  await expect(filterButton(page)).toBeInViewport();
  await expect(page.getByRole("link", { name: "Previous" })).toHaveCount(0);
  await page.getByRole("link", { name: "Next" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/?offset=50`);
  await expect(cards(page)).toHaveCount(10);
  expect([...first, ...(await cards(page).allTextContents())]).toEqual(names);
  await fitsPhone(page);

  await openSheet(page);
  const group = (name: string) => sheet(page).getByRole("group", { name }).getByRole("button");
  await expect(group("Base spirit")).toHaveText(["gin 30", "rum 30"]);
  await expect(group("Flavor")).toHaveText(["bitter 20", "citrus 40"]);
  await expect(group("Tags")).toHaveText(["classic 5", "modern 55"]);
  await expect(showButton(page)).toHaveText("Show 60 drinks");
  await fitsPhone(page);

  // Counts are live: a group ignores its own selection and narrows the others.
  await chip(page, "Base spirit", "rum").click();
  await expect(showButton(page)).toHaveText("Show 30 drinks");
  await expect(group("Base spirit")).toHaveText(["gin 30", "rum 30"]);
  await expect(group("Tags")).toHaveText(["classic 3", "modern 27"]);
  await chip(page, "Tags", "classic").click();
  await expect(showButton(page)).toHaveText("Show 3 drinks");
  await expect(group("Base spirit")).toHaveText(["gin 2", "rum 3"]);
  // Nothing is applied yet.
  await expect(page).toHaveURL(`${ORIGIN}/?offset=50`);

  await sheet(page).getByRole("button", { name: "Clear" }).click();
  await expect(showButton(page)).toHaveText("Show 60 drinks");
  await expect(chip(page, "Base spirit", "rum")).toHaveAttribute("aria-pressed", "false");

  // Closing discards the draft and returns focus to Filter.
  await chip(page, "Base spirit", "gin").click();
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toHaveCount(0);
  await expect(filterButton(page)).toBeFocused();
  await expect(page).toHaveURL(`${ORIGIN}/?offset=50`);

  await openSheet(page);
  await expect(chip(page, "Base spirit", "gin")).toHaveAttribute("aria-pressed", "false");
  await chip(page, "Base spirit", "rum").click();
  await chip(page, "Tags", "classic").click();
  await sheet(page).getByRole("button", { name: "Newest" }).click();
  await showButton(page).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(filterButton(page)).toBeFocused();
  await expect(filterButton(page)).toHaveText("Filter (3)");
  await expect(cards(page)).toHaveText(["Drink 04", "Drink 02", "Drink 00"]);
  await expect(page).toHaveURL(`${ORIGIN}/?baseSpirit=rum&tag=classic&sort=-createdAt`);
  await expect(page.getByRole("link", { name: "All drinks (3)" })).toBeVisible();

  await page.goto("/?offset=50");
  await page.getByRole("link", { name: "Previous" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);
  // Raw extras, duplicates and mixed case are not copied into links, and the chip switches off.
  await page.goto(`/?baseSpirit=RUM&baseSpirit=rum&junk=x&tag=${"y".repeat(65)}`);
  await expect(filterButton(page)).toHaveText("Filter (1)");
  await openSheet(page);
  await expect(chip(page, "Base spirit", "rum")).toHaveAttribute("aria-pressed", "true");
  await chip(page, "Base spirit", "rum").click();
  await showButton(page).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);

  // A value nothing has: it stays switchable, and others that would match nothing cannot be chosen.
  await page.goto("/?baseSpirit=mezcal&q=Drink+0");
  await openSheet(page);
  await expect(showButton(page)).toHaveText("No matching drinks");
  await expect(showButton(page)).toBeDisabled();
  await expect(chip(page, "Base spirit", "mezcal")).toBeEnabled();
  await expect(chip(page, "Tags", "classic")).toBeDisabled();
  await chip(page, "Base spirit", "mezcal").click();
  await expect(showButton(page)).toHaveText("Show 10 drinks");
  await expect(chip(page, "Tags", "classic")).toBeEnabled();
  await fitsPhone(page);

  // A failed count request does not trap the guest.
  await page.route("**/api/v1/cocktails/facets?**", (route) => route.abort());
  await chip(page, "Tags", "classic").click();
  await expect(sheet(page).getByRole("status")).toContainText("Couldn't update the counts.");
  await expect(showButton(page)).toHaveText("Show drinks");
  await showButton(page).click();
  await expect(cards(page)).toHaveCount(5);
  await page.unroute("**/api/v1/cocktails/facets?**");

  // A lost session goes to the gate.
  await openSheet(page);
  await page.route("**/api/v1/cocktails/facets?**", (route) =>
    route.fulfill({ status: 401, json: { error: { code: "UNAUTHENTICATED" } } }),
  );
  await context.clearCookies();
  await chip(page, "Tags", "modern").click();
  await expect(page).toHaveURL(`${ORIGIN}/gate`);
  await addGuestPass(context);

  await page.goto("/?q=Drink+00");
  await openSheet(page);
  await expect(showButton(page)).toHaveText("Show 1 drink");

  await page.goto("/?offset=500");
  await expect(page).toHaveURL(`${ORIGIN}/`);
});

test.describe("T29, T30 and T32 Co-Host curation and inventory", () => {
  const PREFIX = "E2E24";
  const name = (suffix: string) => `${PREFIX} ${suffix}`;

  // Every Co-Host test fails on a page error or a console error it did not provoke.
  const coHostTest = test.extend<{ provoke: (failure: number | `net::${string}`) => void; errors: void }>({
    provoke: [
      async ({ page }, use) => {
        const seen: string[] = [];
        const expected: string[] = [];
        page.on("pageerror", (error) => seen.push(error.message));
        page.on("console", (message) => {
          if (message.type() !== "error") return;
          if (!expected.some((text) => message.text().includes(text))) seen.push(message.text());
        });
        await use((failure) => expected.push(typeof failure === "number" ? `status of ${failure}` : failure));
        expect(seen).toEqual([]);
      },
      { auto: true },
    ],
  });

  coHostTest.beforeEach(async () => {
    await resetCatalog();
    await resetAccessState();
  });

  coHostTest.afterAll(async () => {
    await resetCatalog();
    await resetAccessState();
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

  /** `Ingredient 001`..`110` (the last with a bottle) and `Cocktail 001`..`060` made from the last one. */
  async function seedManyRows() {
    const label = (kind: string, index: number) => name(`${kind} ${String(index + 1).padStart(3, "0")}`);
    const ingredientIds = Array.from({ length: 110 }, () => uuidv7());
    const cocktailIds = Array.from({ length: 60 }, () => uuidv7());
    const last = ingredientIds.at(-1)!;
    await query(
      `INSERT INTO canonical_ingredients (id, name, category)
       SELECT id, name, 'spirit' FROM unnest($1::uuid[], $2::text[]) AS ingredient(id, name)`,
      [ingredientIds, ingredientIds.map((_, index) => label("Ingredient", index))],
    );
    await query("INSERT INTO stocked_bottles (id, ingredient_id, brand_name, in_stock) VALUES ($1, $2, 'Last Brand', true)", [
      uuidv7(),
      last,
    ]);
    await query(
      `INSERT INTO cocktails (id, name, preparation_steps)
       SELECT id, name, ARRAY['Stir'] FROM unnest($1::uuid[], $2::text[]) AS cocktail(id, name)`,
      [cocktailIds, cocktailIds.map((_, index) => label("Cocktail", index))],
    );
    await query(
      `INSERT INTO recipe_items (id, cocktail_id, ingredient_id, quantity, unit, is_required, display_order)
       SELECT id, cocktail_id, $3, 2, 'oz', true, 0 FROM unnest($1::uuid[], $2::uuid[]) AS item(id, cocktail_id)`,
      [cocktailIds.map(() => uuidv7()), cocktailIds, last],
    );
  }

  /** No horizontal overflow, and every visible control is a 44px touch target. */
  async function assertLayout(page: Page) {
    const report = await page.evaluate(() => {
      const visible = (element: Element) => element.checkVisibility() && element.getBoundingClientRect().width > 0;
      const describe = (element: Element) => `${element.tagName} ${element.textContent?.trim().slice(0, 30)}`;
      const all = [...document.querySelectorAll("body *")].filter(visible);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        overflowing: all
          // Chips scroll inside their strip; the strip itself is measured.
          .filter((element) => !element.parentElement?.closest("[data-scroll-strip]"))
          .filter((element) => element.getBoundingClientRect().right > 360.5)
          .map(describe),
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

  /** The recipe item Sheet. */
  const recipeSheet = (page: Page) => page.getByRole("dialog");
  const unitField = (sheet: Locator) => sheet.getByRole("textbox", { name: "Unit" });
  const ingredientRow = (page: Page, position: number) =>
    page.getByRole("group", { name: `Ingredient ${position}`, exact: true });

  /** Searches in an open picker and takes the result, which leaves the Sheet at its amount step. */
  async function pickIngredient(sheet: Locator, label: string) {
    await sheet.getByLabel("Search ingredients").fill(name(label));
    await sheet.getByRole("button", { name: name(label), exact: true }).click();
  }

  async function addIngredient(page: Page, label: string, unit?: string) {
    await page.getByRole("button", { name: "+ Add ingredient" }).click();
    const sheet = recipeSheet(page);
    await pickIngredient(sheet, label);
    if (unit) await unitField(sheet).fill(unit);
    await sheet.getByRole("button", { name: "Done" }).click();
    await expect(sheet).toHaveCount(0);
  }

  async function changeIngredient(sheet: Locator, label: string) {
    await sheet.getByRole("button", { name: "Change ingredient" }).click();
    await pickIngredient(sheet, label);
  }

  const openDetails = (page: Page) => page.getByRole("button", { name: /^Details & tags/ }).click();
  const managePhotos = (page: Page) => page.getByRole("button", { name: "Manage photos" }).click();

  /**
   * Types a search and waits for its filtered response. Where every seeded row matches the term, the
   * unfiltered list looks the same, and the debounced search would still be pending: it can then undo
   * a later page change, or overwrite a later edit with older rows.
   */
  async function search(page: Page, box: Locator, list: "ingredients" | "cocktails", term: string) {
    const answered = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === `/api/v1/${list}` && url.searchParams.get("q") === term && response.ok();
    });
    await box.fill(term);
    await (await answered).finished();
  }

  const card = (page: Page, label: string) =>
    page.getByRole("list", { name: "Cocktails" }).getByRole("listitem").filter({ hasText: name(label) });

  coHostTest("both pages render nothing for anyone but a Co-Host", async ({ page, context }) => {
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

  coHostTest("#93 a retried photo upload reuses its Idempotency-Key and adds one tile", async ({
    page,
    context,
    provoke,
  }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    await seedCocktail("Retry", gin.id);
    await page.goto("/admin/cocktails");
    await card(page, "Retry").getByRole("button", { name: "Edit" }).click();
    await managePhotos(page);

    const keys: (string | undefined)[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/photos")) {
        keys.push(request.headers()["idempotency-key"]);
      }
    });
    const buffer = await sharp({ create: { width: 600, height: 800, channels: 3, background: { r: 40, g: 90, b: 180 } } })
      .jpeg()
      .toBuffer();
    const file = { name: "lost.jpg", mimeType: "image/jpeg", buffer };
    const gallery = page.getByRole("list", { name: "Gallery" }).getByRole("listitem");
    const retry = page.getByRole("button", { name: "Retry" });

    // The server stores the photo, but the response never arrives.
    provoke("net::ERR_FAILED");
    await page.route("**/photos", async (route) => {
      expect((await route.fetch()).status()).toBe(201);
      await route.abort();
    });
    await page.getByLabel("Add photos").setInputFiles(file);
    await expect(page.getByText("lost.jpg: Could not reach the server.", { exact: false })).toBeVisible();
    await expect(gallery).toHaveCount(1);
    await page.unroute("**/photos");
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(page.getByLabel("Add photos")).toBeEnabled();
    await expect(gallery).toHaveCount(1);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^[\x21-\x7e]{1,128}$/);
    expect(keys[1]).toBe(keys[0]);

    // So is an upload the server gave up reading, though it answers 400.
    for (const reason of ["upload_timeout", "upload_aborted"]) {
      provoke(400);
      await page.route("**/photos", (route) =>
        route.fulfill({ status: 400, json: { error: { code: "BAD_REQUEST", details: { reason } } } }),
      );
      const sent = keys.length;
      await page.getByLabel("Add photos").setInputFiles(file);
      await expect(retry).toHaveCount(1);
      provoke(400);
      await retry.click();
      await expect.poll(() => keys.length).toBe(sent + 2);
      await expect(retry).toHaveCount(1);
      expect(keys[sent + 1]).toBe(keys[sent]);
      await page.unroute("**/photos");
    }

    // A server error is retryable too, a refusal is not, and picking the file again is a new upload.
    for (const [status, retries] of [[500, 1], [409, 0]] as const) {
      provoke(status);
      await page.route("**/photos", (route) => route.fulfill({ status, json: { error: { code: "X" } } }));
      await page.getByLabel("Add photos").setInputFiles(file);
      await expect(page.getByRole("alert").filter({ hasText: "lost.jpg" })).toBeVisible();
      await expect(retry).toHaveCount(retries);
      await page.unroute("**/photos");
    }
    // The replayed pair shares one key; every other pick has its own.
    expect(new Set(keys).size).toBe(5);
  });

  coHostTest("#93 an amount with more than 3 decimals is flagged before it is sent", async ({ page, context }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    await seedCocktail("Fine", gin.id);
    await page.goto("/admin/cocktails");
    await card(page, "Fine").getByRole("button", { name: "Edit" }).click();
    let saves = 0;
    page.on("request", (request) => {
      if (request.method() === "PUT") saves += 1;
    });
    await page.getByRole("group", { name: "Ingredient 1" }).getByRole("button").click();
    const sheet = page.getByRole("dialog");
    await sheet.getByLabel("Quantity").fill("1.2345");
    await sheet.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(page.getByText("Use at most 3 decimal places").first()).toBeVisible();
    await assertLayout(page);
    expect(saves).toBe(0);
  });

  coHostTest("T29: pinned bottles, upload guard, gallery and the deletion dialog", async ({ page, context, provoke }) => {
    await signInCoHost(context);
    await seedIngredient("Vodka", [{ brand: "Grey Goose" }, { brand: "Titos" }]);
    await seedIngredient("Gin", [{ brand: "Beefeater" }]);
    await seedIngredient("Syrup");

    await page.goto("/admin/cocktails");
    await page.getByRole("button", { name: "New cocktail" }).click();
    await expect(page.getByText("Save drink first to add photos")).toBeVisible();
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(page.getByText("Enter a name", { exact: true })).toBeVisible();
    await expect(page.getByText("Add at least one step", { exact: true })).toBeVisible();
    await expect(page.getByText("Add at least one ingredient", { exact: true })).toBeVisible();
    const addIngredient = page.getByRole("button", { name: "+ Add ingredient" });
    await expect(addIngredient).toHaveAccessibleDescription("Add at least one ingredient");
    await expect(addIngredient).toHaveClass(/border-danger-border!/);
    // The first bad field takes focus, and each has a jump of its own.
    await expect(page.getByLabel("Name")).toBeFocused();
    await expect(page.getByLabel("Name")).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByLabel("Name")).toHaveClass(/border-danger-border/);
    const jumps = page.getByRole("navigation", { name: "Fields to fix" });
    await expect(jumps.getByRole("button")).toHaveText(["Name", "Ingredients", "Steps"]);
    await jumps.getByRole("button", { name: "Steps" }).click();
    await expect(page.getByRole("textbox", { name: "Step 1" })).toBeFocused();
    await assertLayout(page);
    await page.getByLabel("Name").fill(name("Martini"));
    await page.getByRole("textbox", { name: "Step 1" }).fill("Stir with ice.");
    await expect(jumps.getByRole("button")).toHaveText(["Ingredients"]);

    const sheet = recipeSheet(page);
    const bottle = sheet.getByLabel("Specific bottle");
    await page.getByRole("button", { name: "+ Add ingredient" }).click();
    await expect(sheet.getByLabel("Search ingredients")).toBeFocused();
    await assertLayout(page);
    await pickIngredient(sheet, "Vodka");
    await expect(bottle.locator("option")).toHaveText(["Any in-stock bottle (generic)", "Grey Goose", "Titos"]);
    await bottle.selectOption({ label: "Titos" });
    await changeIngredient(sheet, "Gin");
    await expect(bottle.locator("option")).toHaveText(["Any in-stock bottle (generic)", "Beefeater"]);
    await expect(bottle).toHaveValue("");
    await changeIngredient(sheet, "Syrup");
    await expect(bottle).toHaveCount(0);
    await assertLayout(page);
    await sheet.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("button", { name: "+ Add ingredient" })).toBeFocused();

    // Blank quantity is refused for a measured unit and accepted for an unmeasured one.
    const row = ingredientRow(page, 1);
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(row.getByText(/Enter a quantity above 0/)).toBeVisible();
    await expect(row.getByRole("button")).toBeFocused();
    await row.getByRole("button").click();
    await expect(sheet.getByLabel("Quantity")).toHaveAttribute("aria-invalid", "true");
    await unitField(sheet).fill(" ");
    await sheet.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(row.getByText(/Enter a unit/)).toBeVisible();
    await row.getByRole("button").click();
    await sheet.getByLabel("Quantity").fill("2");
    await sheet.getByRole("button", { name: "top", exact: true }).click();
    await expect(sheet.getByLabel("Quantity")).toHaveCount(0);
    await assertLayout(page);
    await sheet.getByRole("button", { name: "Done" }).click();
    await expect(row).toContainText("Top");
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(page.getByText("Cocktail saved.")).toBeVisible();
    await expect(jumps).toHaveCount(0);
    expect(await draftKeys(page)).toEqual([]);
    await managePhotos(page);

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
    // A fake clock from here on, so a retry scheduled by the refusal can be run without a real wait.
    await page.clock.install();
    await page.route("**/photos", (route) =>
      route.fulfill({
        status: 503,
        headers: { "Retry-After": "5" },
        json: { error: { code: "SERVICE_UNAVAILABLE", details: { reason: "image_pipeline_busy" } } },
      }),
    );
    await picker.setInputFiles(file("busy.jpg"));
    await expect(page.getByText("busy.jpg: Image processor busy — retry in 5s")).toBeVisible();
    // 6s in 100ms steps: the page runs between steps, so a countdown or chained retry can set its next timer.
    for (let step = 0; step < 60; step += 1) await page.clock.runFor(100);
    // Request events arrive in order, so once this one is seen any retry sent before it has been counted.
    const flushed = page.waitForRequest((request) => request.url().endsWith("/robots.txt"));
    await page.evaluate(() => fetch("/robots.txt"));
    await flushed;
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
    await expect(page.getByText("3 photos", { exact: true })).toBeVisible();
    await expect(gallery.nth(0).getByText("Cover", { exact: true })).toBeVisible();

    await gallery.nth(1).getByLabel("Alt text for photo 2").fill("Second shot");
    await gallery.nth(1).getByRole("button", { name: "Save" }).click();
    await gallery.nth(1).getByRole("button", { name: "Use as cover" }).click();
    await expect(gallery.nth(1).getByText("Cover", { exact: true })).toBeVisible();
    await gallery.nth(1).getByRole("button", { name: "Move earlier" }).click();
    await expect(gallery.nth(0).getByRole("img", { name: "Second shot" })).toBeVisible();
    await assertLayout(page);
    const photoDeletes: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "DELETE" && request.url().includes("/photos/")) photoDeletes.push(request.url());
    });
    const confirmation = page.getByRole("dialog");
    // Without alt text the title counts the photo, and only the cover photo's body mentions it.
    await gallery.nth(1).getByRole("button", { name: "Delete photo" }).click();
    await expect(confirmation.getByRole("heading", { name: "Delete photo 2?" })).toBeVisible();
    await expect(confirmation).not.toContainText("cover photo");
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await gallery.nth(0).getByRole("button", { name: "Delete photo" }).click();
    await expect(confirmation.getByRole("heading", { name: 'Delete "Second shot"?' })).toBeVisible();
    await expect(confirmation).toContainText("another photo takes its place");
    await assertLayout(page);
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await expect(confirmation).toHaveCount(0);
    await expect(gallery).toHaveCount(3);
    expect(photoDeletes).toEqual([]);

    // The longest alt text, with no break point.
    await gallery.nth(0).getByLabel("Alt text for photo 1").fill("W".repeat(200));
    await gallery.nth(0).getByRole("button", { name: "Save" }).click();
    await expect(gallery.nth(0).getByRole("img", { name: "W".repeat(200) })).toBeVisible();
    await gallery.nth(0).getByRole("button", { name: "Delete photo" }).click();
    await assertLayout(page);
    const title = confirmation.getByRole("heading");
    expect(await title.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await confirmation.getByRole("button", { name: "Delete permanently" }).click();
    await expect(confirmation).toHaveCount(0);
    await expect(gallery).toHaveCount(2);
    expect(photoDeletes).toHaveLength(1);
    await expect(page.getByText("Cover", { exact: true })).toHaveCount(1);
    const [hero] = await query<{ id: string }>(
      "SELECT p.id FROM cocktail_photos p JOIN cocktails c ON c.id = p.cocktail_id WHERE c.name = $1 AND p.is_hero",
      [name("Martini")],
    );
    await expect(gallery.filter({ has: page.getByText("Cover", { exact: true }) }).getByRole("img")).toHaveAttribute("src", new RegExp(hero!.id));

    // A review arrives while the dialog is open.
    await page.getByRole("button", { name: "Back to list" }).click();
    await card(page, "Martini").getByRole("button", { name: "Delete" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("This will also permanently remove 2 photos.");
    await expect(dialog).not.toContainText("review");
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
    await expect(dialog).toContainText("New review activity detected! Updated count: 1 review.");
    await assertLayout(page);
    const confirmed = page.waitForResponse((response) => response.request().method() === "DELETE");
    await dialog.getByRole("button", { name: "Delete permanently" }).click();
    const response = await confirmed;
    expect(response.status()).toBe(200);
    expect(new URL(response.url()).search).toBe("?confirmDeleteReviews=true&expectedReviewCount=1");
    await expect(dialog).toHaveCount(0);
    await expect(card(page, "Martini")).toHaveCount(0);
  });

  /** A Stock row, by its ingredient. */
  const stockRow = (page: Page, label: string) => page.getByRole("listitem", { name: name(label), exact: true });
  const stockRows = (page: Page) => page.getByRole("group", { name: "Ingredients" }).locator("li[data-ingredient]");
  const inStockSwitch = (page: Page | Locator, label: string) =>
    page.getByRole("switch", { name: `${label} in stock`, exact: true });
  const editRow = (page: Page, label: string) => page.getByRole("button", { name: `Edit ${name(label)}`, exact: true });
  const closeSheet = async (page: Page) => {
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  };

  coHostTest("T30: inventory toggles, last-bottle warning and reference conflicts", async ({ page, context, provoke }) => {
    await signInCoHost(context);
    const syrup = await seedIngredient("Syrup");
    await seedCocktail("Sweet One", syrup.id);
    const vodka = await seedIngredient("Vodka", [{ brand: "Grey Goose", note: "wheat-based" }]);

    await page.goto("/admin/inventory");
    await search(page, page.getByLabel("Search ingredients"), "ingredients", PREFIX);
    await expect(page.getByRole("heading", { level: 1, name: "Stock" })).toBeVisible();
    await expect(page.getByText("0 drinks ready")).toBeVisible();
    const outChip = page.getByRole("button", { name: /^Out \(\d+\)$/ });
    await expect(outChip).toHaveText("Out (1)");
    const toast = page.getByRole("status").filter({ hasText: /\b(is|drinks?)\b/ });
    const undo = page.getByRole("button", { name: "Undo" });
    const dialog = page.getByRole("dialog");

    await expect(stockRow(page, "Syrup")).toContainText("Out");
    await inStockSwitch(page, name("Syrup")).click();
    await expect(toast).toHaveText(`${name("Syrup")} is in stock. 1 drink ready.`);
    await expect(page.getByText("1 drink ready", { exact: true })).toBeVisible();
    await expect(outChip).toHaveText("Out (0)");
    // Undo is the inverse save.
    await undo.click();
    await expect(inStockSwitch(page, name("Syrup"))).toHaveAttribute("aria-checked", "false");
    await expect(page.getByText("0 drinks ready")).toBeVisible();
    await expect(outChip).toHaveText("Out (1)");
    await inStockSwitch(page, name("Syrup")).click();
    await expect(page.getByText("1 drink ready", { exact: true })).toBeVisible();

    const row = stockRow(page, "Vodka");
    await expect(row).toContainText("Grey Goose");
    // Every change below shows from the mutation response alone: re-reading the ingredient fails.
    const reads: string[] = [];
    await page.route(/\/api\/v1\/ingredients\/[0-9a-f-]+$/, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      reads.push(route.request().url());
      return route.abort();
    });
    await inStockSwitch(page, name("Vodka")).click();
    await expect(toast).toHaveText(`${name("Vodka")} is out. No drinks affected.`);
    await expect(row).toContainText("Out · Grey Goose");
    await expect(outChip).toHaveText("Out (1)");
    expect(
      await query<{ in_stock: boolean }>("SELECT in_stock FROM stocked_bottles WHERE id = $1", [vodka.bottleIds[0]]),
    ).toEqual([{ in_stock: false }]);

    // A bottle draft reopens after a reload, without a hydration error.
    await editRow(page, "Vodka").click();
    await expect(dialog.getByText("wheat-based")).toBeVisible();
    await dialog.getByRole("button", { name: "Edit Grey Goose" }).click();
    await expect(dialog.getByRole("heading", { level: 3 })).toBeFocused();
    await dialog.getByLabel("Note (optional)").fill("half finished");
    await page.reload();
    await expect(dialog.getByText("Restored unsaved draft")).toBeVisible();
    await expect(dialog.getByLabel("Note (optional)")).toHaveValue("half finished");
    await assertLayout(page);
    // Back returns to the ingredient, keeping the draft; Cancel drops it.
    await dialog.getByRole("button", { name: "Back" }).click();
    await dialog.getByRole("button", { name: "Edit Grey Goose" }).click();
    await expect(dialog.getByLabel("Note (optional)")).toHaveValue("half finished");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(await draftKeys(page)).toEqual([]);

    await dialog.getByRole("button", { name: "Add bottle" }).click();
    await dialog.getByLabel("Brand name").fill("Titos");
    expect(await draftKeys(page)).toEqual([`hb_draft:inventory:new-bottle:${vodka.id}`]);
    await assertLayout(page);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Edit Titos" })).toBeVisible();
    expect(await draftKeys(page)).toEqual([]);
    await closeSheet(page);

    // Two bottles: no parent switch, only the pill that opens the bottle rows.
    await expect(inStockSwitch(page, name("Vodka"))).toHaveCount(0);
    const pill = row.getByRole("button", { name: `${name("Vodka")}: 1 of 2 bottles in stock` });
    await expect(pill).toHaveAttribute("aria-expanded", "false");
    await pill.click();
    await expect(pill).toHaveAttribute("aria-expanded", "true");
    await inStockSwitch(row, "Grey Goose").click();
    await expect(toast).toHaveText("Grey Goose is in stock. No drinks affected.");
    await expect(row).toContainText("2 of 2");
    await assertLayout(page);

    await row.getByRole("button", { name: "Edit Titos" }).click();
    await dialog.getByRole("button", { name: "Delete bottle" }).click();
    await expect(dialog).not.toContainText("last bottle");
    await dialog.getByRole("button", { name: "Delete bottle" }).click();
    await expect(dialog.getByText("Bottle deleted.")).toBeVisible();

    await dialog.getByRole("button", { name: "Edit Grey Goose" }).click();
    await dialog.getByRole("button", { name: "Delete bottle" }).click();
    await expect(dialog).toContainText(
      `Deleting the last bottle under ${name("Vodka")} will revert ${name("Vodka")} to direct tracking and default it to Out of Stock.`,
    );
    await assertLayout(page);
    await dialog.getByRole("button", { name: "Delete bottle" }).click();
    await expect(dialog).toContainText("now tracked directly and Out of Stock");
    await closeSheet(page);
    await expect(inStockSwitch(page, name("Vodka"))).toHaveAttribute("aria-checked", "false");
    await expect(outChip).toHaveText("Out (1)");
    expect(reads).toEqual([]);

    // The server's refusal of an empty name reads plainly.
    provoke(422);
    await page.getByRole("button", { name: "New ingredient" }).click();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Enter a name");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    provoke(409);
    await editRow(page, "Syrup").click();
    await dialog.getByRole("button", { name: "Delete ingredient" }).click();
    await dialog.getByRole("button", { name: "Delete ingredient" }).click();
    await expect(dialog.getByRole("link", { name: name("Sweet One") })).toHaveAttribute("href", "/admin/cocktails");
    await assertLayout(page);
  });

  coHostTest("a failed Undo says so and leaves the switch as saved", async ({ page, context, provoke }) => {
    await signInCoHost(context);
    await seedIngredient("Gin");
    await page.goto("/admin/inventory");
    await inStockSwitch(page, name("Gin")).click();
    await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
    provoke(500);
    await page.route("**/api/v1/ingredients/*/stock", (route) => route.fulfill({ status: 500, json: {} }));
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Couldn’t undo" })).toBeVisible();
    await expect(inStockSwitch(page, name("Gin"))).toHaveAttribute("aria-checked", "true");
  });

  coHostTest("the ready count follows the server when a stock response is lost and retried", async ({ page, context, provoke }) => {
    provoke("net::ERR_CONNECTION_RESET");
    await signInCoHost(context);
    const syrup = await seedIngredient("Syrup");
    await seedCocktail("Sweet One", syrup.id);
    await page.goto("/admin/inventory");
    await expect(page.getByText("0 drinks ready")).toBeVisible();

    const held = await holdLost(page, "**/api/v1/ingredients/*/stock", "PUT");
    await inStockSwitch(page, name("Syrup")).click();
    await held.committed;
    await held.release();
    await expect(page.getByRole("alert").filter({ hasText: "Couldn’t update" })).toBeVisible();
    await expect(page.getByText("1 drink ready", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Out (0)" })).toBeVisible();

    await page.unroute("**/api/v1/ingredients/*/stock");
    await inStockSwitch(page, name("Syrup")).click();
    await expect(page.getByRole("status").getByText("No drinks affected.", { exact: false })).toBeVisible();
    await expect(page.getByText("1 drink ready", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Out (0)" })).toBeVisible();
  });

  coHostTest("T30: a draft survives a 401 and is wiped by a 403 and by sign-out", async ({ page, context, provoke }) => {
    await signInCoHost(context);
    provoke(401);
    provoke(403);
    const refuse = (status: number, code: string) =>
      page.route("**/api/v1/cocktails", (route) =>
        route.request().method() === "POST"
          ? route.fulfill({ status, json: { error: { code } } })
          : route.fallback(),
      );
    const startInventoryDrafts = async (ingredient: { id: string }) => {
      await page.goto("/admin/inventory");
      await page.getByRole("button", { name: "New ingredient" }).click();
      await page.getByRole("form", { name: "New ingredient" }).getByLabel("Name").fill(name("Unsaved"));
      await closeSheet(page);
      await editRow(page, "Stocked Rum").click();
      await page.getByRole("dialog").getByRole("button", { name: "Add bottle" }).click();
      await page.getByRole("dialog").getByLabel("Brand name").fill("Unsaved Brand");
      expect(await draftKeys(page)).toContain(`hb_draft:inventory:new-bottle:${ingredient.id}`);
    };
    const startDraft = async () => {
      await page.goto("/admin/cocktails");
      await page.getByRole("button", { name: "New cocktail" }).click();
      await page.getByLabel("Name").fill(name("Draft"));
      await page.getByRole("textbox", { name: "Step 1" }).fill("Shake.");
      const gin = await seedIngredient("Draft Gin", [{ brand: "Draft Brand" }]);
      await page.getByRole("button", { name: "+ Add ingredient" }).click();
      const sheet = recipeSheet(page);
      await pickIngredient(sheet, "Draft Gin");
      await sheet.getByLabel("Specific bottle").selectOption({ label: "Draft Brand" });
      await sheet.getByLabel("Quantity").fill("2.5");
      await unitField(sheet).fill("cl");
      await sheet.getByRole("button", { name: "Done" }).click();
      return gin;
    };

    const gin = await startDraft();
    await refuse(401, "COHOST_SESSION_EXPIRED");
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(page.getByText("Your Co-Host session expired.", { exact: false })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in with Google", exact: true })).toHaveAttribute(
      "href",
      "/auth/google/start?returnTo=%2Fadmin%2Fcocktails",
    );
    await assertLayout(page);

    await page.reload();
    await expect(page.getByText("Restored unsaved draft")).toBeVisible();
    await expect(page.getByLabel("Name")).toHaveValue(name("Draft"));
    await expect(page.getByRole("textbox", { name: "Step 1" })).toHaveValue("Shake.");
    await expect(ingredientRow(page, 1)).toContainText(name("Draft Gin"));
    await expect(ingredientRow(page, 1)).toContainText("2.5 cl");
    await ingredientRow(page, 1).getByRole("button").click();
    const restored = recipeSheet(page);
    await expect(restored.getByLabel("Quantity")).toHaveValue("2.5");
    await expect(unitField(restored)).toHaveValue("cl");
    const pinned = restored.getByLabel("Specific bottle");
    await expect(pinned).toHaveValue(gin.bottleIds[0]!);
    await expect(pinned.locator("option:checked")).toHaveText("Draft Brand");
    const stored = await page.evaluate(() => sessionStorage.getItem("hb_draft:cocktail:new"));
    expect(JSON.parse(stored!).recipeItems[0]).toMatchObject({ ingredientId: gin.id, pinnedBottleId: gin.bottleIds[0] });
    await assertLayout(page);
    await restored.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Discard draft" }).click();
    await expect(page.getByLabel("Name")).toHaveValue("");
    expect(await draftKeys(page)).toEqual([]);

    await resetCatalog();
    await page.unroute("**/api/v1/cocktails");
    const stocked = await seedIngredient("Stocked Rum");
    await startInventoryDrafts(stocked);
    await startDraft();
    expect((await draftKeys(page)).sort()).toEqual([
      "hb_draft:cocktail:new",
      `hb_draft:inventory:new-bottle:${stocked.id}`,
      "hb_draft:inventory:new-ingredient",
    ]);
    // A 403 counts as a removed role only when the session still names a signed-in user.
    await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { user: { isCoHost: false } } }));
    await refuse(403, "FORBIDDEN_COHOST_REQUIRED");
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(page.getByText("no longer a Household Co-Host", { exact: false })).toBeVisible();
    expect(await draftKeys(page)).toEqual([]);
    await assertLayout(page);

    // The other direction: a refused inventory save also takes the Cocktail draft with it.
    await resetCatalog();
    await page.unroute("**/api/v1/cocktails");
    await startDraft();
    const rum = await seedIngredient("Stocked Rum");
    await startInventoryDrafts(rum);
    expect(await draftKeys(page)).toContain("hb_draft:cocktail:new");
    await page.route("**/api/v1/ingredients/*/bottles", (route) =>
      route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN_COHOST_REQUIRED" } } }),
    );
    await page
      .getByRole("form", { name: `New bottle under ${name("Stocked Rum")}` })
      .getByRole("button", { name: "Save", exact: true })
      .click();
    await expect(page.getByText("no longer a Household Co-Host", { exact: false })).toBeVisible();
    expect(await draftKeys(page)).toEqual([]);
    await assertLayout(page);

    await resetCatalog();
    await startDraft();
    expect(await draftKeys(page)).toEqual(["hb_draft:cocktail:new"]);
    // /gate is the next document, on the same origin and tab, so it sees what sign-out left behind.
    // On a phone, Sign out lives on Settings, and the open editor hides the tab bar.
    await page.getByRole("button", { name: "Back to list" }).click();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/gate$/);
    expect(await draftKeys(page)).toEqual([]);
  });

  coHostTest("T32: search and paging reach past the first page", async ({ page, context }) => {
    test.setTimeout(90_000);
    await signInCoHost(context);
    await seedManyRows();

    // Clearing a search on a freshly loaded page brings the full list back.
    for (const [path, label, term, cards] of [
      ["/admin/inventory", "Search ingredients", "Ingredient 007", "Ingredients"],
      ["/admin/cocktails", "Search cocktails", "Cocktail 007", "Cocktails"],
    ] as const) {
      await page.goto(path);
      const items =
        cards === "Ingredients" ? stockRows(page) : page.getByRole("list", { name: cards }).locator(":scope > li");
      await expect(items).toHaveCount(50);
      await page.getByLabel(label).fill(name(term));
      await expect(items).toHaveCount(1);
      await page.getByLabel(label).fill("");
      await expect(items).toHaveCount(50);
    }

    await page.goto("/admin/inventory");
    await search(page, page.getByLabel("Search ingredients"), "ingredients", PREFIX);
    await expect(page.getByText("1–50 of 110")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("51–100 of 110")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByRole("listitem", { name: name("Ingredient 110") })).toBeVisible();
    await assertLayout(page);
    // Only the one with a stocked bottle is not out.
    const outChip = page.getByRole("button", { name: "Out (109)" });
    await outChip.click();
    await expect(page.getByText("1–50 of 109")).toBeVisible();
    await expect(stockRow(page, "Ingredient 110")).toHaveCount(0);
    await outChip.click();
    await expect(page.getByText("1–50 of 110")).toBeVisible();
    await page.getByRole("group", { name: "Category" }).getByRole("button", { name: "Juices" }).click();
    await expect(page.getByText("No ingredients found.")).toBeVisible();

    await page.goto("/admin/cocktails");
    await search(page, page.getByLabel("Search cocktails"), "cocktails", PREFIX);
    await expect(page.getByText("1–50 of 60")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(card(page, "Cocktail 060")).toBeVisible();
    await assertLayout(page);

    // The picker: by search, and by "Load more".
    await page.getByRole("button", { name: "New cocktail" }).click();
    await page.getByRole("button", { name: "+ Add ingredient" }).click();
    const row = recipeSheet(page);
    await search(page, row.getByLabel("Search ingredients"), "ingredients", PREFIX);
    const results = row.getByRole("list", { name: "Ingredient results" }).getByRole("listitem");
    await expect(results).toHaveCount(50);
    await row.getByRole("button", { name: "Load more" }).click();
    await expect(results).toHaveCount(100);
    await row.getByRole("button", { name: "Load more" }).click();
    await expect(results).toHaveCount(110);
    await row.getByRole("button", { name: name("Ingredient 110"), exact: true }).click();
    await expect(row.getByLabel("Specific bottle").locator("option")).toHaveText([
      "Any in-stock bottle (generic)",
      "Last Brand",
    ]);
    await assertLayout(page);

    // An existing recipe reads its ingredient by id, though no list page holds it.
    await unitField(row).fill("top");
    await row.getByLabel("Specific bottle").selectOption({ label: "Last Brand" });
    await row.getByRole("button", { name: "Done" }).click();
    await page.getByLabel("Name", { exact: true }).fill(name("Picked"));
    await page.getByRole("textbox", { name: "Step 1" }).fill("Stir.");
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(page.getByText("Cocktail saved.")).toBeVisible();
    await page.getByRole("button", { name: "Back to list" }).click();
    await page.getByLabel("Search cocktails").fill(name("Picked"));
    await card(page, "Picked").getByRole("button", { name: "Edit" }).click();
    await expect(ingredientRow(page, 1)).toContainText("Last Brand");
    await ingredientRow(page, 1).getByRole("button").click();
    await expect(row.getByLabel("Specific bottle").locator("option:checked")).toHaveText("Last Brand");
  });

  /** Holds matching requests until `release` is called. */
  async function hold(page: Page, url: string, method: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(url, async (route) => {
      if (route.request().method() !== method) return route.fallback();
      await released;
      // The page may have given up on it by now.
      await route.continue().catch(() => {});
    });
    return release;
  }

  coHostTest("STR-024: a draft for a record off this page can be resumed or discarded", async ({ page, context }) => {
    await signInCoHost(context);
    await seedManyRows();
    const [last] = await query<{ id: string; ingredient_id: string }>("SELECT id, ingredient_id FROM stocked_bottles");
    await page.goto("/admin/inventory");
    // As stored before drafts carried metadata.
    await page.evaluate(
      ({ bottleId, ingredientId }) => {
        sessionStorage.setItem(
          `hb_draft:inventory:bottle:${bottleId}`,
          JSON.stringify({ brandName: "Half Typed", inStock: true, note: "" }),
        );
        sessionStorage.setItem(
          `hb_draft:inventory:new-bottle:${ingredientId}`,
          JSON.stringify({ brandName: "Second Draft", inStock: true, note: "" }),
        );
      },
      { bottleId: last!.id, ingredientId: last!.ingredient_id },
    );
    await page.reload();
    const banner = page.getByRole("region", { name: "Unsaved inventory drafts" });
    await expect(banner.getByRole("heading", { name: "Resume unsaved inventory draft" })).toBeVisible();
    await assertLayout(page);

    await banner.getByRole("button", { name: "Discard New bottle: Second Draft" }).click();
    expect(await draftKeys(page)).toEqual([`hb_draft:inventory:bottle:${last!.id}`]);
    await banner.getByRole("button", { name: "Resume Bottle edit: Half Typed" }).click();
    const form = page.getByRole("dialog").getByRole("form", { name: "Edit bottle Last Brand" });
    await expect(form.getByLabel("Brand name")).toHaveValue("Half Typed");
    await expect(banner).toHaveCount(0);
    await assertLayout(page);
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status").getByText("Bottle saved.")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await draftKeys(page)).toEqual([]);
  });

  coHostTest("#227: a resumed card takes the newer record seen on the list", async ({ page, context }) => {
    await signInCoHost(context);
    await seedManyRows();
    const [last] = await query<{ id: string; updated_at: Date }>(
      "SELECT id, updated_at FROM canonical_ingredients WHERE name = $1",
      [name("Ingredient 110")],
    );
    await page.goto("/admin/inventory");
    await page.evaluate(
      ({ id, value }) => sessionStorage.setItem(`hb_draft:inventory:ingredient:${id}`, JSON.stringify(value)),
      {
        id: last!.id,
        value: { name: "Half Typed", category: "spirit", $meta: { baseUpdatedAt: last!.updated_at.toISOString() } },
      },
    );
    await page.reload();
    await page.getByRole("button", { name: "Resume Ingredient edit: Half Typed" }).click();
    const form = page.getByRole("form", { name: `Edit ingredient ${name("Ingredient 110")}` });
    await expect(form.getByLabel("Name")).toHaveValue("Half Typed");
    await expect(form.getByText(/changed after this draft was started/)).toHaveCount(0);
    await closeSheet(page);

    await query(
      "UPDATE canonical_ingredients SET category = 'liqueur', updated_at = now() + interval '1 minute' WHERE id = $1",
      [last!.id],
    );
    const box = page.getByLabel("Search ingredients");
    await search(page, box, "ingredients", name("Ingredient 110"));
    await expect(page.getByRole("list", { name: "Liqueurs" })).toBeVisible();
    // Back on the whole list, the draft opens on the newer record seen there.
    await box.fill("");
    await page.getByRole("button", { name: "Resume Ingredient edit: Half Typed" }).click();
    await expect(form.getByText(/changed after this draft was started/)).toBeVisible();
    await assertLayout(page);
    await form.getByRole("button", { name: "Discard draft" }).click();
    await expect(form.getByLabel("Category")).toHaveValue("liqueur");
    await expect(form.getByLabel("Name")).toHaveValue(name("Ingredient 110"));
  });

  coHostTest("#227: text typed while an inventory edit saves is kept", async ({ page, context }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin", [{ brand: "Dry Brand" }]);
    await page.goto("/admin/inventory");

    await editRow(page, "Gin").click();
    const form = page.getByRole("form", { name: /^Edit ingredient/ });
    await form.getByLabel("Name").fill(name("Gin Sent"));
    let release = await hold(page, "**/api/v1/ingredients/*", "PATCH");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form.getByRole("button", { name: "Saving…" })).toBeVisible();
    await form.getByLabel("Name").fill(name("Gin Typed"));
    release();
    await expect(form.getByRole("status")).toHaveText("Ingredient saved. Changes made while saving are not saved yet.");
    await expect(stockRows(page)).toHaveAttribute("aria-label", name("Gin Sent"));
    await expect(form.getByLabel("Name")).toHaveValue(name("Gin Typed"));
    await expect(page.getByText("Ingredient saved.", { exact: true })).toHaveCount(0);
    expect(await draftKeys(page)).toEqual([`hb_draft:inventory:ingredient:${gin.id}`]);
    await assertLayout(page);
    await page.unroute("**/api/v1/ingredients/*");
    await page.reload();
    await expect(form.getByLabel("Name")).toHaveValue(name("Gin Typed"));
    await expect(form.getByText(/changed after this draft was started/)).toHaveCount(0);
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form).toHaveCount(0);
    expect(await draftKeys(page)).toEqual([]);

    await editRow(page, "Gin Typed").click();
    await page.getByRole("dialog").getByRole("button", { name: "Edit Dry Brand" }).click();
    const bottle = page.getByRole("form", { name: /^Edit bottle/ });
    await bottle.getByLabel("Brand name").fill("Sent Brand");
    release = await hold(page, "**/api/v1/bottles/*", "PATCH");
    await bottle.getByRole("button", { name: "Save", exact: true }).click();
    await expect(bottle.getByRole("button", { name: "Saving…" })).toBeVisible();
    await bottle.getByLabel("Note (optional)").fill("typed while saving");
    release();
    await expect(bottle.getByRole("status")).toHaveText("Bottle saved. Changes made while saving are not saved yet.");
    await expect(page.getByRole("dialog").getByRole("heading", { level: 2, name: "Edit bottle Sent Brand" })).toBeVisible();
    await expect(bottle.getByLabel("Note (optional)")).toHaveValue("typed while saving");
    expect(await draftKeys(page)).toEqual([`hb_draft:inventory:bottle:${gin.bottleIds[0]}`]);
    await assertLayout(page);
    await page.unroute("**/api/v1/bottles/*");
    await page.reload();
    await expect(bottle.getByLabel("Note (optional)")).toHaveValue("typed while saving");
    await bottle.getByRole("button", { name: "Save", exact: true }).click();
    await expect(bottle).toHaveCount(0);
    expect(await draftKeys(page)).toEqual([]);
  });

  coHostTest("#227: a save that finishes off screen leaves the draft banner right", async ({ page, context }) => {
    await signInCoHost(context);
    await seedIngredient("Gin");
    await seedIngredient("Rum");
    await page.goto("/admin/inventory");
    const banner = page.getByRole("region", { name: "Unsaved inventory drafts" });
    const box = page.getByLabel("Search ingredients");
    const form = page.getByRole("form", { name: /^Edit ingredient/ });

    for (const typed of [null, name("Gin Typed")]) {
      // A fresh page, so the toast waited for below is this save's.
      await page.reload();
      await page.getByRole("button", { name: new RegExp(`^Edit ${name("Gin")}`) }).click();
      await form.getByLabel("Name").fill(name(typed ? "Gin Again" : "Gin Sent"));
      const release = await hold(page, "**/api/v1/ingredients/*", "PATCH");
      await form.getByRole("button", { name: "Save", exact: true }).click();
      await expect(form.getByRole("button", { name: "Saving…" })).toBeVisible();
      if (typed) await form.getByLabel("Name").fill(typed);
      await closeSheet(page);
      await search(page, box, "ingredients", name("Rum"));
      await expect(banner).toBeVisible();
      release();
      await expect(page.getByRole("status").getByText("Ingredient saved.")).toBeVisible();
      if (typed) await expect(banner.getByText(`Ingredient edit: ${typed}`)).toBeVisible();
      else await expect(banner).toHaveCount(0);
      await page.unroute("**/api/v1/ingredients/*");
    }
  });

  /** Starts a held ingredient rename, then searches its card off the screen. */
  async function leaveMidSave(page: Page, duringSave?: string) {
    await seedIngredient("Gin");
    await seedIngredient("Rum");
    await page.goto("/admin/inventory");
    await editRow(page, "Gin").click();
    const form = page.getByRole("form", { name: /^Edit ingredient/ });
    await form.getByLabel("Name").fill(name("Gin Sent"));
    const release = await hold(page, "**/api/v1/ingredients/*", "PATCH");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form.getByRole("button", { name: "Saving…" })).toBeVisible();
    if (duringSave) await form.getByLabel("Name").fill(duringSave);
    await closeSheet(page);
    const box = page.getByLabel("Search ingredients");
    await search(page, box, "ingredients", name("Rum"));
    await expect(form).toHaveCount(0);
    return { form, box, release };
  }

  const savedToast = (page: Page) => page.getByRole("status").getByText("Ingredient saved.");

  coHostTest("#227: a late save leaves a newer draft typed in a remounted card", async ({ page, context }) => {
    await signInCoHost(context);
    const { form, box, release } = await leaveMidSave(page);
    await box.fill("");
    await editRow(page, "Gin").click();
    await form.getByLabel("Name").fill(name("Gin Newer"));
    release();
    await expect(savedToast(page)).toBeVisible();
    await expect(form.getByLabel("Name")).toHaveValue(name("Gin Newer"));
    await page.unroute("**/api/v1/ingredients/*");
    await page.reload();
    await expect(form.getByLabel("Name")).toHaveValue(name("Gin Newer"));
  });

  coHostTest("#227: a late save does not bring back a discarded draft", async ({ page, context }) => {
    await signInCoHost(context);
    const { release } = await leaveMidSave(page, name("Gin Typed"));
    const banner = page.getByRole("region", { name: "Unsaved inventory drafts" });
    await banner.getByRole("button", { name: /^Discard Ingredient edit/ }).click();
    await expect(banner).toHaveCount(0);
    release();
    await expect(savedToast(page)).toBeVisible();
    expect(await draftKeys(page)).toEqual([]);
    await expect(banner).toHaveCount(0);
  });

  coHostTest("#336: a late save keeps an ingredient reverted while it saved", async ({ page, context }) => {
    await signInCoHost(context);
    const { form, box, release } = await leaveMidSave(page, name("Gin"));
    release();
    await expect(savedToast(page)).toBeVisible();
    const banner = page.getByRole("region", { name: "Unsaved inventory drafts" });
    await expect(banner.getByText(`Ingredient edit: ${name("Gin")}`, { exact: true })).toBeVisible();
    await box.fill("");
    await editRow(page, "Gin Sent").click();
    await expect(form.getByLabel("Name")).toHaveValue(name("Gin"));
  });

  coHostTest("#336: a late save keeps a bottle reverted while it saved", async ({ page, context }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin", [{ brand: "Old Brand" }]);
    await seedIngredient("Rum");
    await page.goto("/admin/inventory");
    await editRow(page, "Gin").click();
    await page.getByRole("dialog").getByRole("button", { name: "Edit Old Brand" }).click();
    const form = page.getByRole("form", { name: /^Edit bottle/ });
    await form.getByLabel("Brand name").fill("Sent Brand");
    const release = await hold(page, "**/api/v1/bottles/*", "PATCH");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form.getByRole("button", { name: "Saving…" })).toBeVisible();
    await form.getByLabel("Brand name").fill("Old Brand");
    await closeSheet(page);
    const box = page.getByLabel("Search ingredients");
    await search(page, box, "ingredients", name("Rum"));
    await expect(form).toHaveCount(0);
    release();
    await expect(page.getByRole("status").getByText("Bottle saved.")).toBeVisible();
    expect(await draftKeys(page)).toEqual([`hb_draft:inventory:bottle:${gin.bottleIds[0]}`]);
    await box.fill("");
    await editRow(page, "Gin").click();
    await page.getByRole("dialog").getByRole("button", { name: "Edit Sent Brand" }).click();
    await expect(form.getByLabel("Brand name")).toHaveValue("Old Brand");
  });

  coHostTest("#336: a failed save leaves no draft for an ingredient reverted while it saved", async ({ page, context, provoke }) => {
    provoke(500);
    await signInCoHost(context);
    await seedIngredient("Gin");
    await seedIngredient("Rum");
    await page.goto("/admin/inventory");
    await editRow(page, "Gin").click();
    const form = page.getByRole("form", { name: /^Edit ingredient/ });
    await form.getByLabel("Name").fill(name("Gin Sent"));
    const release = await holdFailure(page, "**/api/v1/ingredients/*", "PATCH");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await form.getByLabel("Name").fill(name("Gin"));
    await closeSheet(page);
    const box = page.getByLabel("Search ingredients");
    await search(page, box, "ingredients", name("Rum"));
    await expect(form).toHaveCount(0);
    await release();
    await expect.poll(() => draftKeys(page)).toEqual([]);
    await expect(page.getByRole("region", { name: "Unsaved inventory drafts" })).toHaveCount(0);
    // The form is gone, so the refusal is reported in a toast.
    await expect(page.getByRole("alert").filter({ hasText: `Couldn’t save ${name("Gin")}.` })).toBeVisible();
  });

  coHostTest("#336: a card reopened before the save answers keeps the revert", async ({ page, context }) => {
    await signInCoHost(context);
    const { form, box, release } = await leaveMidSave(page, name("Gin"));
    const stored = await draftKeys(page);
    await box.fill("");
    await editRow(page, "Gin").click();
    await expect(form.getByText("Restored unsaved draft")).toBeVisible();
    expect(await draftKeys(page)).toEqual(stored);
    release();
    await expect(savedToast(page)).toBeVisible();
    await closeSheet(page);
    await search(page, box, "ingredients", name("Rum"));
    await expect(form).toHaveCount(0);
    expect(await draftKeys(page)).toEqual(stored);
    await box.fill("");
    await editRow(page, "Gin Sent").click();
    await expect(form.getByLabel("Name")).toHaveValue(name("Gin"));
  });

  coHostTest("#336: a lost response keeps an ingredient reverted while it saved", async ({ page, context, provoke }) => {
    provoke("net::ERR_CONNECTION_RESET");
    await signInCoHost(context);
    await seedIngredient("Gin");
    await seedIngredient("Rum");
    await page.goto("/admin/inventory");
    await editRow(page, "Gin").click();
    const form = page.getByRole("form", { name: /^Edit ingredient/ });
    await form.getByLabel("Name").fill(name("Gin Sent"));
    const held = await holdLost(page, "**/api/v1/ingredients/*", "PATCH");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await form.getByLabel("Name").fill(name("Gin"));
    await closeSheet(page);
    const box = page.getByLabel("Search ingredients");
    await search(page, box, "ingredients", name("Rum"));
    await expect(form).toHaveCount(0);
    await held.committed;
    await held.release();
    expect(await draftKeys(page)).toHaveLength(1);
    await box.fill("");
    // The server committed the rename, though no response said so.
    await editRow(page, "Gin Sent").click();
    await expect(form.getByLabel("Name")).toHaveValue(name("Gin"));
  });

  coHostTest("#227: a resumed ingredient deleted from the list stays deleted", async ({ page, context }) => {
    await signInCoHost(context);
    await seedManyRows();
    const label = name("Ingredient 109");
    const [row] = await query<{ id: string }>("SELECT id FROM canonical_ingredients WHERE name = $1", [label]);
    await page.goto("/admin/inventory");
    await page.evaluate(
      ({ id, value }) => sessionStorage.setItem(`hb_draft:inventory:ingredient:${id}`, JSON.stringify(value)),
      { id: row!.id, value: { name: "Half Typed", category: "spirit" } },
    );
    await page.reload();
    await page.getByRole("button", { name: "Resume Ingredient edit: Half Typed" }).click();
    await closeSheet(page);
    const box = page.getByLabel("Search ingredients");
    await search(page, box, "ingredients", label);
    await editRow(page, "Ingredient 109").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Delete ingredient" }).click();
    await dialog.getByRole("button", { name: "Delete ingredient" }).click();
    await expect(page.getByText("No ingredients found.")).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("group", { name: "Ingredients" })).toBeFocused();
    await box.fill("");
    await expect(stockRows(page).first()).toBeVisible();
    await expect(page.getByRole("region", { name: "Unsaved inventory drafts" })).toHaveCount(0);
  });

  coHostTest("#227: a new ingredient or bottle cannot be edited while it saves", async ({ page, context }) => {
    await signInCoHost(context);
    await seedIngredient("Gin");
    await page.goto("/admin/inventory");

    await page.getByRole("button", { name: "New ingredient" }).click();
    const form = page.getByRole("form", { name: "New ingredient" });
    await form.getByLabel("Name").fill(name("Rum"));
    let release = await hold(page, "**/api/v1/ingredients", "POST");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form.getByLabel("Name")).toBeDisabled();
    await expect(form.getByLabel("Category")).toBeDisabled();
    await expect(page.getByRole("dialog").getByRole("button", { name: "Close" })).toHaveCount(0);
    await assertLayout(page);
    release();
    await expect(form).toHaveCount(0);

    await editRow(page, "Gin").click();
    await page.getByRole("dialog").getByRole("button", { name: "Add bottle" }).click();
    const bottle = page.getByRole("form", { name: /^New bottle under/ });
    await bottle.getByLabel("Brand name").fill("Fresh Brand");
    release = await hold(page, "**/api/v1/ingredients/*/bottles", "POST");
    await bottle.getByRole("button", { name: "Save", exact: true }).click();
    await expect(bottle.getByLabel("Brand name")).toBeDisabled();
    await expect(bottle.getByLabel("Note (optional)")).toBeDisabled();
    await expect(bottle.getByRole("button", { name: "Starts in stock" })).toBeDisabled();
    await assertLayout(page);
    release();
    await expect(bottle).toHaveCount(0);
    expect(await draftKeys(page)).toEqual([]);
  });

  coHostTest("STR-024: a restored draft shows its age and warns when the record is newer", async ({ page, context }) => {
    await signInCoHost(context);
    const rum = await seedIngredient("Rum", [{ brand: "Dark Brand" }]);
    await page.goto("/admin/inventory");
    // The Co-Host's own stock change is not someone else's edit.
    await inStockSwitch(page, name("Rum")).click();
    await expect(inStockSwitch(page, name("Rum"))).toHaveAttribute("aria-checked", "false");
    await expect(inStockSwitch(page, name("Rum"))).toBeEnabled();
    const dialog = page.getByRole("dialog");
    await editRow(page, "Rum").click();
    await dialog.getByRole("button", { name: "Edit Dark Brand" }).click();
    await dialog.getByLabel("Note (optional)").fill("nearly empty");
    await page.reload();
    await expect(dialog.getByText(/Restored unsaved draft from .*\d/)).toBeVisible();
    await expect(dialog.getByText(/changed after this draft was started/)).toHaveCount(0);

    await query("UPDATE stocked_bottles SET updated_at = now() + interval '1 minute' WHERE id = $1", [rum.bottleIds[0]]);
    await page.reload();
    await expect(dialog.getByText(/changed after this draft was started/)).toBeVisible();
    await expect(dialog.getByLabel("Note (optional)")).toHaveValue("nearly empty");
    await assertLayout(page);
  });

  coHostTest("STR-024: pending chip text is kept, and so is text typed during a save", async ({ page, context }) => {
    await signInCoHost(context);
    await seedIngredient("Gin");
    await page.goto("/admin/cocktails");
    await page.getByRole("button", { name: "New cocktail" }).click();
    await page.getByLabel("Name").fill(name("Slow Save"));
    await page.getByRole("textbox", { name: "Step 1" }).fill("Stir.");
    await addIngredient(page, "Gin", "top");
    await openDetails(page);
    await page.getByLabel("Flavor profiles (up to 10)").fill("smoky");
    await page.getByLabel("Tags (up to 15)").fill("winter");
    await page.reload();
    await expect(page.getByLabel("Flavor profiles (up to 10)")).toHaveValue("smoky");
    await expect(page.getByLabel("Tags (up to 15)")).toHaveValue("winter");

    const release = await hold(page, "**/api/v1/cocktails", "POST");
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(page.getByRole("button", { name: "Saving…" })).toBeVisible();
    await page.getByLabel("Description").fill("Typed while saving");
    release();
    await expect(page.getByText("Changes made while saving are not saved yet.")).toBeVisible();
    await expect(page.getByLabel("Description")).toHaveValue("Typed while saving");
    // What was sent is now the saved record's, pending text included.
    await expect(page.getByRole("button", { name: "Remove smoky" })).toBeVisible();
    await expect(page.getByLabel("Flavor profiles (up to 10)")).toHaveValue("");
    const [saved] = await query<{ id: string }>("SELECT id FROM cocktails WHERE name = $1", [name("Slow Save")]);
    expect(await draftKeys(page)).toEqual([`hb_draft:cocktail:${saved!.id}`]);
    await page.reload();
    await expect(page.getByLabel("Description")).toHaveValue("Typed while saving");

    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(page.getByText("Cocktail saved.")).toBeVisible();
    expect(await draftKeys(page)).toEqual([]);
    expect(await query("SELECT id FROM cocktails")).toHaveLength(1);
  });

  coHostTest("STR-024: pending chips sent by a save survive an edit to their list", async ({ page, context }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    const id = await seedCocktail("Chips", gin.id);
    await query("UPDATE cocktails SET flavor_profiles = ARRAY['bitter'], tags = ARRAY['classic'] WHERE id = $1", [id]);
    await page.goto("/admin/cocktails");
    await card(page, "Chips").getByRole("button", { name: "Edit" }).click();
    await openDetails(page);
    await page.getByLabel("Flavor profiles (up to 10)").fill("Smoky");
    await page.getByLabel("Tags (up to 15)").fill("winter");

    const release = await hold(page, `**/api/v1/cocktails/${id}`, "PUT");
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await expect(page.getByRole("button", { name: "Saving…" })).toBeVisible();
    await page.getByRole("button", { name: "Remove bitter" }).click();
    await page.getByRole("button", { name: "Remove classic" }).click();
    release();
    await expect(page.getByText("Changes made while saving are not saved yet.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove smoky" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove winter" })).toBeVisible();
    const resaved = page.waitForResponse((response) => response.request().method() === "PUT");
    await page.getByRole("button", { name: "Save cocktail" }).click();
    expect((await resaved).status()).toBe(200);
    const [saved] = await query("SELECT flavor_profiles, tags FROM cocktails WHERE id = $1", [id]);
    expect(saved).toEqual({ flavor_profiles: ["smoky"], tags: ["winter"] });
  });

  /** Lets the server answer a save, then keeps the response from the page until released. */
  async function holdResponse(page: Page, url: string, method: string) {
    let release!: () => void;
    let answered!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (answered = resolve));
    await page.route(url, async (route) => {
      if (route.request().method() !== method) return route.fallback();
      const response = await route.fetch();
      answered();
      await released;
      await route.fulfill({ response });
    });
    return { reached, release };
  }

  const storedName = (page: Page, key: string) =>
    page.evaluate((key) => (JSON.parse(sessionStorage.getItem(key) ?? "null") as { name?: string } | null)?.name, key);

  /** Starts a save whose response is held, for an existing Cocktail or a new one. */
  async function startHeldSave(page: Page, method: "PUT" | "POST", sent = name("Sent")) {
    const gin = await seedIngredient("Gin");
    const id = method === "PUT" ? await seedCocktail("Old", gin.id) : null;
    // Backdated, so the version the save writes cannot share a timestamp with the one it replaces.
    if (id) await query("UPDATE cocktails SET updated_at = now() - interval '1 day' WHERE id = $1", [id]);
    await page.goto("/admin/cocktails");
    if (id) await card(page, "Old").getByRole("button", { name: "Edit" }).click();
    else {
      await page.getByRole("button", { name: "New cocktail" }).click();
      await page.getByRole("textbox", { name: "Step 1" }).fill("Stir.");
      await addIngredient(page, "Gin", "top");
    }
    await page.getByLabel("Name").fill(sent);
    const held = await holdResponse(page, id ? `**/api/v1/cocktails/${id}` : "**/api/v1/cocktails", method);
    await page.getByRole("button", { name: "Save cocktail" }).click();
    await held.reached;
    const key = id ? `hb_draft:cocktail:${id}` : "hb_draft:cocktail:new";
    return { id, key, release: held.release };
  }

  const isListRead = (request: Request) =>
    request.method() === "GET" && new URL(request.url()).pathname === "/api/v1/cocktails";

  /** Leaving an editor reloads the list, so this settles that read before any later one is awaited. */
  async function backToList(page: Page) {
    const reloaded = page.waitForResponse((response) => isListRead(response.request()));
    await page.getByRole("button", { name: "Back to list" }).click();
    await (await reloaded).finished();
  }

  /** Releases a save whose editor was left. The list reload it asks for follows its draft handling. */
  async function releaseLeft(page: Page, release: () => void) {
    const reloaded = page.waitForRequest(isListRead);
    release();
    await reloaded;
  }

  for (const method of ["PUT", "POST"] as const) {
    const reopen = (page: Page) =>
      method === "PUT"
        ? card(page, "Sent").or(card(page, "Old")).getByRole("button", { name: "Edit" }).click()
        : page.getByRole("button", { name: "New cocktail" }).click();

    coHostTest(`#331: a late ${method} keeps what was typed in the editor that was left`, async ({ page, context }) => {
      await signInCoHost(context);
      const { release } = await startHeldSave(page, method);
      await page.getByLabel("Name").fill(name("Typed"));
      await backToList(page);
      await releaseLeft(page, release);
      const [saved] = await query<{ id: string }>("SELECT id FROM cocktails");
      const key = `hb_draft:cocktail:${saved!.id}`;
      expect(await draftKeys(page)).toEqual([key]);
      expect(await storedName(page, key)).toBe(name("Typed"));
      // Rebased onto what was saved, so reopening it does not warn that the record changed.
      const base = await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)!).$meta.baseUpdatedAt, key);
      const record = await page.request.get(`/api/v1/cocktails/${saved!.id}`);
      expect(base).toBe(((await record.json()) as { updatedAt: string }).updatedAt);
    });

    coHostTest(`#331: a late ${method} leaves a newer draft typed in a remounted editor`, async ({ page, context }) => {
      await signInCoHost(context);
      const { key, release } = await startHeldSave(page, method);
      await backToList(page);
      await reopen(page);
      await page.getByLabel("Name").fill(name("Newer"));
      await releaseLeft(page, release);
      expect(await storedName(page, key)).toBe(name("Newer"));
      expect(await draftKeys(page)).toEqual([key]);
    });

    coHostTest(`#331: a late ${method} does not bring back a discarded draft`, async ({ page, context }) => {
      await signInCoHost(context);
      const { release } = await startHeldSave(page, method);
      await page.getByLabel("Name").fill(name("Typed"));
      await backToList(page);
      await reopen(page);
      await page.getByRole("button", { name: "Discard draft" }).click();
      expect(await draftKeys(page)).toEqual([]);
      await releaseLeft(page, release);
      expect(await draftKeys(page)).toEqual([]);
    });

    coHostTest(`#331: a late ${method} writes no draft back after sign-out from another page`, async ({ page, context }) => {
      await signInCoHost(context);
      const { release } = await startHeldSave(page, method);
      await page.getByLabel("Name").fill(name("Typed"));
      // The open editor hides the tab bar, so leave by the desktop header.
      await page.setViewportSize({ width: 1280, height: 800 });
      // A page with no catalog forms, so nothing there counts the wipe.
      await page.getByRole("link", { name: "Settings", exact: true }).click();
      await page.waitForURL("**/admin/settings");
      // A 204 keeps this document, and its pending save, alive past the sign-out navigation.
      await page.route("**/gate", (route) => route.fulfill({ status: 204 }));
      const leaving = page.waitForRequest("**/gate");
      await page.getByRole("banner").getByRole("button", { name: "Sign out" }).click();
      await leaving;
      expect(await draftKeys(page)).toEqual([]);
      const answered = page.waitForResponse((response) => response.request().method() === method);
      release();
      await (await answered).finished();
      // Nothing on screen marks the end of the handler.
      await page.waitForTimeout(500);
      expect(await draftKeys(page)).toEqual([]);
    });
  }

  coHostTest("#331: a late POST keeps a newer draft of the Cocktail it created", async ({ page, context }) => {
    await signInCoHost(context);
    const { release } = await startHeldSave(page, "POST");
    await page.getByLabel("Name").fill(name("Typed"));
    await backToList(page);
    await card(page, "Sent").getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("Name").fill(name("Newer"));
    const [saved] = await query<{ id: string }>("SELECT id FROM cocktails");
    await releaseLeft(page, release);
    expect(await storedName(page, `hb_draft:cocktail:${saved!.id}`)).toBe(name("Newer"));
  });

  coHostTest("#331: an edit made during a save that matches the saved Cocktail is not unsaved", async ({ page, context }) => {
    await signInCoHost(context);
    // The server trims the name, so removing the space while it saves leaves nothing to keep.
    const { release } = await startHeldSave(page, "PUT", `${name("Sent")} `);
    await page.getByLabel("Name").fill(name("Sent"));
    release();
    await expect(page.getByRole("button", { name: "Save cocktail" })).toBeEnabled();
    await expect(page.getByText("Cocktail saved.", { exact: true })).toBeVisible();
    expect(await draftKeys(page)).toEqual([]);
  });

  /** Holds matching requests, then answers them with a server error. */
  async function holdFailure(page: Page, url: string, method: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(url, async (route) => {
      if (route.request().method() !== method) return route.fallback();
      await released;
      await route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR", message: "Synthetic failure" } } });
    });
    return async () => {
      const answered = page.waitForResponse((response) => response.request().method() === method);
      release();
      await (await answered).finished();
    };
  }

  /** Lets the server commit a save, then drops the connection so that no response arrives. */
  async function holdLost(page: Page, url: string, method: string) {
    let drop!: () => void;
    let saved!: () => void;
    const dropped = new Promise<void>((resolve) => (drop = resolve));
    const committed = new Promise<void>((resolve) => (saved = resolve));
    await page.route(url, async (route) => {
      if (route.request().method() !== method) return route.fallback();
      await route.fetch();
      saved();
      await dropped;
      await route.abort("connectionreset");
    });
    const release = async () => {
      const failed = page.waitForEvent("requestfailed", (request) => request.method() === method);
      drop();
      await failed;
      // Nothing on screen marks the end of the handler.
      await page.waitForTimeout(500);
    };
    return { committed, release };
  }

  /** Opens the seeded `Old` Cocktail's editor, with its save set to fail once released. */
  async function editOld(page: Page) {
    const gin = await seedIngredient("Gin");
    const id = await seedCocktail("Old", gin.id);
    await page.goto("/admin/cocktails");
    await card(page, "Old").getByRole("button", { name: "Edit" }).click();
    const release = await holdFailure(page, `**/api/v1/cocktails/${id}`, "PUT");
    return { key: `hb_draft:cocktail:${id}`, release };
  }

  const save = (page: Page) => page.getByRole("button", { name: "Save cocktail" }).click();

  coHostTest("#336: a late PUT keeps a Cocktail reverted while it saved", async ({ page, context }) => {
    await signInCoHost(context);
    const { key, release } = await startHeldSave(page, "PUT");
    await page.getByLabel("Name").fill(name("Old"));
    await backToList(page);
    await releaseLeft(page, release);
    expect(await draftKeys(page)).toEqual([key]);
    expect(await storedName(page, key)).toBe(name("Old"));
    await card(page, "Sent").getByRole("button", { name: "Edit" }).click();
    await expect(page.getByLabel("Name")).toHaveValue(name("Old"));
  });

  coHostTest("#336: a revert to the newly saved values is kept by the next save too", async ({ page, context }) => {
    await signInCoHost(context);
    const { id, key, release } = await startHeldSave(page, "PUT");
    await page.getByLabel("Name").fill(name("Old"));
    release();
    await expect(page.getByText("Changes made while saving are not saved yet.")).toBeVisible();
    await page.unroute(`**/api/v1/cocktails/${id}`);
    const held = await holdResponse(page, `**/api/v1/cocktails/${id}`, "PUT");
    await save(page);
    await held.reached;
    // `Sent` is now what the record held before this save.
    await page.getByLabel("Name").fill(name("Sent"));
    await backToList(page);
    await releaseLeft(page, held.release);
    expect(await storedName(page, key)).toBe(name("Sent"));
  });

  coHostTest("#336: a restored draft keeps its time when saved, and a revert is still kept", async ({ page, context }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    const id = await seedCocktail("Old", gin.id);
    const key = `hb_draft:cocktail:${id}`;
    const savedAt = "2020-01-01T00:00:00.000Z";
    await page.goto("/admin/cocktails");
    await page.evaluate(
      ({ key, value }) => sessionStorage.setItem(key, JSON.stringify(value)),
      { key, value: { name: name("Sent"), $meta: { savedAt } } },
    );
    await card(page, "Old").getByRole("button", { name: "Edit" }).click();
    const held = await holdResponse(page, `**/api/v1/cocktails/${id}`, "PUT");
    await save(page);
    await held.reached;
    expect(await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)!).$meta.savedAt, key)).toBe(savedAt);
    await page.getByLabel("Name").fill(name("Old"));
    await backToList(page);
    await releaseLeft(page, held.release);
    expect(await storedName(page, key)).toBe(name("Old"));
  });

  coHostTest("#336: a failed save clears a revert once the editor is idle", async ({ page, context, provoke }) => {
    provoke(500);
    await signInCoHost(context);
    const { key, release } = await editOld(page);
    await page.getByLabel("Name").fill(name("Sent"));
    await save(page);
    await page.getByLabel("Name").fill(name("Old"));
    expect(await storedName(page, key)).toBe(name("Old"));
    await release();
    await expect(page.getByRole("button", { name: "Save cocktail" })).toBeEnabled();
    await expect.poll(() => draftKeys(page)).toEqual([]);
  });

  coHostTest("#336: a failed save that was left leaves no draft of a revert", async ({ page, context, provoke }) => {
    provoke(500);
    await signInCoHost(context);
    const { release } = await editOld(page);
    await page.getByLabel("Name").fill(name("Sent"));
    await save(page);
    await page.getByLabel("Name").fill(name("Old"));
    await backToList(page);
    await release();
    await expect.poll(() => draftKeys(page)).toEqual([]);
    await card(page, "Old").getByRole("button", { name: "Edit" }).click();
    await expect(page.getByLabel("Name")).toHaveValue(name("Old"));
    await expect(page.getByText("Restored unsaved draft")).toHaveCount(0);
  });

  coHostTest("#336: saving an untouched Cocktail stores no draft, even when it fails", async ({ page, context, provoke }) => {
    provoke(500);
    await signInCoHost(context);
    const { release } = await editOld(page);
    await save(page);
    await expect(page.getByRole("button", { name: "Saving…" })).toBeVisible();
    expect(await draftKeys(page)).toEqual([]);
    await backToList(page);
    await release();
    expect(await draftKeys(page)).toEqual([]);
  });

  coHostTest("#336: an editor reopened before the save commits keeps the revert", async ({ page, context }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    const id = await seedCocktail("Old", gin.id);
    const key = `hb_draft:cocktail:${id}`;
    await page.goto("/admin/cocktails");
    await card(page, "Old").getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("Name").fill(name("Sent"));
    const release = await hold(page, `**/api/v1/cocktails/${id}`, "PUT");
    await save(page);
    await page.getByLabel("Name").fill(name("Old"));
    await backToList(page);
    await card(page, "Old").getByRole("button", { name: "Edit" }).click();
    await expect(page.getByText("Restored unsaved draft")).toBeVisible();
    expect(await storedName(page, key)).toBe(name("Old"));
    await releaseLeft(page, release);
    await backToList(page);
    expect(await storedName(page, key)).toBe(name("Old"));
    await card(page, "Sent").getByRole("button", { name: "Edit" }).click();
    await expect(page.getByLabel("Name")).toHaveValue(name("Old"));
  });

  coHostTest("#336: a lost response keeps a Cocktail reverted while it saved", async ({ page, context, provoke }) => {
    provoke("net::ERR_CONNECTION_RESET");
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    const id = await seedCocktail("Old", gin.id);
    const key = `hb_draft:cocktail:${id}`;
    await page.goto("/admin/cocktails");
    await card(page, "Old").getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("Name").fill(name("Sent"));
    const held = await holdLost(page, `**/api/v1/cocktails/${id}`, "PUT");
    await save(page);
    await page.getByLabel("Name").fill(name("Old"));
    // The list read on leaving has to see the new name.
    await held.committed;
    await backToList(page);
    await held.release();
    expect(await storedName(page, key)).toBe(name("Old"));
    // The server had committed, so the revert is an unsaved change to the new record.
    await card(page, "Sent").getByRole("button", { name: "Edit" }).click();
    await expect(page.getByLabel("Name")).toHaveValue(name("Old"));
  });

  coHostTest("STR-024: a re-read keeps typed alt text unless the server's changed", async ({ page, context, provoke }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    const id = await seedCocktail("Alt", gin.id);
    const body = await heavyPhoto();
    await photo(id, body);
    const second = await photo(id, body, 1);
    await page.goto("/admin/cocktails");
    await card(page, "Alt").getByRole("button", { name: "Edit" }).click();
    await managePhotos(page);
    const gallery = page.getByRole("list", { name: "Gallery" }).getByRole("listitem");
    const first = page.getByLabel("Alt text for photo 1");
    await first.fill("Typed, not saved");
    await page.getByLabel("Alt text for photo 2").fill("Also typed");

    // Another tab renamed the second photo.
    await query("UPDATE cocktail_photos SET alt_text = 'From another tab' WHERE id = $1", [second]);
    provoke(503);
    await page.route("**/photos/*", (route) =>
      route.request().method() === "PATCH"
        ? route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE" } } })
        : route.fallback(),
    );
    await gallery.nth(0).getByRole("button", { name: "Save" }).click();
    await expect(page.getByLabel("Alt text for photo 2")).toHaveValue("From another tab");
    await expect(first).toHaveValue("Typed, not saved");
  });

  coHostTest("STR-024: a bottle list that fails to load can be retried", async ({ page, context, provoke }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin", [{ brand: "Beefeater" }]);
    await seedCocktail("Pinned", gin.id);
    await query("UPDATE recipe_items SET pinned_bottle_id = $1", [gin.bottleIds[0]]);
    provoke(500);
    await page.route(`**/api/v1/ingredients/${gin.id}`, (route) =>
      route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR" } } }),
    );
    await page.goto("/admin/cocktails");
    await card(page, "Pinned").getByRole("button", { name: "Edit" }).click();
    const row = ingredientRow(page, 1);
    await expect(row).toContainText("Specific bottle (not loaded)");
    await expect(row).not.toContainText("Loading bottle…");
    await row.getByRole("button").click();
    const sheet = recipeSheet(page);
    await expect(sheet.getByRole("alert")).toContainText("Could not load bottles.");
    await assertLayout(page);
    await page.unroute(`**/api/v1/ingredients/${gin.id}`);
    await sheet.getByRole("button", { name: "Retry" }).click();
    await expect(sheet.getByLabel("Specific bottle").locator("option:checked")).toHaveText("Beefeater");
    await expect(sheet.getByRole("alert")).toHaveCount(0);
  });

  coHostTest("#243: a missing ingredient is created from the picker without losing the recipe", async ({
    page,
    context,
    provoke,
  }) => {
    await signInCoHost(context);
    await seedIngredient("Gin");
    await page.goto("/admin/cocktails");
    await page.getByRole("button", { name: "New cocktail" }).click();
    await page.getByLabel("Name").fill(name("Kept"));
    await page.getByRole("button", { name: "+ Add ingredient" }).click();
    const sheet = recipeSheet(page);
    const create = sheet.getByRole("button", { name: /to stock$/ });
    // An exact match, whatever its case, offers nothing to create.
    await sheet.getByLabel("Search ingredients").fill(name("Gin").toUpperCase());
    await expect(sheet.getByRole("button", { name: name("Gin"), exact: true })).toBeVisible();
    await expect(create).toHaveCount(0);
    await sheet.getByLabel("Search ingredients").fill(name("Elderflower"));
    await create.click();
    await expect(sheet.getByLabel("Name")).toHaveValue(name("Elderflower"));
    await expect(sheet.getByRole("switch", { name: "In stock now" })).toBeChecked();
    await expect(sheet.getByRole("group", { name: "Category" }).getByRole("button")).toHaveCount(9);
    await assertLayout(page);

    // Back returns to the search, which is kept.
    await sheet.getByRole("button", { name: "Back to search" }).click();
    await expect(sheet.getByLabel("Search ingredients")).toHaveValue(name("Elderflower"));
    await create.click();

    provoke(409);
    await sheet.getByLabel("Name").fill(name("Gin"));
    await sheet.getByRole("button", { name: "Create & add" }).click();
    await expect(sheet.getByRole("alert")).toContainText("already exists");
    await sheet.getByLabel("Name").fill(name("Elderflower"));
    await sheet.getByRole("button", { name: "liqueur" }).click();
    await sheet.getByRole("button", { name: "Create & add" }).click();

    await expect(sheet.getByRole("heading", { name: name("Elderflower") })).toBeFocused();
    await sheet.getByLabel("Quantity").fill("0.75");
    await sheet.getByRole("switch", { name: "Required" }).click();
    await assertLayout(page);
    await sheet.getByRole("button", { name: "Done" }).click();
    await expect(ingredientRow(page, 1)).toContainText("0.75 oz");
    await expect(ingredientRow(page, 1)).toContainText("Optional");
    await expect(page.getByLabel("Name")).toHaveValue(name("Kept"));
    const [made] = await query("SELECT category, direct_in_stock FROM canonical_ingredients WHERE name = $1", [
      name("Elderflower"),
    ]);
    expect(made).toEqual({ category: "liqueur", direct_in_stock: true });

    // Reorder and remove from the row's Sheet; the last row cannot be removed.
    await ingredientRow(page, 1).getByRole("button").click();
    await expect(sheet.getByRole("button", { name: "Remove" })).toBeDisabled();
    await sheet.getByRole("button", { name: "Close" }).click();
    await addIngredient(page, "Gin", "dash");
    await ingredientRow(page, 2).getByRole("button").click();
    await sheet.getByRole("button", { name: "Move up" }).click();
    await assertLayout(page);
    await sheet.getByRole("button", { name: "Done" }).click();
    await expect(ingredientRow(page, 1)).toContainText(name("Gin"));
    await ingredientRow(page, 1).getByRole("button").click();
    await sheet.getByRole("button", { name: "Remove" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(ingredientRow(page, 1)).toContainText(name("Elderflower"));
  });

  coHostTest("#243: only a change to an unmeasured unit drops the quantity", async ({ page, context }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    const id = await seedCocktail("Garnished", gin.id);
    await query("UPDATE recipe_items SET quantity = 2, unit = 'garnish' WHERE cocktail_id = $1", [id]);
    await page.goto("/admin/cocktails");
    await card(page, "Garnished").getByRole("button", { name: "Edit" }).click();
    await ingredientRow(page, 1).getByRole("button").click();
    const sheet = recipeSheet(page);
    // Passing through the field.
    await unitField(sheet).focus();
    await unitField(sheet).blur();
    await expect(sheet.getByLabel("Quantity")).toHaveValue("2");
    await unitField(sheet).press("Enter");
    await expect(sheet).toHaveCount(0);
    const saved = page.waitForResponse((response) => response.request().method() === "PUT");
    await page.getByRole("button", { name: "Save cocktail" }).click();
    expect((await saved).status()).toBe(200);
    const stored = () => query("SELECT quantity::float AS quantity, unit FROM recipe_items WHERE cocktail_id = $1", [id]);
    expect(await stored()).toEqual([{ quantity: 2, unit: "garnish" }]);

    // Enter submits without a blur, on an added row too.
    await page.getByRole("button", { name: "+ Add ingredient" }).click();
    await pickIngredient(sheet, "Gin");
    await sheet.getByLabel("Quantity").fill("3");
    await unitField(sheet).fill("top");
    await unitField(sheet).press("Enter");
    await expect(ingredientRow(page, 2)).toContainText("Top");
    await expect(ingredientRow(page, 2)).not.toContainText("3");
  });

  coHostTest("#243: a refused save opens Details & tags and jumps to the field", async ({ page, context, provoke }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    const id = await seedCocktail("Refused", gin.id);
    await page.goto("/admin/cocktails");
    await card(page, "Refused").getByRole("button", { name: "Edit" }).click();
    await expect(page.getByLabel("Attribution")).toHaveCount(0);
    provoke(422);
    await page.route(`**/api/v1/cocktails/${id}`, (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({
            status: 422,
            json: {
              error: {
                code: "VALIDATION_ERROR",
                details: { fields: [{ field: "attribution", message: "Too long" }] },
              },
            },
          })
        : route.fallback(),
    );
    await page.getByRole("button", { name: "Save cocktail" }).click();
    const attribution = page.getByLabel("Attribution");
    await expect(attribution).toBeFocused();
    await expect(attribution).toHaveAttribute("aria-invalid", "true");
    await expect(attribution).toHaveAccessibleDescription("Too long");
    await expect(page.getByText("1 field needs attention")).toBeInViewport();
    await openDetails(page);
    await expect(attribution).toHaveCount(0);
    await page.getByRole("navigation", { name: "Fields to fix" }).getByRole("button", { name: "Attribution" }).click();
    await expect(attribution).toBeFocused();
    await assertLayout(page);
  });

  coHostTest("STR-024: the gallery re-reads after a refusal and guards a running upload", async ({ page, context, provoke }) => {
    await signInCoHost(context);
    const gin = await seedIngredient("Gin");
    const id = await seedCocktail("Gallery", gin.id);
    const body = await heavyPhoto();
    await photo(id, body);
    const second = await photo(id, body, 1);
    await page.goto("/admin/cocktails");
    await card(page, "Gallery").getByRole("button", { name: "Edit" }).click();
    await managePhotos(page);
    const gallery = page.getByRole("list", { name: "Gallery" }).getByRole("listitem");
    await expect(gallery).toHaveCount(2);

    // Another tab deleted the second photo.
    await query("DELETE FROM cocktail_photos WHERE id = $1", [second]);
    provoke(404);
    await gallery.nth(1).getByRole("button", { name: "Use as cover" }).click();
    await expect(gallery).toHaveCount(1);

    // Another tab added a photo, which the refused upload's re-read shows.
    await photo(id, body, 1);
    provoke(503);
    await page.route("**/photos", (route) =>
      route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE" } } }),
    );
    const file = { name: "new.jpg", mimeType: "image/jpeg", buffer: Buffer.from("synthetic") };
    await page.getByLabel("Add photos").setInputFiles(file);
    await expect(page.getByText("new.jpg: Service temporarily busy — please retry")).toBeVisible();
    await expect(gallery).toHaveCount(2);
    await page.unroute("**/photos");

    await hold(page, "**/photos", "POST");
    await page.getByLabel("Add photos").setInputFiles(file);
    await expect(page.getByRole("button", { name: "Cancel upload" })).toBeVisible();
    await assertLayout(page);
    await page.getByRole("button", { name: "Back to list" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("A photo is still uploading");
    await assertLayout(page);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel upload" })).toBeVisible();

    // Collapsing the panel must not drop the guard.
    await page.getByRole("button", { name: "Hide photos" }).click();
    await expect(page.getByRole("button", { name: "Cancel upload" })).toBeHidden();
    await page.getByRole("button", { name: "Back to list" }).click();
    await expect(dialog).toContainText("A photo is still uploading");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await managePhotos(page);

    const aborted = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/photos"));
    await page.getByRole("button", { name: "Cancel upload" }).click();
    await aborted;
    await expect(page.getByText("Upload cancelled.", { exact: false })).toBeVisible();

    await page.getByLabel("Add photos").setInputFiles(file);
    const left = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/photos"));
    await page.getByRole("button", { name: "Back to list" }).click();
    await dialog.getByRole("button", { name: "Leave and cancel upload" }).click();
    await left;
    await expect(card(page, "Gallery")).toBeVisible();
  });
});

test.describe("#238 the detail page's back link keeps the catalog position", () => {
  const FILTERED = "/?makeableOnly=false&tag=house&sort=-createdAt";
  const ids = new Map<string, string>();

  test.beforeAll(async () => {
    await resetCatalog();
    const gin = await ingredient("Gin");
    const absent = await ingredient("Absinthe", false);
    for (let n = 1; n <= 14; n++) {
      const name = `House ${String(n).padStart(2, "0")}`;
      ids.set(name, await cocktail(name, [{ ingredientId: n === 4 ? absent : gin }], { tags: ["house"] }));
    }
    await cocktail("Untagged", [{ ingredientId: gin }]);
  });

  const link = (page: Page, name: string) => page.getByRole("link", { name: new RegExp(name) });
  const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

  /** Scrolls the filtered catalog down to a card, opens it, and returns what Back has to restore. */
  async function openFromCatalog(page: Page, name: string) {
    await page.goto(FILTERED, { waitUntil: "networkidle" });
    await expect(cards(page)).toHaveCount(14);
    const shown = await cards(page).allTextContents();
    await link(page, name).scrollIntoViewIfNeeded();
    const y = await scrollY(page);
    expect(y).toBeGreaterThan(0);
    await link(page, name).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
    return { shown, y };
  }

  async function expectRestored(page: Page, { shown, y }: { shown: string[]; y: number }) {
    await expect(page).toHaveURL(`${ORIGIN}${FILTERED}`);
    await expect(cards(page)).toHaveText(shown);
    await expect.poll(async () => Math.abs((await scrollY(page)) - y)).toBeLessThanOrEqual(2);
  }

  // Older Safari and Firefox have no Navigation API, so the fallback is run too.
  for (const api of ["with", "without"]) {
    test(`restores filters, sort and scroll, ${api} the Navigation API`, async ({ context, page }) => {
      const problems = watchProblems(page);
      await guest(context);
      if (api === "without") {
        await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
      }

      const makeable = await openFromCatalog(page, "House 03");
      await page.getByRole("link", { name: "Drinks", exact: true }).click();
      await expectRestored(page, makeable);

      const unavailable = await openFromCatalog(page, "House 04");
      await page.getByRole("link", { name: "Drinks", exact: true }).click();
      await expectRestored(page, unavailable);

      // A reload keeps the catalog behind the page. Scroll is not asserted: after a reload the
      // browser's own Back button does not restore it either.
      const reloaded = await openFromCatalog(page, "House 03");
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("link", { name: "Drinks", exact: true }).click();
      await expect(page).toHaveURL(`${ORIGIN}${FILTERED}`);
      await expect(cards(page)).toHaveText(reloaded.shown);
      expect(problems).toEqual([]);
    });

    test(`goes to / when the catalog is not the previous page, ${api} the Navigation API`, async ({ context, page }) => {
      await guest(context);
      if (api === "without") {
        await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
      }
      const back = page.getByRole("link", { name: "Drinks", exact: true });
      const path = `/cocktails/${ids.get("House 03")}`;
      const atRoot = async () => {
        await expect(page).toHaveURL(`${ORIGIN}/`);
        await expect(cards(page)).toHaveCount(14);
      };

      // A shared or QR link.
      await page.goto(path, { waitUntil: "networkidle" });
      await expect(back).toHaveAttribute("href", "/");
      await back.click();
      await atRoot();

      // One drink to another.
      await page.goto(`/cocktails/${ids.get("House 02")}`);
      await page.goto(path, { waitUntil: "networkidle" });
      await back.click();
      await atRoot();

      // Away to another site and back to the same drink, as with Google sign-in.
      const elsewhere = "https://accounts.example.test/";
      await page.route(elsewhere, (route) => route.fulfill({ contentType: "text/html", body: "<p>Sign in</p>" }));
      await openFromCatalog(page, "House 03");
      await page.goto(elsewhere);
      await page.goto(path, { waitUntil: "networkidle" });
      await back.click();
      await atRoot();
    });
  }

  test.describe("without the Navigation API, only the entry a card opened goes back", () => {
    test.beforeEach(async ({ context, page }) => {
      await guest(context);
      await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
    });

    const back = (page: Page) => page.getByRole("link", { name: "Drinks", exact: true });
    const detail = () => `/cocktails/${ids.get("House 03")}`;

    test("not the earlier shared-link entry for the same drink", async ({ page }) => {
      await page.goto(detail(), { waitUntil: "networkidle" });
      await back(page).click();
      await expect(page).toHaveURL(`${ORIGIN}/`);
      await link(page, "House 03").click();
      await expect(page).toHaveURL(`${ORIGIN}${detail()}`);
      await back(page).click();
      await expect(page).toHaveURL(`${ORIGIN}/`);
      await expect(cards(page)).toHaveCount(14);

      await page.goBack();
      await expect(page).toHaveURL(`${ORIGIN}${detail()}`);
      await back(page).click();
      await expect(page).toHaveURL(`${ORIGIN}/`);
    });

    test("not the entry that Back returns to after a tap it cancelled", async ({ page }) => {
      const elsewhere = "https://accounts.example.test/";
      await page.route(elsewhere, (route) => route.fulfill({ contentType: "text/html", body: "<p>Sign in</p>" }));
      await page.goto(elsewhere);
      await page.goto(detail(), { waitUntil: "networkidle" });
      await back(page).click();
      await expect(page).toHaveURL(`${ORIGIN}/`);
      await expect(cards(page)).toHaveCount(14);

      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(
        (url) => url.pathname === detail(),
        async (route) => {
          await held;
          await route.continue().catch(() => {});
        },
      );
      const sent = page.waitForRequest((request) => new URL(request.url()).pathname === detail());
      await link(page, "House 03").click();
      await sent;
      await expect(page).toHaveURL(`${ORIGIN}/`);
      await page.goBack();
      // Back before the drink page arrived: this is the first entry again.
      await expect(page).toHaveURL(`${ORIGIN}${detail()}`);
      release();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("House 03");
      await back(page).click();
      await expect(page).toHaveURL(`${ORIGIN}/`);
    });

    test("not a return from another site at the history limit", async ({ page }) => {
      const elsewhere = "https://accounts.example.test/";
      await page.route(elsewhere, (route) => route.fulfill({ contentType: "text/html", body: "<p>Sign in</p>" }));
      await page.goto("/", { waitUntil: "networkidle" });
      await page.evaluate(() => {
        for (let n = 0; n < 60; n++) window.history.pushState(window.history.state, "");
      });
      const length = () => page.evaluate(() => window.history.length);
      await openFromCatalog(page, "House 03");
      const atCard = await length();
      await page.goto(elsewhere);
      await page.goto(detail(), { waitUntil: "networkidle" });
      expect(await length()).toBe(atCard);
      await back(page).click();
      await expect(page).toHaveURL(`${ORIGIN}/`);
    });
  });

  test("ignores a second tap while the catalog is still coming back", async ({ context, page }) => {
    await guest(context);
    const { shown } = await openFromCatalog(page, "House 03");
    // After a reload the catalog has to be fetched again, so going back takes a while.
    await page.reload({ waitUntil: "networkidle" });
    await page.route(
      (url) => url.pathname === "/",
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await route.continue().catch(() => {});
      },
    );
    const back = page.getByRole("link", { name: "Drinks", exact: true });
    await back.click();
    await expect(page).toHaveURL(`${ORIGIN}${FILTERED}`);
    await back.click({ noWaitAfter: true });
    await page.waitForTimeout(2500);
    await expect(page).toHaveURL(`${ORIGIN}${FILTERED}`);
    await expect(cards(page)).toHaveText(shown);
  });

  test("leaves modified and middle clicks to the browser", async ({ context, page }) => {
    await guest(context);
    await openFromCatalog(page, "House 03");
    const back = page.getByRole("link", { name: "Drinks", exact: true });
    for (const options of [{ modifiers: ["ControlOrMeta" as const] }, { button: "middle" as const }]) {
      const opened = context.waitForEvent("page");
      await back.click(options);
      const tab = await opened;
      await expect(tab).toHaveURL(`${ORIGIN}/`);
      await tab.close();
      await expect(page).toHaveURL(`${ORIGIN}/cocktails/${ids.get("House 03")}`);
    }
  });
});
