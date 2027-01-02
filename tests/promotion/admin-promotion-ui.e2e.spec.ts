// VER-006 T24-T25 at 360x800: Co-Host Promotion Mode settings and the zero-token Deck Preview (STR-034).
import { expect, test, type BrowserContext, type Page, type Route } from "../support/e2e-test";

import {
  addGuestPass,
  closeSeedDb,
  ORIGIN,
  query,
  resetAccessState,
  signInCoHost,
  signInLockedGuest,
} from "../support/sessions";
import {
  assertLayout,
  browserStorage,
  countIntervals,
  intervalCalls,
  pairDisplay,
  recordTraffic,
  resetPromotion,
  seedCocktail,
  seedCocktailsBulk,
  seedReview,
  seedWriteToken,
  storedSettings,
} from "./support/admin-helpers";

test.skip(({ viewport }) => viewport?.width !== 360, "360px suite: runs under mobile-360");

const PATH = "/admin/promotion";
const SETTINGS = "/api/v1/promotion/settings";
const LONG = "Grandmother Wilhelmina's Barrel-Aged Smoked Maple Old Fashioned Supercalifragilisticexpialidocious";
const XSS = "<img src=x onerror=alert(1)> so good";

test.beforeEach(resetPromotion);
test.afterAll(async () => {
  await resetPromotion();
  await resetAccessState();
  await closeSeedDb();
});

const slideInput = (page: Page) => page.getByLabel("Slide Duration (5–60 seconds)");
const commentInput = (page: Page) => page.getByLabel("Comment Rotation Interval (3–20 seconds)");
const rotateBox = (page: Page) => page.getByLabel("Rotate High-Rater Comments within each slide");
const saveButton = (page: Page) => page.getByRole("button", { name: "Save promotion settings" });
const choice = (page: Page, name: string, option: "Default" | "Pinned" | "Excluded") =>
  page.getByRole("radiogroup", { name: `Override for ${name}`, exact: true }).getByRole("radio", { name: option });
const pinned = (page: Page) => page.getByTestId("pinned-item").locator("bdi");
const slides = (page: Page) => page.getByTestId("preview-slide").locator("h3 bdi");
const ineligible = (page: Page) => page.getByRole("region", { name: "Ineligible pinned cocktails" });
const saved = (page: Page) => page.getByText("Settings saved. Paired displays will update within 60 seconds.");

async function open(page: Page) {
  await page.goto(PATH);
  await expect(slideInput(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Refresh preview" })).toBeEnabled();
}

/** The PUT bodies the page sends. */
function puts(page: Page) {
  const bodies: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT") bodies.push(request.postDataJSON());
  });
  return bodies;
}

async function changeElsewhere(context: BrowserContext, token: string, slide: number, pinnedIds: string[] = []) {
  const response = await context.request.put(`${ORIGIN}${SETTINGS}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      rotationSettings: { slideDurationSeconds: slide, rotateCommentsWithinSlide: true, commentRotationSeconds: 7 },
      pinnedCocktailIds: pinnedIds,
      excludedCocktailIds: [],
    },
  });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { updatedAt: string }).updatedAt;
}

const fail = (route: Route, status: number, code: string, details: unknown = {}) =>
  route.fulfill({ status, json: { error: { code, message: code, details } } });

test("T24 curates, reorders, saves and previews with zero tokens, as a Co-Host who is also a display", async ({
  context,
  page,
}) => {
  await signInCoHost(context);
  await pairDisplay(context, "Kitchen tablet");
  const ids = {
    aperol: await seedCocktail("Aperol Spritz", { hue: 20 }),
    boulevardier: await seedCocktail("Boulevardier", { hue: 350 }),
    daiquiri: await seedCocktail("Daiquiri", { hue: 90 }),
    negroni: await seedCocktail("Negroni", { hue: 5 }),
    long: await seedCocktail(LONG, { hue: 200 }),
  };
  await seedCocktail("Last Word", { inStock: false, photo: false });
  await seedReview(ids.negroni, "Alex Rivera", XSS);
  // A reviewer with a Google avatar: it is kept as a hash, and only the gated route may name it.
  await seedReview(ids.boulevardier, "Blake Stone", "Bitter and lovely", "0123456789abcdef");
  await countIntervals(page);
  const traffic = recordTraffic(page);
  const bodies = puts(page);
  await open(page);
  await assertLayout(page);
  await expect(page.getByRole("link", { name: "Manage Paired Displays" })).toHaveAttribute("href", "/admin/displays");
  await expect(page.getByRole("navigation", { name: "Co-Host" }).getByRole("link", { name: "TV" })).toHaveAttribute(
    "href",
    PATH,
  );
  const lastWord = page.getByTestId("override-row").filter({ hasText: "Last Word" });
  await expect(lastWord).toContainText("Missing ingredients");
  await expect(lastWord).toContainText("No cover photo");

  // Mutual exclusion: one choice per Cocktail, and switching removes it from the other list.
  await choice(page, "Negroni", "Excluded").check();
  await choice(page, "Negroni", "Pinned").check();
  await expect(choice(page, "Negroni", "Excluded")).not.toBeChecked();
  await choice(page, "Aperol Spritz", "Pinned").check();
  await choice(page, "Last Word", "Pinned").check();
  await choice(page, "Daiquiri", "Pinned").check();
  await choice(page, "Daiquiri", "Excluded").check();
  await expect(choice(page, "Daiquiri", "Pinned")).not.toBeChecked();
  await choice(page, "Boulevardier", "Pinned").check();
  await choice(page, "Boulevardier", "Default").check();
  await expect(pinned(page)).toHaveText(["Negroni", "Aperol Spritz", "Last Word"]);
  await expect(page.getByTestId("pinned-item").nth(2)).toContainText("Missing required ingredients");
  await expect(page.getByTestId("pinned-item").nth(2)).toContainText("No cover photo");

  const up = (name: string) => page.getByRole("button", { name: `Move ${name} up` });
  const down = (name: string) => page.getByRole("button", { name: `Move ${name} down` });
  await expect(up("Negroni")).toBeDisabled();
  await expect(down("Last Word")).toBeDisabled();
  await up("Last Word").click();
  await expect(pinned(page)).toHaveText(["Negroni", "Last Word", "Aperol Spritz"]);
  await expect(up("Last Word")).toBeFocused();
  await up("Last Word").click();
  // Now first, so Up is disabled and focus moves to Down.
  await expect(down("Last Word")).toBeFocused();
  await down("Negroni").click();
  await expect(pinned(page)).toHaveText(["Last Word", "Aperol Spritz", "Negroni"]);
  await expect(up("Negroni")).toBeFocused();
  await choice(page, LONG, "Pinned").check();
  await page.getByRole("button", { name: `Unpin ${LONG}` }).click();
  await expect(page.getByRole("button", { name: "Unpin Negroni" })).toBeFocused();
  await expect(choice(page, LONG, "Default")).toBeChecked();
  await assertLayout(page);

  await expect(page.getByText("Unsaved changes")).toBeVisible();
  // The live region is there before the news, so that the confirmation is announced.
  await expect(page.getByTestId("save-status")).toBeAttached();
  await expect(page.getByTestId("save-status")).toHaveAttribute("role", "status");
  await expect(page.getByTestId("save-status")).toBeEmpty();
  await saveButton(page).click();
  await expect(page.getByTestId("save-status")).toContainText("Settings saved.");
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  expect(Object.keys(bodies[0]!).sort()).toEqual([
    "excludedCocktailIds",
    "expectedUpdatedAt",
    "pinnedCocktailIds",
    "rotationSettings",
  ]);
  expect(await storedSettings()).toMatchObject({
    pinned: ["Last Word", "Aperol Spritz", "Negroni"],
    excluded: ["Daiquiri"],
  });

  const server = (await (await context.request.get("/api/v1/promotion/preview")).json()) as {
    slides: { name: string; heroPhoto: { thumbUrl: string } }[];
  };
  expect(server.slides.map((slide) => slide.name)).toEqual(["Aperol Spritz", "Negroni", "Boulevardier", LONG]);
  await expect(slides(page)).toHaveText(server.slides.map((slide) => slide.name));
  await expect(page.getByText("4 eligible slides")).toBeVisible();
  await expect(page.getByText("1 excluded")).toBeVisible();
  for (const [index, slide] of server.slides.entries()) {
    const image = page.getByTestId("preview-slide").nth(index).getByRole("img", { name: slide.name });
    await expect(image).toHaveAttribute("src", slide.heroPhoto.thumbUrl);
    await image.scrollIntoViewIfNeeded();
    await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
  }
  await expect(ineligible(page)).toContainText("Last Word (#1)");
  await expect(ineligible(page).getByText("Not Makeable", { exact: true })).toBeVisible();
  await expect(ineligible(page).getByText("No cover photo", { exact: true })).toBeVisible();
  await expect(page.getByTestId("qr-placeholder")).toHaveCount(4);
  await expect(page.getByTestId("qr-placeholder").first()).toContainText("live Rolling QR codes are generated only");
  const negroni = page.getByTestId("preview-slide").nth(1);
  await expect(negroni).toContainText("4.5 ★ (1)");
  await expect(negroni).toContainText(XSS);
  await expect(negroni.getByTestId("avatar-initials")).toHaveText("AR");
  await expect(page.getByTestId("preview-slide").first()).toContainText("Be the first to rate!");
  await expect(page.getByTestId("preview-slide").nth(2).locator(`img[src^="/api/v1/media/avatars/"]`)).toHaveCount(1);
  await assertLayout(page);

  const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/v1/promotion/preview"));
  await page.getByRole("button", { name: "Refresh preview" }).click();
  await refreshed;

  expect(traffic.urls.filter((url) => url.includes("/api/v1/promotion/deck"))).toEqual([]);
  expect(traffic.urls.filter((url) => url.includes("/enter/qr"))).toEqual([]);
  const received = await Promise.all(traffic.bodies);
  expect(received.filter((body) => body.includes("/enter/qr?t="))).toEqual([]);
  expect(await page.content()).not.toContain("/enter/qr?t=");
  expect(await page.content()).not.toContain("@example.com");
  expect(traffic.problems).toEqual([]);

  // VER-006 Non-Functional checks on every promotion response the page received.
  expect(new Set(traffic.promotion.map((response) => response.path))).toEqual(
    new Set([SETTINGS, "/api/v1/promotion/preview"]),
  );
  for (const response of traffic.promotion) {
    expect(response.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(response.headers["x-request-id"]).toBeTruthy();
    expect(await response.body).not.toMatch(/@example\.com|googleusercontent\.com/);
  }
  const display = (await context.cookies()).find((cookie) => cookie.name === "hb_display");
  expect(display?.value).toBeTruthy();
  expect(await browserStorage(page)).not.toContain(display!.value);
  expect(await intervalCalls(page)).toEqual([]);
});

test("T25 validates without clamping and resolves 409 by reloading or overwriting", async ({ context, page }) => {
  const { userProfileId } = await signInCoHost(context);
  const token = await seedWriteToken(userProfileId);
  const negroni = await seedCocktail("Negroni", { hue: 5 });
  await seedCocktail("Aperol Spritz", { hue: 20 });
  const bodies = puts(page);
  const traffic = recordTraffic(page);
  await open(page);

  for (const [input, value, message] of [
    [slideInput(page), "3", "Enter a whole number from 5 to 60 seconds."],
    [slideInput(page), "61", "Enter a whole number from 5 to 60 seconds."],
    [slideInput(page), "", "Enter a whole number from 5 to 60 seconds."],
    [slideInput(page), "7.5", "Enter a whole number from 5 to 60 seconds."],
    [commentInput(page), "2", "Enter a whole number from 3 to 20 seconds."],
    [commentInput(page), "25", "Enter a whole number from 3 to 20 seconds."],
  ] as const) {
    const before = await input.inputValue();
    await input.fill(value);
    await input.blur();
    await expect(page.getByText(message)).toBeVisible();
    await expect(input).toHaveValue(value);
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(saveButton(page)).toBeDisabled();
    await assertLayout(page);
    await input.fill(before);
  }
  await slideInput(page).press("Enter");
  await expect(saved(page)).toBeVisible();
  bodies.length = 0;

  await commentInput(page).fill("20");
  await expect(page.getByText("Comments only rotate within a slide")).toBeVisible();
  await rotateBox(page).uncheck();
  await expect(page.getByText("Comments only rotate within a slide")).toHaveCount(0);
  await expect(commentInput(page)).toBeEditable();
  await commentInput(page).fill("9");
  await slideInput(page).fill("30");
  await choice(page, "Aperol Spritz", "Excluded").check();

  const theirs = await changeElsewhere(context, token, 40, [negroni]);
  await saveButton(page).click();
  const conflict = page.getByRole("alert").filter({ hasText: "Another host just changed these settings" });
  await expect(conflict).toContainText(theirs);
  await expect(slideInput(page)).toHaveValue("30");
  await expect(commentInput(page)).toHaveValue("9");
  await expect(rotateBox(page)).not.toBeChecked();
  await expect(choice(page, "Aperol Spritz", "Excluded")).toBeChecked();
  await expect(choice(page, "Negroni", "Default")).toBeChecked();
  expect(await storedSettings()).toMatchObject({ slide: 40, pinned: ["Negroni"], excluded: [] });
  await assertLayout(page);

  await conflict.getByRole("button", { name: "Reload latest settings" }).click();
  await expect(conflict).toHaveCount(0);
  await expect(slideInput(page)).toHaveValue("40");
  await expect(commentInput(page)).toHaveValue("7");
  await expect(rotateBox(page)).toBeChecked();
  await expect(pinned(page)).toHaveText(["Negroni"]);
  await expect(choice(page, "Aperol Spritz", "Default")).toBeChecked();
  await expect(slides(page)).toHaveText(["Negroni", "Aperol Spritz"]);

  await slideInput(page).fill("22");
  await choice(page, "Aperol Spritz", "Pinned").check();
  // Unlike the order already on screen, so that only a refreshed preview can match it.
  await page.getByRole("button", { name: "Move Aperol Spritz up" }).click();
  await changeElsewhere(context, token, 50);
  await saveButton(page).click();
  await expect(conflict).toBeVisible();
  await conflict.getByRole("button", { name: "Overwrite with my changes" }).click();
  await expect(saved(page)).toBeVisible();
  await expect(conflict).toHaveCount(0);
  expect(bodies.at(-2)).toHaveProperty("expectedUpdatedAt");
  expect(bodies.at(-1)).not.toHaveProperty("expectedUpdatedAt");
  expect(await storedSettings()).toEqual({
    slide: 22,
    rotate: true,
    comment: 7,
    pinned: ["Aperol Spritz", "Negroni"],
    excluded: [],
  });
  await expect(slides(page)).toHaveText(["Aperol Spritz", "Negroni"]);

  // The next ordinary save carries the new token, so it does not conflict.
  await slideInput(page).fill("23");
  await saveButton(page).click();
  await expect(saved(page)).toBeVisible();
  expect(await storedSettings()).toMatchObject({ slide: 23 });
  expect(traffic.promotion.length).toBeGreaterThan(5);
  for (const response of traffic.promotion) {
    expect(response.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(response.headers["x-request-id"]).toBeTruthy();
    expect(await response.body).not.toMatch(/@example\.com|googleusercontent\.com/);
  }
});

test("retries a failed reload after a 409 as a reload", async ({ context, page }) => {
  const { userProfileId } = await signInCoHost(context);
  const token = await seedWriteToken(userProfileId);
  const negroni = await seedCocktail("Negroni");
  await seedCocktail("Aperol Spritz");
  await open(page);
  await slideInput(page).fill("22");
  await changeElsewhere(context, token, 40, [negroni]);
  await saveButton(page).click();
  const conflict = page.getByRole("alert").filter({ hasText: "Another host just changed these settings" });
  await expect(conflict).toBeVisible();

  let failures = 1;
  await page.route(`**${SETTINGS}`, (route) =>
    route.request().method() === "GET" && failures-- > 0 ? fail(route, 503, "SERVICE_UNAVAILABLE") : route.continue(),
  );
  await conflict.getByRole("button", { name: "Reload latest settings" }).click();
  const loadError = page.getByRole("alert").filter({ hasText: "Could not load the settings." });
  await expect(loadError).toBeVisible();
  await expect(slideInput(page)).toHaveValue("22");
  await expect(conflict).toBeVisible();

  const refetched = page.waitForRequest((request) => request.url().endsWith("/api/v1/promotion/preview"));
  await loadError.getByRole("button", { name: "Try again" }).click();
  await refetched;
  await expect(conflict).toHaveCount(0);
  await expect(loadError).toHaveCount(0);
  await expect(slideInput(page)).toHaveValue("40");
  await expect(pinned(page)).toHaveText(["Negroni"]);
  await expect(slides(page)).toHaveText(["Negroni", "Aperol Spritz"]);
});

test("reorders pinned Cocktails by drag and drop", async ({ context, page }) => {
  await signInCoHost(context);
  for (const name of ["Americano", "Bellini", "Cosmopolitan"]) await seedCocktail(name);
  await open(page);
  for (const name of ["Americano", "Bellini", "Cosmopolitan"]) await choice(page, name, "Pinned").check();
  const items = page.getByTestId("pinned-item");
  await items.nth(2).locator("bdi").dragTo(items.nth(0).locator("bdi"));
  await expect(pinned(page)).toHaveText(["Cosmopolitan", "Americano", "Bellini"]);
  await items.nth(0).locator("bdi").dragTo(items.nth(2).locator("bdi"));
  await expect(pinned(page)).toHaveText(["Americano", "Bellini", "Cosmopolitan"]);
  await items.nth(1).locator("bdi").dragTo(items.nth(0).locator("bdi"));
  await saveButton(page).click();
  await expect(saved(page)).toBeVisible();
  expect((await storedSettings()).pinned).toEqual(["Bellini", "Americano", "Cosmopolitan"]);
  await expect(slides(page)).toHaveText(["Bellini", "Americano", "Cosmopolitan"]);
});

test("shows no settings or catalog data to anyone but a Co-Host", async ({ context, page }) => {
  await seedCocktail("Secret Negroni");
  const check = async (location: string | RegExp) => {
    const response = await context.request.get(PATH, { maxRedirects: 0 });
    expect(response.status()).toBeGreaterThanOrEqual(300);
    expect(await response.text()).not.toContain("Secret Negroni");
    const traffic = recordTraffic(page);
    await page.goto(PATH);
    expect(new URL(page.url()).pathname).toMatch(location);
    await expect(page.getByLabel("Slide Duration (5–60 seconds)")).toHaveCount(0);
    expect(traffic.urls.filter((url) => url.includes("/api/v1/promotion/"))).toEqual([]);
  };
  await check(/^\/gate$/);
  await addGuestPass(context);
  await check(/^\/(gate)?$/);
  await signInLockedGuest(context);
  await check(/^\/(gate)?$/);
  for (const path of [SETTINGS, "/api/v1/promotion/preview"]) {
    const response = await context.request.get(path);
    expect(response.status()).toBe(403);
    expect(await response.text()).not.toContain("Secret Negroni");
  }
});

test("maps 422 fields to their controls and keeps the draft", async ({ context, page }) => {
  await signInCoHost(context);
  const doomed = await seedCocktail("Doomed Sour");
  await seedCocktail("Negroni");
  await open(page);
  await choice(page, "Doomed Sour", "Pinned").check();
  await slideInput(page).fill("12");

  // A real 422: the Cocktail is deleted after the page loaded it.
  await query("DELETE FROM cocktails WHERE id = $1", [doomed]);
  await saveButton(page).click();
  const row = page.getByTestId("override-row").filter({ hasText: "Doomed Sour" });
  await expect(row).toContainText("No such cocktail.");
  await expect(page.getByTestId("pinned-item")).toContainText("No such cocktail.");
  await expect(slideInput(page)).toHaveValue("12");
  await choice(page, "Doomed Sour", "Default").check();
  await expect(page.getByText("No such cocktail.")).toHaveCount(0);

  await page.route(`**${SETTINGS}`, (route) =>
    route.request().method() === "PUT"
      ? fail(route, 422, "VALIDATION_ERROR", {
          fields: [{ field: "rotationSettings.commentRotationSeconds", code: "too_big", message: "Server says no." }],
        })
      : route.continue(),
  );
  await saveButton(page).click();
  await expect(commentInput(page)).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#comment-seconds-error")).toHaveText("Server says no.");
  await expect(slideInput(page)).toHaveValue("12");
  await commentInput(page).fill("6");
  await expect(page.locator("#comment-seconds-error")).toHaveCount(0);
});

test("puts a late 422 on the Cocktail it was about after a reorder", async ({ context, page }) => {
  await signInCoHost(context);
  const doomed = await seedCocktail("Doomed Sour");
  await seedCocktail("Negroni");
  await open(page);
  await choice(page, "Doomed Sour", "Pinned").check();
  await choice(page, "Negroni", "Pinned").check();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**${SETTINGS}`, async (route) => {
    if (route.request().method() === "PUT") await held;
    await route.continue();
  });
  await query("DELETE FROM cocktails WHERE id = $1", [doomed]);
  await saveButton(page).click();
  await page.getByRole("button", { name: "Move Negroni up" }).click();
  release();
  const items = page.getByTestId("pinned-item");
  await expect(items.filter({ hasText: "Doomed Sour" })).toContainText("No such cocktail.");
  await expect(items.filter({ hasText: "Negroni" })).not.toContainText("No such cocktail.");
  await expect(page.getByRole("alert").filter({ hasText: "not accepted" })).toContainText("Doomed Sour: No such cocktail.");
});

test("keeps the draft through a 503 and a network failure, then saves on retry", async ({ context, page }) => {
  await signInCoHost(context);
  await seedCocktail("Negroni");
  await open(page);
  let attempts = 0;
  await page.route(`**${SETTINGS}`, (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    attempts++;
    if (attempts === 1) return fail(route, 503, "SERVICE_UNAVAILABLE");
    if (attempts === 2) return route.abort();
    return route.continue();
  });
  await slideInput(page).fill("45");
  await choice(page, "Negroni", "Excluded").check();
  await saveButton(page).click();
  const banner = page.getByRole("alert").filter({ hasText: "Your edits are kept." });
  await expect(banner).toBeVisible();
  await expect(slideInput(page)).toHaveValue("45");
  await expect(choice(page, "Negroni", "Excluded")).toBeChecked();
  await assertLayout(page);
  await banner.getByRole("button", { name: "Try again" }).click();
  await expect(banner).toContainText("Could not reach the server");
  await banner.getByRole("button", { name: "Try again" }).click();
  await expect(saved(page)).toBeVisible();
  expect(await storedSettings()).toMatchObject({ slide: 45, excluded: ["Negroni"] });
});

test("offers sign-in when the Co-Host session expires, keeping the draft", async ({ context, page }) => {
  await signInCoHost(context);
  await open(page);
  await slideInput(page).fill("33");
  await query("UPDATE user_sessions SET expires_at = NOW() - INTERVAL '1 minute'");
  const response = page.waitForResponse((r) => r.request().method() === "PUT");
  await saveButton(page).click();
  expect((await (await response).json()).error.code).toBe("COHOST_SESSION_EXPIRED");
  await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
    "href",
    `/auth/google/start?returnTo=${encodeURIComponent(PATH)}`,
  );
  await expect(slideInput(page)).toHaveValue("33");
  await assertLayout(page);
});

test("offers sign-in when a preview refresh is judged as the paired display", async ({ context, page }) => {
  await signInCoHost(context);
  await pairDisplay(context, "Kitchen tablet");
  await open(page);
  await query("UPDATE user_sessions SET expires_at = NOW() - INTERVAL '1 minute'");
  const response = page.waitForResponse((r) => r.url().endsWith("/api/v1/promotion/preview"));
  await page.getByRole("button", { name: "Refresh preview" }).click();
  expect((await (await response).json()).error.code).toBe("FORBIDDEN_SCOPE");
  await expect(page.getByRole("link", { name: "Sign in again" })).toBeVisible();
});

test("previews the standby screen when no slide is eligible", async ({ context, page }) => {
  await signInCoHost(context);
  await open(page);
  await expect(page.getByText("0 eligible slides")).toBeVisible();
  const standby = page.getByTestId("preview-standby");
  await expect(standby).toContainText("standby screen");
  await expect(standby.getByTestId("qr-placeholder")).toBeVisible();
  await expect(page.getByTestId("preview-slide")).toHaveCount(0);
  await assertLayout(page);
});

test("loads more than 100 Cocktails, and never shows a partial list as whole", async ({ context, page }) => {
  await signInCoHost(context);
  await seedCocktailsBulk(
    Array.from({ length: 105 }, (_, index) => `Drink ${String(index).padStart(3, "0")}`),
    { photo: false },
  );
  let broken = true;
  let shrunk = false;
  let repeated = false;
  let firstPageItem: unknown;
  await page.route("**/api/v1/cocktails?*", async (route) => {
    const second = route.request().url().includes("offset=100");
    if (second && broken) return fail(route, 503, "SERVICE_UNAVAILABLE");
    const response = await route.fetch();
    const body = await response.json();
    if (!second) firstPageItem = body.items[0];
    // As if one Cocktail had been deleted after the first page was read.
    else if (shrunk) body.pagination.total -= 1;
    // As if a rename had moved a first-page Cocktail past the offset: same total, one missed.
    else if (repeated) body.items[0] = firstPageItem;
    await route.fulfill({ response, json: body });
  });
  await open(page);
  await expect(page.getByText("Could not load the whole cocktail list.")).toBeVisible();
  await expect(page.getByTestId("override-row")).toHaveCount(0);
  broken = false;
  shrunk = true;
  await page.getByRole("button", { name: "Retry cocktail list" }).click();
  await expect(page.getByText("The cocktail list changed while it was loading.")).toBeVisible();
  await expect(page.getByTestId("override-row")).toHaveCount(0);
  shrunk = false;
  repeated = true;
  // A fresh load, so that the message from the phase above cannot stand in for this one.
  await open(page);
  await expect(page.getByText("The cocktail list changed while it was loading.")).toBeVisible();
  await expect(page.getByTestId("override-row")).toHaveCount(0);
  repeated = false;
  await page.getByRole("button", { name: "Retry cocktail list" }).click();
  await expect(page.getByTestId("override-row")).toHaveCount(105);
  await page.getByLabel("Search cocktails").fill("drink 104");
  await expect(page.getByTestId("override-row")).toHaveCount(1);
  await choice(page, "Drink 104", "Pinned").check();
  await saveButton(page).click();
  await expect(saved(page)).toBeVisible();
  expect((await storedSettings()).pinned).toEqual(["Drink 104"]);
});

test("keeps edits made during a save, and ignores a preview that arrives late", async ({ context, page }) => {
  await signInCoHost(context);
  await seedCocktail("Negroni");
  await seedCocktail("Aperol Spritz");

  // The first preview is answered now, from the old settings, but delivered only at the end.
  let deliverOld!: () => void;
  const oldHeld = new Promise<void>((resolve) => (deliverOld = resolve));
  let previews = 0;
  await page.route("**/api/v1/promotion/preview", async (route) => {
    if (previews++ > 0) return route.continue();
    const response = await route.fetch();
    await oldHeld;
    await route.fulfill({ response });
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**${SETTINGS}`, async (route) => {
    if (route.request().method() === "PUT") await held;
    await route.continue();
  });
  await page.goto(PATH);
  await choice(page, "Negroni", "Pinned").check();
  await saveButton(page).click();
  await expect(page.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await slideInput(page).fill("44");
  release();
  await expect(saved(page)).toBeVisible();
  await expect(slideInput(page)).toHaveValue("44");
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  // The edit made during the save is kept as a draft, started from what that save wrote.
  const current = (await (await context.request.get(SETTINGS)).json()) as { updatedAt: string };
  expect(await storedDraft(page)).toMatchObject({ slideDuration: "44", $meta: { baseUpdatedAt: current.updatedAt } });
  await expect(slides(page)).toHaveText(["Negroni", "Aperol Spritz"]);
  deliverOld();
  await page.waitForLoadState("networkidle");
  await expect(slides(page)).toHaveText(["Negroni", "Aperol Spritz"]);
  await saveButton(page).click();
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  expect(await storedSettings()).toMatchObject({ slide: 44, pinned: ["Negroni"] });
});

const missingRows = (page: Page) => page.getByTestId("missing-excluded-row");

test("removes an excluded Cocktail deleted during page load, keeping other edits", async ({ context, page }) => {
  await signInCoHost(context);
  const doomed = await seedCocktail("Doomed Sour");
  await seedCocktail("Negroni");
  await open(page);
  await choice(page, "Doomed Sour", "Excluded").check();
  await saveButton(page).click();
  await expect(saved(page)).toBeVisible();

  // The settings are read first; the Cocktail is deleted before the catalog read is let through.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/cocktails?*", async (route) => {
    await held;
    await route.continue();
  });
  await open(page);
  await query("DELETE FROM cocktails WHERE id = $1", [doomed]);
  release();
  await expect(page.getByTestId("override-row")).toHaveCount(1);

  await slideInput(page).fill("12");
  await choice(page, "Negroni", "Pinned").check();
  await saveButton(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "not accepted" })).toContainText("Unnamed cocktail: No such cocktail.");

  // A search that matches nothing must not hide the row that blocks saving.
  await page.getByLabel("Search cocktails").fill("zzz");
  await expect(page.getByTestId("override-row")).toHaveCount(0);
  const missing = missingRows(page);
  await expect(missing).toHaveCount(1);
  await expect(missing).toContainText("Unnamed cocktail");
  await expect(page.getByText("Still excluded, but not found. Anything listed here may have been deleted.")).toBeVisible();
  await expect(missing).toContainText("No such cocktail.");
  await assertLayout(page);

  await missing.getByRole("button", { name: "Remove" }).click();
  await expect(missing).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Cocktail overrides" })).toBeFocused();
  await expect(page.getByText("No such cocktail.")).toHaveCount(0);
  await expect(slideInput(page)).toHaveValue("12");
  await expect(pinned(page)).toHaveText(["Negroni"]);

  const response = page.waitForResponse((r) => r.request().method() === "PUT");
  await saveButton(page).click();
  expect((await response).status()).toBe(200);
  await expect(saved(page)).toBeVisible();
  expect(await storedSettings()).toMatchObject({ slide: 12, pinned: ["Negroni"], excluded: [] });
});

test("removes a deleted excluded Cocktail while the cocktail list cannot load", async ({ context, page }) => {
  await signInCoHost(context);
  const doomed = await seedCocktail("Doomed Sour");
  await open(page);
  await choice(page, "Doomed Sour", "Excluded").check();
  await saveButton(page).click();
  await expect(saved(page)).toBeVisible();

  await page.route("**/api/v1/cocktails?*", (route) => fail(route, 503, "SERVICE_UNAVAILABLE"));
  await open(page);
  await expect(page.getByText("Could not load the whole cocktail list.")).toBeVisible();
  await query("DELETE FROM cocktails WHERE id = $1", [doomed]);
  // Without a catalog, an excluded id is only known to be missing once a save says so.
  await expect(missingRows(page)).toHaveCount(0);
  await saveButton(page).click();
  await expect(missingRows(page)).toContainText("No such cocktail.");
  await missingRows(page).getByRole("button", { name: "Remove" }).click();
  await expect(missingRows(page)).toHaveCount(0);
  await saveButton(page).click();
  await expect(saved(page)).toBeVisible();
  expect((await storedSettings()).excluded).toEqual([]);
});

// Issue #238 item 3: unsaved TV settings survive leaving the page.
const DRAFT_KEY = "hb_draft:promotion:settings";
const storedDraft = (page: Page) =>
  page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? "null") as Record<string, unknown> | null, DRAFT_KEY);
const restoredNote = (page: Page) => page.getByText("Restored unsaved draft");
const staleNote = (page: Page) => page.getByText("The saved settings changed after this draft was started.");
const discardButton = (page: Page) => page.getByRole("button", { name: "Discard draft" });
const hostLink = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Co-Host" }).getByRole("link", { name, exact: true });

/** Leaves for another host page without saving, by the header link. */
async function leave(page: Page) {
  await hostLink(page, "Guests").click();
  await page.waitForURL("**/admin/access");
  await expect(slideInput(page)).toHaveCount(0);
}

async function comeBack(page: Page) {
  await hostLink(page, "TV").click();
  await page.waitForURL(`**${PATH}`);
  await expect(slideInput(page)).toBeVisible();
}

test("restores unsaved settings after visiting another host page, until discarded", async ({ context, page }) => {
  await signInCoHost(context);
  await seedCocktail("Negroni");
  await seedCocktail("Aperol Spritz");
  await open(page);
  await expect(restoredNote(page)).toHaveCount(0);
  await expect(discardButton(page)).toHaveCount(0);
  await slideInput(page).fill("33");
  await choice(page, "Negroni", "Pinned").check();
  await choice(page, "Aperol Spritz", "Excluded").check();
  await leave(page);
  await comeBack(page);

  await expect(slideInput(page)).toHaveValue("33");
  await expect(pinned(page)).toHaveText(["Negroni"]);
  await expect(choice(page, "Aperol Spritz", "Excluded")).toBeChecked();
  await expect(restoredNote(page)).toBeVisible();
  await expect(staleNote(page)).toHaveCount(0);
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await expect(discardButton(page)).toHaveCount(1);
  await assertLayout(page);

  await discardButton(page).click();
  await expect(slideInput(page)).not.toHaveValue("33");
  await expect(pinned(page)).toHaveCount(0);
  await expect(choice(page, "Aperol Spritz", "Default")).toBeChecked();
  await expect(restoredNote(page)).toHaveCount(0);
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  expect(await storedDraft(page)).toBeNull();

  // Unsaved edits that were never restored can be discarded too, and reverting by hand keeps no draft.
  await slideInput(page).fill("34");
  await expect.poll(() => storedDraft(page)).toMatchObject({ slideDuration: "34" });
  await discardButton(page).click();
  expect(await storedDraft(page)).toBeNull();
  const before = await slideInput(page).inputValue();
  await slideInput(page).fill("35");
  await slideInput(page).fill(before);
  expect(await storedDraft(page)).toBeNull();
  await leave(page);
  await comeBack(page);
  await expect(slideInput(page)).toHaveValue(before);
  await expect(restoredNote(page)).toHaveCount(0);
});

test("warns about a restored draft the saved settings have moved past, and still answers 409", async ({
  context,
  page,
}) => {
  const { userProfileId } = await signInCoHost(context);
  const token = await seedWriteToken(userProfileId);
  const negroni = await seedCocktail("Negroni");
  await open(page);
  const conflict = page.getByRole("alert").filter({ hasText: "Another host just changed these settings" });

  await slideInput(page).fill("22");
  const started = await storedDraft(page);
  await leave(page);
  await changeElsewhere(context, token, 40, [negroni]);
  await comeBack(page);
  await expect(slideInput(page)).toHaveValue("22");
  await expect(staleNote(page)).toBeVisible();
  // Restoring alone rewrites neither the time of the last edit nor the version it began from.
  expect(await storedDraft(page)).toEqual(started);
  // A second visit still remembers where the draft began.
  await page.reload();
  await expect(staleNote(page)).toBeVisible();
  await assertLayout(page);
  await saveButton(page).click();
  await expect(conflict).toBeVisible();
  expect(await storedSettings()).toMatchObject({ slide: 40 });
  // Discarding under the banner fetches the newer settings, as reloading does.
  await discardButton(page).click();
  await expect(conflict).toHaveCount(0);
  await expect(slideInput(page)).toHaveValue("40");
  await expect(restoredNote(page)).toHaveCount(0);
  expect(await storedDraft(page)).toBeNull();

  await slideInput(page).fill("23");
  await leave(page);
  await changeElsewhere(context, token, 50);
  await comeBack(page);
  await saveButton(page).click();
  await conflict.getByRole("button", { name: "Overwrite with my changes" }).click();
  await expect(saved(page)).toBeVisible();
  await expect(restoredNote(page)).toHaveCount(0);
  expect(await storedDraft(page)).toBeNull();
  expect(await storedSettings()).toMatchObject({ slide: 23 });
});

test("restores the draft after signing in again, and sign-out removes it", async ({ context, page }) => {
  await signInCoHost(context);
  await open(page);
  await slideInput(page).fill("33");
  await query("UPDATE user_sessions SET expires_at = NOW() - INTERVAL '1 minute'");
  await saveButton(page).click();
  await expect(page.getByText("Unsaved edits are kept as a draft in this tab.")).toBeVisible();

  await signInCoHost(context);
  await page.goto(PATH);
  await expect(slideInput(page)).toHaveValue("33");
  await expect(restoredNote(page)).toBeVisible();

  await hostLink(page, "Settings").click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL("**/gate");
  expect(await storedDraft(page)).toBeNull();
});

test("moves the draft on when a save finishes after the page was left", async ({ context, page }) => {
  await signInCoHost(context);
  await open(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**${SETTINGS}`, async (route) => {
    if (route.request().method() === "PUT") await held;
    await route.continue();
  });
  await slideInput(page).fill("22");
  await saveButton(page).click();
  await expect(page.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await slideInput(page).fill("44");
  await leave(page);
  const answered = page.waitForResponse((response) => response.request().method() === "PUT");
  release();
  const { updatedAt } = (await (await answered).json()) as { updatedAt: string };
  await expect.poll(() => storedDraft(page)).toMatchObject({ slideDuration: "44", $meta: { baseUpdatedAt: updatedAt } });
  await comeBack(page);
  await expect(slideInput(page)).toHaveValue("44");
  await expect(restoredNote(page)).toBeVisible();
  await expect(staleNote(page)).toHaveCount(0);
  await saveButton(page).click();
  await expect(saved(page)).toBeVisible();
  expect(await storedSettings()).toMatchObject({ slide: 44 });
});

test("treats a restored draft with no starting version as out of date", async ({ context, page }) => {
  await signInCoHost(context);
  await open(page);
  await slideInput(page).fill("22");
  await page.evaluate((key) => {
    const fields = JSON.parse(sessionStorage.getItem(key)!);
    delete fields.$meta;
    sessionStorage.setItem(key, JSON.stringify(fields));
  }, DRAFT_KEY);
  await page.reload();
  await expect(slideInput(page)).toHaveValue("22");
  await expect(staleNote(page)).toBeVisible();
  await saveButton(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "Another host just changed these settings" })).toBeVisible();
});

const DRAFT = "hb_draft:promotion:settings";
const OTHER_DRAFT = "hb_draft:cocktail:new";
const NOTICE = "This account is no longer a Household Co-Host. Unsaved drafts were cleared.";
const storedKeys = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).sort());

async function startDrafts(page: Page) {
  await open(page);
  await slideInput(page).fill("22");
  await page.evaluate((key) => sessionStorage.setItem(key, "unsaved"), OTHER_DRAFT);
  await expect.poll(() => storedKeys(page)).toEqual([OTHER_DRAFT, DRAFT]);
}

test("#315 a confirmed removal clears the drafts and unmounts the form", async ({ context, page }) => {
  await signInCoHost(context);
  await seedCocktail("Negroni");
  await startDrafts(page);
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { user: { isCoHost: false } } }));
  await page.route(`**${SETTINGS}`, (route) => fail(route, 403, "FORBIDDEN_COHOST_REQUIRED"));

  await saveButton(page).click();
  await expect(page.getByRole("alert").filter({ hasText: NOTICE })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to the catalog" })).toHaveAttribute("href", "/");
  await expect(slideInput(page)).toHaveCount(0);
  await assertLayout(page);
  expect(await storedKeys(page)).toEqual([]);
});

test("#315 a removal found by the Deck Preview clears the drafts too", async ({ context, page }) => {
  await signInCoHost(context);
  await startDrafts(page);
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { user: { isCoHost: false } } }));
  await page.route("**/api/v1/promotion/preview", (route) => fail(route, 403, "FORBIDDEN_COHOST_REQUIRED"));

  await page.getByRole("button", { name: "Refresh preview" }).click();
  await expect(page.getByRole("alert").filter({ hasText: NOTICE })).toBeVisible();
  expect(await storedKeys(page)).toEqual([]);
});

test("#315 an expired session with a Guest Pass keeps the drafts and prompts sign-in", async ({ context, page }) => {
  await addGuestPass(context);
  await signInCoHost(context);
  await startDrafts(page);
  await query("UPDATE user_sessions SET expires_at = NOW() - INTERVAL '1 minute'");
  const expired = page.getByRole("alert").filter({ hasText: "Session expired — please sign in again." });

  const attempt = async (status: number) => {
    const answered = page.waitForResponse((response) => response.request().method() === "PUT");
    await saveButton(page).click();
    expect((await answered).status()).toBe(status);
    await expect(expired).toBeVisible();
    await expect(page.getByText("Your edits are kept.")).toBeVisible();
    await expect(page.getByText(NOTICE)).toHaveCount(0);
    await expect(slideInput(page)).toHaveValue("22");
    expect(await storedKeys(page)).toEqual([OTHER_DRAFT, DRAFT]);
  };

  // The first refusal clears the identity cookie, so the next one is refused as a guest.
  await attempt(401);
  await attempt(403);
});

test("#315 a refusal that cannot be checked is retryable and keeps the drafts", async ({ context, page }) => {
  await signInCoHost(context);
  await startDrafts(page);
  await page.route("**/api/v1/auth/session", (route) => fail(route, 503, "SERVICE_UNAVAILABLE"));
  await page.route(`**${SETTINGS}`, (route) => fail(route, 403, "FORBIDDEN_COHOST_REQUIRED"));

  await saveButton(page).click();
  await expect(page.getByText("Not saved. Something went wrong. Please try again. Your edits are kept.")).toBeVisible();
  await expect(page.getByText(NOTICE)).toHaveCount(0);
  await expect(page.getByText("Session expired — please sign in again.")).toHaveCount(0);
  expect(await storedKeys(page)).toEqual([OTHER_DRAFT, DRAFT]);
});
