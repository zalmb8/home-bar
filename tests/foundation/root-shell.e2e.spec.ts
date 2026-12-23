// VER-001 T6: robots.txt and the 360px root shell.
import { expect, test } from "@playwright/test";

// Pinned here so the 360px assertions also hold under the display-1080p project.
test.use({ viewport: { width: 360, height: 800 } });

test("T6: robots.txt disallows every crawler", async ({ request }) => {
  const response = await request.get("/robots.txt");
  expect(response.status()).toBe(200);
  expect((await response.text()).replace(/\n$/, "")).toBe("User-agent: *\nDisallow: /");
  expect(response.headers()["x-robots-tag"]).toBe("noindex, nofollow");
});

test("T6: the root shell fits 360px, is not indexed and shows no Cocktail data", async ({ page }) => {
  const apiRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) apiRequests.push(request.url());
  });
  expect(page.viewportSize()).toEqual({ width: 360, height: 800 });
  const response = await page.goto("/", { waitUntil: "networkidle" });
  expect(response?.status()).toBe(200);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  // The body clips horizontal overflow, so also check that no element reaches past the viewport.
  const widest = await page.evaluate(() =>
    Math.max(...[...document.querySelectorAll("body *")].map((element) => element.getBoundingClientRect().right)),
  );
  expect(widest).toBeLessThanOrEqual(360);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
  // The placeholder is the whole page: no catalog entries, photos or data requests.
  expect((await page.locator("body").innerText()).split("\n").filter(Boolean)).toEqual([
    "Home Bar",
    "This bar is not open yet.",
  ]);
  await expect(page.locator("main img, main a, main li")).toHaveCount(0);
  expect(apiRequests).toEqual([]);
});
