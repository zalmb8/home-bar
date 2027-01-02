// VER-005 T22-T24 at 360x800: the Cocktail Review section and the Co-Host Moderation Dashboard (STR-029).
import { expect, test, type Browser, type BrowserContext, type Page } from "../support/e2e-test";
import { v7 as uuidv7 } from "uuid";

import {
  addGuestPass,
  closeSeedDb,
  ORIGIN,
  query,
  resetAccessState,
  seedProfile,
  signIn,
  signInCoHost,
  signInLockedGuest,
} from "../support/sessions";

test.skip(({ viewport }) => viewport?.width !== 360, "360px suite: runs under mobile-360");

const EMAIL = "secret.guest@example.com";
const HASH = "0123456789abcdef";
const XSS = "<script>window.__xss=1</script><img src=x onerror=alert(1)>";
const LONG_WORD = "Supercalifragilisticexpialidocious".repeat(4);
const RLO = "\u202E";

async function reset() {
  await query("DELETE FROM review_hides");
  await query("DELETE FROM reviews");
  await query("DELETE FROM cocktails");
  await query("DELETE FROM stocked_bottles");
  await query("DELETE FROM canonical_ingredients");
  await resetAccessState();
}

async function seedCocktail(name: string, inStock = true) {
  const ingredientId = uuidv7();
  const id = uuidv7();
  await query("INSERT INTO canonical_ingredients (id, name, category, direct_in_stock) VALUES ($1, $2, 'other', $3)", [
    ingredientId,
    `${name} spirit`,
    inStock,
  ]);
  await query("INSERT INTO cocktails (id, name, preparation_steps) VALUES ($1, $2, ARRAY['Stir'])", [id, name]);
  await query(
    "INSERT INTO recipe_items (id, cocktail_id, ingredient_id, quantity, unit, is_required, display_order) VALUES ($1,$2,$3,2,'oz',true,0)",
    [uuidv7(), id, ingredientId],
  );
  return id;
}

async function seedReview(cocktailId: string, authorId: string, halfStars: number, comment: string | null) {
  const id = uuidv7();
  await query(
    "INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars, comment) VALUES ($1,$2,$3,$4,$5)",
    [id, cocktailId, authorId, halfStars, comment],
  );
  return id;
}

async function count(table: "reviews" | "review_hides", authorId: string) {
  const [row] = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table} WHERE author_user_id = $1`, [
    authorId,
  ]);
  return row!.n;
}

/** No horizontal overflow, and every visible control is a 44px touch target. */
async function assertLayout(page: Page) {
  const report = await page.evaluate(() => {
    const visible = (element: Element) => element.checkVisibility() && element.getBoundingClientRect().width > 0;
    const describe = (element: Element) => `${element.tagName} ${element.textContent?.trim().slice(0, 30)}`;
    const all = [...document.querySelectorAll("body *")].filter(visible);
    return {
      scrollWidth: document.documentElement.scrollWidth,
      // The body clips horizontal overflow, so element edges are checked as well.
      overflowing: all.filter((element) => element.getBoundingClientRect().right > 360.5).map(describe),
      small: all
        .filter((element) => element.matches("a[href], button, select, textarea, input"))
        .filter((element) => {
          const box = element.getBoundingClientRect();
          return box.height < 43.5 || box.width < 43.5;
        })
        .map(describe),
      dialogScrolls: [...document.querySelectorAll("dialog[open]")].some((d) => d.scrollWidth > d.clientWidth),
    };
  });
  expect(report).toEqual({ scrollWidth: expect.any(Number), overflowing: [], small: [], dialogScrolls: false });
  expect(report.scrollWidth).toBeLessThanOrEqual(360);
}

/** Collects page errors, console errors other than provoked statuses, dialogs and leaking requests. */
function watch(page: Page, provoked: number[] = []) {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    if (!provoked.some((status) => message.text().includes(`status of ${status}`))) problems.push(message.text());
  });
  page.on("dialog", (dialog) => {
    problems.push(`dialog: ${dialog.message()}`);
    void dialog.dismiss();
  });
  page.on("request", (request) => {
    if (request.url().includes("googleusercontent.com")) problems.push(request.url());
  });
  return problems;
}

async function assertNoLeaks(page: Page) {
  const html = await page.content();
  for (const secret of ["@example.com", "googleusercontent", "hidden_by_api_token_id", "hiddenByApiTokenId"]) {
    expect(html).not.toContain(secret);
  }
}

async function unlockedGuest(context: BrowserContext, displayName = "Riley Guest") {
  const guest = await signInLockedGuest(context, { displayName, email: EMAIL });
  await addGuestPass(context);
  return guest.userProfileId;
}

const phoneContext = (browser: Browser) =>
  browser.newContext({
    baseURL: ORIGIN,
    viewport: { width: 360, height: 800 },
    isMobile: true,
    hasTouch: true,
    extraHTTPHeaders: { "x-forwarded-for": "127.0.0.1" },
  });

const section = (page: Page) => page.getByRole("region", { name: "Reviews" });
const slider = (page: Page) => page.getByRole("slider", { name: "Rating" });
const star = (page: Page, position: number) => page.locator(`[data-star="${position}"]`);
const expectRating = (page: Page, value: string) =>
  expect(slider(page)).toHaveAttribute("aria-valuetext", `${value} out of 5 stars`);
/** Reaches any half step with taps alone: a second tap on the next star up takes half back. */
async function rate(page: Page, value: string) {
  const position = Math.ceil(Number(value));
  await star(page, position).click();
  if (position !== Number(value)) await star(page, position).click();
  await expectRating(page, value);
}
const TV_NOTICE = /rated 4\.0 stars or higher may be displayed/;
const comment = (page: Page) => page.getByLabel("Comment (optional)");

test.beforeEach(reset);
test.afterAll(async () => {
  await reset();
  await closeSeedDb();
});

test("T22 anonymous Guest Pass sees ratings, escaped cards, initials and the sign-in link", async ({
  context,
  page,
}) => {
  const problems = watch(page, [404]);
  const cocktailId = await seedCocktail("Negroni");
  await addGuestPass(context);
  await page.goto(`/cocktails/${cocktailId}`);
  await expect(section(page).getByText("Be the first to rate!")).toBeVisible();
  await assertLayout(page);

  const alex = await seedProfile("Alex Rivera", EMAIL);
  const sam = await seedProfile(`Sam ${RLO}Stone ${LONG_WORD.slice(0, 80)}`, "sam@example.com", HASH);
  await seedReview(cocktailId, alex, 9, `${XSS}\n${RLO}reversed\n${LONG_WORD}`);
  await seedReview(cocktailId, sam, 8, "Lovely.");
  const avatar = page.waitForResponse((response) => response.url().includes(`/api/v1/media/avatars/${sam}/${HASH}`));
  await page.reload();
  const cards = page.getByRole("list", { name: "Reviews list" }).getByRole("listitem");
  await cards.last().scrollIntoViewIfNeeded();
  expect((await avatar).status()).toBe(404);

  await expect(section(page).getByTestId("aggregate-rating")).toHaveText("4.3 out of 5 stars (2)");
  await expect(cards).toHaveCount(2);
  await expect(cards.filter({ hasText: "Alex Rivera" })).toContainText(XSS);
  await expect(cards.getByTestId("avatar-initials")).toHaveCount(2);
  await expect(cards.locator("img")).toHaveCount(0);
  await expect(cards.locator("bdi")).toHaveCount(4);
  expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();
  await expect(page.getByRole("link", { name: "Sign in with Google to rate & review" })).toHaveAttribute(
    "href",
    `/auth/google/start?returnTo=${encodeURIComponent(`/cocktails/${cocktailId}`)}`,
  );
  await expect(page.getByRole("form", { name: "Your Review" })).toHaveCount(0);
  await assertLayout(page);
  await assertNoLeaks(page);
  expect(problems).toEqual([]);
});

test("T22 sorts and loads more from the rows already shown", async ({ context, page }) => {
  const problems = watch(page);
  const cocktailId = await seedCocktail("Negroni");
  for (let index = 0; index < 52; index++) {
    const author = await seedProfile(`Guest ${index}`, `g${index}@example.com`);
    await seedReview(cocktailId, author, index === 0 ? 2 : 8, null);
  }
  await addGuestPass(context);
  await page.goto(`/cocktails/${cocktailId}`);
  const cards = page.getByRole("list", { name: "Reviews list" }).getByRole("listitem");
  await expect(cards).toHaveCount(50);
  const more = page.waitForRequest((request) => request.url().includes("offset=50"));
  await page.getByRole("button", { name: "Load more" }).click();
  await more;
  await expect(cards).toHaveCount(52);
  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);

  const sorted = page.waitForRequest((request) => request.url().includes("offset=0&sort=rating"));
  await page.getByLabel("Sort").selectOption({ label: "Lowest Rated" });
  await sorted;
  await expect(cards).toHaveCount(50);
  await expect(cards.first()).toContainText("1.0 out of 5 stars");
  await assertNoLeaks(page);
  expect(problems).toEqual([]);
});

test("T23 a Bar Guest rates, edits and deletes on an un-Makeable Cocktail", async ({ context, page }) => {
  const problems = watch(page);
  const cocktailId = await seedCocktail("Empress Sour", false);
  const userId = await unlockedGuest(context);
  await page.goto(`/cocktails/${cocktailId}`);
  await expect(page.getByRole("status").filter({ hasText: "Not tonight:" })).toBeVisible();
  // Stars only until a rating is picked.
  const notice = page.getByText(TV_NOTICE);
  const submit = page.getByRole("button", { name: "Submit Review" });
  const readout = page.getByTestId("rating-readout");
  await expect(slider(page)).toHaveAttribute("aria-valuetext", "No rating selected");
  await expect(readout).toHaveText("Tap or slide");
  await expect(comment(page)).toHaveCount(0);
  await expect(submit).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  await assertLayout(page);
  const form = (await page.getByRole("form", { name: "Your Review" }).boundingBox())!;
  expect(form.height).toBeLessThanOrEqual(130);

  await star(page, 4).click();
  await expectRating(page, "4.0");
  await expect(readout).toHaveText("4.0 · Great");
  await expect(comment(page)).toBeVisible();
  await expect(submit).toBeVisible();
  // No comment yet, so nothing can reach the TV.
  await expect(notice).toHaveCount(0);
  await star(page, 4).click();
  await expectRating(page, "3.5");
  await expect(star(page, 4)).toHaveAttribute("data-fill", "half");
  await star(page, 1).click();
  await star(page, 1).click();
  await expectRating(page, "1.0");
  await assertLayout(page);

  // 500 lines: 1000 code points once \r\n is one.
  await comment(page).fill(`${"a\r\n".repeat(499)}ab`);
  await expect(page.getByText("1000 / 1000")).toBeVisible();
  await comment(page).fill("🍸".repeat(1001));
  await expect(page.getByText("1001 / 1000")).toBeVisible();
  await expect(page.getByRole("button", { name: "Submit Review" })).toBeDisabled();

  const text = "<script>window.__xss=1</script>Crisp!";
  await comment(page).fill(text);
  await expect(notice).toHaveCount(0);
  await rate(page, "4.0");
  await expect(notice).toBeVisible();
  await slider(page).press("ArrowLeft");
  await expectRating(page, "3.5");
  await expect(notice).toHaveCount(0);
  await slider(page).press("End");
  await expectRating(page, "5.0");
  await slider(page).press("Home");
  await expectRating(page, "1.0");
  for (let step = 0; step < 7; step++) await slider(page).press("ArrowRight");
  await expectRating(page, "4.5");
  await expect(slider(page)).toBeFocused();
  await expect(notice).toBeVisible();
  await comment(page).fill("  ");
  await expect(notice).toHaveCount(0);
  await comment(page).fill(text);
  await assertLayout(page);
  await page.getByRole("button", { name: "Submit Review" }).click();
  const aggregate = section(page).getByTestId("aggregate-rating");
  await expect(aggregate).toHaveText("4.5 out of 5 stars (1)");
  // The page header outside the section follows too.
  await expect(page.getByText("4.5 out of 5 stars (1)")).toHaveCount(2);
  await expect(page.getByRole("list", { name: "Reviews list" })).toContainText(text);
  expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();

  await page.reload();
  await expectRating(page, "4.5");
  await expect(comment(page)).toHaveValue(text);
  await rate(page, "5.0");
  await page.getByRole("button", { name: "Update Review" }).click();
  await expect(aggregate).toHaveText("5.0 out of 5 stars (1)");
  await expect(page.getByText("5.0 out of 5 stars (1)")).toHaveCount(2);

  await page.getByRole("button", { name: "Delete My Review" }).click();
  await assertLayout(page);
  await page.getByRole("button", { name: "Yes, delete" }).click();
  await expect(aggregate).toHaveText("Be the first to rate!");
  await expect(page.getByText("Be the first to rate!")).toHaveCount(2);
  await expect(slider(page)).toHaveAttribute("aria-valuetext", "No rating selected");
  await expect(comment(page)).toHaveCount(0);
  await expect(submit).toHaveCount(0);
  await expect(page.getByText("Review deleted.")).toBeVisible();
  expect(await count("reviews", userId)).toBe(0);
  await slider(page).press("Home");
  await expectRating(page, "1.0");
  await slider(page).press("Enter");
  // A submit disables the button at once, so this waits out any save before counting.
  await expect(submit).toBeEnabled();
  await expect(page.getByText("Review saved.")).toHaveCount(0);
  expect(await count("reviews", userId)).toBe(0);
  await assertLayout(page);
  await assertNoLeaks(page);
  expect(problems).toEqual([]);
});

test("T23 sliding across the stars rates in half steps without a trailing tap", async ({ context, page }) => {
  const problems = watch(page);
  const cocktailId = await seedCocktail("Negroni");
  await unlockedGuest(context);
  await page.goto(`/cocktails/${cocktailId}`);
  await expect(slider(page)).toBeEnabled();
  const track = page.getByTestId("star-track");
  await expect(track).toHaveCSS("touch-action", "pan-y");
  await track.scrollIntoViewIfNeeded();
  const box = (await track.boundingBox())!;
  const y = box.y + box.height / 2;
  const x = (stars: number) => box.x + (box.width / 5) * stars;

  // Ends on the right half of star 4, where a stray click would turn 4.0 into 3.5.
  await page.mouse.move(x(0.5), y);
  await page.mouse.down();
  await page.mouse.move(x(1.75), y, { steps: 4 });
  await expectRating(page, "2.0");
  await page.mouse.move(x(3.75), y, { steps: 4 });
  await page.mouse.up();
  await expectRating(page, "4.0");

  // Past either end holds at the limit, and the next tap still counts.
  await page.mouse.down();
  await page.mouse.move(box.x - 30, y, { steps: 4 });
  await page.mouse.up();
  await expectRating(page, "1.0");
  await star(page, 3).click();
  await expectRating(page, "3.0");

  // A touch slide, which ends without a click, and the tap after it.
  const touch = await context.newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", at?: number) =>
    touch.send("Input.dispatchTouchEvent", { type, touchPoints: at === undefined ? [] : [{ x: at, y }] });
  await send("touchStart", x(0.5));
  for (const stars of [1.5, 2.5, 3.5, 4.25]) await send("touchMove", x(stars));
  // Rest before lifting. A finger still moving starts a fling, and Linux Chromium spends the next tap on
  // stopping it, on any element, so that tap never becomes a click.
  await page.waitForTimeout(200);
  await send("touchEnd");
  await expectRating(page, "4.5");
  await star(page, 2).tap();
  await expectRating(page, "2.0");
  expect(problems).toEqual([]);
});

test("T23 form failures keep input, then fall back to sign-in, unavailable or the gate", async ({
  context,
  page,
}) => {
  // Provoked in turn: the stubbed validation error, the deleted Cocktail, then the ended sessions.
  const problems = watch(page, [422, 404, 401]);
  const cocktailId = await seedCocktail("Negroni");
  await unlockedGuest(context);
  await page.goto(`/cocktails/${cocktailId}`);
  await rate(page, "3.0");
  await comment(page).fill("Keep me");

  await page.route("**/reviews/me", (route) =>
    route.fulfill({
      status: 422,
      json: { error: { code: "VALIDATION_ERROR", details: { fields: [{ field: "comment", message: "Too long." }] } } },
    }),
  );
  await page.getByRole("button", { name: "Submit Review" }).click();
  await expect(page.getByText("Too long.")).toBeVisible();
  await expect(comment(page)).toHaveValue("Keep me");
  await expectRating(page, "3.0");
  await page.unroute("**/reviews/me");

  await query("DELETE FROM cocktails WHERE id = $1", [cocktailId]);
  await page.getByRole("button", { name: "Submit Review" }).click();
  await expect(page.getByText("This Cocktail is no longer available.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to the catalog" })).toHaveAttribute("href", "/");

  const other = await seedCocktail("Martini");
  const author = await seedProfile("Alex Rivera", "alex@example.com");
  await seedReview(other, author, 8, "Still readable");
  await page.goto(`/cocktails/${other}`);
  await rate(page, "3.0");
  await query("DELETE FROM user_sessions");
  await page.getByRole("button", { name: "Submit Review" }).click();
  await expect(page.getByText("Your Google sign-in expired — sign in again to save your Review")).toBeVisible();
  await expect(page.getByRole("form", { name: "Your Review" })).toHaveCount(0);
  await expect(page.getByText("Still readable")).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in with Google to rate & review" })).toBeVisible();
  await assertLayout(page);
  await assertNoLeaks(page);

  await context.clearCookies();
  await unlockedGuest(context);
  await page.reload();
  await rate(page, "3.0");
  await context.clearCookies();
  await page.getByRole("button", { name: "Submit Review" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/gate`);
  await assertNoLeaks(page);
  expect(problems).toEqual([]);
});

const draftKeys = (page: Page) =>
  page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("hb_draft:review:")).sort());
const draftBanner = (page: Page) => page.getByText(/Restored unsaved draft/);
const header = (page: Page) => page.getByRole("banner");

async function writeDraftOn(page: Page, cocktailId: string, text: string) {
  await page.goto(`/cocktails/${cocktailId}`);
  await rate(page, "4.0");
  await comment(page).fill(text);
}

for (const landing of ["the catalog", "a drafted Cocktail"]) {
  test(`#263 another account landing on ${landing} never sees the earlier Guest's drafts`, async ({ context, page }) => {
    const problems = watch(page);
    const negroni = await seedCocktail("Negroni");
    const martini = await seedCocktail("Martini");
    await unlockedGuest(context, "Avery Guest");
    await writeDraftOn(page, negroni, "Avery on Negroni");
    await writeDraftOn(page, martini, "Avery on Martini");
    expect(await draftKeys(page)).toHaveLength(2);

    // Same tab, no sign-out. The second account already has a Review, which must not read as stale.
    await context.clearCookies();
    const second = await unlockedGuest(context, "Blair Guest");
    await seedReview(negroni, second, 6, "Blair's own");
    await page.goto(landing === "the catalog" ? "/" : `/cocktails/${negroni}`);
    await expect.poll(() => draftKeys(page)).toEqual([]);
    await page.goto(`/cocktails/${negroni}`);
    await expect(comment(page)).toHaveValue("Blair's own");
    await expectRating(page, "3.0");
    await expect(draftBanner(page)).toHaveCount(0);
    await expect(page.getByText(/Your saved Review changed/)).toHaveCount(0);
    await page.goto(`/cocktails/${martini}`);
    await expect(slider(page)).toBeEnabled();
    await expect(comment(page)).toHaveCount(0);
    await expect(draftBanner(page)).toHaveCount(0);
    expect(problems).toEqual([]);
  });
}

test("#238 a draft survives a Guest Pass reload until the same Guest signs in again", async ({ context, page }) => {
  const problems = watch(page);
  const cocktailId = await seedCocktail("Negroni");
  const userId = await unlockedGuest(context);
  await writeDraftOn(page, cocktailId, "Still mine");

  await context.clearCookies();
  await addGuestPass(context);
  await page.reload();
  await expect(page.getByRole("link", { name: "Sign in with Google to rate & review" })).toBeVisible();
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Sign in with Google" })).toBeVisible();
  expect(await draftKeys(page)).toHaveLength(1);

  await signIn(context, userId);
  await page.goto(`/cocktails/${cocktailId}`);
  await expect(comment(page)).toHaveValue("Still mine");
  await expectRating(page, "4.0");
  await expect(draftBanner(page)).toBeVisible();
  expect(problems).toEqual([]);
});

test("#263 an unlocked Guest signs out from the catalog header and stays on the page", async ({ context, page }) => {
  // The first attempt is stubbed to fail.
  const problems = watch(page, [500]);
  const cocktailId = await seedCocktail("Negroni");
  await unlockedGuest(context, `Riley ${LONG_WORD.slice(0, 80)}`);
  await writeDraftOn(page, cocktailId, "Do not keep");
  const signOut = header(page).getByRole("button", { name: "Sign out" });
  await assertLayout(page);

  await page.route("**/api/v1/auth/logout", (route) =>
    route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR" } } }),
  );
  await signOut.click();
  await expect(header(page).getByRole("alert")).toHaveText("Sign out failed. Something went wrong. Please try again.");
  await expect(signOut).toBeEnabled();
  await expect(comment(page)).toHaveValue("Do not keep");
  expect(await draftKeys(page)).toHaveLength(1);
  await assertLayout(page);
  await page.unroute("**/api/v1/auth/logout");

  const reloaded = page.waitForEvent("load");
  await signOut.click();
  await reloaded;
  await expect(page).toHaveURL(`${ORIGIN}/cocktails/${cocktailId}`);
  await expect(header(page).getByRole("link", { name: "Sign in with Google" })).toBeVisible();
  await expect(signOut).toHaveCount(0);
  expect(await draftKeys(page)).toEqual([]);
  const cookies = (await context.cookies()).map((cookie) => cookie.name);
  expect(cookies).not.toContain("hb_identity");
  expect(cookies).toContain("hb_guest_pass");
  await assertLayout(page);
  expect(problems).toEqual([]);
});

test("#263 a Co-Host gets only Host tools on the catalog, and foreign drafts are swept", async ({ context, page }) => {
  const problems = watch(page);
  const cocktailId = await seedCocktail("Negroni");
  await unlockedGuest(context);
  await writeDraftOn(page, cocktailId, "Guest draft");

  await context.clearCookies();
  await signInCoHost(context);
  await page.goto("/");
  await expect(header(page).getByRole("link", { name: "Host tools" })).toBeVisible();
  await expect(header(page).getByRole("button")).toHaveCount(0);
  await expect.poll(() => draftKeys(page)).toEqual([]);
  expect(problems).toEqual([]);
});

test("T24 non-Co-Hosts see no moderation data", async ({ context, page }) => {
  const problems = watch(page);
  const cocktailId = await seedCocktail("Negroni");
  const author = await seedProfile("Alex Rivera", EMAIL);
  await seedReview(cocktailId, author, 8, "Private queue text");

  const refused = async (location: string) => {
    const redirect = await context.request.get("/admin/moderation", { maxRedirects: 0 });
    expect([303, 307]).toContain(redirect.status());
    expect(new URL(redirect.headers()["location"]!, ORIGIN).pathname).toBe(location);
    expect(await redirect.text()).not.toContain("Private queue text");
  };

  await refused("/gate");
  await page.goto("/admin/moderation");
  await expect(page).toHaveURL(`${ORIGIN}/gate`);
  await assertNoLeaks(page);

  await unlockedGuest(context);
  await refused("/");
  const response = await page.goto("/admin/moderation");
  expect(await response!.text()).not.toContain("Private queue text");
  await expect(page).toHaveURL(`${ORIGIN}/`);
  await expect(page.getByRole("navigation", { name: "Co-Host" })).toHaveCount(0);
  await assertNoLeaks(page);
  expect(problems).toEqual([]);
});

test("T24 Co-Host moderates, clears retained hides, hard-deletes and removes guest data", async ({
  browser,
  context,
  page,
}) => {
  const problems = watch(page, [409]);
  const negroni = await seedCocktail("Negroni");
  const martini = await seedCocktail(`Martini ${LONG_WORD.slice(0, 68)}`);
  const guestContext = await phoneContext(browser);
  const guestId = await unlockedGuest(guestContext, "Jordan Guest");
  await seedReview(negroni, guestId, 2, `${XSS} ${RLO}${LONG_WORD}`);
  await seedReview(martini, guestId, 9, "Second review");
  const { userProfileId: hostId } = await signInCoHost(context);
  await seedReview(negroni, hostId, 8, "Host review");

  await page.goto("/admin/moderation");
  const reviews = page.getByTestId("moderation-review");
  const hides = page.getByTestId("retained-hide");
  const dialog = page.getByRole("dialog");
  const spam = reviews.filter({ hasText: XSS });
  await expect(reviews).toHaveCount(3);
  await expect(page.getByRole("link", { name: "Moderation" })).toBeVisible();
  await assertNoLeaks(page);
  await assertLayout(page);

  // Soft-hide with a reason.
  await spam.getByRole("button", { name: "Hide", exact: true }).click();
  await dialog.getByLabel(/^Reason/).fill("x".repeat(251));
  await expect(dialog.getByText("251 / 250")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Hide review" })).toBeDisabled();
  await dialog.getByLabel(/^Reason/).fill(`Spam ${LONG_WORD}`);
  await assertLayout(page);
  await dialog.getByRole("button", { name: "Hide review" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(spam).toContainText("Hidden by Co-Host");
  await expect(spam).toContainText(`Reason: Spam ${LONG_WORD}`);

  // Re-hide: unchanged omits the reason, emptied clears it.
  const bodies: (string | null)[] = [];
  page.on("request", (request) => request.url().endsWith("/hide") && bodies.push(request.postData()));
  await spam.getByRole("button", { name: "Edit hide reason" }).click();
  await dialog.getByRole("button", { name: "Save reason" }).click();
  await expect(dialog).toHaveCount(0);
  await spam.getByRole("button", { name: "Edit hide reason" }).click();
  await dialog.getByLabel(/^Reason/).fill("");
  await dialog.getByRole("button", { name: "Save reason" }).click();
  await expect(spam).toContainText("No reason recorded");
  expect(bodies).toEqual(["{}", '{"reason":null}']);

  // Un-hide, then hide again.
  await spam.getByRole("button", { name: "Show again" }).click();
  await expect(spam.getByRole("button", { name: "Hide", exact: true })).toBeVisible();
  await spam.getByRole("button", { name: "Hide", exact: true }).click();
  await dialog.getByRole("button", { name: "Hide review" }).click();
  await expect(spam).toContainText("Hidden by Co-Host");

  // Filters pivot from a card and clear again.
  await spam.getByRole("button", { name: "This cocktail only" }).click();
  await expect(reviews).toHaveCount(2);
  await assertLayout(page);
  await page.getByRole("button", { name: /Cocktail: Negroni/ }).click();
  await page.getByLabel("Visibility").selectOption("hidden");
  await expect(reviews).toHaveCount(1);
  await page.getByLabel("Visibility").selectOption("all");
  await expect(reviews).toHaveCount(3);

  // The author self-deletes; the hide is retained.
  const guestPage = await guestContext.newPage();
  await guestPage.goto(`/cocktails/${negroni}`);
  await expect(comment(guestPage)).toHaveValue(new RegExp("window.__xss"));
  await guestPage.getByRole("button", { name: "Delete My Review" }).click();
  await guestPage.getByRole("button", { name: "Yes, delete" }).click();
  await expect(guestPage.getByText("Review deleted.")).toBeVisible();

  // An active hidden Review beside the tombstone, so that the filter has something to leave out.
  await query("UPDATE reviews SET visibility = 'hidden' WHERE author_user_id = $1", [hostId]);
  await query(
    "INSERT INTO review_hides (id, cocktail_id, author_user_id, hidden_by_actor_type) VALUES ($1, $2, $3, 'cohost')",
    [uuidv7(), negroni, hostId],
  );
  await page.getByRole("tab", { name: "Hidden reviews" }).click();
  await expect(hides).toHaveCount(2);
  await expect(hides.filter({ hasText: "Active hidden review" })).toHaveCount(1);
  await assertNoLeaks(page);
  await expect(hides.first()).not.toContainText("User ID");
  await expect(hides.filter({ hasText: "Jordan Guest" })).not.toContainText(guestId);
  await page.getByRole("checkbox", { name: "Only reviews the guest deleted" }).check();
  await expect(hides).toHaveCount(1);
  await expect(hides).toContainText("Guest deleted review — still hidden");
  await expect(hides).toContainText("Jordan Guest");
  await assertLayout(page);
  await hides.getByRole("button", { name: "Clear hide", exact: true }).click();
  await assertLayout(page);
  await dialog.getByRole("button", { name: "Clear hide" }).click();
  await expect(page.getByText("No hidden reviews match.")).toBeVisible();
  expect(await count("review_hides", guestId)).toBe(0);

  // Confirmed hard-delete.
  await page.getByRole("tab", { name: "Reviews queue" }).click();
  await expect(reviews).toHaveCount(2);
  await seedReview(negroni, guestId, 6, "Delete me");
  await page.getByRole("tab", { name: "Reviews queue" }).click();
  await reviews.filter({ hasText: "Delete me" }).getByRole("button", { name: "Delete", exact: true }).click();
  await assertLayout(page);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(reviews).toHaveCount(3);
  await reviews.filter({ hasText: "Delete me" }).getByRole("button", { name: "Delete", exact: true }).click();
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  await expect(reviews).toHaveCount(2);

  // A Co-Host: Step 1 only.
  const purges: string[] = [];
  page.on("request", (request) => request.url().includes("/api/v1/users/") && purges.push(request.url()));
  await reviews.filter({ hasText: "Host review" }).getByRole("button", { name: "Remove guest data…" }).click();
  await dialog.getByRole("button", { name: "Delete all reviews" }).click();
  await expect(dialog).toContainText("Active Household Co-Host profiles cannot be purged.");
  await assertLayout(page);
  await dialog.getByRole("button", { name: "Close" }).click();
  expect(purges).toEqual([]);
  await expect(reviews).toHaveCount(1);

  // A guest: Step 1, a conflicting new Review, Step 1 again, then Step 2.
  await reviews.getByRole("button", { name: "Remove guest data…" }).click();
  await assertLayout(page);
  await dialog.getByRole("button", { name: "Delete all reviews" }).click();
  await expect(dialog).toContainText("Step 1 done: deleted 1 review.");
  await seedReview(negroni, guestId, 6, "Came back");
  await dialog.getByRole("button", { name: "Purge guest profile", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Remaining: 1 review.");
  await assertLayout(page);
  await dialog.getByRole("button", { name: "Re-run step 1" }).click();
  await dialog.getByRole("button", { name: "Purge guest profile", exact: true }).click();
  await expect(dialog).toContainText("Guest profile purged.");
  await assertLayout(page);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.getByText("No Reviews match.")).toBeVisible();
  expect(await query("SELECT 1 FROM user_profiles WHERE id = $1", [guestId])).toEqual([]);

  expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();
  await assertNoLeaks(page);
  expect(problems).toEqual([]);

  // A session that ends mid-moderation leaves for the gate.
  await query("DELETE FROM user_sessions");
  await page.getByRole("tab", { name: "Hidden reviews" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/gate`);
  await guestContext.close();
});

test("T24 Co-Host resumes a skipped profile purge from Guest Profiles (#101)", async ({ context, page }) => {
  const problems = watch(page, [409]);
  const negroni = await seedCocktail("Negroni");
  const guestId = await seedProfile("Jordan Guest", EMAIL);
  const otherId = await seedProfile(LONG_WORD.slice(0, 120), "other@example.com");
  await seedReview(negroni, guestId, 6, "Remove me");
  await seedReview(negroni, otherId, 8, "Keep me");
  await signInCoHost(context);

  await page.goto("/admin/moderation");
  const reviews = page.getByTestId("moderation-review");
  const dialog = page.getByRole("dialog");
  await reviews.filter({ hasText: "Remove me" }).getByRole("button", { name: "Remove guest data…" }).click();
  await dialog.getByRole("button", { name: "Delete all reviews" }).click();
  await dialog.getByRole("button", { name: "Keep profile" }).click();
  await expect(reviews).toHaveCount(1);
  await page.getByRole("tab", { name: "Hidden reviews" }).click();
  await expect(page.getByText("No hidden reviews match.")).toBeVisible();

  // One hidden Review is one Review and one hide, not two Reviews.
  await query("UPDATE reviews SET visibility = 'hidden' WHERE author_user_id = $1", [otherId]);
  await query(
    "INSERT INTO review_hides (id, cocktail_id, author_user_id, hidden_by_actor_type) VALUES ($1, $2, $3, 'cohost')",
    [uuidv7(), negroni, otherId],
  );
  await page.getByRole("tab", { name: "Guest profiles" }).click();
  const guests = page.getByTestId("guest-profile");
  const jordan = guests.filter({ hasText: "Jordan Guest" });
  // The signed-in Co-Host is not listed.
  await expect(guests).toHaveCount(2);
  await expect(guests.first()).toContainText("Jordan Guest");
  await expect(jordan).toContainText("Ready to purge");
  await expect(guests.last()).toContainText("1 review and 1 hide");
  await assertLayout(page);
  await assertNoLeaks(page);

  // New activity since the list loaded sends the dialog back to Step 1.
  await seedReview(negroni, guestId, 6, "Came back");
  await jordan.getByRole("button", { name: "Purge guest profile" }).click();
  await expect(dialog.getByRole("button", { name: "Delete all reviews" })).toHaveCount(0);
  await assertLayout(page);
  await dialog.getByRole("button", { name: "Purge guest profile", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Remaining: 1 review.");
  await assertLayout(page);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(jordan).toContainText("1 review");

  await jordan.getByRole("button", { name: "Remove guest…" }).click();
  await dialog.getByRole("button", { name: "Delete all reviews" }).click();
  await dialog.getByRole("button", { name: "Purge guest profile", exact: true }).click();
  await expect(dialog).toContainText("Guest profile purged.");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(guests).toHaveCount(1);
  await expect(jordan).toHaveCount(0);
  expect(await query("SELECT 1 FROM user_profiles WHERE id = $1", [guestId])).toEqual([]);
  expect(problems).toEqual([]);
});

const draftKey = (cocktailId: string) => `hb_draft:review:${cocktailId}`;
const storedDraft = (page: Page, cocktailId: string) =>
  page.evaluate((key) => sessionStorage.getItem(key), draftKey(cocktailId));
const banner = (page: Page) => page.getByText(/^Restored unsaved draft/);
const EXPIRED = "Your Google sign-in expired — sign in again to save your Review";

// Stands in for the Google round trip, keeping the same Guest: the session row is renewed and the
// identity cookie, which the 401 clears, is put back.
async function expireSignIn(context: BrowserContext) {
  const identity = (await context.cookies()).filter((cookie) => cookie.name === "hb_identity");
  await query("UPDATE user_sessions SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'");
  return async () => {
    await query("UPDATE user_sessions SET expires_at = now() + interval '1 day'");
    await context.addCookies(identity);
  };
}

test("#238 a new Review typed before the sign-in expired is restored, then cleared by saving", async ({
  context,
  page,
}) => {
  const problems = watch(page, [401]);
  const cocktailId = await seedCocktail("Negroni");
  const userId = await unlockedGuest(context);
  await page.goto(`/cocktails/${cocktailId}`);
  await rate(page, "4.5");
  await comment(page).fill("Bitter, in a good way");
  const signBackIn = await expireSignIn(context);
  await page.getByRole("button", { name: "Submit Review" }).click();
  await expect(page.getByText(EXPIRED)).toBeVisible();
  await assertLayout(page);

  await signBackIn();
  await page.goto(`/cocktails/${cocktailId}`);
  await expect(comment(page)).toHaveValue("Bitter, in a good way");
  await expectRating(page, "4.5");
  await expect(banner(page)).toBeVisible();
  await assertLayout(page);

  // A reload before saving restores it again.
  await page.reload();
  await expect(comment(page)).toHaveValue("Bitter, in a good way");
  await page.getByRole("button", { name: "Submit Review" }).click();
  await expect(page.getByText("Review saved.")).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  expect(await storedDraft(page, cocktailId)).toBeNull();
  expect(await count("reviews", userId)).toBe(1);
  await assertNoLeaks(page);
  expect(problems).toEqual([]);
});

test("#238 unsaved edits to a Review survive an expired sign-in and can be discarded", async ({ context, page }) => {
  const problems = watch(page, [401]);
  const cocktailId = await seedCocktail("Negroni");
  const userId = await unlockedGuest(context);
  await seedReview(cocktailId, userId, 6, "Saved words");
  await page.goto(`/cocktails/${cocktailId}`);

  // Returning the fields to the saved Review leaves no draft behind.
  await comment(page).fill("Changed my mind");
  expect(await storedDraft(page, cocktailId)).not.toBeNull();
  await comment(page).fill("Saved words");
  expect(await storedDraft(page, cocktailId)).toBeNull();

  await comment(page).fill("Unsaved words");
  await rate(page, "5.0");
  const signBackIn = await expireSignIn(context);
  await page.getByRole("button", { name: "Update Review" }).click();
  await expect(page.getByText(EXPIRED)).toBeVisible();

  await signBackIn();
  await page.goto(`/cocktails/${cocktailId}`);
  await expect(comment(page)).toHaveValue("Unsaved words");
  await expectRating(page, "5.0");
  await assertLayout(page);
  await page.getByRole("button", { name: "Discard draft" }).click();
  await expect(comment(page)).toHaveValue("Saved words");
  await expectRating(page, "3.0");
  await expect(banner(page)).toHaveCount(0);
  expect(await storedDraft(page, cocktailId)).toBeNull();
  expect(problems).toEqual([]);
});

const STALE = "Your saved Review changed after this draft was started.";
const draftBase = async (page: Page, cocktailId: string) =>
  JSON.parse((await storedDraft(page, cocktailId))!).$meta.baseUpdatedAt as string;

/** A save from another device. */
const saveElsewhere = (cocktailId: string) =>
  query(
    "UPDATE reviews SET rating_half_stars = 4, comment = 'Newer words', updated_at = updated_at + interval '1 hour' WHERE cocktail_id = $1",
    [cocktailId],
  );

test("#262 a draft older than the saved Review warns until it is discarded", async ({ context, page }) => {
  const problems = watch(page);
  const cocktailId = await seedCocktail("Negroni");
  const userId = await unlockedGuest(context);
  await seedReview(cocktailId, userId, 6, "Saved words");
  await page.goto(`/cocktails/${cocktailId}`);
  await comment(page).fill("Unsaved words");
  const base = await draftBase(page, cocktailId);

  await page.reload();
  await expect(banner(page)).toBeVisible();
  await expect(page.getByText(STALE)).toHaveCount(0);

  await saveElsewhere(cocktailId);
  await page.reload();
  const warning = page.getByRole("alert").filter({ hasText: STALE });
  await expect(comment(page)).toHaveValue("Unsaved words");
  await expectRating(page, "3.0");
  await expect(warning).toBeVisible();
  await expect(warning).not.toContainText(/photo|stock/i);
  await assertLayout(page);

  await comment(page).fill("Unsaved words, extended");
  await page.reload();
  await expect(comment(page)).toHaveValue("Unsaved words, extended");
  await expect(warning).toBeVisible();
  expect(await draftBase(page, cocktailId)).toBe(base);

  await page.getByRole("button", { name: "Discard draft" }).click();
  await expect(comment(page)).toHaveValue("Newer words");
  await expectRating(page, "2.0");
  await expect(banner(page)).toHaveCount(0);
  expect(await storedDraft(page, cocktailId)).toBeNull();

  await comment(page).fill("Fresh words");
  await page.reload();
  await expect(comment(page)).toHaveValue("Fresh words");
  await expect(banner(page)).toBeVisible();
  await expect(page.getByText(STALE)).toHaveCount(0);

  // Typing the saved Review back removes the draft and its banner.
  await comment(page).fill("Newer words");
  await expect(banner(page)).toHaveCount(0);
  expect(await storedDraft(page, cocktailId)).toBeNull();
  expect(problems).toEqual([]);
});

test("#262 a stale draft can still be saved over the newer Review", async ({ context, page }) => {
  const problems = watch(page);
  const cocktailId = await seedCocktail("Negroni");
  const userId = await unlockedGuest(context);
  await seedReview(cocktailId, userId, 6, "Saved words");
  await page.goto(`/cocktails/${cocktailId}`);
  await comment(page).fill("Unsaved words");
  await saveElsewhere(cocktailId);
  await page.reload();
  await expect(page.getByText(STALE)).toBeVisible();

  await page.getByRole("button", { name: "Update Review" }).click();
  await expect(page.getByText("Review saved.")).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  expect(await storedDraft(page, cocktailId)).toBeNull();
  expect(await query("SELECT comment FROM reviews WHERE author_user_id = $1", [userId])).toEqual([
    { comment: "Unsaved words" },
  ]);

  // Without a reload, the next draft starts from what was just saved.
  await comment(page).fill("Next words");
  await page.reload();
  await expect(banner(page)).toBeVisible();
  await expect(page.getByText(STALE)).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("#238 a Review draft stays with its Cocktail and is removed by sign-out", async ({ context, page }) => {
  const problems = watch(page);
  const negroni = await seedCocktail("Negroni");
  const martini = await seedCocktail("Martini");
  await unlockedGuest(context);
  await page.goto(`/cocktails/${negroni}`);
  await rate(page, "2.0");
  await comment(page).fill("Only for the Negroni");

  await page.goto(`/cocktails/${martini}`);
  await expect(slider(page)).toBeEnabled();
  await expect(comment(page)).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);
  expect(await storedDraft(page, negroni)).not.toBeNull();

  // Without a Guest Pass the gate offers this signed-in Guest a sign-out.
  await context.clearCookies({ name: "hb_guest_pass" });
  await page.goto("/gate");
  await page.getByRole("button", { name: /sign out/i }).click();
  await expect(page.getByRole("button", { name: /sign out/i })).toHaveCount(0);
  expect(await storedDraft(page, negroni)).toBeNull();
  expect(problems).toEqual([]);
});

const HOST_DRAFTS = ["hb_draft:cocktail:new", "hb_draft:promotion:settings", "hb_draft:review:unsaved"];
const storedKeys = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).sort());

async function openModerationWithDrafts(context: BrowserContext, page: Page) {
  await signInCoHost(context);
  await page.goto("/admin/moderation");
  await expect(page.getByRole("combobox").first()).toBeEnabled();
  await page.evaluate((keys) => keys.forEach((key) => sessionStorage.setItem(key, "unsaved")), HOST_DRAFTS);
}

/** Switching tabs reads a list this page has not loaded yet. */
const readHides = (page: Page) => page.getByRole("tab", { name: "Hidden reviews" }).click();

const refuseHides = (page: Page, status: number, code: string) =>
  page.route("**/api/v1/moderation/hides?*", (route) => route.fulfill({ status, json: { error: { code } } }));

test("#315 moderation clears drafts once the Co-Host role is confirmed removed", async ({ context, page }) => {
  await openModerationWithDrafts(context, page);
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { user: { isCoHost: false } } }));
  await refuseHides(page, 403, "FORBIDDEN_COHOST_REQUIRED");
  // The server still sees a Co-Host here, so "/" is stubbed: only where the page goes matters.
  await page.route(`${ORIGIN}/`, (route) => route.fulfill({ contentType: "text/html", body: "<p>Catalog</p>" }));

  await readHides(page);
  await expect(page).toHaveURL(`${ORIGIN}/`);
  expect(await storedKeys(page)).toEqual([]);
});

for (const [status, code] of [
  [401, "COHOST_SESSION_EXPIRED"],
  [403, "FORBIDDEN_SCOPE"],
  [403, "FORBIDDEN_COHOST_REQUIRED"],
] as const) {
  test(`#315 moderation keeps drafts when a ${status} ${code} means the session ended`, async ({ context, page }) => {
    await openModerationWithDrafts(context, page);
    await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { user: null } }));
    await refuseHides(page, status, code);
    await page.route(`${ORIGIN}/gate`, (route) => route.fulfill({ contentType: "text/html", body: "<p>Gate</p>" }));

    await readHides(page);
    await expect(page).toHaveURL(`${ORIGIN}/gate`);
    expect(await storedKeys(page)).toEqual(HOST_DRAFTS);
  });
}

test("#315 moderation keeps drafts after a real expiry in a browser with a Guest Pass", async ({ context, page }) => {
  await addGuestPass(context);
  await openModerationWithDrafts(context, page);
  await query("UPDATE user_sessions SET expires_at = NOW() - INTERVAL '1 minute'");
  await page.route(`${ORIGIN}/gate`, (route) => route.fulfill({ contentType: "text/html", body: "<p>Gate</p>" }));
  // A guest-readable call drops the dead cookie, so the next refusal is a 403 rather than a 401.
  await page.evaluate(() => fetch("/api/v1/auth/session"));

  const refused = page.waitForResponse((response) => response.url().includes("/api/v1/moderation/hides"));
  await readHides(page);
  expect((await refused).status()).toBe(403);
  await expect(page).toHaveURL(`${ORIGIN}/gate`);
  expect(await storedKeys(page)).toEqual(HOST_DRAFTS);
});

test("#315 moderation stays put and keeps drafts when a refusal cannot be checked", async ({ context, page }) => {
  await openModerationWithDrafts(context, page);
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE" } } }),
  );
  await refuseHides(page, 403, "FORBIDDEN_COHOST_REQUIRED");

  await readHides(page);
  await expect(page.getByText("Something went wrong. Please try again.")).toBeVisible();
  await expect(page).toHaveURL(`${ORIGIN}/admin/moderation`);
  expect(await storedKeys(page)).toEqual(HOST_DRAFTS);
});
