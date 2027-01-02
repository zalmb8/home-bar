// VER-006 T17-T21 (STR-033): the unattended Promotion Display at 1080p, against the real server.
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { expect, test, type BrowserContext, type Locator, type Page, type Request } from "../support/e2e-test";
import jsQR from "jsqr";
import sharp from "sharp";

import { addGuestPass, closeSeedDb, ORIGIN, query, signInCoHost } from "../support/sessions";
import { browserStorage } from "./support/admin-helpers";
import {
  activeSlide,
  auditPromotion,
  coHost,
  decodeQr,
  HERO_MIN_BYTES,
  instrument,
  pairDisplay,
  pairingCode,
  probe,
  recordText,
  resetPromotionState,
  seedCocktail,
  seedComment,
  setRotation,
  slideName,
  storedData,
  type SeededCocktail,
} from "./support/display-helpers";

test.skip(({ viewport }) => viewport?.width !== 1920, "1080p suite: runs under display-1080p");

const CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
/** A check-in is due within 33s of virtual time; NFR-003 allows 60s. This is only for applying its answer. */
const FRESH = { timeout: 10_000 };

let auditResponses: ReturnType<typeof auditPromotion> | undefined;

test.beforeEach(resetPromotionState);
// NFR-001 across T17-T21: headers and no personal data on every promotion response the display got.
test.beforeEach(({ context }) => {
  auditResponses = auditPromotion(context);
});
test.afterEach(async () => {
  // Unset when the test was skipped: this hook still runs.
  await auditResponses?.();
  auditResponses = undefined;
});
test.afterAll(async () => {
  await resetPromotionState();
  await closeSeedDb();
});

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

async function openPaired(page: Page, first: string): Promise<void> {
  await page.goto("/promotion");
  await expect(slideName(page)).toHaveText(first, { timeout: 15_000 });
}

/**
 * Moves virtual time a second at a time until `done`, pausing after each step so that the real reads and requests a
 * timer starts can finish inside the display's own 5s and 10s timeouts.
 */
async function advanceUntil(page: Page, done: () => boolean | Promise<boolean>, limit = 70_000): Promise<void> {
  for (let moved = 0; !(await done()); moved += 1_000) {
    expect(moved, "virtual milliseconds waited").toBeLessThan(limit);
    await page.clock.runFor(1_000);
    await page.waitForTimeout(25);
  }
}

/** Advances to the display's next check-in and waits for the answer. */
async function nextCheckIn(page: Page): Promise<void> {
  const isDeck = (url: string) => url.endsWith("/api/v1/promotion/deck");
  let asked: Request | undefined;
  const note = (request: Request) => {
    if (isDeck(request.url())) asked ??= request;
  };
  page.on("request", note);
  // The 33s longest wait, and the one step that reaches it.
  await advanceUntil(page, () => asked !== undefined, 34_000);
  page.off("request", note);
  expect(await asked!.response(), "check-in answer").not.toBeNull();
}

const showing = (page: Page, name: string) => async () => (await slideName(page).textContent()) === name;

test.describe("T17: unpaired display", () => {
  for (const caller of ["anonymous", "Co-Host", "Guest Pass"] as const) {
    test(`${caller} gets no household data, a pairing code, silent regeneration and a live slideshow`, async ({
      browser,
      context,
      page,
    }) => {
      const cocktail = await seedCocktail("Sentinel Sour");
      await seedComment(cocktail.id, "Sentinel Reviewer", "Sentinel comment text");
      if (caller === "Co-Host") await signInCoHost(context);
      if (caller === "Guest Pass") await addGuestPass(context);
      const errors = collectErrors(page);
      let dialogs = 0;
      page.on("dialog", (dialog) => {
        dialogs += 1;
        void dialog.dismiss();
      });

      await page.clock.install();
      const response = await page.goto("/promotion");
      const ssr = await response!.text();
      await expect(pairingCode(page)).toHaveText(CODE);
      for (const html of [ssr, await page.content()]) {
        for (const secret of ["Sentinel", cocktail.photoId, cocktail.id, "/enter/qr", "/api/v1/media"]) {
          expect(html).not.toContain(secret);
        }
      }
      await expect(page).toHaveTitle("Home Bar — Promotion Mode");
      await expect(page.getByRole("heading", { name: "Home Bar — Pair Display" })).toBeVisible();
      await expect(page.getByText("Scan with a Co-Host phone or enter this code under Admin → Paired Displays"))
        .toBeVisible();
      await expect(page.locator("a, button, input")).toHaveCount(0);

      const first = await pairingCode(page).textContent();
      const qr = page.getByRole("img", { name: "Pairing QR code" });
      expect(await decodeQr(qr)).toBe(`${ORIGIN}/admin/displays/pair?code=${first}`);

      await page.clock.fastForward("10:01");
      await expect(pairingCode(page)).not.toHaveText(first!);
      await expect(pairingCode(page)).toHaveText(CODE);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("alert").filter({ hasText: /./ })).toHaveCount(0);
      const second = (await pairingCode(page).textContent())!;
      expect(await decodeQr(qr)).toBe(`${ORIGIN}/admin/displays/pair?code=${second}`);

      const host = await coHost(browser);
      await host.approve(second);
      await host.close();
      // The claim poll is a 3s chain.
      await page.clock.runFor(3_500);
      await expect(slideName(page)).toHaveText("Sentinel Sour", { timeout: 15_000 });
      expect(dialogs).toBe(0);
      expect(errors).toEqual([]);
    });
  }

  test("a stale display cookie is retried once and pairing still starts", async ({ context, page }) => {
    await context.addCookies([{ name: "hb_display", value: "stale-token", url: ORIGIN }]);
    const statuses: number[] = [];
    page.on("response", (res) => {
      if (res.url().endsWith("/api/v1/promotion/pairings")) statuses.push(res.status());
    });
    await page.goto("/promotion");
    await expect(pairingCode(page)).toHaveText(CODE);
    expect(statuses).toEqual([401, 201]);
  });
});

test.describe("T18: live freshness on a paired display", () => {
  test.describe.configure({ timeout: 150_000 });

  async function threeCocktails(): Promise<SeededCocktail[]> {
    return [await seedCocktail("Alpha Fizz"), await seedCocktail("Bravo Smash"), await seedCocktail("Charlie Flip")];
  }

  const outOfStock = (cocktail: SeededCocktail) =>
    query("UPDATE canonical_ingredients SET direct_in_stock = false WHERE id = $1", [cocktail.ingredientId]);

  test("(a) advances at once off a cocktail that goes out of stock", async ({ browser, context, page }) => {
    const [alpha] = await threeCocktails();
    await setRotation({ slide: 60 });
    await pairDisplay(browser, context);
    const errors = collectErrors(page);
    await page.clock.install();
    await openPaired(page, "Alpha Fizz");

    await outOfStock(alpha!);
    await nextCheckIn(page);
    await expect(slideName(page)).toHaveText("Bravo Smash", FRESH);
    await expect(page.getByRole("heading", { name: "Alpha Fizz" })).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("(b) removes a hidden comment that is on screen", async ({ browser, context, page }) => {
    const [alpha] = await threeCocktails();
    const shown = await seedComment(alpha!.id, "Ada First", "Displayed verdict");
    await seedComment(alpha!.id, "Bo Second", "Backup verdict", { ageMinutes: 5 });
    await setRotation({ slide: 60, rotate: false });
    await pairDisplay(browser, context);
    await page.clock.install();
    await openPaired(page, "Alpha Fizz");
    await expect(activeSlide(page).getByText("Displayed verdict")).toBeVisible();

    const host = await coHost(browser);
    expect((await host.post(`/api/v1/reviews/${shown}/hide`, {})).status()).toBe(200);
    await host.close();
    await nextCheckIn(page);
    await expect(page.getByText("Displayed verdict")).toHaveCount(0, FRESH);
    await expect(activeSlide(page).getByText("Backup verdict")).toBeVisible();
    await expect(slideName(page)).toHaveText("Alpha Fizz");
  });

  test("(c) a House Code rotation puts a new, working QR code on screen", async ({
    browser,
    context,
    page,
    playwright,
  }) => {
    await threeCocktails();
    await setRotation({ slide: 60 });
    await pairDisplay(browser, context);
    await page.clock.install();
    await openPaired(page, "Alpha Fizz");
    const qr = activeSlide(page).getByTestId("qr-code");
    const before = (await qr.getAttribute("data-qr-value"))!;
    expect(await decodeQr(qr)).toBe(before);

    const host = await coHost(browser);
    const rotated = await host.post("/api/v1/access/house-code", { confirmEpochRotation: true });
    expect(rotated.status(), await rotated.text()).toBe(200);
    await host.close();

    await nextCheckIn(page);
    await expect(qr).not.toHaveAttribute("data-qr-value", before, FRESH);
    const after = (await qr.getAttribute("data-qr-value"))!;
    expect(after).toContain(`${ORIGIN}/enter/qr?t=`);
    expect(await decodeQr(qr)).toBe(after);
    await expect(slideName(page)).toHaveText("Alpha Fizz");
    await expect(pairingCode(page)).toHaveCount(0);

    const guest = await playwright.request.newContext({ extraHTTPHeaders: { "x-forwarded-for": "127.0.0.1" } });
    const unlocked = await guest.get(after, { maxRedirects: 0 });
    expect(unlocked.status()).toBe(303);
    expect(unlocked.headers()["set-cookie"]).toContain("hb_guest_pass=");
    await guest.dispose();
  });

  test("(d) a hidden comment that is not on screen never rotates into view", async ({ browser, context, page }) => {
    const [alpha] = await threeCocktails();
    await seedComment(alpha!.id, "Ada First", "Opening verdict");
    await seedComment(alpha!.id, "Bo Second", "Middle verdict", { ageMinutes: 5 });
    const last = await seedComment(alpha!.id, "Cy Third", "Doomed verdict", { ageMinutes: 10 });
    // The third comment would appear at 40s, after the check-in and before the slide ends at 60s.
    await setRotation({ slide: 60, comment: 20 });
    await pairDisplay(browser, context);
    await page.clock.install();
    await openPaired(page, "Alpha Fizz");
    await expect(activeSlide(page).getByText("Opening verdict")).toBeVisible();
    const seen = await recordText(page);

    const host = await coHost(browser);
    expect((await host.post(`/api/v1/reviews/${last}/hide`, {})).status()).toBe(200);
    await host.close();
    const now = () => page.evaluate(() => Date.now());
    const until = (await now()) + 56_000;
    await nextCheckIn(page);
    // The new deck is stored as it is applied; only then does time move on towards the third comment.
    await expect
      .poll(async () => {
        const record = JSON.stringify((await storedData(page)).record);
        return record.includes("Middle verdict") && !record.includes("Doomed verdict");
      })
      .toBe(true);
    await advanceUntil(page, async () => (await now()) >= until);
    await expect(slideName(page)).toHaveText("Alpha Fizz");
    expect(await seen()).not.toContain("Doomed verdict");
    expect(await seen()).toContain("Middle verdict");
  });

  test("(e) discards a preloaded next slide that becomes ineligible", async ({ browser, context, page }) => {
    const [, bravo, charlie] = await threeCocktails();
    await setRotation({ slide: 60 });
    await pairDisplay(browser, context);
    await page.clock.install();
    await instrument(page);
    await openPaired(page, "Alpha Fizz");
    const seen = await recordText(page);
    const liveSizes = async () => Object.values((await probe(page)).live);
    await expect.poll(liveSizes).toContain(bravo!.photoBytes);

    await outOfStock(bravo!);
    await nextCheckIn(page);
    await expect.poll(liveSizes, FRESH).not.toContain(bravo!.photoBytes);
    await expect(slideName(page)).toHaveText("Alpha Fizz");
    await expect.poll(liveSizes).toContain(charlie!.photoBytes);
    await advanceUntil(page, showing(page, "Charlie Flip"));
    await expect(slideName(page)).toHaveText("Charlie Flip", { timeout: 65_000 });
    expect(await seen()).not.toContain("Bravo Smash");
    expect((await probe(page)).peakHero).toBeLessThanOrEqual(2);
  });
});

test.describe("T19: comment rotation, empty states and standby", () => {
  for (const comment of [5, 15]) {
    test(`(a) with a ${comment}s comment rotation on a 15s slide`, async ({ browser, context, page }) => {
      const cocktail = await seedCocktail("Alpha Fizz");
      await seedComment(cocktail.id, "Ada First", "Opening verdict");
      await seedComment(cocktail.id, "Bo Second", "Second verdict", { ageMinutes: 5 });
      await setRotation({ slide: 15, comment });
      await pairDisplay(browser, context);
      await page.clock.install();
      await openPaired(page, "Alpha Fizz");
      const quote = activeSlide(page).locator("blockquote");
      await expect(quote).toHaveText("Opening verdict");
      await page.clock.runFor(5_200);
      await expect(quote).toHaveText(comment === 5 ? "Second verdict" : "Opening verdict");
      await page.clock.runFor(5_000);
      await expect(quote).toHaveText("Opening verdict");
      if (comment === 15) {
        // Past 15s: a wrongly scheduled timer would have moved on by now.
        await page.clock.runFor(6_000);
        await expect(quote).toHaveText("Opening verdict");
      }
    });
  }

  test("(b) no reviews, and (c) a reviewer with no avatar", async ({ browser, context, page }) => {
    await seedCocktail("Alpha Fizz", { ingredients: ["Gin", "Lemon", "Syrup", "Soda", "Mint", "Bitters", "Salt"] });
    const rated = await seedCocktail("Bravo Smash");
    await seedComment(rated.id, "ada  van   lovelace", "Plain <b>text</b> only");
    await setRotation({ slide: 5 });
    await pairDisplay(browser, context);
    await page.clock.install();
    await openPaired(page, "Alpha Fizz");
    const slide = activeSlide(page);
    await expect(slide.getByText("Be the first to rate!")).toBeVisible();
    await expect(slide.getByTestId("comment-card")).toHaveCount(0);
    await expect(slide.getByRole("listitem")).toHaveCount(6);

    await advanceUntil(page, showing(page, "Bravo Smash"));
    await expect(slideName(page)).toHaveText("Bravo Smash", { timeout: 15_000 });
    await expect(slide.getByText("5.0 ★ (1)")).toBeVisible();
    await expect(slide.getByTestId("avatar-initials")).toHaveText("AL");
    await expect(slide.locator("blockquote")).toHaveText("Plain <b>text</b> only");
    await expect(slide.locator("blockquote b")).toHaveCount(0);
  });

  test("a reviewer's avatar renders from an ObjectURL", async ({ browser, context, page }) => {
    const cocktail = await seedCocktail("Alpha Fizz");
    await seedComment(cocktail.id, "Ada First", "With a face", { avatar: true });
    await pairDisplay(browser, context);
    await openPaired(page, "Alpha Fizz");
    const avatar = activeSlide(page).locator("figcaption img");
    await expect(avatar).toHaveAttribute("src", /^blob:/);
    expect(await avatar.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  });

  test("a single cocktail is held without reloading, and a second one starts the rotation", async ({
    browser,
    context,
    page,
  }) => {
    test.setTimeout(90_000);
    await seedCocktail("Alpha Fizz");
    await setRotation({ slide: 5 });
    await pairDisplay(browser, context);
    await page.clock.install();
    await instrument(page);
    await openPaired(page, "Alpha Fizz");
    await elapse(page, 12_000);
    expect((await probe(page)).created).toBe(1);

    await seedCocktail("Bravo Smash");
    await nextCheckIn(page);
    await expect.poll(async () => (await probe(page)).created).toBeGreaterThanOrEqual(2);
    await advanceUntil(page, showing(page, "Bravo Smash"));
    await expect(slideName(page)).toHaveText("Bravo Smash", FRESH);
    await advanceUntil(page, showing(page, "Alpha Fizz"));
    await expect(slideName(page)).toHaveText("Alpha Fizz", { timeout: 10_000 });
    expect((await probe(page)).peakHero).toBeLessThanOrEqual(2);
  });

  test("(d) no eligible cocktails shows the standby welcome with a scannable menu QR", async ({
    browser,
    context,
    page,
  }) => {
    await pairDisplay(browser, context);
    await page.goto("/promotion");
    await expect(page.getByText("Ask a host or scan to explore the bar menu")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Home Bar", exact: true })).toBeVisible();
    const qr = page.getByRole("img", { name: "Bar menu QR code" });
    const value = (await qr.getAttribute("data-qr-value"))!;
    expect(value).toContain(`${ORIGIN}/enter/qr?t=`);
    expect(await decodeQr(qr)).toBe(value);
  });
});

async function shellReady(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(async () => Boolean(navigator.serviceWorker.controller)), { timeout: 20_000 })
    .toBe(true);
  await expect.poll(async () => (await storedData(page)).shell, { timeout: 30_000 }).toContain("/promotion");
}

/**
 * Moves virtual time in small steps. One large jump would fire the offline store's 5s cache-read
 * timeout while the real read was still under way.
 */
async function elapse(page: Page, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    await page.clock.runFor(Math.min(500, left));
    await page.waitForTimeout(50);
  }
}

/**
 * Steps virtual time until the slide is no longer `from`. The installed clock also runs with the wall clock, so
 * one fixed jump can cross two rotations and bring a 2-slide deck back to where it started.
 */
async function elapseUntilSlideChanges(page: Page, from: string, maxMs = 10_000): Promise<void> {
  for (let moved = 0; (await slideName(page).textContent()) === from; moved += 500) {
    expect(moved, "virtual milliseconds waited for the next slide").toBeLessThan(maxMs);
    await elapse(page, 500);
  }
}

/** Reload with the browser's clock at `epochMs`; time keeps running from there. */
async function reloadAt(page: Page, epochMs: number): Promise<void> {
  await page.clock.setSystemTime(epochMs);
  const response = await page.reload();
  expect(response!.fromServiceWorker()).toBe(true);
}

test("T20: offline rotation, QR expiry, clock jump and the 12h cold-reload wipe", async ({
  browser,
  context,
  page,
}) => {
  test.setTimeout(180_000);
  const alpha = await seedCocktail("Alpha Fizz");
  await seedComment(alpha.id, "Ada First", "Offline verdict", { avatar: true });
  await seedCocktail("Bravo Smash");
  await setRotation({ slide: 5 });
  await pairDisplay(browser, context);
  const errors = collectErrors(page);
  await page.clock.install();
  await openPaired(page, "Alpha Fizz");
  await shellReady(page);
  // Both heroes and the avatar must be on the device before the network goes.
  await expect.poll(async () => (await storedData(page)).media.length, { timeout: 20_000 }).toBe(3);

  await context.setOffline(true);
  await reloadAt(page, await page.evaluate(() => Date.now()));
  const stored = (await storedData(page)).record as {
    lastCheckInClientEpochMs: number;
    qrTokenRemainingAtCheckInMs: number;
  };
  const expiresAt = stored.lastCheckInClientEpochMs + stored.qrTokenRemainingAtCheckInMs;
  const qr = page.getByTestId("qr-code");
  const prompt = activeSlide(page).getByText("Ask a host for the House Code");

  await expect(slideName(page)).toHaveText("Alpha Fizz");
  await expect(qr).not.toHaveCount(0);
  await elapseUntilSlideChanges(page, "Alpha Fizz");
  await expect(slideName(page)).toHaveText("Bravo Smash");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.clock.setSystemTime(expiresAt - 75_000);
  await reloadAt(page, expiresAt - 75_000);
  await expect(activeSlide(page)).toBeVisible();
  await expect(qr).not.toHaveCount(0);
  // Crossing the 60s buffer while running: the 5s watchdog removes the code without a reload.
  await elapse(page, 26_000);
  await expect(qr).toHaveCount(0);
  await expect(prompt).toBeVisible();
  await expect(page.getByText("Reconnecting...")).toBeVisible();
  const before = await slideName(page).textContent();
  await elapseUntilSlideChanges(page, before!);
  await expect(slideName(page)).not.toHaveText(before!);
  await expect(qr).toHaveCount(0);

  await reloadAt(page, expiresAt - 60_000);
  await expect(prompt).toBeVisible();
  await expect(qr).toHaveCount(0);

  await reloadAt(page, stored.lastCheckInClientEpochMs - 5_000);
  await expect(prompt).toBeVisible();
  await expect(qr).toHaveCount(0);

  await page.clock.setSystemTime(stored.lastCheckInClientEpochMs + 43_200_000 + 1_000);
  await page.addInitScript(() => {
    // Any cocktail name that reaches the DOM, even for a frame, is recorded.
    new MutationObserver(() => {
      if (/Alpha Fizz|Bravo Smash/.test(document.documentElement.textContent ?? "")) {
        Object.assign(window, { __leaked: true });
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const response = await page.reload();
  expect(response!.fromServiceWorker()).toBe(true);
  await expect(page.getByRole("heading", { name: "Home Bar — Reconnecting..." })).toBeVisible();
  await expect(page.locator("h2, blockquote, img")).toHaveCount(0);
  await expect(qr).toHaveCount(0);
  expect(await page.evaluate(() => "__leaked" in window)).toBe(false);
  const wiped = await storedData(page);
  expect(wiped.record).toBeNull();
  expect(wiped.media).toEqual([]);
  expect(wiped.shell).toContain("/promotion");
  expect(wiped.shell.filter((path) => path !== "/promotion" && !path.startsWith("/_next/static/"))).toEqual([]);

  await context.setOffline(false);
  await page.clock.setSystemTime(Date.now());
  // The next poll is at most the longest backoff step away.
  await page.clock.fastForward("02:30");
  await expect(slideName(page)).toBeVisible({ timeout: 15_000 });
  await expect(activeSlide(page).getByTestId("qr-code")).toBeVisible();
  expect(errors).toEqual([]);
});

test("T20 (old QR): a Cocktail removed during an outage never brings its expired code back", async ({
  browser,
  context,
  page,
}) => {
  test.setTimeout(90_000);
  const seeded = [await seedCocktail("Alpha Fizz"), await seedCocktail("Bravo Smash")];
  await setRotation({ slide: 60 });
  await pairDisplay(browser, context);
  await page.clock.install();
  await openPaired(page, "Alpha Fizz");
  await expect.poll(async () => (await storedData(page)).media.length, { timeout: 20_000 }).toBe(2);
  const qr = page.getByTestId("qr-code");

  await context.setOffline(true);
  const stored = (await storedData(page)).record as {
    qrTokenRemainingAtCheckInMs: number;
    cachedDeck: { slides: { cocktailId: string; qrUrl: string }[] };
  };
  await page.clock.fastForward(stored.qrTokenRemainingAtCheckInMs);
  await elapse(page, 6_000);
  await expect(qr).toHaveCount(0);
  const visible = (await slideName(page).textContent())!;
  const removed = seeded.find((cocktail) => cocktail.name === visible)!;
  const oldQr = stored.cachedDeck.slides.find((slide) => slide.cocktailId === removed.id)!.qrUrl;
  await query("UPDATE canonical_ingredients SET direct_in_stock = false WHERE id = $1", [removed.ingredientId]);
  await page.evaluate(() => {
    const drawn: string[] = [];
    Object.assign(window, { __drawn: drawn });
    new MutationObserver(() => {
      for (const el of document.querySelectorAll("[data-qr-value]")) drawn.push(el.getAttribute("data-qr-value")!);
    }).observe(document.body, { subtree: true, childList: true, attributes: true });
  });

  await context.setOffline(false);
  // The next poll is at most the longest backoff step away.
  await page.clock.fastForward("02:30");
  await expect(slideName(page)).not.toHaveText(visible, { timeout: 15_000 });
  // The 60s slide timer can change the slide from cached media alone; only the new deck brings a code.
  await expect(activeSlide(page).getByTestId("qr-code")).toBeVisible({ timeout: 15_000 });
  await elapse(page, 1_000);
  const drawn = await page.evaluate(() => (window as unknown as { __drawn: string[] }).__drawn);
  // A token names its Cocktail, so only the removed slide could have drawn this one.
  expect(drawn).not.toContain(oldQr);
});

test("T20 (render error): an offline display shows the standby screen and recovers by itself", async ({
  browser,
  context,
  page,
}) => {
  const alpha = await seedCocktail("Alpha Fizz");
  await seedComment(alpha.id, "Ada First", "Boundary verdict");
  await pairDisplay(browser, context);
  await openPaired(page, "Alpha Fizz");
  await shellReady(page);
  await expect.poll(async () => (await storedData(page)).media.length, { timeout: 20_000 }).toBe(1);
  // The boundary is only any use offline if its chunk is in the shell before it is first needed.
  // Chunk names are only hashes, so find it by its retry delays.
  const { shell } = await storedData(page);
  const holdsBoundary = await page.evaluate(async (paths) => {
    const sources = await Promise.all(paths.map(async (path) => (await (await caches.match(path))?.text()) ?? ""));
    return sources.some((source) => source.includes("5e3,1e4,2e4,4e4,6e4"));
  }, shell);
  expect(holdsBoundary).toBe(true);

  await context.setOffline(true);
  // The initials of a reviewer with no avatar are worked out during render, so this makes the next render throw.
  await page.addInitScript(() => {
    const real = String.prototype.toLocaleUpperCase;
    Object.assign(window, { __broken: true });
    String.prototype.toLocaleUpperCase = function (this: string, ...args) {
      if ((window as unknown as { __broken: boolean }).__broken) throw new Error("Ada First broke the render");
      return real.apply(this, args);
    };
  });
  await page.reload();
  const standby = page.getByRole("heading", { name: "Home Bar — Reconnecting..." });
  await expect(standby).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/Alpha Fizz|Ada First|Boundary verdict/);
  await expect(page.locator("h2, blockquote, img")).toHaveCount(0);

  await page.evaluate(() => Object.assign(window, { __broken: false }));
  // No reload and no network: the pending retry renders the deck again.
  await expect(slideName(page)).toHaveText("Alpha Fizz", { timeout: 30_000 });
  await expect(standby).toHaveCount(0);
});

/** Makes the next render that calls `method` of String throw, until `mendRender`. */
const breakRender = (page: Page, method: "toLocaleUpperCase" | "padStart") =>
  page.evaluate((name) => {
    const real = String.prototype[name] as (...args: unknown[]) => string;
    const state = { broken: true };
    Object.assign(window, { __render: state });
    Object.assign(String.prototype, {
      [name]: function (this: string, ...args: unknown[]) {
        if (state.broken) throw new Error("broken render");
        return real.apply(this, args);
      },
    });
  }, method);
const mendRender = (page: Page) =>
  page.evaluate(() => void ((window as unknown as { __render: { broken: boolean } }).__render.broken = false));

test("a display paired after the page loaded recovers from a render error without pairing again", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  const alpha = await seedCocktail("Alpha Fizz");
  await seedComment(alpha.id, "Ada First", "Boundary verdict");
  await seedCocktail("Bravo Smash");
  await setRotation({ slide: 5 });
  await page.goto("/promotion");
  await expect(pairingCode(page)).toHaveText(CODE);
  const host = await coHost(browser);
  const displayId = await host.approve((await pairingCode(page).textContent())!);
  await expect(slideName(page)).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await storedData(page)).media.length, { timeout: 20_000 }).toBe(2);
  let pairings = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/promotion/pairings")) pairings += 1;
  });

  // The next slide change renders the initials again.
  await breakRender(page, "toLocaleUpperCase");
  const standby = page.getByRole("heading", { name: "Home Bar — Reconnecting..." });
  await expect(standby).toBeVisible({ timeout: 15_000 });
  await mendRender(page);
  await expect(slideName(page)).toBeVisible({ timeout: 30_000 });
  expect(pairings).toBe(0);
  expect((await storedData(page)).media).toHaveLength(2);

  // Revoked, it is an unpaired display again, and a retry from the pairing screen stays on it.
  await host.delete(`/api/v1/promotion/displays/${displayId}`);
  await host.close();
  await expect(pairingCode(page)).toHaveText(CODE, { timeout: 45_000 });
  let decks = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/v1/promotion/deck")) decks += 1;
  });
  // The countdown renders again every second.
  await breakRender(page, "padStart");
  await expect(standby).toBeVisible();
  await mendRender(page);
  await expect(pairingCode(page)).toHaveText(CODE, { timeout: 30_000 });
  expect(decks).toBe(0);
});

/** Forwards to the real server until told to hang, when it accepts requests and never answers. */
async function hangableProxy(): Promise<{ server: Server; origin: string; hang(): void }> {
  let hanging = false;
  const server = createServer((req, res) => {
    if (hanging) return;
    const target = new URL(ORIGIN);
    const upstream = httpRequest(
      { host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers },
      (reply) => {
        res.writeHead(reply.statusCode!, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hang: () => {
      hanging = true;
    },
  };
}

test("T20 (hung server): a reload that is never answered falls back to the cached shell after 10s", async ({
  browser,
  context,
  page,
}) => {
  test.setTimeout(120_000);
  await seedCocktail("Alpha Fizz");
  await pairDisplay(browser, context);
  // Cookies ignore the port, so the display cookie follows the browser to the proxy. The proxy passes
  // the Host header through, so the server still sees a same-origin browser for these GETs.
  const proxy = await hangableProxy();
  try {
    await page.goto(`${proxy.origin}/promotion`);
    await expect(slideName(page)).toHaveText("Alpha Fizz", { timeout: 15_000 });
    await shellReady(page);
    proxy.hang();
    const started = Date.now();
    const response = await page.reload({ timeout: 30_000 });
    const waited = Date.now() - started;
    expect(response!.fromServiceWorker()).toBe(true);
    expect(waited).toBeGreaterThanOrEqual(9_000);
    expect(waited).toBeLessThan(20_000);
    await expect(slideName(page)).toHaveText("Alpha Fizz", { timeout: 15_000 });
  } finally {
    proxy.server.closeAllConnections();
    proxy.server.close();
  }
});

async function displayObjectUrls(page: Page): Promise<number> {
  return Object.keys((await probe(page)).live).length;
}

test("T21: a scope error keeps everything; revocation wipes it all and shows pairing", async ({
  browser,
  context,
  page,
}) => {
  test.setTimeout(150_000);
  await seedCocktail("Alpha Fizz");
  await seedCocktail("Bravo Smash");
  await setRotation({ slide: 5 });
  const displayId = await pairDisplay(browser, context as BrowserContext);
  // The clock goes in first, so that the instrumentation counts calls to the clock's `setInterval`.
  await page.clock.install();
  await instrument(page);
  await openPaired(page, "Alpha Fizz");
  await expect.poll(async () => (await storedData(page)).media.length, { timeout: 20_000 }).toBe(2);

  let refused = 0;
  await page.route("**/api/v1/promotion/deck", async (route) => {
    refused += 1;
    await route.fulfill({
      status: 403,
      headers: { "x-test-fake": "1" },
      json: { error: { code: "FORBIDDEN_SCOPE", message: "no" } },
    });
  });
  await nextCheckIn(page);
  await expect.poll(() => refused, FRESH).toBeGreaterThan(0);
  await advanceUntil(page, showing(page, "Bravo Smash"));
  await expect(slideName(page)).toHaveText("Bravo Smash", { timeout: 10_000 });
  await advanceUntil(page, showing(page, "Alpha Fizz"));
  await expect(slideName(page)).toHaveText("Alpha Fizz", { timeout: 10_000 });
  const kept = await storedData(page);
  expect(kept.record).not.toBeNull();
  expect(kept.media).toHaveLength(2);
  await expect(pairingCode(page)).toHaveCount(0);
  await page.unroute("**/api/v1/promotion/deck");

  const host = await coHost(browser);
  expect((await host.delete(`/api/v1/promotion/displays/${displayId}`)).status()).toBe(200);
  await host.close();

  await nextCheckIn(page);
  await expect(pairingCode(page)).toHaveText(CODE, FRESH);
  await expect(page.locator("h2, blockquote, img")).toHaveCount(0);
  const wiped = await storedData(page);
  expect(wiped.record).toBeNull();
  expect(wiped.media).toEqual([]);
  expect(await displayObjectUrls(page)).toBe(0);
  expect((await probe(page)).setIntervalCalls).toBe(0);

  // Re-pairing in the same document restarts the engine.
  const again = await coHost(browser);
  await again.approve((await pairingCode(page).textContent())!);
  await again.close();
  // The claim poll is a 3s chain.
  await page.clock.runFor(3_500);
  await expect(slideName(page)).toBeVisible({ timeout: 20_000 });
});

// ---------------------------------------------------------------------------
// Issue #114 and COR-1: the QR card is whole on every display size, whatever the content
// ---------------------------------------------------------------------------

/** Wide words at the lengths where the type size and the line clamps change, and one past the longest. */
const WORST_NAMES = [
  "Mamma Mia Manhattan Mmm Marmalade Smash!",
  "Mamma Mia Manhattan Mmm Marmalade Smash Deluxe Edition Twice",
  "Grandmother Wilhelmina's Barrel-Aged Smoked Maple Old Fashioned with Burnt Orange Bitters and Luxardo Cherries",
];
const WORST_DESCRIPTION =
  "A slow, smoky stirred classic built on overproof rye and dark maple, rinsed with peated Scotch, finished with a " +
  "flamed orange peel and served over one large clear cube in a chilled heavy rocks glass for long winter evenings.";
const WORST_INGREDIENTS = [
  "Overproof Straight Rye",
  "Barrel-Aged Maple Syrup",
  "Burnt Orange Bitters",
  "Peated Islay Scotch",
  "Luxardo Maraschino",
  "Demerara Gum Syrup",
];
const WORST_COMMENT = "Easily the best thing poured at this bar all year, smoky and rich without being sweet. ".repeat(8);
const WORST_AUTHOR = "Maximiliana Featherstonehaugh-Worthington";
const UNBROKEN = "Supercalifragilistic".repeat(5);
/** Six distinct names of exactly `length` characters. */
const longIngredients = (length: number) =>
  ["Rye", "Maple", "Orange", "Scotch", "Cherry", "Demerara"].map((word) =>
    `${word} `.repeat(30).slice(0, length - 1).concat("x"),
  );

/** 73 characters in all: under the 80 at which the slide starts to give up lines. */
const SHORT_INGREDIENTS = ["Bonded Rye Whiskey", "Mulberry Liqueur", "Sweet Vermouth", "Orange Bitters", "Cherry Bark"];

interface LayoutCase {
  name: string;
  description: string;
  ingredients: string[];
  comment: string;
}

const worst = (name: string, ingredients = WORST_INGREDIENTS): LayoutCase => ({
  name,
  description: WORST_DESCRIPTION,
  ingredients,
  comment: WORST_COMMENT.slice(0, 1000).trim(),
});

const ORDINARY: LayoutCase = {
  name: "Espresso Martini",
  description:
    "Vodka, coffee liqueur and a fresh double shot, shaken hard until a thick foam settles on top. Three coffee beans " +
    "finish it, and it is best poured after dinner.",
  ingredients: ["Vodka", "Coffee Liqueur", "Espresso", "Simple Syrup"],
  comment:
    "Rich, cold and just sweet enough, with a proper foam on top. This is the one I ask for at the end of every " +
    "evening here.",
};

const LAYOUT_CASES: LayoutCase[] = [
  ORDINARY,
  ...WORST_NAMES.map((name) => worst(name)),
  worst("Forty Character Ingredients", longIngredients(40)),
  worst("Hundred Character Ingredients", longIngredients(100)),
  { name: "One Long Word", description: UNBROKEN, ingredients: [UNBROKEN.slice(0, 100)], comment: UNBROKEN },
  // Issue #117: short enough for the larger type, but two lines of name and two rows of badges.
  worst("Wild Mountain Mulberry Manhattan", SHORT_INGREDIENTS),
  // Issue #117: 40 characters of wide words, three lines in DejaVu Sans.
  worst("Mmm Wow Wham Mamma Mmm Womp Mambo Mimosa", SHORT_INGREDIENTS),
];
/** Their codes are also read back from a screenshot. */
const DECODED = [ORDINARY.name, WORST_NAMES[2]!];

/** Where the box ends up, and whether anything cuts it off. */
const cardFit = (card: Locator) =>
  card.evaluate((element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    const cut: string[] = [];
    if (element.scrollHeight > element.clientHeight + 1) cut.push("overflows itself");
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflow === "visible") continue;
      const clip = parent.getBoundingClientRect();
      if (box.bottom > clip.bottom + 1 || box.top < clip.top - 1 || box.right > clip.right + 1) {
        cut.push(`cut off by ${parent.className}`);
      }
    }
    if (box.bottom > innerHeight + 1 || box.right > innerWidth + 1 || box.top < -1) cut.push("outside the screen");
    return cut;
  });

/** Badges cut off by their list, more than three rows of them, or a `+N more` that does not add up. */
const badgeFit = (slide: Locator, total: number) =>
  slide.locator("ul").evaluate((list: HTMLElement, count) => {
    const shown = [...list.querySelectorAll("li")].filter((item) => !item.hidden);
    const bottom = list.getBoundingClientRect().bottom;
    const found = shown
      .filter((item) => item.getBoundingClientRect().bottom > bottom + 1)
      .map((item) => `cut off: ${item.textContent}`);
    if (new Set(shown.map((item) => item.offsetTop)).size > 3) found.push("more than three rows");
    const more = shown.find((item) => item.dataset.testid === "ingredients-more");
    const counted = more ? shown.length - 1 + Number(/^\+(\d+) more$/.exec(more.textContent ?? "")?.[1]) : shown.length;
    if (counted !== count) found.push(`account for ${counted} of ${count}`);
    return found;
  }, total);

/** Boxes past the right edge, and text wider than its box that no ellipsis accounts for. */
const rightOverflow = (slide: Locator) =>
  slide.evaluate((root: HTMLElement) =>
    [...root.querySelectorAll<HTMLElement>("*:not(svg, svg *)")]
      .filter(
        (element) =>
          element.getBoundingClientRect().right > innerWidth + 1 ||
          (element.clientWidth > 0 &&
            element.scrollWidth > element.clientWidth + 1 &&
            getComputedStyle(element).textOverflow !== "ellipsis"),
      )
      .map((element) => `${element.tagName} ${element.textContent?.slice(0, 40)}`),
  );

async function decodePage(page: Page): Promise<string | null> {
  const { data, info } = await sharp(await page.screenshot()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data ?? null;
}

/** True once the slide on screen and the next one are the only Hero Photos held, and both are decoded. */
async function nextPhotoReady(page: Page): Promise<boolean> {
  const heroes = Object.values((await probe(page)).live).filter((size) => size >= HERO_MIN_BYTES);
  const pending = await page.evaluate(() => (window as unknown as { __decodes: { pending: number } }).__decodes.pending);
  return heroes.length === 2 && pending === 0;
}

for (const [width, height] of [
  [1920, 1080],
  [1280, 720],
  [960, 540],
  [1024, 768],
  [768, 1024],
] as const) {
  test(`the QR card stays whole at ${width}x${height}`, async ({ browser, context, page }, testInfo) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height });
    for (const [index, layout] of LAYOUT_CASES.entries()) {
      const cocktail = await seedCocktail(layout.name, {
        description: layout.description,
        ingredients: layout.ingredients,
      });
      await seedComment(cocktail.id, WORST_AUTHOR, layout.comment, { avatar: index === 0 });
    }
    await setRotation({ slide: 60 });
    await pairDisplay(browser, context);
    await page.clock.install();
    await instrument(page);
    await page.addInitScript(() => {
      // How many image decodes are under way: a preload is ready only once its decode has settled.
      const real = HTMLImageElement.prototype.decode;
      const state = { pending: 0 };
      Object.assign(window, { __decodes: state });
      HTMLImageElement.prototype.decode = function (this: HTMLImageElement) {
        state.pending += 1;
        return real.call(this).finally(() => (state.pending -= 1));
      };
    });
    await page.goto("/promotion");
    await expect(slideName(page)).toBeVisible({ timeout: 15_000 });

    // Every photo is stored first, so that no slide change waits on the network.
    await expect
      .poll(async () => (await storedData(page)).media.filter((path) => path.includes("/cocktails/")).length)
      .toBe(LAYOUT_CASES.length);
    const problems: string[] = [];
    const seen = new Set<string>();
    while (seen.size < LAYOUT_CASES.length) {
      const name = (await slideName(page).textContent())!;
      expect(seen.has(name), `${name} came round again`).toBe(false);
      seen.add(name);
      // The outgoing slide is gone and the crossfade has finished.
      // The 500ms crossfade is taken straight to its end: it moves nothing, and every check below is of the settled slide.
      await page.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));
      await expect(page.locator("article")).toHaveCount(1);
      await expect(page.locator('[data-testid^="slot-"][data-active="true"]')).toHaveCSS("opacity", "1");
      const slide = activeSlide(page);
      const label = `${width}x${height} ${name.slice(0, 30)}`;
      if (process.env.SHOT_DIR) {
        await page.screenshot({ path: `${process.env.SHOT_DIR}/e2e-${width}x${height}-${seen.size}.png` });
      }
      const report = async (what: string, found: string[]) => problems.push(...found.map((f) => `${label}: ${what} ${f}`));
      await report("QR card", await cardFit(slide.getByTestId("qr-card")));
      await report("name", await cardFit(slideName(page)));
      await report("comment", await cardFit(slide.getByTestId("comment-card")));
      await report("right edge", await rightOverflow(slide));
      const layout = LAYOUT_CASES.find((entry) => entry.name === name)!;
      await report("badges", await badgeFit(slide, layout.ingredients.length));
      // Six 40-character names never fit in three rows.
      if (name === "Forty Character Ingredients") await expect(slide.getByTestId("ingredients-more")).toBeVisible();
      await expect(slide.getByTestId("qr-card")).toHaveCSS("overflow", "hidden");
      if (height > width) {
        const hero = (await slide.getByRole("img", { name, exact: true }).boundingBox())!;
        if (hero.height < height * 0.32 - 1) problems.push(`${label}: Hero Photo is ${hero.height}px high`);
      }
      await expect(slideName(page)).toBeVisible();
      // At least one line of the comment survives in every tested case.
      await expect(slide.locator("blockquote"), label).toBeVisible();
      const code = (await slide.getByTestId("qr-code").boundingBox())!;
      if (code.height < height * 0.28 - 1) problems.push(`${label}: QR code is ${code.height}px high`);
      if (DECODED.includes(name)) {
        const value = await slide.getByTestId("qr-code").getAttribute("data-qr-value");
        const read = await decodePage(page);
        if (read !== value) problems.push(`${label}: QR code did not decode from the screen`);
        await testInfo.attach(label, { body: await page.screenshot(), contentType: "image/png" });
      }
      if (seen.size === LAYOUT_CASES.length) break;
      // A photo is read in real time, under the display's own timeouts, so a long jump of the clock over a read would
      // time it out and skip that slide. Give the next photo's preload (550ms after a change) time to finish, stop
      // short of the change, and then creep up on it.
      await page.clock.runFor(600);
      await expect.poll(() => nextPhotoReady(page), { intervals: [20] }).toBe(true);
      await page.clock.runFor(55_000);
      await expect
        .poll(
          async () => {
            await page.clock.runFor(500);
            return slideName(page).textContent();
          },
          { intervals: [25], timeout: 15_000 },
        )
        .not.toBe(name);
      await page.clock.runFor(600);
    }
    expect(problems).toEqual([]);
  });
}

for (const [width, height] of [
  [1920, 1080],
  [1280, 720],
  [960, 540],
  [1024, 768],
  [768, 1024],
] as const) {
  test(`a slide without a comment leaves no void at ${width}x${height}`, async ({ browser, context, page }) => {
    await page.setViewportSize({ width, height });
    // Long enough to need more than five lines on every size here, so that the clamp is what ends it.
    const description = `${WORST_DESCRIPTION} ${WORST_DESCRIPTION}`;
    await seedCocktail(ORDINARY.name, { description, ingredients: ORDINARY.ingredients });
    await pairDisplay(browser, context);
    await openPaired(page, ORDINARY.name);
    const slide = activeSlide(page);
    await expect(slide.getByText("Scan for recipe & rating")).toBeVisible();
    await expect(slide.getByTestId("comment-card")).toHaveCount(0);
    expect(await cardFit(slide.getByTestId("qr-card"))).toEqual([]);

    const text = await slide.locator('[data-fit="description"]').evaluate((element: HTMLElement) => {
      const box = element.getBoundingClientRect();
      const panel = element.closest('[data-fit="info"]')!.getBoundingClientRect();
      return {
        lines: Math.round(box.height / parseFloat(getComputedStyle(element).lineHeight)),
        inside: box.top >= panel.top - 1 && box.bottom <= panel.bottom + 1 && box.right <= panel.right + 1,
      };
    });
    expect(text).toEqual({ lines: 5, inside: true });
    expect(await rightOverflow(slide)).toEqual([]);

    const space = await slide.locator('[data-fit="info"]').evaluate((info: HTMLElement) => {
      const box = (selector: string) => info.querySelector(selector)!.getBoundingClientRect();
      const identity = info.firstElementChild!.getBoundingClientRect();
      return {
        above: identity.top - info.getBoundingClientRect().top - parseFloat(getComputedStyle(info).paddingTop),
        below: box('[data-testid="qr-card"]').top - identity.bottom,
      };
    });
    // Landscape centres the identity block over the QR card; in portrait the Hero Photo takes the spare room.
    expect(Math.abs(space.above - space.below)).toBeLessThanOrEqual(height * 0.03);
    if (height > width) expect(space.below).toBeLessThanOrEqual(height * 0.03);

    const qr = slide.getByTestId("qr-code");
    expect((await qr.boundingBox())!.height).toBeGreaterThanOrEqual(height * 0.28 - 1);
    expect(await decodePage(page)).toBe(await qr.getAttribute("data-qr-value"));
    if (process.env.SHOT_DIR) {
      await page.screenshot({ path: `${process.env.SHOT_DIR}/no-comment-${width}x${height}.png` });
    }
  });
}

test("a rated drink with no high-rater comment asks to scan for the menu, not for a rating", async ({
  browser,
  context,
  page,
}) => {
  const cocktail = await seedCocktail(ORDINARY.name);
  // Three stars: counted in the rating, too low to be shown as a comment.
  await seedComment(cocktail.id, "Lukewarm Reviewer", "Fine, but not for me", { halfStars: 6 });
  await pairDisplay(browser, context);
  await openPaired(page, ORDINARY.name);
  const slide = activeSlide(page);
  await expect(slide.getByText("3.0 ★ (1)")).toBeVisible();
  await expect(slide.getByTestId("comment-card")).toHaveCount(0);
  await expect(slide.getByText("Scan for recipe & menu")).toBeVisible();
  await expect(slide.getByText("Scan for recipe & rating")).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// Display gaps routed to VER-006 (COR-N5), and NFR-001 storage on the display
// ---------------------------------------------------------------------------

function pairingRequests(page: Page, path: "pairings" | "pairings/claim"): number[] {
  const statuses: number[] = [];
  page.on("response", (res) => {
    if (res.url().endsWith(`/api/v1/promotion/${path}`)) statuses.push(res.status());
  });
  return statuses;
}

test("a claim answered 401 PAIRING_CODE_INVALID brings a new code at once", async ({ page }) => {
  const claims = pairingRequests(page, "pairings/claim");
  await page.clock.install();
  await page.goto("/promotion");
  await expect(pairingCode(page)).toHaveText(CODE);
  const first = (await pairingCode(page).textContent())!;
  // The challenge vanishes server-side, long before its 10 minutes are up.
  await query("DELETE FROM display_pairing_codes");
  // The claim poll is a 3s chain.
  await page.clock.runFor(3_500);
  await expect(pairingCode(page)).not.toHaveText(first, { timeout: 15_000 });
  await expect(pairingCode(page)).toHaveText(CODE);
  expect(claims).toContain(401);
  await expect(page.getByText("Waiting to connect...")).toHaveCount(0);
});

test("a pairing 429 is waited out silently for as long as Retry-After asks", async ({ page }) => {
  const limited = {
    status: 429,
    headers: { "Retry-After": "20", "x-test-fake": "1" },
    json: { error: { code: "RATE_LIMITED", message: "slow down" } },
  };
  let creates = 0;
  let claims = 0;
  await page.route("**/api/v1/promotion/pairings", (route) => (++creates === 1 ? route.fulfill(limited) : route.continue()));
  await page.route("**/api/v1/promotion/pairings/claim", (route) =>
    ++claims === 1 ? route.fulfill(limited) : route.continue(),
  );
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  const waiting = page.getByText("Waiting to connect...");
  await page.clock.install();
  await page.goto("/promotion");
  await expect(waiting).toBeVisible();
  await page.clock.runFor(19_000);
  expect(creates).toBe(1);
  await page.clock.runFor(1_500);
  await expect(pairingCode(page)).toHaveText(CODE);
  await expect(waiting).toHaveCount(0);

  const code = (await pairingCode(page).textContent())!;
  await page.clock.runFor(3_500);
  await expect(waiting).toBeVisible();
  await page.clock.runFor(18_000);
  expect(claims).toBe(1);
  await page.clock.runFor(3_000);
  await expect(waiting).toHaveCount(0);
  expect(claims).toBe(2);
  await expect(pairingCode(page)).toHaveText(code);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(dialogs).toBe(0);
});

test("an unpaired visit wipes a stale cache left on the device", async ({ page }) => {
  // Same origin, without running the display.
  await page.goto("/robots.txt");
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => {
      const open = indexedDB.open("homebar_promo_cache", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("runtime");
      open.onsuccess = () => {
        const tx = open.result.transaction("runtime", "readwrite");
        tx.objectStore("runtime").put({ etag: '"stale"', cachedDeck: { slides: [{ name: "Stale Sour" }] } }, "state");
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
      };
    });
    const cache = await caches.open("homebar-promo-media-v1");
    await cache.put("/api/v1/media/cocktails/stale/display", new Response("stale"));
  });
  const seeded = await storedData(page);
  expect(seeded.record).not.toBeNull();
  expect(seeded.media).toHaveLength(1);

  await page.goto("/promotion");
  await expect(pairingCode(page)).toHaveText(CODE);
  const after = await storedData(page);
  expect(after.record).toBeNull();
  expect(after.media).toEqual([]);
  expect(await page.content()).not.toContain("Stale Sour");
});

test("standby drops an expired QR code and asks for the House Code", async ({ browser, context, page }) => {
  await pairDisplay(browser, context);
  await page.clock.install();
  await page.goto("/promotion");
  await expect(page.getByRole("img", { name: "Bar menu QR code" })).toBeVisible();
  await expect.poll(async () => (await storedData(page)).record).not.toBeNull();
  await context.setOffline(true);
  const stored = (await storedData(page)).record as { qrTokenRemainingAtCheckInMs: number };
  await page.clock.fastForward(stored.qrTokenRemainingAtCheckInMs);
  await elapse(page, 6_000);
  await expect(page.getByText("Ask a host or scan to explore the bar menu")).toBeVisible();
  await expect(page.getByTestId("qr-code")).toHaveCount(0);
  await expect(page.getByText("Ask a host for the House Code")).toBeVisible();
});

test("a shell that failed to be stored is posted again on the next 200", async ({ browser, context, page }) => {
  test.setTimeout(120_000);
  await seedCocktail("Alpha Fizz");
  await pairDisplay(browser, context);
  await page.addInitScript(() => {
    // The first CACHE_SHELL never arrives, as if the worker had failed to store the shell.
    const real = ServiceWorker.prototype.postMessage as (message: unknown) => void;
    const state = { posts: 0 };
    Object.assign(window, { __shell: state });
    ServiceWorker.prototype.postMessage = function (this: ServiceWorker, message: unknown) {
      if ((message as { type?: string }).type === "CACHE_SHELL" && ++state.posts === 1) return;
      real.call(this, message);
    } as ServiceWorker["postMessage"];
  });
  const posts = () => page.evaluate(() => (window as unknown as { __shell: { posts: number } }).__shell.posts);
  await page.clock.install();
  await openPaired(page, "Alpha Fizz");
  await expect.poll(posts, { timeout: 20_000 }).toBe(1);
  expect((await storedData(page)).shell).not.toContain("/promotion");

  // A changed setting makes the next check-in a 200.
  await setRotation({ slide: 20 });
  await nextCheckIn(page);
  await expect.poll(posts, FRESH).toBeGreaterThanOrEqual(2);
  await expect.poll(async () => (await storedData(page)).shell, { timeout: 30_000 }).toContain("/promotion");
});

test("a paired display keeps no token and no personal data in browser storage", async ({ browser, context, page }) => {
  const cocktail = await seedCocktail("Alpha Fizz");
  await seedComment(cocktail.id, "Ada First", "With a face", { avatar: true });
  await page.clock.install();
  await page.goto("/promotion");
  await expect(pairingCode(page)).toHaveText(CODE, { timeout: 15_000 });
  const host = await coHost(browser);
  await host.approve((await pairingCode(page).textContent())!);
  await host.close();
  // The claim poll is a 3s chain.
  await page.clock.runFor(3_500);
  await expect(slideName(page)).toHaveText("Alpha Fizz", { timeout: 20_000 });
  await shellReady(page);
  await expect.poll(async () => (await storedData(page)).media.length, { timeout: 20_000 }).toBe(2);

  const token = (await context.cookies()).find((cookie) => cookie.name === "hb_display")?.value;
  expect(token).toBeTruthy();
  const kept = await browserStorage(page);
  // The deck is there, so the search looks where the data is.
  expect(kept).toContain("With a face");
  expect(kept).toContain("/promotion");
  expect(kept).not.toContain(token);
  expect(kept).not.toContain("hb_display");
  expect(kept).not.toMatch(/[\w.+-]+@[\w-]+\.\w+|googleusercontent\.com/);
  expect(await auditResponses!()).toEqual(
    expect.arrayContaining([
      "/api/v1/promotion/pairings",
      "/api/v1/promotion/pairings/claim",
      "/api/v1/promotion/deck",
    ]),
  );
});

