// VER-001 T6: robots.txt and the 360px root shell.
import { expect, test } from "../support/e2e-test";
import { v7 as uuidv7 } from "uuid";

import { closeSeedDb, ORIGIN, query } from "../support/sessions";

const SENTINEL = "Zyxwv Root Shell Sentinel";

// Pinned here so the 360px assertions also hold under the display-1080p project.
test.use({ viewport: { width: 360, height: 800 } });

test.afterAll(closeSeedDb);

test("T6: robots.txt disallows every crawler", async ({ request }) => {
  const response = await request.get("/robots.txt");
  expect(response.status()).toBe(200);
  expect((await response.text()).replace(/\n$/, "")).toBe("User-agent: *\nDisallow: /");
  expect(response.headers()["x-robots-tag"]).toBe("noindex, nofollow");
});

test("T6: an unauthenticated root request reaches the gate with no Cocktail data", async ({ page, request }) => {
  await query("INSERT INTO cocktails (id, name, preparation_steps) VALUES ($1, $2, ARRAY['Stir'])", [
    uuidv7(),
    SENTINEL,
  ]);
  try {
    // Show All, since a Cocktail without recipe items would not be listed as Makeable anyway.
    const refused = await request.get("/?makeableOnly=false", { maxRedirects: 0 });
    expect([303, 307]).toContain(refused.status());
    expect(refused.headers().location).toBe("/gate");
    expect(await refused.text()).not.toContain(SENTINEL);

    const apiRequests: string[] = [];
    page.on("request", (sent) => {
      if (new URL(sent.url()).pathname.startsWith("/api/")) apiRequests.push(sent.url());
    });
    expect(page.viewportSize()).toEqual({ width: 360, height: 800 });
    const response = await page.goto("/?makeableOnly=false", { waitUntil: "networkidle" });
    expect(response?.status()).toBe(200);
    await expect(page).toHaveURL(`${ORIGIN}/gate`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    // The body clips horizontal overflow, so also check that no element reaches past the viewport.
    const widest = await page.evaluate(() =>
      Math.max(...[...document.querySelectorAll("body *")].map((element) => element.getBoundingClientRect().right)),
    );
    expect(widest).toBeLessThanOrEqual(360);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
    expect(await page.content()).not.toContain(SENTINEL);
    await expect(page.locator("main img")).toHaveCount(0);
    expect(apiRequests).toEqual([]);
  } finally {
    await query("DELETE FROM cocktails WHERE name = $1", [SENTINEL]);
  }
});
