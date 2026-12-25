// VER-006 T17-T23 support (STR-033): seeding, real pairing, browser instrumentation and QR decoding.
// STR-034 keeps its own helpers beside this file.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import jsQR from "jsqr";
import sharp from "sharp";
import { v7 as uuidv7 } from "uuid";

import { ORIGIN, query, resetAccessState, seedProfile, signInCoHost } from "../../support/sessions";

const mediaDirectories: string[] = [];

export async function resetPromotionState(): Promise<void> {
  await query("DELETE FROM review_hides");
  await query("DELETE FROM reviews");
  await query("DELETE FROM promotion_cocktail_overrides");
  await query("DELETE FROM cocktails");
  await query("DELETE FROM stocked_bottles");
  await query("DELETE FROM canonical_ingredients");
  await setRotation({});
  await resetAccessState();
  await Promise.all(mediaDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

export async function setRotation({ slide = 15, rotate = true, comment = 5 }): Promise<void> {
  await query(
    `INSERT INTO promotion_mode_settings (id, slide_duration_seconds, rotate_comments_within_slide, comment_rotation_seconds)
     VALUES (1, $1, $2, $3) ON CONFLICT (id) DO UPDATE
     SET slide_duration_seconds = $1, rotate_comments_within_slide = $2, comment_rotation_seconds = $3`,
    [slide, rotate, comment],
  );
}

/** Collects every `/api/v1/promotion/*` response the context receives, for the NFR-001 checks. */
export function auditPromotion(context: BrowserContext) {
  const seen: Promise<{ path: string; headers: Record<string, string>; body: string }>[] = [];
  context.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    // A response a test fulfils itself says so, and is not the server's to answer for.
    if (!path.startsWith("/api/v1/promotion/") || response.headers()["x-test-fake"]) return;
    seen.push(
      response
        .text()
        .catch(() => "")
        .then((body) => ({ path, headers: response.headers(), body })),
    );
  });
  return async function check(): Promise<string[]> {
    const responses = await Promise.all(seen);
    // An audit that saw nothing has checked nothing.
    expect(responses.length, "audited promotion responses").toBeGreaterThan(0);
    for (const { path, headers, body } of responses) {
      expect(headers["x-robots-tag"], path).toBe("noindex, nofollow");
      expect(headers["x-request-id"], path).toBeTruthy();
      expect(body, path).not.toMatch(/[\w.+-]+@[\w-]+\.\w+|googleusercontent\.com/);
    }
    return responses.map((response) => response.path);
  };
}

const images = new Map<string, Promise<Buffer>>();

/** Renders each distinct image once per worker. Callers only read the buffer. */
function rendered(key: string, render: () => Promise<Buffer>): Promise<Buffer> {
  let image = images.get(key);
  if (!image) {
    images.set(key, (image = render()));
    // A failed render is tried again by the next caller.
    image.catch(() => images.delete(key));
  }
  return image;
}

/** A drawn cocktail on a bar top: large shapes that read as a photograph from across a room. */
export function cocktailArt(hue: number, width = 1200, height = 1500): Promise<Buffer> {
  return rendered(`${hue}:${width}:${height}`, () => drawCocktail(hue, width, height));
}

function drawCocktail(hue: number, width: number, height: number): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 400 500">
    <defs>
      <radialGradient id="bg" cx="0.35" cy="0.3" r="0.9">
        <stop offset="0" stop-color="hsl(${hue},35%,38%)"/><stop offset="1" stop-color="hsl(${hue},45%,8%)"/>
      </radialGradient>
      <linearGradient id="drink" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="hsl(${(hue + 25) % 360},90%,62%)"/><stop offset="1" stop-color="hsl(${(hue + 355) % 360},85%,32%)"/>
      </linearGradient>
    </defs>
    <rect width="400" height="500" fill="url(#bg)"/>
    <rect y="395" width="400" height="105" fill="#2a1a10"/><rect y="395" width="400" height="3" fill="#8a6038"/>
    <circle cx="70" cy="80" r="26" fill="#fff" opacity="0.08"/><circle cx="330" cy="140" r="44" fill="#fff" opacity="0.06"/>
    <ellipse cx="200" cy="425" rx="80" ry="13" fill="#000" opacity="0.45"/>
    <path d="M95 150 H305 L200 275 Z" fill="#fff" opacity="0.12"/>
    <path d="M115 174 H285 L200 275 Z" fill="url(#drink)"/>
    <path d="M95 150 H305 L200 275 Z" fill="none" stroke="#e8f4ff" stroke-width="3" opacity="0.75"/>
    <path d="M200 275 V415 M150 418 H250" stroke="#e8f4ff" stroke-width="6" opacity="0.75" stroke-linecap="round"/>
    <circle cx="282" cy="150" r="34" fill="#ffb02e"/><circle cx="282" cy="150" r="27" fill="#ffd36b"/>
    <path d="M282 123 V177 M255 150 H309 M263 131 L301 169 M301 131 L263 169" stroke="#fff3cf" stroke-width="2"/>
    <circle cx="172" cy="205" r="12" fill="#b3123a"/><path d="M172 205 L130 105" stroke="#d9c7a0" stroke-width="3"/>
  </svg>`;
  return sharp(Buffer.from(svg)).webp({ quality: 82 }).toBuffer();
}

async function writeMedia(relative: string, body: Buffer): Promise<void> {
  const path = join(process.env.LOCAL_MEDIA_DIR!, relative);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, body);
}

export interface SeededCocktail {
  id: string;
  name: string;
  ingredientId: string;
  photoId: string;
  displayPath: string;
  photoBytes: number;
}

export async function seedCocktail(
  name: string,
  options: { hue?: number; description?: string; ingredients?: string[] } = {},
): Promise<SeededCocktail> {
  const id = uuidv7();
  const ingredients = options.ingredients ?? [`${name} spirit`];
  const ingredientIds = ingredients.map(() => uuidv7());
  await query("INSERT INTO cocktails (id, name, description, preparation_steps) VALUES ($1, $2, $3, ARRAY['Stir'])", [
    id,
    name,
    options.description ?? null,
  ]);
  for (const [index, ingredient] of ingredients.entries()) {
    const [stored] = await query<{ id: string }>(
      `INSERT INTO canonical_ingredients (id, name, category, direct_in_stock) VALUES ($1, $2, 'other', true)
       ON CONFLICT (LOWER(BTRIM(name))) DO UPDATE SET direct_in_stock = true RETURNING id`,
      [ingredientIds[index], ingredient],
    );
    ingredientIds[index] = stored!.id;
    await query(
      "INSERT INTO recipe_items (id, cocktail_id, ingredient_id, quantity, unit, is_required, display_order) VALUES ($1,$2,$3,2,'oz',true,$4)",
      [uuidv7(), id, ingredientIds[index], index],
    );
  }
  const photoId = uuidv7();
  const body = await cocktailArt(options.hue ?? (name.length * 47) % 360);
  await query(
    `INSERT INTO cocktail_photos (id, cocktail_id, is_hero, display_order, thumb_width, thumb_height, thumb_byte_size,
       detail_width, detail_height, detail_byte_size, display_width, display_height, display_byte_size)
     VALUES ($1, $2, true, 0, 480, 600, $3, 960, 1200, $3, 1200, 1500, $3)`,
    [photoId, id, body.length],
  );
  for (const variant of ["thumb", "detail", "display"]) {
    await writeMedia(join("cocktails", id, photoId, `${variant}.webp`), body);
  }
  mediaDirectories.push(join(process.env.LOCAL_MEDIA_DIR!, "cocktails", id));
  return {
    id,
    name,
    ingredientId: ingredientIds[0]!,
    photoId,
    displayPath: `/api/v1/media/cocktails/${photoId}/display`,
    photoBytes: body.length,
  };
}

let reviewers = 0;

/** A High-Rater Comment from a new reviewer. Comments list newest first within a rating. */
export async function seedComment(
  cocktailId: string,
  author: string,
  comment: string,
  options: { halfStars?: number; avatar?: boolean; ageMinutes?: number } = {},
): Promise<string> {
  const hash = options.avatar ? (++reviewers).toString(16).padStart(16, "0") : null;
  const userId = await seedProfile(author, `e2e-reviewer-${uuidv7()}@example.com`, hash);
  if (hash) {
    const face = await rendered("avatar:128:128", () =>
      sharp({ create: { width: 128, height: 128, channels: 3, background: "#4a7fb5" } }).webp().toBuffer(),
    );
    await writeMedia(join("avatars", userId, `${hash}.webp`), face);
    mediaDirectories.push(join(process.env.LOCAL_MEDIA_DIR!, "avatars", userId));
  }
  const id = uuidv7();
  await query(
    `INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars, comment, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now() - make_interval(mins => $6), now() - make_interval(mins => $6))`,
    [id, cocktailId, userId, options.halfStars ?? 10, comment, options.ageMinutes ?? 0],
  );
  return id;
}

/** A Co-Host in a browser context of its own, for API calls with the CSRF Origin header. */
export async function coHost(browser: Browser) {
  const context = await browser.newContext({ baseURL: ORIGIN, extraHTTPHeaders: { "x-forwarded-for": "127.0.0.1" } });
  await signInCoHost(context);
  const headers = () => ({ origin: ORIGIN, "idempotency-key": uuidv7() });
  return {
    async approve(pairingCode: string, label = "E2E TV"): Promise<string> {
      const res = await context.request.post("/api/v1/promotion/pairings/approve", {
        headers: headers(),
        data: { pairingCode, label },
      });
      expect(res.status(), await res.text()).toBeLessThan(300);
      return ((await res.json()) as { displaySessionId: string }).displaySessionId;
    },
    post: (path: string, data: object) => context.request.post(path, { headers: headers(), data }),
    delete: (path: string) => context.request.delete(path, { headers: headers() }),
    close: () => context.close(),
  };
}

/** Pairs `context` through the real pairing API: create, Co-Host approval, claim. */
export async function pairDisplay(browser: Browser, context: BrowserContext): Promise<string> {
  const host = await coHost(browser);
  const headers = { origin: ORIGIN };
  const created = await context.request.post("/api/v1/promotion/pairings", { headers, data: {} });
  expect(created.status()).toBe(201);
  const { pairingCode } = (await created.json()) as { pairingCode: string };
  const displayId = await host.approve(pairingCode);
  const claimed = await context.request.post("/api/v1/promotion/pairings/claim", { headers, data: {} });
  expect(((await claimed.json()) as { status: string }).status).toBe("claimed");
  await host.close();
  return displayId;
}

export interface Probe {
  /** Unrevoked ObjectURLs and the byte size of what each holds. */
  live: Record<string, number>;
  peakTotal: number;
  peakHero: number;
  created: number;
  setIntervalCalls: number;
}

/** Below this an ObjectURL is a reviewer avatar, above it a Hero Photo. */
export const HERO_MIN_BYTES = 2_000;

/** Counts every ObjectURL and any `setInterval` in the page, from before the first script runs. */
export async function instrument(target: BrowserContext | Page): Promise<void> {
  await target.addInitScript((heroMinBytes) => {
    const probe: Probe = { live: {}, peakTotal: 0, peakHero: 0, created: 0, setIntervalCalls: 0 };
    Object.assign(window, { __probe: probe });
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (object: Blob | MediaSource) => {
      const url = create(object);
      probe.live[url] = object instanceof Blob ? object.size : 0;
      probe.created += 1;
      const sizes = Object.values(probe.live);
      probe.peakTotal = Math.max(probe.peakTotal, sizes.length);
      probe.peakHero = Math.max(probe.peakHero, sizes.filter((size) => size >= heroMinBytes).length);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      delete probe.live[url];
      revoke(url);
    };
    const interval = window.setInterval.bind(window);
    window.setInterval = ((...args: Parameters<typeof interval>) => {
      probe.setIntervalCalls += 1;
      return interval(...args);
    }) as typeof window.setInterval;
  }, HERO_MIN_BYTES);
}

export const probe = (page: Page): Promise<Probe> =>
  page.evaluate(() => (window as unknown as { __probe: Probe }).__probe);

/** Records every slide name and comment that is ever in the DOM, however briefly. */
export async function recordText(page: Page): Promise<() => Promise<string>> {
  await page.evaluate(() => {
    const seen = new Set<string>();
    const read = () => {
      for (const el of document.querySelectorAll("h2, blockquote")) seen.add(el.textContent ?? "");
    };
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true });
    read();
    Object.assign(window, { __seen: seen });
  });
  return () => page.evaluate(() => [...(window as unknown as { __seen: Set<string> }).__seen].join("\n"));
}

/** What a phone camera would read from the rendered code. */
export async function decodeQr(qr: Locator): Promise<string | null> {
  const png = await qr.screenshot();
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data ?? null;
}

export const activeSlide = (page: Page) => page.locator('[data-testid^="slot-"][data-active="true"]');
export const slideName = (page: Page) => activeSlide(page).getByRole("heading", { level: 2 });
export const pairingCode = (page: Page) => page.getByTestId("pairing-code");

/** What the display has stored: the IndexedDB record and the media cache keys. */
export function storedData(page: Page): Promise<{ record: unknown; media: string[]; shell: string[] }> {
  return page.evaluate(async () => {
    const record = await new Promise<unknown>((resolve) => {
      const open = indexedDB.open("homebar_promo_cache", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("runtime");
      open.onsuccess = () => {
        const request = open.result.transaction("runtime").objectStore("runtime").get("state");
        request.onsuccess = () => {
          open.result.close();
          resolve(request.result ?? null);
        };
      };
    });
    const keys = async (name: string) =>
      (await caches.has(name)) ? (await (await caches.open(name)).keys()).map((r) => new URL(r.url).pathname) : [];
    return { record, media: await keys("homebar-promo-media-v1"), shell: await keys("homebar-promo-shell-v1") };
  });
}
