// VER-002 T25-T26: the gate and the Co-Host admin screens at 360x800.
import { readLiveServerLog } from "../support/e2e-external-server";
import { expect, test as base, type Browser, type ConsoleMessage, type Page, type Request, type Response } from "../support/e2e-test";
import { v7 as uuidv7 } from "uuid";

import { decodeQr } from "../promotion/support/display-helpers";
import {
  addGuestPass,
  closeSeedDb,
  coHostEmail,
  houseCode,
  ORIGIN,
  query,
  resetAccessState,
  seedDisplay,
  seedFormerCoHostToken,
  seedPairingCode,
  signInCoHost,
  signInLockedGuest,
} from "../support/sessions";
import { createLeakScan, withPageListeners } from "./support/page-leak-scan";

const GUEST_EMAIL = "e2e-guest@example.com";
const FORMER_EMAIL = "e2e-former@example.com";
const AVATAR = "0123456789abcdef";
const COCKTAIL = "Zyxwv Sentinel Negroni";
const REVIEW = "Qponm sentinel review text";
const EPOCH = 987_654;
const LABEL_FIELD = "Label (only Co-Hosts see it)";
// The privacy headers every API response is checked for.
const STUB_HEADERS = {
  "cache-control": "no-store",
  vary: "Authorization, Cookie",
  "x-request-id": "req_stub",
  "x-robots-tag": "noindex, nofollow",
};
const ENTRY_NOTICE = "That link or QR code has expired or is no longer valid.";

interface Problems {
  /** A status the test provokes on purpose; Chromium logs each as a console error. */
  expectHttp(status: number, path: string): void;
  /** Likewise for a request the test aborts. */
  expectAbort(path: string): void;
}

// Every test fails on any page error, unexpected console error, privacy header gap or leak.
const test = base.extend<{ scan: ReturnType<typeof createLeakScan>; problems: Problems }>({
  scan: async ({}, provide) =>
    provide(createLeakScan({ houseCode, readServerLog: (logFile) => readLiveServerLog(ORIGIN, logFile) })),
  problems: [
    async ({ page, scan }, use, testInfo) => {
      const seen: string[] = [];
      const expected: [string, string][] = [];
      const onResponse = (response: Response) => {
        const { origin, pathname } = new URL(response.url());
        const api = pathname.startsWith("/api/v1/");
        const type = response.headers()["content-type"] ?? "";
        const html = type.startsWith("text/html");
        if (origin !== ORIGIN || !(api || html || type.startsWith("text/x-component"))) return;
        scan.fromPage(response);
        if (!(api || html)) return;
        const headers = response.headers();
        const isPrivate =
          headers["x-robots-tag"] === "noindex, nofollow" &&
          (!api ||
            (headers["x-request-id"]?.startsWith("req_") &&
              headers["vary"]?.includes("Authorization, Cookie") &&
              headers["cache-control"] === "no-store"));
        if (!isPrivate) seen.push(`privacy headers: ${response.status()} ${pathname} ${JSON.stringify(headers)}`);
      };
      const onPageError = (error: Error) => void seen.push(`pageerror: ${error.message}`);
      const onConsole = (message: ConsoleMessage) => {
        if (message.type() !== "error") return;
        const { url } = message.location();
        const provoked = expected.some(
          ([text, path]) => message.text().includes(text) && new URL(url).pathname === path,
        );
        if (!provoked) seen.push(`console: ${message.text()} (${url})`);
      };
      await withPageListeners(page, { response: onResponse, pageerror: onPageError, console: onConsole }, () =>
        use({
          expectHttp: (status, path) => expected.push([`status of ${status}`, path]),
          expectAbort: (path) => expected.push(["net::ERR_FAILED", path]),
        }),
      );
      // Auto fixtures are torn down for skipped tests too, and those have nothing to scan.
      if (testInfo.status === "skipped") return;
      expect([...seen, ...(await scan.violations())]).toEqual([]);
    },
    { auto: true },
  ],
});

// Declared before any hook, so other projects skip without touching the database.
test.skip(({ viewport }) => viewport?.width !== 360, "360px suite: runs under mobile-360");

test.beforeEach(async () => {
  expect(test.info().project.use.viewport).toEqual({ width: 360, height: 800 });
  // Deleting the Cocktail first cascades to the Review that references a seeded profile.
  await query("DELETE FROM cocktails WHERE name = $1", [COCKTAIL]);
  await resetAccessState();
});

test.afterAll(async () => {
  await query("DELETE FROM cocktails WHERE name = $1", [COCKTAIL]);
  await resetAccessState();
  await closeSeedDb();
});

// Each disclosure is a heading that holds its own trigger.
const printedToggle = (page: Page) => page.getByRole("button", { name: /^Printed QR signs/ });
const rotateToggle = (page: Page) => page.getByRole("button", { name: "Rotate House Code", exact: true });
const rotateButton = (page: Page) => page.getByRole("button", { name: "Rotate code", exact: true });
const doorQr = (page: Page) => page.getByRole("button", { name: "Show door QR" });

/** Mints a link and opens its text, which is hidden until asked for. */
async function showLinkText(page: Page): Promise<string> {
  await doorQr(page).click();
  await page.getByRole("button", { name: "Show link text" }).click();
  return page.getByTestId("invite-url").innerText();
}

/** No horizontal overflow, and every visible control is a 44px touch target. */
async function assertLayout(page: Page) {
  const report = await page.evaluate(() => {
    const visible = (element: Element) => element.checkVisibility() && element.getBoundingClientRect().width > 0;
    const describe = (element: Element) => `${element.tagName} ${element.textContent?.trim().slice(0, 30)}`;
    const all = [...document.querySelectorAll("body *")].filter(visible);
    // A radio is tapped through its label, so the label is what gets measured.
    const controls = all.filter((element) =>
      element.matches("a[href], button, select, textarea, input:not([type=radio]), label:has(input[type=radio])"),
    );
    return {
      scrollWidth: document.documentElement.scrollWidth,
      // The body clips horizontal overflow, so element edges are checked as well.
      overflowing: all.filter((element) => element.getBoundingClientRect().right > 360.5).map(describe),
      small: controls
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

function watchRequests(page: Page) {
  const requests: Request[] = [];
  page.on("request", (request) => requests.push(request));
  return (method: string, path: string | RegExp) =>
    requests.filter((request) => {
      const { pathname } = new URL(request.url());
      return request.method() === method && (typeof path === "string" ? pathname === path : path.test(pathname));
    });
}

/** The document HTML and the RSC flight payload of the same URL, with the browser's cookies. */
async function serverPayloads(page: Page, scan: ReturnType<typeof createLeakScan>, path: string): Promise<string> {
  const html = await scan.fetched("GET", await page.request.get(path));
  const flight = await scan.fetched("GET", await page.request.get(path, { headers: { RSC: "1" } }));
  for (const response of [html, flight]) {
    expect(response.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    expect(response.headers()["set-cookie"]).toBeUndefined();
  }
  expect(flight.headers()["content-type"]).toContain("text/x-component");
  return (await html.text()) + (await flight.text());
}

test.describe("T25: locked gate", () => {
  test.beforeEach(async () => {
    const author = uuidv7();
    const cocktail = uuidv7();
    await query("INSERT INTO user_profiles (id, google_sub, display_name) VALUES ($1, $2, 'Author')", [
      author,
      `e2e-${author}`,
    ]);
    await query("INSERT INTO cocktails (id, name, preparation_steps) VALUES ($1, $2, ARRAY['Stir'])", [
      cocktail,
      COCKTAIL,
    ]);
    await query(
      "INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars, comment) VALUES ($1, $2, $3, 8, $4)",
      [uuidv7(), cocktail, author, REVIEW],
    );
  });

  async function expectNoHouseholdData(page: Page, scan: ReturnType<typeof createLeakScan>, path: string) {
    const payload = await serverPayloads(page, scan, path);
    for (const secret of [COCKTAIL, REVIEW, "accessEpoch", String(EPOCH), GUEST_EMAIL, coHostEmail(), AVATAR]) {
      expect(payload).not.toContain(secret);
    }
    expect(payload).not.toContain("/api/v1/media");
  }

  test("anonymous gate carries no household data and renders every notice", async ({ page, scan }) => {
    await query("UPDATE guest_access_policy SET access_epoch = $1 WHERE id = 1", [EPOCH]);
    await page.goto("/gate?authError=failed&error=entry_invalid");
    await expect(page.getByText("Sign-in failed. Please try again.")).toBeVisible();
    await expect(page.getByText("That link or QR code has expired or is no longer valid.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in with Google" })).toHaveAttribute(
      "href",
      "/auth/google/start?returnTo=%2F",
    );
    await assertLayout(page);
    await expectNoHouseholdData(page, scan, "/gate?authError=failed");

    for (const [value, text] of [
      ["cancelled", "Sign-in was cancelled."],
      ["expired", "Sign-in took too long"],
      ["unavailable", "Google sign-in is unavailable"],
    ]) {
      await page.goto(`/gate?authError=${value}`);
      await expect(page.getByText(text!)).toBeVisible();
    }
  });

  test("a locked Google guest sees initials and can sign out, with no avatar fetch", async ({ page, context, scan }) => {
    const requests: string[] = [];
    page.on("request", (request) => requests.push(new URL(request.url()).pathname));
    const { sessionId } = await signInLockedGuest(context, { email: GUEST_EMAIL, avatarHash16: AVATAR });

    await page.goto("/gate", { waitUntil: "networkidle" });
    await expect(page).toHaveURL(/\/gate$/);
    await expect(page.getByText("Signed in as Riley Guest.")).toBeVisible();
    await expect(page.getByText("RG", { exact: true })).toBeVisible();
    await expect(page.locator("img")).toHaveCount(0);
    await assertLayout(page);
    await expectNoHouseholdData(page, scan, "/gate");

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByText("Signed in as")).toHaveCount(0);
    const [row] = await query<{ revoked_at: Date | null }>("SELECT revoked_at FROM user_sessions WHERE id = $1", [
      sessionId,
    ]);
    expect(row!.revoked_at).not.toBeNull();
    expect(requests.filter((path) => path.startsWith("/api/v1/media/"))).toEqual([]);
  });

  test("wrong code, 429 countdown, then a valid code unlocks", async ({ page, context, problems, scan }) => {
    problems.expectHttp(401, "/api/v1/auth/house-code");
    problems.expectHttp(429, "/api/v1/auth/house-code");
    await page.goto("/gate");
    const input = page.getByLabel("House Code");
    const unlock = page.getByRole("button", { name: "Unlock" });

    await input.fill("WRONG-CODE");
    await unlock.click();
    await expect(page.getByText("Incorrect House Code. Please try again.")).toBeVisible();

    for (let attempt = 0; attempt < 29; attempt++) {
      const refused = await page.request.post("/api/v1/auth/house-code", {
        headers: { origin: ORIGIN },
        data: { houseCode: "WRONG-CODE" },
      });
      await scan.fetched("POST", refused);
    }
    await unlock.click();
    // The real window is 15 minutes, so the wait reads in minutes; the clock then runs down to seconds.
    const countdown = page.getByRole("status").filter({ hasText: "Too many attempts." });
    await expect(countdown).toBeVisible();
    await expect(unlock).toBeDisabled();
    const hint = ", or scan the bar's QR code or ask a host for an invite link.";
    await expect(countdown).toHaveText(new RegExp(`Try again in about 1[45] minutes${hint}`));
    await assertLayout(page);
    // Jumps the page's clock: the countdown is computed from a deadline.
    const shift = (ms: number) =>
      page.evaluate((offset) => {
        const now = Date.now.bind(Date);
        Date.now = () => now() + offset;
      }, ms);
    await shift(14 * 60_000 + 30_000);
    await expect(countdown).toHaveText(new RegExp(`Try again in \\d{1,2} seconds${hint}`));
    const first = await countdown.textContent();
    await expect(countdown).not.toHaveText(first!);
    await assertLayout(page);

    await query("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'hc:%'");
    await page.reload();
    await input.fill(await houseCode());
    await unlock.click();
    await expect(page).toHaveURL(`${ORIGIN}/`);
    expect((await context.cookies()).map((cookie) => cookie.name)).toContain("hb_guest_pass");

    // With access, the gate has nothing to offer.
    await page.goto("/gate");
    await expect(page).toHaveURL(`${ORIGIN}/`);
  });

  test("Guest Pass holders and Co-Hosts are redirected away", async ({ page, context }) => {
    await addGuestPass(context);
    await page.goto("/gate");
    await expect(page).toHaveURL(`${ORIGIN}/`);
    await context.clearCookies();
    await signInCoHost(context);
    await page.goto("/gate");
    await expect(page).toHaveURL(`${ORIGIN}/`);
  });

  test("a sole paired display sees the unpair notice; a revoked one sees the gate", async ({ page, context }) => {
    const id = await seedDisplay("Kitchen Tablet", context);
    await page.goto("/gate");
    await expect(page.getByText("This browser is a paired display.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Return to Promotion" })).toHaveAttribute("href", "/promotion");
    await expect(page.getByLabel("House Code")).toHaveCount(0);
    await assertLayout(page);

    await query("UPDATE promotion_display_sessions SET revoked_at = now(), revoked_reason = 'individual' WHERE id = $1", [
      id,
    ]);
    await page.reload();
    await expect(page.getByLabel("House Code")).toBeVisible();

    await query("UPDATE promotion_display_sessions SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1", [id]);
    await page.reload();
    await page.getByRole("button", { name: "Unpair This Browser" }).click();
    await expect(page.getByLabel("House Code")).toBeVisible();
    expect((await context.cookies()).map((cookie) => cookie.name)).not.toContain("hb_display");
  });
});

test.describe("T26: Co-Host administration", () => {
  test("House Code reveal, confirmed rotation and Invite Links", async ({ page, context, scan }) => {
    await signInCoHost(context);
    const sent = watchRequests(page);
    const original = await houseCode();
    // Timestamps are shown to the second, so an old one guarantees that a rotation changes it.
    await query("UPDATE guest_access_policy SET rotated_at = '2020-01-01T00:00:00Z' WHERE id = 1");
    const changedAt = page.getByText(/^Changed /).locator("time");

    expect(await serverPayloads(page, scan, "/admin/access")).not.toContain(original);
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await expect(page.getByTestId("house-code")).toHaveText("••••-••••");
    expect(sent("GET", "/api/v1/access/house-code")).toHaveLength(0);
    await assertLayout(page);
    await expect(page.getByRole("heading", { level: 2 })).toHaveText([
      "Let a guest in",
      "House Code",
      /^Printed QR signs/,
      "Rotate House Code",
    ]);
    const custom = page.getByLabel("Custom House Code (optional)");
    const rotate = rotateButton(page);
    await expect(custom).toBeHidden();
    await expect(rotate).toBeHidden();
    await rotateToggle(page).click();
    await expect(rotateToggle(page)).toHaveAttribute("aria-expanded", "true");
    // The primary style is the solid accent fill; rotating is destructive and must not carry it.
    await expect(rotate).toHaveClass(/border-danger-border/);
    await expect(rotate).not.toHaveClass(/(^| )bg-accent( |$)/);

    await page.getByRole("button", { name: "Reveal" }).click();
    await expect(page.getByTestId("house-code")).toHaveText(original);

    await custom.fill("        ");
    await expect(page.getByText("Leave blank to auto-generate, or enter 12–64 characters")).toBeVisible();
    await expect(rotate).toBeDisabled();
    await custom.fill("x".repeat(11));
    await expect(rotate).toBeDisabled();
    await custom.fill("x".repeat(12));
    await expect(rotate).toBeEnabled();
    await custom.fill("");

    await rotate.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Immediately invalidates all active Guest Passes, Invite Links");
    await assertLayout(page);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(sent("POST", "/api/v1/access/house-code")).toHaveLength(0);

    await expect(changedAt).toHaveAttribute("datetime", "2020-01-01T00:00:00Z");
    await rotate.click();
    await dialog.getByRole("button", { name: "Confirm rotation" }).click();
    await expect(page.getByText("House Code rotated.")).toBeVisible();
    expect(sent("POST", "/api/v1/access/house-code")[0]!.postDataJSON()).toEqual({
      houseCode: null,
      confirmEpochRotation: true,
    });
    const rotated = await houseCode();
    expect(rotated).not.toBe(original);
    await expect(page.getByTestId("house-code")).toHaveText(rotated);
    await expect(changedAt).not.toHaveAttribute("datetime", "2020-01-01T00:00:00Z");
    await expect(page.getByText("Access epoch")).toHaveCount(0);
    // A dismissal after a successful rotation returns to the trigger, not to the new code.
    await rotate.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(rotate).toBeFocused();

    expect(sent("POST", "/api/v1/access/invite-links")).toHaveLength(0);
    expect(await showLinkText(page)).toContain("/enter/invite?t=");
    expect(sent("POST", "/api/v1/access/invite-links")[0]!.postDataJSON()).toEqual({ ttlSeconds: 86_400 });
    await assertLayout(page);

    await page.getByRole("button", { name: "Custom" }).click();
    for (const hours of ["0.5", "169"]) {
      await page.getByLabel("Hours (1–168)").fill(hours);
      await expect(doorQr(page)).toBeDisabled();
    }
    await page.getByLabel("Hours (1–168)").fill("168");
    await expect(doorQr(page)).toBeEnabled();
  });

  test("a new Invite Link is also a scannable QR code until the House Code rotates", async ({ page, context }) => {
    await signInCoHost(context);
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    const qr = page.getByRole("img", { name: "QR code for the new Invite Link", exact: true });
    await expect(qr).toHaveCount(0);

    await doorQr(page).click();
    await expect(qr).toBeVisible();
    await expect(page.getByTestId("invite-url")).toHaveCount(0);
    await page.getByRole("button", { name: "Show link text" }).click();
    const url = await page.getByTestId("invite-url").innerText();
    expect(url).toContain("/enter/invite?t=");
    expect(await decodeQr(qr)).toBe(url);
    // Large enough to scan from a phone screen.
    expect((await qr.boundingBox())!.width).toBeGreaterThanOrEqual(256);
    await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
    await assertLayout(page);

    await page.getByRole("button", { name: "Hide QR" }).click();
    await expect(qr).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Let a guest in" })).toBeFocused();
    await doorQr(page).click();
    await expect(qr).toBeVisible();
    // Each new code starts with its link text hidden.
    await expect(page.getByTestId("invite-url")).toHaveCount(0);

    await rotateToggle(page).click();
    await rotateButton(page).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm rotation" }).click();
    await expect(page.getByText("House Code rotated.")).toBeVisible();
    await expect(qr).toHaveCount(0);
    await expect(page.getByTestId("invite-url")).toHaveCount(0);
  });

  test("an Invite Link or printed code that arrives after a rotation is ignored", async ({ page, context }) => {
    await signInCoHost(context);
    // Each request reaches the server before the rotation, and its answer only arrives after it.
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let held = 0;
    await page.route(/\/api\/v1\/access\/(invite-links|printed-codes)$/, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      held += 1;
      await released;
      await route.fulfill({ response });
    });
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await doorQr(page).click();
    await printedToggle(page).click();
    await page.getByLabel(LABEL_FIELD).fill("Late sign");
    const create = page.getByRole("button", { name: "Create printed code" });
    await create.click();
    await expect.poll(() => held).toBe(2);

    // A slow create must never hold up a lockdown.
    await rotateToggle(page).click();
    await rotateButton(page).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm rotation" }).click();
    await expect(page.getByText("House Code rotated.")).toBeVisible();

    release();
    await expect(create).toBeEnabled();
    await expect(doorQr(page)).toBeEnabled();
    await expect(page.getByText("No printed codes yet.")).toBeVisible();
    await expect(page.getByTestId("invite-url")).toHaveCount(0);
    await expect(page.getByTestId("qr-code")).toHaveCount(0);
    await expect(page.getByText("Printed code created.")).toHaveCount(0);
  });

  test("loading the door screen mints nothing", async ({ page, context }) => {
    await signInCoHost(context);
    const sent = watchRequests(page);
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "1h", exact: true }).click();
    await page.reload({ waitUntil: "networkidle" });
    expect(sent("POST", "/api/v1/access/invite-links")).toHaveLength(0);
    await doorQr(page).click();
    await expect(page.getByTestId("qr-code")).toBeVisible();
    expect(sent("POST", "/api/v1/access/invite-links")).toHaveLength(1);
  });

  test("Share hands the link to the share sheet and reports only real failures", async ({ page, context }) => {
    await signInCoHost(context);
    await page.addInitScript(() => {
      const target = window as { shared?: ShareData[]; shareFailure?: string };
      target.shared = [];
      Object.defineProperty(navigator, "share", {
        configurable: true,
        value: (data: ShareData) => {
          target.shared!.push(data);
          return target.shareFailure
            ? Promise.reject(new DOMException("stubbed", target.shareFailure))
            : Promise.resolve();
        },
      });
    });
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    const url = await showLinkText(page);
    const share = page.getByRole("button", { name: "Share", exact: true });
    const alert = page.getByRole("alert").filter({ hasText: "share the link" });
    const fail = (name: string) =>
      page.evaluate((value) => void ((window as { shareFailure?: string }).shareFailure = value), name);

    await share.click();
    expect(await page.evaluate(() => (window as { shared?: ShareData[] }).shared)).toEqual([
      { title: "Home Bar", url },
    ]);
    await assertLayout(page);

    for (const name of ["AbortError", "InvalidStateError"]) {
      await fail(name);
      await share.click();
      await expect(alert).toHaveCount(0);
    }

    await fail("NotAllowedError");
    await share.click();
    await expect(alert).toBeVisible();
    await expect(alert).not.toContainText("/enter/invite");

    await fail("AbortError");
    await share.click();
    await expect(alert).toHaveCount(0);
  });

  test("without a share sheet there is no Share button", async ({ page, context }) => {
    await signInCoHost(context);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "share", { configurable: true, value: undefined });
    });
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await doorQr(page).click();
    await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
  });

  test("a link to #rotate-code lands on the open Rotate section", async ({ page, context }) => {
    await signInCoHost(context);
    const field = page.getByLabel("Custom House Code (optional)");

    await page.goto("/admin/access#rotate-code", { waitUntil: "networkidle" });
    await expect(rotateToggle(page)).toHaveAttribute("aria-expanded", "true");
    await expect(field).toBeInViewport();

    // Already on the page, and by client-side navigation from another one.
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await expect(field).toBeHidden();
    await page.evaluate(() => void (location.hash = "rotate-code"));
    await expect(field).toBeInViewport();

    await page.goto("/admin/displays", { waitUntil: "networkidle" });
    await page.locator('a[href="/admin/access#rotate-code"]').click();
    await expect(field).toBeInViewport();
  });

  test("copying falls back to a selectable field when the clipboard refuses", async ({ page, context }) => {
    await signInCoHost(context);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: () =>
            (window as { allowClipboard?: boolean }).allowClipboard
              ? Promise.resolve()
              : Promise.reject(new Error("denied")),
        },
      });
    });
    await page.goto("/admin/access");
    const copy = page.getByRole("button", { name: "Copy", exact: true });
    const fallback = page.getByLabel("Select & copy");
    const code = await houseCode();
    await copy.click();
    await expect(fallback).toHaveValue(code);
    await assertLayout(page);

    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(fallback).toHaveCount(0);
    await expect(page.getByTestId("house-code")).toHaveText("••••-••••");
    await expect(copy).toBeFocused();

    await copy.click();
    await expect(fallback).toHaveValue(code);
    await assertLayout(page);

    await page.evaluate(() => void ((window as { allowClipboard?: boolean }).allowClipboard = true));
    await copy.click();
    await expect(fallback).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  });

  test("a dismissed fallback stays hidden without a Clipboard API until Copy is tapped", async ({ page, context }) => {
    await signInCoHost(context);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined });
    });
    await page.goto("/admin/access");
    const url = await showLinkText(page);
    const fallback = page.getByLabel("Select & copy");
    await expect(fallback).toHaveValue(url);
    await assertLayout(page);

    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(fallback).toHaveCount(0);

    await page.getByRole("button", { name: "Copy link" }).click();
    await expect(fallback).toHaveValue(url);
  });

  test("the pairing deep link pre-fills, waits for a tap, then lists and revokes", async ({ page, context }) => {
    await signInCoHost(context);
    await seedPairingCode("K7M2-P9QX");
    const sent = watchRequests(page);

    await page.goto("/admin/displays/pair?code=K7M2-P9QX", { waitUntil: "networkidle" });
    await expect(page).toHaveURL(/\/admin\/displays\?code=K7M2-P9QX$/);
    await expect(page.getByLabel("Pairing Code", { exact: true })).toHaveValue("K7M2-P9QX");
    await expect(page.getByText("authorizes a new household display screen")).toBeVisible();
    await expect(page.getByText("No displays to show.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Unpair This Browser" })).toHaveCount(0);
    expect(sent("POST", "/api/v1/promotion/pairings/approve")).toHaveLength(0);
    await assertLayout(page);

    await page.getByLabel("Device label (optional)").fill("Living Room TV");
    await page.getByRole("button", { name: "Authorize this display" }).click();
    await expect(page.getByRole("heading", { name: "Living Room TV" })).toBeVisible();
    await expect(page.getByText("Awaiting first check-in")).toBeVisible();
    await assertLayout(page);

    const revoke = page.getByRole("button", { name: "Revoke", exact: true });
    const dialog = page.getByRole("dialog");
    const deletes = () => sent("DELETE", /^\/api\/v1\/promotion\/displays\/[^/]+$/);
    await revoke.click();
    await expect(dialog.getByRole("heading", { name: "Disconnect Living Room TV?" })).toBeVisible();
    await assertLayout(page);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(revoke).toBeFocused();
    expect(deletes()).toHaveLength(0);

    await revoke.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(revoke).toBeFocused();
    expect(deletes()).toHaveLength(0);

    await revoke.click();
    await dialog.getByRole("button", { name: "Revoke display" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("No displays to show.")).toBeVisible();
    // The revoked row is gone, so focus lands on the list's heading rather than the page.
    await expect(page.getByRole("heading", { name: "Paired Displays", level: 2 })).toBeFocused();
    expect(deletes()).toHaveLength(1);
    await page.getByRole("button", { name: "Revoked", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Living Room TV" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Revoke", exact: true })).toHaveCount(0);
  });

  test("a failed revocation raises an error toast after the dialog closes", async ({ page, context, problems }) => {
    problems.expectAbort("/api/v1/promotion/displays");
    await signInCoHost(context);
    await seedDisplay("Kitchen Tablet");
    await page.route("**/api/v1/promotion/displays", (route) =>
      route.request().method() === "DELETE" ? route.abort() : route.continue(),
    );
    await page.goto("/admin/displays");
    const trigger = page.getByRole("button", { name: "Revoke All Displays" });
    await trigger.click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke all" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("alert").filter({ hasText: "Couldn’t revoke all displays." })).toBeVisible();
    await expect(trigger).toBeFocused();
    await assertLayout(page);
  });

  test("cancelling after a confirmed revocation returns focus to the trigger", async ({ page, context }) => {
    await signInCoHost(context);
    await seedDisplay("Kitchen Tablet");
    await seedDisplay("Hallway TV");
    await page.goto("/admin/displays");
    const dialog = page.getByRole("dialog");
    const revoke = page.getByRole("button", { name: "Revoke", exact: true });
    await expect(revoke).toHaveCount(2);
    await revoke.first().click();
    await dialog.getByRole("button", { name: "Revoke display" }).click();
    await expect(revoke).toHaveCount(1);

    await revoke.click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(revoke).toBeFocused();

    const all = page.getByRole("button", { name: "Revoke All Displays" });
    await all.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(all).toBeFocused();
  });

  test("revoke-all needs confirmation, and a paired browser can unpair itself", async ({ page, context }) => {
    await signInCoHost(context);
    await seedDisplay("A".repeat(80), context);
    const sent = watchRequests(page);
    await page.goto("/admin/displays");
    await expect(page.getByRole("heading", { name: "A".repeat(80) })).toBeVisible();
    await assertLayout(page);

    await page.getByRole("button", { name: "Revoke All Displays" }).click();
    expect(sent("DELETE", "/api/v1/promotion/displays")).toHaveLength(0);
    await page.getByRole("dialog").getByRole("button", { name: "Revoke all" }).click();
    await expect(page.getByText("All displays revoked.")).toBeVisible();
    await expect(page.getByText("No displays to show.")).toBeVisible();

    await page.getByRole("button", { name: "Unpair This Browser" }).click();
    await expect(page.getByText("This browser is no longer a paired display.")).toBeVisible();
    expect((await context.cookies()).map((cookie) => cookie.name)).not.toContain("hb_display");
  });

  test("an API Token is shown once, and a former Co-Host's is badged", async ({ page, context, scan }) => {
    await signInCoHost(context);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const sent = watchRequests(page);
    await page.goto("/admin/tokens");
    await expect(page.getByText("No API Tokens to show.")).toBeVisible();
    await expect(page.getByLabel("Expires after")).toHaveValue("90");
    await expect(page.getByLabel("Expires after").locator("option")).toHaveText([
      "7d",
      "30d",
      "90d",
      "180d",
      "365d",
      "Custom",
    ]);
    for (const ban of ["manage API Tokens", "use Promotion Mode or the Rolling QR", "write a Review"]) {
      await expect(page.getByText(ban)).toBeVisible();
    }
    await assertLayout(page);

    await page.getByLabel("Expires after").selectOption("custom");
    await page.getByLabel("Unit").selectOption({ label: "hours" });
    await page.getByLabel("Label", { exact: true }).fill("Backup script");
    for (const hours of ["0.5", "8761"]) {
      await page.getByLabel("Duration").fill(hours);
      await expect(page.getByRole("button", { name: "Create API Token" }).first()).toBeDisabled();
    }
    await assertLayout(page);
    await page.getByLabel("Expires after").selectOption("90");

    await page.getByRole("button", { name: "Create API Token" }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Copy this token now — it will never be shown again.");
    expect(sent("POST", "/api/v1/tokens")[0]!.postDataJSON()).toEqual({
      label: "Backup script",
      scope: "read",
      ttlSeconds: 7_776_000,
    });
    const secret = (await page.getByTestId("token-secret").textContent())!;
    expect(secret).toMatch(/^hb_tok_[0-9A-Za-z]{8}_[A-Za-z0-9_-]{43}$/);
    await assertLayout(page);
    await dialog.getByRole("button", { name: "Copy Token" }).click();
    await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
    for (let press = 0; press < 4; press++) await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("token-secret")).toHaveText(secret);
    await dialog.getByRole("button", { name: "Done" }).click();

    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Backup script" })).toBeVisible();
    await expect(page.getByText("Never used")).toBeVisible();
    const domAfter = await page.evaluate(() =>
      [document.documentElement.outerHTML, ...[...document.querySelectorAll("input, textarea")].map((e) => (e as HTMLInputElement).value)].join(),
    );
    expect(domAfter).not.toContain(secret);

    await seedFormerCoHostToken("Old integration", FORMER_EMAIL);
    await page.reload();
    const former = page.getByRole("row").filter({ hasText: "Old integration" });
    await expect(former.getByText("Former Co-Host")).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: "Backup script" }).getByText("Former Co-Host")).toHaveCount(0);
    const content = await page.content();
    for (const email of [FORMER_EMAIL, coHostEmail()]) expect(content).not.toContain(email);
    expect(await serverPayloads(page, scan, "/admin/tokens")).not.toContain("@example.com");
    await assertLayout(page);

    const tokenDeletes = () => sent("DELETE", /^\/api\/v1\/tokens\/[^/]+$/);
    await former.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(dialog.getByRole("heading", { name: "Revoke Old integration?" })).toBeVisible();
    await expect(dialog).toContainText("stop working immediately");
    await assertLayout(page);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(former).toBeVisible();
    expect(tokenDeletes()).toHaveLength(0);

    await former.getByRole("button", { name: "Revoke", exact: true }).click();
    await dialog.getByRole("button", { name: "Revoke token" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Old integration" })).toHaveCount(0);
    expect(tokenDeletes()).toHaveLength(1);

    await page.getByRole("button", { name: "Revoke All API Tokens" }).click();
    expect(sent("DELETE", "/api/v1/tokens")).toHaveLength(0);
    await page.getByRole("dialog").getByRole("button", { name: "Revoke all" }).click();
    await expect(page.getByText("No API Tokens to show.")).toBeVisible();
  });

  test("a session that ends mid-interaction offers sign-in back to the same page", async ({
    page,
    context,
    problems,
  }) => {
    problems.expectHttp(401, "/api/v1/access/house-code");
    const { sessionId } = await signInCoHost(context);
    await page.goto("/admin/access?authError=failed&from=test", { waitUntil: "networkidle" });
    await query("UPDATE user_sessions SET revoked_at = now() WHERE id = $1", [sessionId]);
    await page.getByRole("button", { name: "Reveal" }).click();
    await expect(page.getByText("Session expired — please sign in again")).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
      "href",
      `/auth/google/start?returnTo=${encodeURIComponent("/admin/access?from=test")}`,
    );
    await assertLayout(page);
  });

  test("a dead session on a paired browser shows the banner and can still sign out", async ({
    page,
    context,
    problems,
  }) => {
    problems.expectHttp(403, "/api/v1/access/house-code");
    problems.expectHttp(403, "/api/v1/auth/logout");
    const { sessionId } = await signInCoHost(context);
    await seedDisplay("Hallway TV", context);
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await page.evaluate(() => sessionStorage.setItem("hb_draft:x", "1"));
    await query("UPDATE user_sessions SET revoked_at = now() WHERE id = $1", [sessionId]);

    await page.getByRole("button", { name: "Reveal" }).click();
    await expect(page.getByText("Session expired — please sign in again")).toBeVisible();
    // The header's Sign out is a desktop control; Settings would redirect a dead session.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/gate$/);
    await expect(page.getByText("This browser is a paired display.")).toBeVisible();
    expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
  });

  test("a rotation whose response is lost never leaves the dead code on screen", async ({
    page,
    context,
    problems,
    scan,
  }) => {
    problems.expectAbort("/api/v1/access/house-code");
    await signInCoHost(context);
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Reveal" }).click();
    const original = await houseCode();
    await expect(page.getByTestId("house-code")).toHaveText(original);
    await showLinkText(page);

    // The server commits the rotation, then the response never arrives.
    await page.route("**/api/v1/access/house-code", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await scan.fetched("POST", await route.fetch());
      await route.abort();
    });
    await rotateToggle(page).click();
    await rotateButton(page).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm rotation" }).click();

    await expect(page.getByText("The rotation may have gone through.")).toBeVisible();
    const current = await houseCode();
    expect(current).not.toBe(original);
    await expect(page.getByTestId("house-code")).toHaveText(current);
    await expect(page.getByTestId("invite-url")).toHaveCount(0);
    await expect(page.getByTestId("qr-code")).toHaveCount(0);
    await assertLayout(page);
  });

  test("from md up, displays and tokens are tables", async ({ page, context }) => {
    await signInCoHost(context);
    await seedDisplay("D".repeat(80));
    await seedFormerCoHostToken("T".repeat(80), FORMER_EMAIL);
    for (const [path, name] of [
      ["/admin/displays", "Paired Displays"],
      ["/admin/tokens", "API Tokens"],
    ] as const) {
      await page.setViewportSize({ width: 360, height: 800 });
      await page.goto(path);
      const table = page.getByRole("table", { name });
      await expect(table.getByRole("button", { name: "Revoke" })).toBeVisible();
      await expect(table.getByRole("columnheader", { name: "Status" })).toBeHidden();
      await assertLayout(page);
      // An 80-character label with no break point, named in the confirmation's title.
      await table.getByRole("button", { name: "Revoke" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await assertLayout(page);
      const title = page.getByRole("dialog").getByRole("heading");
      expect(await title.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
      for (const width of [768, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await expect(table.getByRole("columnheader", { name: "Status" })).toBeVisible();
        const right = await table.evaluate((element) => element.getBoundingClientRect().right);
        expect(right).toBeLessThanOrEqual(width);
      }
    }
  });

  test("non-Co-Host browsers receive no admin data", async ({ page, context, scan }) => {
    await seedFormerCoHostToken("Hidden integration", FORMER_EMAIL);
    await seedDisplay("Hidden Display");
    const paths = ["/admin/access", "/admin/displays", "/admin/tokens"];

    // `landing` differs where the gated Catalog Viewer at "/" sends the caller on.
    async function expectBlocked(destination: string, landing = destination) {
      for (const path of paths) {
        // The admin response itself, not the page it redirects to.
        for (const headers of [{}, { RSC: "1" }] as Record<string, string>[]) {
          // Without `_rsc`, Next 16 answers a flight request with a redirect that only adds it.
          const url = "RSC" in headers ? `${path}?_rsc` : path;
          const response = await scan.fetched("GET", await page.request.get(url, { headers, maxRedirects: 0 }));
          const body = await response.text();
          // HTML is a real redirect; a flight payload is a 200 that carries the redirect.
          if ("RSC" in headers) expect(body).toContain(`NEXT_REDIRECT;replace;${destination};`);
          else {
            expect(response.status()).toBe(307);
            expect(response.headers()["location"]).toBe(destination);
          }
          for (const data of ["Hidden integration", "Hidden Display", "accessEpoch", "House Code"]) {
            expect(body).not.toContain(data);
          }
        }
        await page.goto(path);
        await expect(page).toHaveURL(`${ORIGIN}${landing}`);
        await expect(page.getByRole("navigation", { name: "Co-Host" })).toHaveCount(0);
      }
    }

    await expectBlocked("/gate"); // anonymous
    await addGuestPass(context);
    await expectBlocked("/");
    await context.clearCookies();
    await signInLockedGuest(context);
    await expectBlocked("/", "/gate");
    await context.clearCookies();
    const { sessionId } = await signInCoHost(context);
    await query("UPDATE user_sessions SET revoked_at = now() WHERE id = $1", [sessionId]);
    await expectBlocked("/gate"); // an ended Co-Host session
  });

  test("Settings sign-out revokes the session, clears drafts and lands on /gate", async ({ page, context }) => {
    const { sessionId } = await signInCoHost(context);
    await page.goto("/admin/settings");
    await page.evaluate(() => {
      sessionStorage.setItem("hb_draft:test", "x");
      sessionStorage.setItem("unrelated", "y");
    });
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/gate$/);
    expect(await page.evaluate(() => Object.keys(sessionStorage).sort())).toEqual(["unrelated"]);
    const [row] = await query<{ revoked_at: Date | null }>("SELECT revoked_at FROM user_sessions WHERE id = $1", [
      sessionId,
    ]);
    expect(row!.revoked_at).not.toBeNull();
  });

  test("the pairing deep link keeps its code through sign-in", async ({ page, context, scan }) => {
    const location = async () => {
      const response = await scan.fetched(
        "GET",
        await page.request.get("/admin/displays/pair?code=K7M2-P9QX", { maxRedirects: 0 }),
      );
      expect(response.status()).toBe(307);
      return response.headers()["location"];
    };
    expect(await location()).toBe(
      "/auth/google/start?returnTo=%2Fadmin%2Fdisplays%2Fpair%3Fcode%3DK7M2-P9QX",
    );
    await signInLockedGuest(context);
    expect(await location()).toBe("/");
  });
});

test.describe("printed guest codes", () => {
  const codes = "/api/v1/access/printed-codes";
  const screenQr = (page: Page) => page.getByRole("img", { name: "Printed guest QR code", exact: true });
  const view = (page: Page) => page.getByRole("button", { name: "View", exact: true });

  async function openPrinted(page: Page) {
    const toggle = printedToggle(page);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
  }

  async function createCode(page: Page, label: string) {
    await page.getByLabel(LABEL_FIELD).fill(label);
    await page.getByRole("button", { name: "Create printed code" }).click();
    await expect(page.getByRole("heading", { name: label, level: 3 })).toBeVisible();
  }

  async function entryUrls(page: Page): Promise<string[]> {
    const response = await page.request.get(codes);
    return ((await response.json()) as { items: { entryUrl: string }[] }).items.map((item) => item.entryUrl);
  }

  /** Scans the code with a browser that has no credential of any kind. */
  async function scanAsGuest(browser: Browser, url: string) {
    const context = await browser.newContext();
    try {
      const guest = await context.newPage();
      await guest.goto(url);
      const names = (await context.cookies()).map((cookie) => cookie.name);
      const notice = await guest.getByText(ENTRY_NOTICE).count();
      return { url: guest.url(), hasPass: names.includes("hb_guest_pass"), notice };
    } finally {
      await context.close();
    }
  }

  test("create, view, scan, then revoke", async ({ page, context, browser }) => {
    await signInCoHost(context);
    const sent = watchRequests(page);
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    // The count shows while the section is closed.
    await expect(printedToggle(page)).toContainText("0 active");
    await expect(page.getByLabel(LABEL_FIELD)).toBeHidden();
    await openPrinted(page);
    await expect(page.getByText("No printed codes yet.")).toBeVisible();
    await expect(page.getByText(/Anyone with the sign, or a photo of it/)).toBeVisible();
    const create = page.getByRole("button", { name: "Create printed code" });
    await expect(create).toBeDisabled();
    await expect(create).not.toHaveClass(/(^| )bg-accent( |$)/);

    // Counted in code points, as the server counts them.
    await page.getByLabel(LABEL_FIELD).fill("\u{1F378}".repeat(81));
    await expect(page.getByText("Use 80 characters or fewer.")).toBeVisible();
    await expect(create).toBeDisabled();
    await page.getByLabel(LABEL_FIELD).fill("\u{1F378}".repeat(80));
    await expect(create).toBeEnabled();

    const label = "W".repeat(80);
    await createCode(page, label);
    await expect(page.getByText("Printed code created.")).toBeVisible();
    await expect(page.getByLabel(LABEL_FIELD)).toHaveValue("");
    await expect(page.getByRole("table", { name: "Printed QR codes" })).toContainText("Never scanned");
    await assertLayout(page);

    const [url] = await entryUrls(page);
    expect(url).toContain("/enter/print?t=");
    await view(page).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: label })).toBeVisible();
    expect(await decodeQr(screenQr(page))).toBe(url);
    await assertLayout(page);
    await page.keyboard.press("Escape");
    await expect(view(page)).toBeFocused();

    await page.reload({ waitUntil: "networkidle" });
    await openPrinted(page);
    await view(page).click();
    expect(await decodeQr(screenQr(page))).toBe(url);
    await page.keyboard.press("Escape");
    // The URL is shown only as a code.
    expect(page.url()).toBe(`${ORIGIN}/admin/access`);
    await expect(page.getByText("/enter/print")).toHaveCount(0);

    expect(await scanAsGuest(browser, url!)).toEqual({ url: `${ORIGIN}/`, hasPass: true, notice: 0 });
    await page.reload({ waitUntil: "networkidle" });
    await openPrinted(page);
    await expect(page.getByRole("table", { name: "Printed QR codes" })).not.toContainText("Never scanned");

    await view(page).click();
    await dialog.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(dialog).toContainText("Guest Passes already issued from it last up to 24 hours");
    await expect(dialog).toContainText("Rotating the House Code ends them at once.");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await assertLayout(page);
    await dialog.getByRole("button", { name: "Back" }).click();
    await expect(screenQr(page)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Print sign" })).toBeFocused();
    await dialog.getByRole("button", { name: "Revoke", exact: true }).click();
    expect(sent("DELETE", /^\/api\/v1\/access\/printed-codes\//)).toHaveLength(0);
    await dialog.getByRole("button", { name: "Revoke code" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("qr-code")).toHaveCount(0);
    await expect(page.getByTestId("print-sign")).toHaveCount(0);
    await expect(page.getByText("No printed codes yet.")).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Printed QR signs/, level: 2 })).toBeFocused();

    expect(await scanAsGuest(browser, url!)).toEqual({
      url: `${ORIGIN}/gate?error=entry_invalid`,
      hasPass: false,
      notice: 1,
    });
  });

  test("printing outputs only the sign, on one A4 or Letter page", async ({ page, context }) => {
    await signInCoHost(context);
    await page.addInitScript(() => {
      window.print = () => void ((window as { printed?: boolean }).printed = true);
    });
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await openPrinted(page);
    await createCode(page, "Private host label");
    const [url] = await entryUrls(page);

    // With no code open, printing is left as it was.
    await page.emulateMedia({ media: "print" });
    await expect(page.getByRole("heading", { name: /^Printed QR signs/ })).toBeVisible();
    await page.emulateMedia({ media: "screen" });

    await view(page).click();
    await page.getByRole("button", { name: "Print sign" }).click();
    expect(await page.evaluate(() => (window as { printed?: boolean }).printed)).toBe(true);
    const screenPath = await screenQr(page).locator("path").getAttribute("d");
    await expect(page.getByTestId("print-sign")).toBeHidden();

    // About an A4 sheet in CSS pixels, so that none of the sign is clipped.
    await page.setViewportSize({ width: 794, height: 1123 });
    await page.emulateMedia({ media: "print" });
    const shown = await page.evaluate(() =>
      [...document.querySelectorAll("body *")]
        .filter((element) => !element.closest(".print-sign") && element.checkVisibility())
        .map((element) => element.tagName),
    );
    expect(shown).toEqual([]);
    const sign = page.getByTestId("print-sign");
    expect(await sign.innerText()).toBe("Scan to open the drinks menu");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(sign).toHaveCSS("color", "rgb(0, 0, 0)");

    const printQr = sign.getByTestId("qr-code");
    expect(await printQr.locator("path").getAttribute("d")).toBe(screenPath);
    // 8 cm at 96 CSS pixels to the inch.
    expect((await printQr.boundingBox())!.width).toBeGreaterThanOrEqual((8 / 2.54) * 96);
    expect(await decodeQr(printQr)).toBe(url);

    for (const format of ["A4", "Letter"]) {
      // With the margins a browser adds by default.
      const pdf = await page.pdf({ format, margin: { top: "1cm", bottom: "1cm", left: "1cm", right: "1cm" } });
      expect(pdf.toString("latin1").match(/\/Type\s*\/Page\b/g), format).toHaveLength(1);
    }
  });

  test("a rotation ends every code, even when its response is lost", async ({ page, context, browser, problems }) => {
    problems.expectAbort("/api/v1/access/house-code");
    await signInCoHost(context);
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await openPrinted(page);
    await rotateToggle(page).click();
    const rotate = rotateButton(page);
    const dialog = page.getByRole("dialog");

    for (const lost of [false, true]) {
      if (lost) {
        await page.route("**/api/v1/access/house-code", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          await route.fetch();
          await route.abort();
        });
      }
      await createCode(page, "Shelf sign");
      const [url] = await entryUrls(page);

      await rotate.click();
      await expect(dialog).toContainText("Printed QR codes will stop working too, and need to be created and printed");
      await assertLayout(page);
      await dialog.getByRole("button", { name: "Confirm rotation" }).click();
      await expect(page.getByText("No printed codes yet.")).toBeVisible();
      await expect(view(page)).toHaveCount(0);
      await expect(page.getByTestId("print-sign")).toHaveCount(0);
      expect(await scanAsGuest(browser, url!)).toMatchObject({ url: `${ORIGIN}/gate?error=entry_invalid` });
    }
    await expect(page.getByText("The rotation may have gone through.")).toBeVisible();
  });

  test("a create whose response is lost still shows up in the list", async ({ page, context, problems }) => {
    problems.expectAbort(codes);
    await signInCoHost(context);
    await page.route(`**${codes}`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fetch();
      await route.abort();
    });
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await openPrinted(page);
    await page.getByLabel(LABEL_FIELD).fill("Lost sign");
    await page.getByRole("button", { name: "Create printed code" }).click();
    await expect(page.getByText("The code may have been created.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Lost sign", level: 3 })).toBeVisible();
  });

  test("the list pages, and a failed read says so", async ({ page, context, problems }) => {
    problems.expectHttp(503, codes);
    await signInCoHost(context);
    await query(
      `INSERT INTO printed_guest_codes (id, label, access_epoch, created_by_label, created_at)
       SELECT gen_random_uuid(), 'Sign ' || n, (SELECT access_epoch FROM guest_access_policy WHERE id = 1),
         'Casey Host', now() - n * interval '1 minute' FROM generate_series(1, 21) AS n`,
    );
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await openPrinted(page);
    await expect(page.getByText("1–20 of 21")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByRole("heading", { name: "Sign 21", level: 3 })).toBeVisible();
    await expect(page.getByText("21–21 of 21")).toBeVisible();
    await assertLayout(page);

    await page.route(`**${codes}?*`, (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: "SERVICE_UNAVAILABLE" } },
        headers: STUB_HEADERS,
      }),
    );
    await page.reload({ waitUntil: "networkidle" });
    await openPrinted(page);
    await expect(page.getByRole("alert").filter({ hasText: "Something went wrong." })).toBeVisible();
  });

  const MAYBE_REVOKED = "The code may have been revoked. Check the list.";

  for (const { name, lost, read } of [
    { name: "a revoke followed by a failed list read", lost: false, read: "fails" },
    { name: "a lost revoke response followed by a failed list read", lost: true, read: "fails" },
    { name: "a revoke followed by a slow list read", lost: false, read: "is slow" },
  ]) {
    test(`${name} leaves nothing to view or print`, async ({ page, context, problems }) => {
      await signInCoHost(context);
      await page.goto("/admin/access", { waitUntil: "networkidle" });
      await openPrinted(page);
      await createCode(page, "Shelf sign");
      const [row] = await query<{ id: string }>("SELECT id FROM printed_guest_codes");
      const remove = `${codes}/${row!.id}`;
      if (lost) {
        problems.expectAbort(remove);
        await page.route(`**${remove}`, async (route) => {
          await route.fetch();
          await route.abort();
        });
      }
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      if (read === "fails") problems.expectHttp(503, codes);
      await page.route(`**${codes}?*`, async (route) => {
        if (read === "fails") {
          return route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE" } }, headers: STUB_HEADERS });
        }
        await released;
        await route.continue();
      });

      await view(page).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Revoke", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
      await dialog.getByRole("button", { name: "Revoke code" }).click();
      await expect(dialog).toHaveCount(0);

      await expect(view(page)).toHaveCount(0);
      await expect(page.getByTestId("print-sign")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Shelf sign" })).toHaveCount(0);
      await expect(page.getByText("Printed code created.")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: /^Printed QR signs/, level: 2 })).toBeFocused();
      // Once inline and once in the toast.
      await expect(page.getByText(MAYBE_REVOKED)).toHaveCount(lost ? 2 : 0);
      if (read === "fails") {
        await expect(page.getByRole("alert").filter({ hasText: "Something went wrong." })).toBeVisible();
        await expect(page.getByText("Loading printed codes…")).toHaveCount(0);
      } else {
        await expect(page.getByText("Loading printed codes…")).toHaveCount(1);
        release();
        await expect(page.getByText("No printed codes yet.")).toBeVisible();
      }
      await assertLayout(page);
    });
  }

  test("a refused revocation keeps the rows", async ({ page, context, problems }) => {
    await signInCoHost(context);
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await openPrinted(page);
    await createCode(page, "Shelf sign");
    const [row] = await query<{ id: string }>("SELECT id FROM printed_guest_codes");
    const remove = `${codes}/${row!.id}`;
    problems.expectHttp(404, remove);
    await page.route(`**${remove}`, (route) =>
      route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } }, headers: STUB_HEADERS }),
    );
    await page.getByRole("button", { name: "Revoke", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke code" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(view(page)).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "revoke the printed code" })).toBeVisible();
  });

  test("a Sheet whose row left the page stays closed when the row comes back", async ({ page, context }) => {
    await signInCoHost(context);
    await query(
      `INSERT INTO printed_guest_codes (id, label, access_epoch, created_by_label, created_at)
       SELECT gen_random_uuid(), 'Sign ' || n, (SELECT access_epoch FROM guest_access_policy WHERE id = 1),
         'Casey Host', now() - n * interval '1 minute' FROM generate_series(1, 20) AS n`,
    );
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**${codes}`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await released;
      await route.continue();
    });
    await page.goto("/admin/access", { waitUntil: "networkidle" });
    await openPrinted(page);
    await page.getByLabel(LABEL_FIELD).fill("Newest sign");
    await page.getByRole("button", { name: "Create printed code" }).click();
    // The oldest row, which the new code pushes onto the second page.
    await view(page).last().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    release();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByRole("heading", { name: "Sign 20", level: 3 })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});
