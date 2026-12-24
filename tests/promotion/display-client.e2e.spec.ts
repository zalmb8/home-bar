// VER-006 T17-T21 (STR-033): the unattended Promotion Display at 1080p, against the real server.
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { addGuestPass, closeSeedDb, ORIGIN, query, signInCoHost } from "../support/sessions";
import {
  activeSlide,
  coHost,
  decodeQr,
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
/** A check-in is due within 33s; NFR-003 allows 60s. */
const FRESH = { timeout: 45_000 };

test.beforeEach(resetPromotionState);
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
    await openPaired(page, "Alpha Fizz");

    await outOfStock(alpha!);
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
    await openPaired(page, "Alpha Fizz");
    await expect(activeSlide(page).getByText("Displayed verdict")).toBeVisible();

    const host = await coHost(browser);
    expect((await host.post(`/api/v1/reviews/${shown}/hide`, {})).status()).toBe(200);
    await host.close();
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
    await openPaired(page, "Alpha Fizz");
    const qr = activeSlide(page).getByTestId("qr-code");
    const before = (await qr.getAttribute("data-qr-value"))!;
    expect(await decodeQr(qr)).toBe(before);

    const host = await coHost(browser);
    const rotated = await host.post("/api/v1/access/house-code", { confirmEpochRotation: true });
    expect(rotated.status(), await rotated.text()).toBe(200);
    await host.close();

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
    await openPaired(page, "Alpha Fizz");
    await expect(activeSlide(page).getByText("Opening verdict")).toBeVisible();
    const seen = await recordText(page);

    const host = await coHost(browser);
    expect((await host.post(`/api/v1/reviews/${last}/hide`, {})).status()).toBe(200);
    await host.close();
    await page.waitForTimeout(56_000);
    await expect(slideName(page)).toHaveText("Alpha Fizz");
    expect(await seen()).not.toContain("Doomed verdict");
    expect(await seen()).toContain("Middle verdict");
  });

  test("(e) discards a preloaded next slide that becomes ineligible", async ({ browser, context, page }) => {
    const [, bravo] = await threeCocktails();
    await setRotation({ slide: 60 });
    await pairDisplay(browser, context);
    await instrument(page);
    await openPaired(page, "Alpha Fizz");
    const seen = await recordText(page);
    const liveSizes = async () => Object.values((await probe(page)).live);
    await expect.poll(liveSizes).toContain(bravo!.photoBytes);

    await outOfStock(bravo!);
    await expect.poll(liveSizes, FRESH).not.toContain(bravo!.photoBytes);
    await expect(slideName(page)).toHaveText("Alpha Fizz");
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
    await openPaired(page, "Alpha Fizz");
    const slide = activeSlide(page);
    await expect(slide.getByText("Be the first to rate!")).toBeVisible();
    await expect(slide.getByTestId("comment-card")).toHaveCount(0);
    await expect(slide.getByRole("listitem")).toHaveCount(6);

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
    await instrument(page);
    await openPaired(page, "Alpha Fizz");
    await page.waitForTimeout(12_000);
    expect((await probe(page)).created).toBe(1);

    await seedCocktail("Bravo Smash");
    await expect(slideName(page)).toHaveText("Bravo Smash", FRESH);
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
  await elapse(page, 5_600);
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
  await elapse(page, 5_600);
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
  await elapse(page, 1_000);
  const drawn = await page.evaluate(() => (window as unknown as { __drawn: string[] }).__drawn);
  // A token names its Cocktail, so only the removed slide could have drawn this one.
  expect(drawn).not.toContain(oldQr);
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
  await instrument(page);
  await openPaired(page, "Alpha Fizz");
  await expect.poll(async () => (await storedData(page)).media.length, { timeout: 20_000 }).toBe(2);

  let refused = 0;
  await page.route("**/api/v1/promotion/deck", async (route) => {
    refused += 1;
    await route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN_SCOPE", message: "no" } } });
  });
  await expect.poll(() => refused, FRESH).toBeGreaterThan(0);
  await expect(slideName(page)).toHaveText("Bravo Smash", { timeout: 10_000 });
  await expect(slideName(page)).toHaveText("Alpha Fizz", { timeout: 10_000 });
  const kept = await storedData(page);
  expect(kept.record).not.toBeNull();
  expect(kept.media).toHaveLength(2);
  await expect(pairingCode(page)).toHaveCount(0);
  await page.unroute("**/api/v1/promotion/deck");

  const host = await coHost(browser);
  expect((await host.delete(`/api/v1/promotion/displays/${displayId}`)).status()).toBe(200);
  await host.close();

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
  await expect(slideName(page)).toBeVisible({ timeout: 20_000 });
});
