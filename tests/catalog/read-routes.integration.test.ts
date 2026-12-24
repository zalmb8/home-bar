// VER-004 T12-T15, plus T6-T9 through GET /api/v1/cocktails, on PostgreSQL 16 (STR-020).
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { GET as bottlesRoute } from "@/app/api/v1/bottles/route";
import { GET as cocktailRoute } from "@/app/api/v1/cocktails/[cocktailId]/route";
import { GET as cocktailsRoute } from "@/app/api/v1/cocktails/route";
import { GET as ingredientRoute } from "@/app/api/v1/ingredients/[ingredientId]/route";
import { GET as ingredientsRoute } from "@/app/api/v1/ingredients/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { getCatalogFilterFacets, getCocktailDetail, setReviewProjectionsForTest } from "@/modules/catalog/read-service";
import { createEphemeralDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;
const MISSING = "01941f2a-0000-7000-8000-00000000dead";

let database: EphemeralDb;

const ingredients: Record<string, string> = {};
const bottles: Record<string, string> = {};
const drinks: Record<string, string> = {};
const users: Record<"host" | "guest" | "other", string> = { host: uuidv7(), guest: uuidv7(), other: uuidv7() };
let heroPhotoId: string;
let secondPhotoId: string;

async function ingredient(name: string, category: schema.IngredientCategory, directInStock = false) {
  const id = (ingredients[name] = uuidv7());
  await getDb().insert(schema.canonicalIngredients).values({ id, name, category, directInStock });
}

async function bottle(ingredientName: string, brandName: string, inStock: boolean, note: string | null = null) {
  const id = (bottles[brandName] = uuidv7());
  await getDb()
    .insert(schema.stockedBottles)
    .values({ id, ingredientId: ingredients[ingredientName]!, brandName, inStock, note });
}

type ItemSpec = [ingredient: string, pin?: string];

async function cocktail(name: string, items: ItemSpec[], extra: Partial<schema.NewCocktailRow> = {}) {
  const id = (drinks[name] = uuidv7());
  await getDb()
    .insert(schema.cocktails)
    .values({ id, name, preparationSteps: ["Stir"], ...extra });
  await getDb()
    .insert(schema.recipeItems)
    .values(
      items.map(([ingredientName, pin], displayOrder) => ({
        id: uuidv7(),
        cocktailId: id,
        ingredientId: ingredients[ingredientName]!,
        pinnedBottleId: pin ? bottles[pin]! : null,
        quantity: "1.500",
        unit: "oz",
        displayOrder,
      })),
    );
}

async function photo(cocktailName: string, displayOrder: number, isHero: boolean) {
  const id = uuidv7();
  await getDb().insert(schema.cocktailPhotos).values({
    id,
    cocktailId: drinks[cocktailName]!,
    isHero,
    displayOrder,
    altText: `photo ${displayOrder}`,
    thumbWidth: 480,
    thumbHeight: 640,
    thumbByteSize: 10,
    detailWidth: 900,
    detailHeight: 1200,
    detailByteSize: 20,
    displayWidth: 1536,
    displayHeight: 2048,
    displayByteSize: 30,
  });
  return id;
}

async function review(cocktailName: string, author: keyof typeof users, stars: number, visibility = "visible") {
  await getDb()
    .insert(schema.reviews)
    .values({
      id: uuidv7(),
      cocktailId: drinks[cocktailName]!,
      authorUserId: users[author],
      ratingHalfStars: stars * 2,
      visibility: visibility as "visible" | "hidden",
    });
}

async function session(userProfileId: string) {
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.userSessions)
    .values({
      id: uuidv7(),
      userProfileId,
      tokenHash: sha256Bytes(raw),
      deploymentGen: "1",
      expiresAt: new Date(Date.now() + DAY),
    });
  return `hb_identity=${raw}`;
}

async function guestPass() {
  const [policy] = await getDb().select().from(schema.guestAccessPolicy);
  const iat = Math.floor(Date.now() / 1000);
  return `hb_guest_pass=${signGuestPassToken({ v: 1, ep: policy!.accessEpoch, iat, exp: iat + 3600, src: "code" })}`;
}

async function displayCookie(revokedAt: Date | null = null) {
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.promotionDisplaySessions)
    .values({
      id: uuidv7(),
      tokenHash: sha256Bytes(raw),
      pairedByActorType: "cohost_browser",
      pairedByLabel: "Host",
      revokedAt,
    });
  return `hb_display=${raw}`;
}

async function bearer(scope: "read" | "write" | "admin") {
  const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
  await getDb()
    .insert(schema.apiTokens)
    .values({
      id: uuidv7(),
      tokenPrefix,
      tokenHash,
      label: `${scope} script`,
      scope,
      deploymentGen: "1",
      createdByDisplayName: "Host",
      expiresAt: new Date(Date.now() + DAY),
    });
  return { authorization: `Bearer ${rawToken}` };
}

type Credentials = { cookie?: string; authorization?: string };

/** A Guest Pass unless the test says otherwise. */
async function request(url: string, credentials?: Credentials) {
  return new Request(`${ORIGIN}${url}`, { headers: { ...(credentials ?? { cookie: await guestPass() }) } });
}

async function read(response: Response) {
  const text = await response.text();
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(response.headers.get("x-request-id")).toMatch(/^req_/);
  expect(response.headers.get("vary")).toBe("Authorization, Cookie");
  expect(text).not.toMatch(/r2\.cloudflarestorage|"aggregateRating":null/);
  return {
    status: response.status,
    headers: response.headers,
    body: JSON.parse(text),
    cookies: response.headers.getSetCookie(),
  };
}

const list = async (query = "", credentials?: Credentials) =>
  read(await cocktailsRoute(await request(`/api/v1/cocktails?${query}`, credentials)));
const detail = async (cocktailId: string, credentials?: Credentials) =>
  read(
    await cocktailRoute(await request(`/api/v1/cocktails/${cocktailId}`, credentials), {
      params: Promise.resolve({ cocktailId }),
    }),
  );
const ingredientList = async (query = "", credentials?: Credentials) =>
  read(await ingredientsRoute(await request(`/api/v1/ingredients?${query}`, credentials)));
const ingredientDetail = async (ingredientId: string, credentials?: Credentials) =>
  read(
    await ingredientRoute(await request(`/api/v1/ingredients/${ingredientId}`, credentials), {
      params: Promise.resolve({ ingredientId }),
    }),
  );
const bottleList = async (query = "", credentials?: Credentials) =>
  read(await bottlesRoute(await request(`/api/v1/bottles?${query}`, credentials)));

interface Card {
  name: string;
  isMakeable: boolean;
  matchedBottles: Array<{ brandName: string; inStock: boolean; isPinned: boolean }>;
}

/** `[name, "brand:inStock:isPinned", ...]` per returned cocktail. */
async function matches(query: string) {
  const { status, body } = await list(query);
  expect(status).toBe(200);
  expect(body.pagination.total).toBe(body.items.length);
  return (body.items as Card[]).map((item) => [
    item.name,
    ...item.matchedBottles.map((b) => `${b.brandName}:${b.inStock}:${b.isPinned}`),
  ]);
}

const names = (body: { items: Array<{ name: string }> }) => body.items.map((item) => item.name);
const brand = (value: string) => `brand=${encodeURIComponent(value)}`;

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

// Oldest first. None of these follows name order, its reverse, or another column's order.
const COCKTAILS_BY_CREATED = ["Charlie", "Alpha", "Echo", "Bravo", "Delta"];
const COCKTAILS_BY_UPDATED = ["Bravo", "Echo", "Alpha", "Delta", "Charlie"];
const INGREDIENTS_BY_UPDATED = ["Rum", "Campari", "Vodka", "Tonic", "Gin", "Lime Juice"];
const BOTTLES_BY_UPDATED = [
  "Empress 1908",
  "Tito's",
  "Cask a_b",
  "Beefeater London Dry",
  "Grey Goose",
  "Cask aXb",
  "Beefeater 24",
];

async function seedTimestamps() {
  for (const [index, name] of COCKTAILS_BY_CREATED.entries()) {
    await getDb()
      .update(schema.cocktails)
      .set({ createdAt: day(index + 1), updatedAt: day(COCKTAILS_BY_UPDATED.indexOf(name) + 11) })
      .where(eq(schema.cocktails.id, drinks[name]!));
  }
  for (const [index, name] of INGREDIENTS_BY_UPDATED.entries()) {
    await getDb()
      .update(schema.canonicalIngredients)
      .set({ updatedAt: day(index + 1) })
      .where(eq(schema.canonicalIngredients.id, ingredients[name]!));
  }
  for (const [index, name] of BOTTLES_BY_UPDATED.entries()) {
    await getDb()
      .update(schema.stockedBottles)
      .set({ updatedAt: day(index + 1) })
      .where(eq(schema.stockedBottles.id, bottles[name]!));
  }
}

beforeAll(async () => {
  database = await createEphemeralDb("ver004_read_routes");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "44".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    COHOST_ALLOWLIST: HOST_EMAIL,
    COHOST_SESSION_GENERATION: "1",
    API_TOKEN_GENERATION: "1",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  await migrate(getDb(), { migrationsFolder: "./drizzle" });
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());

  for (const [key, id] of Object.entries(users)) {
    await getDb()
      .insert(schema.userProfiles)
      .values({
        id,
        googleSub: `sub-${key}`,
        displayName: key,
        verifiedEmail: key === "host" ? HOST_EMAIL : `${key}@example.com`,
      });
  }

  await ingredient("Vodka", "spirit");
  await ingredient("Gin", "spirit");
  await ingredient("Rum", "spirit");
  await ingredient("Campari", "liqueur", true);
  await ingredient("Lime Juice", "juice", true);
  await ingredient("Tonic", "mixer", false);
  await bottle("Vodka", "Grey Goose", true, "wheat-based");
  await bottle("Vodka", "Tito's", false, "corn-based");
  await bottle("Gin", "Beefeater London Dry", true, "classic juniper");
  await bottle("Gin", "Beefeater 24", false);
  await bottle("Gin", "Empress 1908", true);
  await bottle("Rum", "Cask a_b", true);
  await bottle("Rum", "Cask aXb", true);

  await cocktail("Vodka Martini", [["Vodka"]]);
  await cocktail("Goose Gimlet", [["Vodka", "Grey Goose"]]);
  await cocktail("Tito's Mule", [["Vodka", "Tito's"]]);
  await cocktail("Negroni", [["Gin"], ["Campari"]], {
    baseSpirit: "gin",
    flavorProfiles: ["bitter", "citrus"],
    tags: ["classic"],
    attribution: "Classic",
  });
  await cocktail("Split Gin Fizz", [["Gin", "Empress 1908"], ["Gin"]]);
  await cocktail("Literal", [["Rum", "Cask a_b"]], { description: "100% agave syrup" });
  await cocktail("Decoy", [["Rum", "Cask aXb"]], { description: "1000 nights" });
  await cocktail("Gin Tonic", [["Gin"], ["Tonic"]]);

  for (const name of ["Alpha", "Bravo", "Charlie", "Delta", "Echo"]) {
    await cocktail(name, [["Campari"]], {
      tags: ["sortset"],
      baseSpirit: name === "Alpha" ? "bourbon" : null,
      flavorProfiles: name === "Alpha" ? ["citrus"] : [],
    });
  }
  await review("Bravo", "guest", 3);
  await review("Charlie", "guest", 4.5);
  await review("Delta", "guest", 4);
  await review("Delta", "other", 5);

  await cocktail("Detail Sour", [["Gin"], ["Gin", "Empress 1908"], ["Lime Juice"]], {
    preparationNotes: "Serve cold",
  });
  await review("Detail Sour", "guest", 4);
  await review("Detail Sour", "other", 5);
  await review("Detail Sour", "host", 1, "hidden");
  secondPhotoId = await photo("Detail Sour", 1, false);
  heroPhotoId = await photo("Detail Sour", 0, true);
  await seedTimestamps();
});

afterEach(() => setReviewProjectionsForTest());

afterAll(async () => {
  try {
    await closeDb();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetEnvForTest();
    await database?.drop();
  }
});

describe("T6-T9 brand search through GET /api/v1/cocktails", () => {
  it("T6 applies the Grey Goose / Tito's truth table", async () => {
    for (const view of ["true", "false"]) {
      expect(await matches(`${brand("Grey Goose")}&makeableOnly=${view}`)).toEqual([
        ["Goose Gimlet", "Grey Goose:true:true"],
        ["Vodka Martini", "Grey Goose:true:false"],
      ]);
    }
    expect(await matches(brand("Tito's"))).toEqual([]);
    expect(await matches(`${brand("Tito's")}&makeableOnly=false`)).toEqual([
      ["Tito's Mule", "Tito's:false:true"],
      ["Vodka Martini", "Tito's:false:false"],
    ]);
    const { body } = await list(`${brand("Tito's")}&makeableOnly=false`);
    expect((body.items as Card[]).map((item) => item.isMakeable)).toEqual([false, true]);
  });

  it("T7 handles multi-bottle substrings and split-base recipes", async () => {
    const inStock = "Beefeater London Dry:true:false";
    const everyBottle = [inStock, "Beefeater 24:false:false"];
    // Gin Tonic is not Makeable (no tonic).
    expect(await matches(brand("Beefeater"))).toEqual([
      ["Detail Sour", inStock],
      ["Negroni", inStock],
      ["Split Gin Fizz", inStock],
    ]);
    expect(await matches(`${brand("Beefeater")}&makeableOnly=false`)).toEqual([
      ["Detail Sour", ...everyBottle],
      ["Gin Tonic", ...everyBottle],
      ["Negroni", ...everyBottle],
      ["Split Gin Fizz", ...everyBottle],
    ]);
  });

  it("T8 combines q with brand and treats % and _ literally", async () => {
    expect(await matches("q=Tito%27s")).toEqual([]);
    expect((await matches("q=Tito%27s&makeableOnly=false")).map(([name]) => name)).toEqual([
      "Tito's Mule",
      "Vodka Martini",
    ]);
    expect(await matches(`q=Tito%27s&${brand("Grey Goose")}&makeableOnly=false`)).toEqual([
      ["Vodka Martini", "Grey Goose:true:false", "Tito's:false:false"],
    ]);
    expect((await matches("q=100%25")).map(([name]) => name)).toEqual(["Literal"]);
    expect((await matches(brand("a_b"))).map(([name]) => name)).toEqual(["Literal"]);
  });

  it("T9 applies the same rules to bottleId", async () => {
    for (const view of ["true", "false"]) {
      expect(await matches(`bottleId=${bottles["Grey Goose"]}&makeableOnly=${view}`)).toEqual([
        ["Goose Gimlet", "Grey Goose:true:true"],
        ["Vodka Martini", "Grey Goose:true:false"],
      ]);
    }
    expect(await matches(`bottleId=${bottles["Tito's"]}`)).toEqual([]);
    expect((await matches(`bottleId=${bottles["Tito's"]!.toUpperCase()}&makeableOnly=false`)).map(([n]) => n)).toEqual([
      "Tito's Mule",
      "Vodka Martini",
    ]);
  });
});

describe("T12 filters, sorting and validation", () => {
  it("defaults to Makeable cocktails in name order and serializes the card", async () => {
    const { body } = await list();
    expect(body.pagination).toEqual({ limit: 50, offset: 0, total: names(body).length, hasMore: false });
    expect(names(body)).not.toContain("Tito's Mule");
    expect(names(body)).not.toContain("Gin Tonic");
    expect(names(body)).toEqual([...names(body)].sort((a, b) => a.localeCompare(b, "en")));

    const all = await list("makeableOnly=false");
    const byName = new Map((all.body.items as Array<Card & Record<string, unknown>>).map((c) => [c.name, c]));
    expect(byName.get("Gin Tonic")).toMatchObject({
      isMakeable: false,
      missingRequiredItems: [{ ingredientName: "Tonic", reason: "ingredient_out_of_stock" }],
      photoCount: 0,
      heroPhoto: null,
      aggregateRating: { averageRating: null, reviewCount: 0 },
      matchedBottles: [],
    });
    expect(byName.get("Detail Sour")).toMatchObject({
      photoCount: 2,
      heroPhoto: {
        id: heroPhotoId,
        altText: "photo 0",
        variants: {
          thumb: {
            url: `/api/v1/media/cocktails/${heroPhotoId}/thumb`,
            width: 480,
            height: 640,
            byteSize: 10,
            mimeType: "image/webp",
          },
        },
      },
    });
    expect(byName.get("Negroni")).not.toHaveProperty("totalReviewCount");
  });

  it("normalizes facets, ORs within a dimension and ANDs across them", async () => {
    const { status, body } = await list("baseSpirit=Gin&baseSpirit=%20&baseSpirit=BOURBON&flavorProfile=Citrus");
    expect(status).toBe(200);
    expect(names(body)).toEqual(["Alpha", "Negroni"]);
    expect(names((await list("baseSpirit=gin&tag=CLASSIC&tag=sortset")).body)).toEqual(["Negroni"]);
    expect(names((await list("baseSpirit=gin&tag=sortset")).body)).toEqual([]);
  });

  it("filters by any listed ingredient", async () => {
    const query = `ingredientId=${ingredients["Rum"]}&ingredientId=${ingredients["Tonic"]}&makeableOnly=false`;
    expect(names((await list(query)).body)).toEqual(["Decoy", "Gin Tonic", "Literal"]);
    const none = await list(`ingredientId=${MISSING}&offset=3`);
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ items: [], pagination: { limit: 50, offset: 3, total: 0, hasMore: false } });
  });

  it("orders ratings with unrated last, and paginates them", async () => {
    const sorted = async (query: string) => names((await list(`tag=sortset&${query}`)).body);
    expect(await sorted("sort=-rating")).toEqual(["Delta", "Charlie", "Bravo", "Alpha", "Echo"]);
    // Delta and Charlie both average 4.5; the higher reviewCount goes first in either direction.
    expect(await sorted("sort=rating")).toEqual(["Bravo", "Delta", "Charlie", "Alpha", "Echo"]);
    const page = await list("tag=sortset&sort=-rating&limit=2&offset=2");
    expect(names(page.body)).toEqual(["Bravo", "Alpha"]);
    expect(page.body.pagination).toEqual({ limit: 2, offset: 2, total: 5, hasMore: true });
    expect(page.body.items[0].aggregateRating).toEqual({ averageRating: 3, reviewCount: 1 });
  });

  it.each([
    ["-name", ["Echo", "Delta", "Charlie", "Bravo", "Alpha"]],
    ["createdAt", COCKTAILS_BY_CREATED],
    ["-createdAt", [...COCKTAILS_BY_CREATED].reverse()],
    ["updatedAt", COCKTAILS_BY_UPDATED],
    ["-updatedAt", [...COCKTAILS_BY_UPDATED].reverse()],
  ])("sorts cocktails by %s", async (sort, expected) => {
    const { body } = await list(`tag=sortset&sort=${sort}`);
    expect(names(body)).toEqual(expected);
  });

  it.each([
    ["limit=101", "limit"],
    ["limit=0", "limit"],
    ["offset=-1", "offset"],
    ["offset=1.5", "offset"],
    ["makeableOnly=yes", "makeableOnly"],
    ["makeableOnly=TRUE", "makeableOnly"],
    ["sort=unknown", "sort"],
    ["bottleId=not-a-uuid", "bottleId"],
    ["bottleId=", "bottleId"],
    ["ingredientId=nope", "ingredientId"],
    [`q=${"a".repeat(201)}`, "q"],
    [`brand=${"a".repeat(121)}`, "brand"],
    ["q=a%00b", "q"],
    ["brand=a%00b", "brand"],
    ["baseSpirit=%00", "baseSpirit"],
    ["flavorProfile=a%00", "flavorProfile"],
    ["tag=%00a", "tag"],
  ])("rejects %s with 422 naming the field", async (query, field) => {
    const { status, body } = await list(query);
    expect(status).toBe(422);
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.details.fields).toEqual([expect.objectContaining({ field })]);
  });

  it("lists every offending parameter at once and accepts boundary values", async () => {
    const { body } = await list("limit=0&sort=x&makeableOnly=1");
    expect(body.error.details.fields.map((f: { field: string }) => f.field)).toEqual(["limit", "makeableOnly", "sort"]);
    const ok = await list(`q=${"a".repeat(200)}&brand=%20%20&limit=100`);
    expect(ok.status).toBe(200);
  });

  it("returns 200 empty for a well-formed unknown bottleId", async () => {
    const { status, body } = await list(`bottleId=${MISSING}`);
    expect(status).toBe(200);
    expect(body).toEqual({ items: [], pagination: { limit: 50, offset: 0, total: 0, hasMore: false } });
  });
});

describe("T13 cocktail detail", () => {
  it("serializes recipe items, photos and visible ratings", async () => {
    const { status, body } = await detail(drinks["Detail Sour"]!.toUpperCase());
    expect(status).toBe(200);
    expect(body).toMatchObject({
      id: drinks["Detail Sour"],
      preparationSteps: ["Stir"],
      preparationNotes: "Serve cold",
      attribution: null,
      isMakeable: true,
      missingRequiredItems: [],
      aggregateRating: { averageRating: 4.5, reviewCount: 2 },
    });
    const [generic, pinned, direct] = body.recipeItems;
    expect(generic).toMatchObject({
      quantity: 1.5,
      isSatisfied: true,
      pinnedBottle: null,
      ingredient: { name: "Gin", category: "spirit", stockMode: "bottle_derived", inStock: true },
    });
    expect(generic.availableBottles.map((b: { brandName: string }) => b.brandName)).toEqual([
      "Beefeater London Dry",
      "Empress 1908",
    ]);
    expect(pinned.pinnedBottle).toEqual({
      id: bottles["Empress 1908"],
      brandName: "Empress 1908",
      inStock: true,
      note: null,
    });
    expect(pinned.availableBottles).toEqual([]);
    expect(direct.ingredient).toMatchObject({ stockMode: "direct", inStock: true });
    expect(body.photos.map((p: { id: string; isHero: boolean }) => [p.id, p.isHero])).toEqual([
      [heroPhotoId, true],
      [secondPhotoId, false],
    ]);
    expect(body.photos[1].variants.display.url).toBe(`/api/v1/media/cocktails/${secondPhotoId}/display`);
  });

  it("sends totalReviewCount to Co-Hosts and admin tokens only", async () => {
    const id = drinks["Detail Sour"]!;
    const pass = await guestPass();
    const callers: Array<[Credentials, boolean]> = [
      [{ cookie: pass }, false],
      [{ cookie: `${await session(users.guest)}; ${pass}` }, false],
      [await bearer("read"), false],
      [await bearer("write"), false],
      [await bearer("admin"), true],
      [{ cookie: await session(users.host) }, true],
    ];
    for (const [credentials, included] of callers) {
      const { status, body, headers } = await detail(id, credentials);
      expect(status).toBe(200);
      expect("totalReviewCount" in body).toBe(included);
      if (included) expect(body.totalReviewCount).toBe(3);
      expect(headers.has("x-ratelimit-limit")).toBe("authorization" in credentials);
      expect(headers.has("x-ratelimit-remaining")).toBe("authorization" in credentials);
      expect(headers.has("x-ratelimit-reset")).toBe("authorization" in credentials);
    }
  });

  it("answers 404 for an unknown id and 400 for a malformed one", async () => {
    expect((await detail(MISSING)).body.error.code).toBe("NOT_FOUND");
    const bad = await detail("not-a-uuid");
    expect([bad.status, bad.body.error.code]).toEqual([400, "BAD_REQUEST"]);
  });

  it("reads everything on the caller's transaction, including uncommitted rows", async () => {
    const id = uuidv7();
    const rollback = new Error("rollback");
    await expect(
      getDb().transaction(async (tx) => {
        await tx.insert(schema.cocktails).values({ id, name: "Uncommitted", preparationSteps: ["Pour"] });
        const bottleId = uuidv7();
        await tx
          .insert(schema.stockedBottles)
          .values({ id: bottleId, ingredientId: ingredients["Tonic"]!, brandName: "Fever", inStock: true });
        await tx.insert(schema.recipeItems).values({
          id: uuidv7(),
          cocktailId: id,
          ingredientId: ingredients["Tonic"]!,
          quantity: "2",
          unit: "oz",
          displayOrder: 0,
        });
        await tx
          .insert(schema.reviews)
          .values({ id: uuidv7(), cocktailId: id, authorUserId: users.guest, ratingHalfStars: 6 });
        const found = await getCocktailDetail(id, { includeTotalReviewCount: true }, tx);
        expect(found).toMatchObject({
          isMakeable: true,
          recipeItems: [{ availableBottles: [{ brandName: "Fever" }] }],
          aggregateRating: { averageRating: 3, reviewCount: 1 },
          totalReviewCount: 1,
        });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await getCocktailDetail(id, {})).toBeNull();
    expect(await getCocktailDetail("junk", {})).toBeNull();
  });

  it("derives filter facets", async () => {
    expect(await getCatalogFilterFacets()).toEqual({
      baseSpirits: ["bourbon", "gin"],
      flavorProfiles: ["bitter", "citrus"],
      tags: ["classic", "sortset"],
    });
  });
});

describe("T14 CTR-005 failures fail closed", () => {
  // A real PostgreSQL error, and not one the shared helper would classify as transient.
  const broken = async (_first: unknown, executor: unknown): Promise<never> => {
    await (executor as ReturnType<typeof getDb>).execute(sql`SELECT 1 / 0`);
    throw new Error("unreachable");
  };

  const expectUnavailable = ({ status, body }: Awaited<ReturnType<typeof read>>) => {
    expect(status).toBe(503);
    expect(body.error).toMatchObject({ code: "SERVICE_UNAVAILABLE", retryable: true });
    expect(body).not.toHaveProperty("items");
  };

  it("returns 503 from the list and the detail when ratings cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setReviewProjectionsForTest({ getAggregateRatings: broken });
    expectUnavailable(await list());
    expectUnavailable(await list("sort=-rating"));
    expectUnavailable(await detail(drinks["Detail Sour"]!));
    expect(warn.mock.calls.join()).not.toContain("SELECT");
    warn.mockRestore();
  });

  it("returns 503 to a Co-Host when the total count cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setReviewProjectionsForTest({
      getCocktailTotalReviewCount: async (executor) => broken(undefined, executor),
    });
    expectUnavailable(await detail(drinks["Detail Sour"]!, { cookie: await session(users.host) }));
    expect((await detail(drinks["Detail Sour"]!)).status).toBe(200);
    warn.mockRestore();
  });
});

describe("T15 ingredients, bottles and authentication", () => {
  it("sends bottles as null unless asked for", async () => {
    const without = await ingredientList();
    expect(names(without.body)).toEqual(["Campari", "Gin", "Lime Juice", "Rum", "Tonic", "Vodka"]);
    for (const item of without.body.items) expect(item.bottles).toBeNull();
    expect(without.body.items[1]).toMatchObject({
      stockMode: "bottle_derived",
      inStock: true,
      directInStock: false,
      bottleCount: 3,
      inStockBottleCount: 2,
      referencingCocktailCount: 4,
    });

    const { body } = await ingredientList("includeBottles=true");
    expect(body.items[0].bottles).toEqual([]);
    expect(body.items[1].bottles.map((b: { brandName: string }) => b.brandName)).toEqual([
      "Beefeater 24",
      "Beefeater London Dry",
      "Empress 1908",
    ]);
    expect(body.items[1].bottles[2]).toMatchObject({ pinnedCocktailCount: 2, inStock: true, note: null });
  });

  it("filters and sorts ingredients", async () => {
    const found = async (query: string) => names((await ingredientList(query)).body);
    expect(await found("q=goose")).toEqual(["Vodka"]);
    expect(await found("q=juic")).toEqual(["Lime Juice"]);
    expect(await found("category=%20Juice&category=MIXER")).toEqual(["Lime Juice", "Tonic"]);
    expect(await found("inStock=false")).toEqual(["Tonic"]);
    expect(await found("inStock=true&category=spirit&sort=-name")).toEqual(["Vodka", "Rum", "Gin"]);
    expect((await found("sort=category"))[0]).toBe("Lime Juice");
    expect(await found("sort=-updatedAt")).toEqual([...INGREDIENTS_BY_UPDATED].reverse());
    expect((await ingredientList("sort=-updatedAt&limit=2")).body.pagination).toMatchObject({
      total: 6,
      hasMore: true,
    });
    for (const [query, field] of [
      ["category=wine", "category"],
      ["category=%00", "category"],
      ["includeBottles=1", "includeBottles"],
      ["inStock=foo", "inStock"],
      ["sort=rating", "sort"],
      ["q=%00", "q"],
    ]) {
      const { status, body } = await ingredientList(query);
      expect([query, status, body.error.details.fields[0].field]).toEqual([query, 422, field]);
    }
  });

  it("always sends bottles on a single ingredient", async () => {
    const gin = await ingredientDetail(ingredients["Gin"]!);
    expect(gin.body.bottles).toHaveLength(3);
    expect(gin.body).toMatchObject({ name: "Gin", bottleCount: 3, referencingCocktailCount: 4 });
    expect((await ingredientDetail(ingredients["Tonic"]!)).body.bottles).toEqual([]);
    expect((await ingredientDetail(MISSING)).status).toBe(404);
    expect((await ingredientDetail("x")).status).toBe(400);
  });

  it("lists and filters bottles", async () => {
    const brands = async (query: string) =>
      (await bottleList(query)).body.items.map((b: { brandName: string }) => b.brandName);
    expect(await brands("q=beefeater")).toEqual(["Beefeater 24", "Beefeater London Dry"]);
    expect(await brands("q=corn")).toEqual(["Tito's"]);
    expect(await brands("q=a_b")).toEqual(["Cask a_b"]);
    expect(await brands(`ingredientId=${ingredients["Vodka"]}&inStock=false`)).toEqual(["Tito's"]);
    expect(await brands(`ingredientId=${ingredients["Vodka"]}&sort=-brandName`)).toEqual(["Tito's", "Grey Goose"]);
    expect(await brands("sort=-updatedAt")).toEqual([...BOTTLES_BY_UPDATED].reverse());

    const { body } = await bottleList("q=Goose");
    expect(body.items[0]).toMatchObject({
      id: bottles["Grey Goose"],
      ingredientId: ingredients["Vodka"],
      ingredientName: "Vodka",
      ingredientCategory: "spirit",
      note: "wheat-based",
      pinnedCocktailCount: 1,
    });
    expect((await bottleList(`ingredientId=${MISSING}`)).body.pagination.total).toBe(0);
    expect((await bottleList("ingredientId=zzz")).status).toBe(422);
    expect((await bottleList("q=%00")).status).toBe(422);
  });

  it("authenticates before validating or looking anything up", async () => {
    const [live, revoked] = [await displayCookie(), await displayCookie(new Date())];
    const routes = [
      (c: Credentials) => list("limit=0", c),
      (c: Credentials) => detail(MISSING, c),
      (c: Credentials) => detail("bad", c),
      (c: Credentials) => ingredientList("", c),
      (c: Credentials) => ingredientDetail(MISSING, c),
      (c: Credentials) => bottleList("", c),
    ];
    for (const route of routes) {
      const anonymous = await route({});
      expect([anonymous.status, anonymous.body.error.code]).toEqual([401, "AUTH_REQUIRED"]);

      const active = await route({ cookie: live });
      expect([active.status, active.body.error.code]).toEqual([403, "FORBIDDEN_SCOPE"]);
      expect(active.cookies).toEqual([]);

      const dead = await route({ cookie: revoked });
      expect([dead.status, dead.body.error.code]).toEqual([401, "DISPLAY_SESSION_REVOKED"]);
      expect(dead.cookies.join()).toContain("hb_display=;");
    }
  });

  it("forwards stale-cookie clears on success", async () => {
    const { status, cookies } = await bottleList("", { cookie: `hb_identity=stale; ${await guestPass()}` });
    expect(status).toBe(200);
    expect(cookies.join()).toContain("hb_identity=;");
  });

  it("publishes all five routes in the OpenAPI document", () => {
    const paths = buildOpenApiDocument().paths!;
    for (const path of ["cocktails", "cocktails/{cocktailId}", "ingredients", "ingredients/{ingredientId}", "bottles"]) {
      const operation = paths[`/api/v1/${path}`]?.get;
      expect(Object.keys(operation?.responses ?? {})).toEqual(expect.arrayContaining(["200", "401", "403", "429", "503"]));
    }
  });
});
