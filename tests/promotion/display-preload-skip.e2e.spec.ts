// VER-006 T23 (STR-033): the offline preload skip, and the static no-setInterval check.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "../support/e2e-test";

import { closeSeedDb } from "../support/sessions";
import {
  activeSlide,
  auditPromotion,
  instrument,
  pairDisplay,
  probe,
  recordText,
  resetPromotionState,
  seedCocktail,
  setRotation,
  slideName,
  storedData,
} from "./support/display-helpers";

test.skip(({ viewport }) => viewport?.width !== 1920, "1080p suite: runs under display-1080p");

test.beforeEach(resetPromotionState);
test.afterAll(async () => {
  await resetPromotionState();
  await closeSeedDb();
});

test("no file of the display uses setInterval", () => {
  for (const directory of ["src/components/promotion", "src/modules/promotion/client"]) {
    const files = readdirSync(join(process.cwd(), directory), { recursive: true, encoding: "utf8" });
    const sources = files.filter((file) => /\.tsx?$/.test(file));
    expect(sources.length, directory).toBeGreaterThan(0);
    const offenders = sources.filter((file) =>
      /\bsetInterval\b/.test(readFileSync(join(process.cwd(), directory, file), "utf8")),
    );
    expect(offenders, directory).toEqual([]);
  }
});

// ---------------------------------------------------------------------------
// T23: a next slide whose photo cannot be had
// ---------------------------------------------------------------------------

const CORRUPT_BYTES = 4_096;

for (const failure of ["uncached and unreachable", "corrupt"] as const) {
  test(`T23: a next Hero Photo that is ${failure} is skipped without a broken frame`, async ({ browser, context, page }) => {
    await seedCocktail("Alpha Fizz");
    const bravo = await seedCocktail("Bravo Smash");
    await seedCocktail("Charlie Flip");
    await setRotation({ slide: 5 });
    await pairDisplay(browser, context);
    // The clock keeps running by itself; it is only skipped forward over each slide's hold.
    await page.clock.install();
    // After the clock, which replaces window.setInterval.
    await instrument(page);
    const audit = auditPromotion(context);
    let blocked = 0;
    // Blocked from the first sync, so it never reaches the media cache.
    await page.route(`**${bravo.displayPath}`, (route) => {
      blocked += 1;
      return failure === "corrupt"
        ? route.fulfill({ status: 200, contentType: "image/webp", body: randomBytes(CORRUPT_BYTES) })
        : route.abort("failed");
    });
    const warnings: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "warning") warnings.push(message.text());
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto("/promotion");
    await expect(slideName(page)).toHaveText("Alpha Fizz", { timeout: 15_000 });
    const seen = await recordText(page);
    if (failure !== "corrupt") {
      await expect.poll(async () => (await storedData(page)).media.length, { timeout: 20_000 }).toBe(2);
      expect((await storedData(page)).media).not.toContain(bravo.displayPath);
      await context.setOffline(true);
    }

    for (const name of ["Charlie Flip", "Alpha Fizz", "Charlie Flip"]) {
      await page.clock.runFor(5_000);
      await expect(slideName(page)).toHaveText(name, { timeout: 10_000 });
      const image = activeSlide(page).getByRole("img", { name });
      expect(await image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    }
    expect(await seen()).not.toContain("Bravo Smash");
    expect(blocked).toBeGreaterThan(0);
    expect(warnings.join("\n")).toContain("Skipping a slide");
    // The visible hero and at most one preload: nothing left over from the failed one.
    const { live } = await probe(page);
    expect(Object.keys(live).length).toBeLessThanOrEqual(2);
    // Two URLs could also be one visible hero and one leak of the corrupt body.
    if (failure === "corrupt") expect(Object.values(live)).not.toContain(CORRUPT_BYTES);
    expect(errors).toEqual([]);
    expect(await audit()).toContain("/api/v1/promotion/deck");
  });
}
