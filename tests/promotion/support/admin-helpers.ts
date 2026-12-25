// Seeding and page checks for the STR-034 admin E2E suite (VER-006 T24-T25).
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, type BrowserContext, type Page } from "@playwright/test";
import sharp from "sharp";
import { v7 as uuidv7 } from "uuid";

import { generateApiToken } from "../../../src/modules/access/crypto";
import { ORIGIN, query, resetAccessState, seedProfile } from "../../support/sessions";

const mediaDirectories: string[] = [];

// Each picture is encoded once per worker; every seed that needs it writes the same bytes.
const photos = new Map<number, Promise<Buffer>>();
let avatarFace: Promise<Buffer> | undefined;

function photoBody(hue: number) {
  let body = photos.get(hue);
  if (!body) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">
    <rect width="480" height="360" fill="hsl(${hue},45%,22%)"/>
    <path d="M140 90h200l-100 120z" fill="hsl(${hue},70%,55%)"/>
    <path d="M237 205h6v80h-6zM190 285h100v8H190z" fill="#e5e5e5"/></svg>`;
    body = sharp(Buffer.from(svg)).webp({ quality: 80 }).toBuffer();
    photos.set(hue, body);
  }
  return body;
}

export async function resetPromotion() {
  await query("DELETE FROM promotion_cocktail_overrides");
  await query(
    `UPDATE promotion_mode_settings SET slide_duration_seconds = 15, rotate_comments_within_slide = true,
       comment_rotation_seconds = 5, updated_at = date_trunc('second', NOW() - INTERVAL '1 hour')`,
  );
  await query("DELETE FROM review_hides");
  await query("DELETE FROM reviews");
  await query("DELETE FROM cocktails");
  await query("DELETE FROM stocked_bottles");
  await query("DELETE FROM canonical_ingredients");
  await resetAccessState();
  for (const directory of mediaDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
}

async function addPhoto(cocktailId: string, hue: number) {
  const id = uuidv7();
  const body = await photoBody(hue);
  await query(
    `INSERT INTO cocktail_photos (id, cocktail_id, is_hero, display_order, thumb_width, thumb_height, thumb_byte_size,
       detail_width, detail_height, detail_byte_size, display_width, display_height, display_byte_size)
     VALUES ($1, $2, true, 0, 480, 360, $3, 480, 360, $3, 480, 360, $3)`,
    [id, cocktailId, body.length],
  );
  const directory = join(process.env.LOCAL_MEDIA_DIR!, "cocktails", cocktailId, id);
  mediaDirectories.push(directory);
  await mkdir(directory, { recursive: true });
  await Promise.all(["thumb", "detail", "display"].map((variant) => writeFile(join(directory, `${variant}.webp`), body)));
}

type CocktailOptions = { inStock?: boolean; photo?: boolean; hue?: number };

/**
 * Seeds one Cocktail per name, each with its own ingredient. The ingredients, cocktails and recipe_items
 * are bulk-inserted in one INSERT per table; optional photos are then added one Cocktail at a time.
 */
export async function seedCocktailsBulk(names: string[], options: CocktailOptions = {}) {
  const { inStock = true, photo = true, hue = 30 } = options;
  const rows = names.map((name) => {
    const ingredientId = uuidv7();
    const id = uuidv7();
    return { id, name, ingredientId, ingredientName: `${name} base`.slice(0, 90) + ` ${id.slice(-6)}` };
  });
  const ids = rows.map((row) => row.id);
  const ingredientIds = rows.map((row) => row.ingredientId);
  await query(
    `INSERT INTO canonical_ingredients (id, name, category, direct_in_stock)
     SELECT id, name, 'other', $3::boolean FROM unnest($1::uuid[], $2::text[]) AS seed (id, name)`,
    [ingredientIds, rows.map((row) => row.ingredientName), inStock],
  );
  await query(
    `INSERT INTO cocktails (id, name, preparation_steps)
     SELECT id, name, ARRAY['Stir'] FROM unnest($1::uuid[], $2::text[]) AS seed (id, name)`,
    [ids, names],
  );
  await query(
    `INSERT INTO recipe_items (id, cocktail_id, ingredient_id, quantity, unit, is_required, display_order)
     SELECT id, cocktail_id, ingredient_id, 2, 'oz', true, 0
     FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS seed (id, cocktail_id, ingredient_id)`,
    [rows.map(() => uuidv7()), ids, ingredientIds],
  );
  if (photo) for (const id of ids) await addPhoto(id, hue);
  return ids;
}

export async function seedCocktail(name: string, options: CocktailOptions = {}) {
  const [id] = await seedCocktailsBulk([name], options);
  return id!;
}

export async function seedReview(cocktailId: string, author: string, comment: string, avatarHash: string | null = null) {
  const authorId = await seedProfile(author, `${uuidv7()}@example.com`, avatarHash);
  if (avatarHash) {
    const directory = join(process.env.LOCAL_MEDIA_DIR!, "avatars", authorId);
    mediaDirectories.push(directory);
    await mkdir(directory, { recursive: true });
    avatarFace ??= sharp({ create: { width: 64, height: 64, channels: 3, background: "#4a7fb5" } }).webp().toBuffer();
    await writeFile(join(directory, `${avatarHash}.webp`), await avatarFace);
  }
  await query("INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars, comment) VALUES ($1,$2,$3,9,$4)", [
    uuidv7(),
    cocktailId,
    authorId,
    comment,
  ]);
}

/** Pairs this signed-in Co-Host browser as a display through the real API, so it gets `hb_display`. */
export async function pairDisplay(context: BrowserContext, label: string) {
  const post = async (path: string, data: object) => {
    const response = await context.request.post(`/api/v1/promotion/pairings${path}`, {
      headers: { Origin: ORIGIN },
      data,
    });
    expect(response.ok()).toBe(true);
    return (await response.json()) as { pairingCode: string; status: string };
  };
  const { pairingCode } = await post("", {});
  await post("/approve", { pairingCode, label });
  expect((await post("/claim", {})).status).toBe("claimed");
}

/** A `write` API Token created by the given Co-Host. */
export async function seedWriteToken(userProfileId: string) {
  const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
  await query(
    `INSERT INTO api_tokens (id, token_prefix, token_hash, label, scope, deployment_gen, created_by_user_id,
       created_by_display_name, expires_at) VALUES ($1, $2, $3, 'e2e writer', 'write', $4, $5, 'Casey Host', $6)`,
    [
      uuidv7(),
      tokenPrefix,
      tokenHash,
      process.env.API_TOKEN_GENERATION ?? "1",
      userProfileId,
      new Date(Date.now() + 86_400_000),
    ],
  );
  return rawToken;
}

export async function storedSettings() {
  const [settings] = await query<{ slide: number; rotate: boolean; comment: number }>(
    `SELECT slide_duration_seconds AS slide, rotate_comments_within_slide AS rotate,
       comment_rotation_seconds AS comment FROM promotion_mode_settings`,
  );
  const overrides = await query<{ name: string; type: string }>(
    `SELECT c.name, o.override_type AS type FROM promotion_cocktail_overrides o JOIN cocktails c ON c.id = o.cocktail_id
     ORDER BY o.pin_order, c.name`,
  );
  const named = (type: string) => overrides.filter((row) => row.type === type).map((row) => row.name);
  return { ...settings!, pinned: named("pinned"), excluded: named("excluded") };
}

/** Records every request, and every text the server sends back, to prove what never crossed the wire. */
export function recordTraffic(page: Page) {
  const urls: string[] = [];
  const bodies: Promise<string>[] = [];
  const problems: string[] = [];
  const promotion: { path: string; headers: Record<string, string>; body: Promise<string> }[] = [];
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/api/v1/promotion/")) {
      promotion.push({ path, headers: response.headers(), body: response.text().catch(() => "") });
    }
  });
  page.on("request", (request) => urls.push(request.url()));
  page.on("response", (response) => {
    if (/json|html|text|javascript|x-component/.test(response.headers()["content-type"] ?? "")) {
      bodies.push(response.text().catch(() => ""));
    }
  });
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("dialog", (dialog) => {
    problems.push(`dialog: ${dialog.message()}`);
    void dialog.dismiss();
  });
  return { urls, bodies, problems, promotion };
}

/** Everything the page keeps in localStorage, sessionStorage, IndexedDB and Cache API, as one string. */
export function browserStorage(page: Page) {
  return page.evaluate(async () => {
    const kept: unknown[] = [Object.entries(localStorage), Object.entries(sessionStorage)];
    const done = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    for (const { name } of await indexedDB.databases()) {
      const database = await done(indexedDB.open(name!));
      for (const store of database.objectStoreNames) {
        const records = database.transaction(store).objectStore(store);
        kept.push(await done(records.getAllKeys()), await done(records.getAll()));
      }
      database.close();
    }
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) kept.push(request.url, await (await cache.match(request))!.text());
    }
    return JSON.stringify(kept);
  });
}

/** No horizontal overflow, and every visible control is a 44px touch target. */
export async function assertLayout(page: Page) {
  const report = await page.evaluate(() => {
    const visible = (element: Element) => element.checkVisibility() && element.getBoundingClientRect().width > 1;
    const describe = (element: Element) => `${element.tagName} ${element.textContent?.trim().slice(0, 40)}`;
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
    };
  });
  expect(report.overflowing).toEqual([]);
  expect(report.small).toEqual([]);
  expect(report.scrollWidth).toBeLessThanOrEqual(360);
}

/** Records the stack of every `window.setInterval` call made by the page. */
export async function countIntervals(page: Page) {
  await page.addInitScript(() => {
    const calls: string[] = [];
    Object.assign(window, { __intervals: calls });
    const real = window.setInterval.bind(window);
    window.setInterval = ((...args: Parameters<typeof real>) => {
      calls.push(new Error().stack ?? "");
      return real(...args);
    }) as typeof window.setInterval;
  });
}

export const intervalCalls = (page: Page) =>
  page.evaluate(() => (window as unknown as { __intervals: string[] }).__intervals);
