// #351: catalog feature settings, the TV pin sync and the guest discovery read, against PostgreSQL 18.
import { asc, eq } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as featureRoute, PUT as putFeatureRoute } from "@/app/api/v1/catalog/feature/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes } from "@/modules/access/crypto";
import { getCatalogFeatureSettings, updateCatalogFeatureSettings } from "@/modules/catalog/feature-service";
import { getCatalogExportProjection } from "@/modules/catalog/projections";
import {
  getCatalogDiscovery,
  getGatePreviewMediaEligibility,
  getGateTeaser,
  setReviewProjectionsForTest,
} from "@/modules/catalog/read-service";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ORIGIN = "https://bar.example.test";
const HOST_EMAIL = "host@example.com";
const MISSING = "018f0000-0000-7000-8000-000000000000";

type Headers_ = Record<string, string>;
type Route = (request: Request) => Promise<Response>;

let database: EphemeralDb;
let host: Headers_;
let serial = 0;

async function send(route: Route, headers: Headers_, init: { method?: string; body?: string } = {}) {
  const response = await route(new Request(`${ORIGIN}/api/v1/catalog/feature`, { ...init, headers }));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const read = (headers: Headers_) => send(featureRoute, headers);
const update = (overrides: object = {}) => ({
  featuredCocktailId: null,
  featuredNote: null,
  showFavouritesShelf: true,
  ...overrides,
});
const put = (headers: Headers_, body: unknown) =>
  send(putFeatureRoute, { "content-type": "application/json", ...headers }, { method: "PUT", body: JSON.stringify(body) });

interface CocktailOptions {
  name?: string;
  inStock?: boolean;
  hero?: boolean;
}

async function cocktail({ name, inStock = true, hero = false }: CocktailOptions = {}) {
  const db = getDb();
  const id = uuidv7();
  const ingredientId = uuidv7();
  await db.insert(schema.cocktails).values({ id, name: name ?? `Cocktail ${++serial}`, preparationSteps: ["Stir"] });
  await db
    .insert(schema.canonicalIngredients)
    .values({ id: ingredientId, name: `Ingredient ${++serial}`, category: "other", directInStock: inStock });
  await db.insert(schema.recipeItems).values({ id: uuidv7(), cocktailId: id, ingredientId, unit: "top", displayOrder: 0 });
  if (hero) {
    await db.insert(schema.cocktailPhotos).values({
      id: uuidv7(),
      cocktailId: id,
      isHero: true,
      displayOrder: 0,
      thumbWidth: 320,
      thumbHeight: 213,
      thumbByteSize: 10,
      detailWidth: 1200,
      detailHeight: 800,
      detailByteSize: 10,
      displayWidth: 2048,
      displayHeight: 1365,
      displayByteSize: 10,
    });
  }
  return id;
}

async function session(email: string) {
  const id = uuidv7();
  await getDb()
    .insert(schema.userProfiles)
    .values({ id, googleSub: `sub-${id}`, displayName: "Riley", verifiedEmail: email });
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.userSessions)
    .values({
      id: uuidv7(),
      userProfileId: id,
      tokenHash: sha256Bytes(raw),
      deploymentGen: "1",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  return { id, cookie: `hb_identity=${raw}` };
}

/** One visible review per rating, each from its own author. */
async function rate(cocktailId: string, ...ratings: number[]) {
  for (const rating of ratings) {
    const author = await session(`guest${++serial}@example.com`);
    await getDb()
      .insert(schema.reviews)
      .values({ id: uuidv7(), cocktailId, authorUserId: author.id, ratingHalfStars: rating * 2 });
  }
}

async function bearer(scope: "read" | "write"): Promise<Headers_> {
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
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  return { authorization: `Bearer ${rawToken}` };
}

const pins = async () =>
  getDb()
    .select({
      cocktailId: schema.promotionCocktailOverrides.cocktailId,
      type: schema.promotionCocktailOverrides.overrideType,
      order: schema.promotionCocktailOverrides.pinOrder,
    })
    .from(schema.promotionCocktailOverrides)
    .orderBy(asc(schema.promotionCocktailOverrides.pinOrder), asc(schema.promotionCocktailOverrides.cocktailId));

const promotionUpdatedAt = async () => (await getDb().select().from(schema.promotionModeSettings))[0]!.updatedAt;

beforeAll(async () => {
  database = await createMigratedDb("catalog_feature");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "66".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    COHOST_ALLOWLIST: HOST_EMAIL,
    COHOST_SESSION_GENERATION: "1",
    API_TOKEN_GENERATION: "1",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());
  host = { cookie: (await session(HOST_EMAIL)).cookie, origin: ORIGIN };
}, 60_000);

afterAll(async () => {
  await closeDb();
  await database.drop();
  vi.unstubAllEnvs();
  resetEnvForTest();
});

beforeEach(async () => {
  const db = getDb();
  await db.delete(schema.reviews);
  await db.delete(schema.cocktails);
  await db.delete(schema.canonicalIngredients);
  await db
    .update(schema.catalogFeatureSettings)
    .set({ featuredCocktailId: null, featuredNote: null, showFavouritesShelf: true });
});

afterEach(() => setReviewProjectionsForTest());

describe("catalog_feature_settings", () => {
  it("is seeded by the migration and clears the feature when its cocktail is deleted", async () => {
    const id = await cocktail();
    await updateCatalogFeatureSettings("req_test", update({ featuredCocktailId: id, featuredNote: "Note" }));
    await getDb().delete(schema.cocktails).where(eq(schema.cocktails.id, id));
    const [row] = await getDb().select().from(schema.catalogFeatureSettings);
    expect(row).toMatchObject({ id: 1, featuredCocktailId: null, showFavouritesShelf: true });
    // The column keeps the orphaned note; neither read reports it.
    expect(row!.featuredNote).toBe("Note");
    expect((await read(host)).body).toMatchObject({ featuredCocktailId: null, featuredNote: null, featuredCocktail: null });
    expect((await getCatalogExportProjection(getDb())).catalogFeatureSettings).toMatchObject({
      featuredCocktailId: null,
      featuredNote: null,
    });
  });

  it("recreates a missing singleton row on read and write", async () => {
    await getDb().delete(schema.catalogFeatureSettings);
    expect(await getCatalogDiscovery()).toMatchObject({ mode: "none" });
    expect(await getCatalogFeatureSettings()).toMatchObject({ featuredCocktailId: null, showFavouritesShelf: true });
    expect(await getDb().select().from(schema.catalogFeatureSettings)).toHaveLength(1);
    await getDb().delete(schema.catalogFeatureSettings);
    await updateCatalogFeatureSettings("req_test", update({ showFavouritesShelf: false }));
    expect(await getDb().select().from(schema.catalogFeatureSettings)).toHaveLength(1);
  });

  it("rejects a second row and an over-long note", async () => {
    await expect(getDb().insert(schema.catalogFeatureSettings).values({ id: 2 })).rejects.toThrow();
    await expect(getDb().update(schema.catalogFeatureSettings).set({ featuredNote: "x".repeat(121) })).rejects.toThrow();
  });
});

describe("GET and PUT /api/v1/catalog/feature", () => {
  it("enforces Co-Host session or token scope", async () => {
    expect((await read({})).status).toBe(401);
    expect((await read({ cookie: (await session("visitor@example.com")).cookie })).status).toBe(403);
    expect((await read(host)).status).toBe(200);
    expect((await read(await bearer("read"))).status).toBe(200);
    const denied = await put(await bearer("read"), update());
    expect([denied.status, denied.body.error.code]).toEqual([403, "API_TOKEN_INSUFFICIENT_SCOPE"]);
    expect((await put(await bearer("write"), update())).status).toBe(200);
  });

  it("saves, normalizes and hydrates the feature", async () => {
    const id = await cocktail({ name: "Negroni", hero: true });
    const saved = await put(host, update({ featuredCocktailId: id.toUpperCase(), featuredNote: "  Stirred  " }));
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      featuredCocktailId: id,
      featuredNote: "Stirred",
      showFavouritesShelf: true,
      featuredCocktail: { id, name: "Negroni", isMakeable: true, hasHeroPhoto: true, isPinnedFirstOnTv: false },
    });
    expect(saved.body.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect((await read(host)).body).toEqual(saved.body);

    expect((await put(host, update({ featuredCocktailId: id, featuredNote: "   " }))).body.featuredNote).toBeNull();
    // Code points, not UTF-16 units.
    const long = "🍸".repeat(120);
    expect((await put(host, update({ featuredCocktailId: id, featuredNote: long }))).body.featuredNote).toBe(long);
    expect((await put(host, update({ featuredNote: "Orphan" }))).body.featuredNote).toBeNull();
  });

  it("reports an out-of-stock feature without a Hero Photo", async () => {
    const id = await cocktail({ inStock: false });
    const saved = await put(host, update({ featuredCocktailId: id }));
    expect(saved.body.featuredCocktail).toMatchObject({ isMakeable: false, hasHeroPhoto: false });
  });

  it.each([
    ["an over-long note", { featuredNote: "x".repeat(121) }, "featuredNote"],
    ["a NUL", { featuredNote: "a\u0000b" }, "featuredNote"],
    ["a lone surrogate", { featuredNote: "a\ud800b" }, "featuredNote"],
    ["an unknown cocktail", { featuredCocktailId: MISSING }, "featuredCocktailId"],
    ["an unknown cocktail to pin", { featuredCocktailId: MISSING, pinFirstOnTv: true }, "featuredCocktailId"],
    ["a pin without a cocktail", { pinFirstOnTv: true }, "pinFirstOnTv"],
    ["an unknown key", { extra: 1 }, ""],
    ["an omitted note", { featuredNote: undefined }, "featuredNote"],
    ["a missing shelf switch", { showFavouritesShelf: undefined }, "showFavouritesShelf"],
  ])("answers 422 to %s", async (_label, body, field) => {
    const result = await put(host, update(body));
    expect([result.status, result.body.error.code]).toEqual([422, "VALIDATION_ERROR"]);
    expect(result.body.error.details.fields[0].field).toBe(field);
  });

  it("refuses to pin a cocktail without a Hero Photo, changing nothing", async () => {
    const id = await cocktail();
    const before = await promotionUpdatedAt();
    const result = await put(host, update({ featuredCocktailId: id, pinFirstOnTv: true }));
    expect(result.body.error.details.fields[0]).toMatchObject({ field: "pinFirstOnTv", code: "no_hero_photo" });
    expect(await pins()).toEqual([]);
    expect(await promotionUpdatedAt()).toEqual(before);
    expect((await getCatalogFeatureSettings()).featuredCocktailId).toBeNull();
  });

  it("pins the feature first, renumbering the other pins", async () => {
    const [a, b, c, d] = [await cocktail(), await cocktail(), await cocktail({ hero: true }), await cocktail()];
    await getDb().insert(schema.promotionCocktailOverrides).values([
      { cocktailId: a, overrideType: "pinned", pinOrder: 3 },
      { cocktailId: b, overrideType: "pinned", pinOrder: 7 },
      { cocktailId: c, overrideType: "excluded", pinOrder: null },
      { cocktailId: d, overrideType: "excluded", pinOrder: null },
    ]);
    const before = await promotionUpdatedAt();
    const saved = await put(host, update({ featuredCocktailId: c, pinFirstOnTv: true }));
    expect(saved.body.featuredCocktail.isPinnedFirstOnTv).toBe(true);
    expect((await pins()).filter((row) => row.type === "pinned")).toEqual([
      { cocktailId: c, type: "pinned", order: 0 },
      { cocktailId: a, type: "pinned", order: 1 },
      { cocktailId: b, type: "pinned", order: 2 },
    ]);
    expect((await pins()).filter((row) => row.type === "excluded")).toEqual([
      { cocktailId: d, type: "excluded", order: null },
    ]);
    expect((await promotionUpdatedAt()).getTime()).toBeGreaterThan(before.getTime());

    // Already first: stays first, and a later feature that is pinned lower is not.
    await put(host, update({ featuredCocktailId: c, pinFirstOnTv: true }));
    expect((await pins()).filter((row) => row.type === "pinned").map((row) => row.cocktailId)).toEqual([c, a, b]);
    const lower = await put(host, update({ featuredCocktailId: b }));
    expect(lower.body.featuredCocktail.isPinnedFirstOnTv).toBe(false);
  });

  it("serializes concurrent pins", async () => {
    const ids = [await cocktail({ hero: true }), await cocktail({ hero: true }), await cocktail({ hero: true })];
    const results = await Promise.all(ids.map((id) => put(host, update({ featuredCocktailId: id, pinFirstOnTv: true }))));
    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    expect((await pins()).map((row) => row.order)).toEqual([0, 1, 2]);
  });
});

describe("getCatalogDiscovery", () => {
  const ids = (discovery: { cards: { id: string }[] }) => discovery.cards.map((card) => card.id);
  const feature = (featuredCocktailId: string | null, extra: object = {}) =>
    updateCatalogFeatureSettings("req_test", update({ featuredCocktailId, ...extra }));

  it("is empty with nothing featured and fewer than three favourites", async () => {
    await rate(await cocktail(), 5);
    await rate(await cocktail(), 4);
    await rate(await cocktail(), 3.5);
    expect(await getCatalogDiscovery()).toEqual({
      mode: "none",
      featuredCocktailId: null,
      featuredNote: null,
      cards: [],
    });
  });

  it("orders the shelf by rating, review count and name, over Makeable drinks only", async () => {
    const zed = await cocktail({ name: "Zed" });
    const amber = await cocktail({ name: "Amber" });
    const busy = await cocktail({ name: "Busy" });
    const top = await cocktail({ name: "Top" });
    const gone = await cocktail({ name: "Gone", inStock: false });
    await rate(zed, 4);
    await rate(amber, 4);
    await rate(busy, 4, 4);
    await rate(top, 5);
    await rate(gone, 5);
    await rate(await cocktail({ name: "Meh" }), 3.5);
    await cocktail({ name: "Unrated" });

    const discovery = await getCatalogDiscovery();
    expect(discovery).toMatchObject({ mode: "shelf", featuredCocktailId: null, featuredNote: null });
    expect(ids(discovery)).toEqual([top, busy, amber, zed]);
    expect(discovery.cards[0]).toMatchObject({ name: "Top", aggregateRating: { averageRating: 5, reviewCount: 1 } });
  });

  it("puts the feature first without repeating it, capped at eight cards", async () => {
    const rated: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = await cocktail({ name: `Drink ${i}` });
      await rate(id, 5);
      rated.push(id);
    }
    await feature(rated[3]!, { featuredNote: "Tonight" });
    const discovery = await getCatalogDiscovery();
    expect(discovery).toMatchObject({ mode: "shelf", featuredCocktailId: rated[3], featuredNote: "Tonight" });
    expect(ids(discovery)).toEqual([rated[3], ...rated.filter((_, i) => i !== 3).slice(0, 7)]);
  });

  it("spotlights the feature when the shelf is off or too short", async () => {
    const featured = await cocktail();
    await feature(featured);
    expect(await getCatalogDiscovery()).toMatchObject({ mode: "spotlight", featuredCocktailId: featured });

    for (let i = 0; i < 3; i++) await rate(await cocktail(), 5);
    expect((await getCatalogDiscovery()).mode).toBe("shelf");
    await feature(featured, { showFavouritesShelf: false });
    const discovery = await getCatalogDiscovery();
    expect(discovery.mode).toBe("spotlight");
    expect(ids(discovery)).toEqual([featured]);
    await feature(null, { showFavouritesShelf: false });
    expect((await getCatalogDiscovery()).mode).toBe("none");
  });

  it("hides an unmakeable feature and its note while keeping it saved", async () => {
    const featured = await cocktail({ inStock: false });
    await feature(featured, { featuredNote: "Soon" });
    expect(await getCatalogDiscovery()).toEqual({
      mode: "none",
      featuredCocktailId: null,
      featuredNote: null,
      cards: [],
    });
    expect((await getCatalogFeatureSettings()).featuredCocktailId).toBe(featured);
  });

  it("ignores hidden reviews and fails closed when reviews cannot be read", async () => {
    for (let i = 0; i < 3; i++) await rate(await cocktail(), 5);
    await getDb().update(schema.reviews).set({ visibility: "hidden" });
    expect((await getCatalogDiscovery()).mode).toBe("none");

    setReviewProjectionsForTest({
      getAggregateRatings: () => Promise.reject(Object.assign(new Error("boom"), { code: "XX000" })),
    });
    await expect(getCatalogDiscovery()).rejects.toMatchObject({ status: 503 });
  });
});

describe("coalesced gate reads (#315)", () => {
  it("resolves a teaser hero's thumb from the shared read, and nothing else", async () => {
    const featured = await cocktail({ hero: true });
    const other = await cocktail({ hero: true });
    await updateCatalogFeatureSettings("req_test", update({ featuredCocktailId: featured }));
    const photos = await getDb().select().from(schema.cocktailPhotos);
    const photoOf = (id: string) => photos.find((photo) => photo.cocktailId === id)!.id;

    const [teaser, eligible, hidden] = await Promise.all([
      getGateTeaser(),
      getGatePreviewMediaEligibility(photoOf(featured)),
      getGatePreviewMediaEligibility(photoOf(other)),
    ]);
    expect(teaser.cards.map((card) => card.heroPhoto?.id)).toEqual([photoOf(featured)]);
    expect(eligible).toEqual({
      photoId: photoOf(featured),
      cocktailId: featured,
      key: expect.any(String),
      byteSize: 10,
    });
    expect(hidden).toBeNull();
    expect(JSON.stringify(teaser)).not.toMatch(/byteSize|"key"/);

    // Nothing outlives the read.
    await updateCatalogFeatureSettings("req_test", update({ featuredCocktailId: other }));
    await expect(getGatePreviewMediaEligibility(photoOf(featured))).resolves.toBeNull();
  });
});
