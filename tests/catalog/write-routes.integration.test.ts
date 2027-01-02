// VER-004 T16-T21 and the DELETE clause of T14, on PostgreSQL 18 with LocalFs (STR-021).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { DELETE as bottleDeleteRoute, PATCH as bottlePatchRoute } from "@/app/api/v1/bottles/[bottleId]/route";
import { PUT as bottleStockRoute } from "@/app/api/v1/bottles/[bottleId]/stock/route";
import {
  DELETE as cocktailDeleteRoute,
  PATCH as cocktailPatchRoute,
  PUT as cocktailPutRoute,
} from "@/app/api/v1/cocktails/[cocktailId]/route";
import { POST as cocktailPostRoute } from "@/app/api/v1/cocktails/route";
import { POST as bottlePostRoute } from "@/app/api/v1/ingredients/[ingredientId]/bottles/route";
import {
  DELETE as ingredientDeleteRoute,
  PATCH as ingredientPatchRoute,
} from "@/app/api/v1/ingredients/[ingredientId]/route";
import { PUT as ingredientStockRoute } from "@/app/api/v1/ingredients/[ingredientId]/stock/route";
import { POST as ingredientPostRoute } from "@/app/api/v1/ingredients/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { getMediaBlobStore, resetMediaBlobStoreForTest } from "@/lib/media/blob-store";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { setCatalogWriteAdaptersForTest } from "@/modules/catalog/write-service";
import { buildCocktailPhotoKeys } from "@/modules/media/photo-pipeline";
import { getCocktailTotalReviewCount } from "@/modules/reviews/projections";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;
const MISSING = "01941f2a-0000-7000-8000-00000000dead";
const LONG_AGO = new Date(Date.UTC(2026, 0, 1));

let database: EphemeralDb;
let mediaDir: string;
let host: Record<string, string>;
const hostId = uuidv7();

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

type Headers_ = Record<string, string>;
type Route = (request: Request, context: { params: Promise<never> }) => Promise<Response>;

interface Options {
  params?: Record<string, string>;
  query?: string;
  headers?: Headers_;
  /** An object is sent as JSON; a string is sent as is. */
  body?: unknown;
}

async function call(route: unknown, method: string, options: Options = {}) {
  const { params = {}, query = "", headers = host, body } = options;
  const path = `/api/v1/test/${Object.values(params).join("/")}`;
  const request = new Request(`${ORIGIN}${path}${query}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await (route as Route)(request, { params: Promise.resolve(params) as Promise<never> });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(response.headers.get("x-request-id")).toMatch(/^req_/);
  const json = JSON.parse(await response.text());
  return { status: response.status, headers: response.headers, body: json, error: json.error };
}

const postCocktail = (body: unknown, headers: Headers_ = host) =>
  call(cocktailPostRoute, "POST", { body, headers });
const putCocktail = (cocktailId: string, body: unknown, headers: Headers_ = host) =>
  call(cocktailPutRoute, "PUT", { params: { cocktailId }, body, headers });
const patchCocktail = (cocktailId: string, body: unknown, headers: Headers_ = host) =>
  call(cocktailPatchRoute, "PATCH", { params: { cocktailId }, body, headers });
const deleteCocktail = (cocktailId: string, query = "", headers: Headers_ = host) =>
  call(cocktailDeleteRoute, "DELETE", { params: { cocktailId }, query, headers });
const postIngredient = (body: unknown, headers: Headers_ = host) =>
  call(ingredientPostRoute, "POST", { body, headers });
const patchIngredient = (ingredientId: string, body: unknown) =>
  call(ingredientPatchRoute, "PATCH", { params: { ingredientId }, body });
const stockIngredient = (ingredientId: string, inStock: boolean) =>
  call(ingredientStockRoute, "PUT", { params: { ingredientId }, body: { inStock } });
const deleteIngredient = (ingredientId: string) =>
  call(ingredientDeleteRoute, "DELETE", { params: { ingredientId } });
const postBottle = (ingredientId: string, body: unknown, headers: Headers_ = host) =>
  call(bottlePostRoute, "POST", { params: { ingredientId }, body, headers });
const patchBottle = (bottleId: string, body: unknown) =>
  call(bottlePatchRoute, "PATCH", { params: { bottleId }, body });
const stockBottle = (bottleId: string, inStock: boolean) =>
  call(bottleStockRoute, "PUT", { params: { bottleId }, body: { inStock } });
const deleteBottle = (bottleId: string) => call(bottleDeleteRoute, "DELETE", { params: { bottleId } });

// ---------------------------------------------------------------------------
// Seeds
// ---------------------------------------------------------------------------

let serial = 0;
const unique = (label: string) => `${label} ${++serial}`;

async function ingredient(directInStock = true) {
  const id = uuidv7();
  await getDb()
    .insert(schema.canonicalIngredients)
    .values({ id, name: unique("Ingredient"), category: "spirit", directInStock, updatedAt: LONG_AGO });
  return id;
}

async function bottle(ingredientId: string, inStock = true) {
  const id = uuidv7();
  await getDb()
    .insert(schema.stockedBottles)
    .values({ id, ingredientId, brandName: unique("Brand"), inStock, updatedAt: LONG_AGO });
  return id;
}

const item = (ingredientId: string, extra: Record<string, unknown> = {}) => ({
  ingredientId,
  quantity: 1.5,
  unit: "oz",
  displayOrder: 0,
  ...extra,
});

const recipe = (ingredientId: string, extra: Record<string, unknown> = {}) => ({
  name: unique("Cocktail"),
  preparationSteps: ["Stir"],
  recipeItems: [item(ingredientId)],
  ...extra,
});

async function cocktail(ingredientId: string, pinnedBottleId: string | null = null) {
  const id = uuidv7();
  await getDb()
    .insert(schema.cocktails)
    .values({ id, name: unique("Cocktail"), preparationSteps: ["Stir"], updatedAt: LONG_AGO });
  await getDb()
    .insert(schema.recipeItems)
    .values({ id: uuidv7(), cocktailId: id, ingredientId, pinnedBottleId, quantity: "1", unit: "oz", displayOrder: 0 });
  return id;
}

async function guest() {
  const id = uuidv7();
  await getDb()
    .insert(schema.userProfiles)
    .values({ id, googleSub: `sub-${id}`, displayName: "guest", verifiedEmail: `${id}@example.com` });
  return id;
}

async function review(cocktailId: string, visibility: "visible" | "hidden" = "visible") {
  await getDb()
    .insert(schema.reviews)
    .values({ id: uuidv7(), cocktailId, authorUserId: await guest(), ratingHalfStars: 8, visibility });
}

async function photo(cocktailId: string, displayOrder: number) {
  const id = uuidv7();
  await getDb().insert(schema.cocktailPhotos).values({
    id,
    cocktailId,
    isHero: displayOrder === 0,
    displayOrder,
    thumbWidth: 1,
    thumbHeight: 1,
    thumbByteSize: 1,
    detailWidth: 1,
    detailHeight: 1,
    detailByteSize: 1,
    displayWidth: 1,
    displayHeight: 1,
    displayByteSize: 1,
  });
  const keys = Object.values(buildCocktailPhotoKeys(cocktailId, id));
  for (const key of keys) await getMediaBlobStore().put({ key, body: Buffer.from("x"), contentType: "image/webp" });
  return keys;
}

async function countRows(table: string, column: string, id: string): Promise<number> {
  const { rows } = await getDb().execute<{ total: number }>(
    sql`SELECT COUNT(*)::int AS total FROM ${sql.identifier(table)} WHERE ${sql.identifier(column)} = ${id}`,
  );
  return rows[0]!.total;
}

const cocktailRow = async (id: string) =>
  (await getDb().select().from(schema.cocktails).where(eq(schema.cocktails.id, id)))[0];
const ingredientRow = async (id: string) =>
  (await getDb().select().from(schema.canonicalIngredients).where(eq(schema.canonicalIngredients.id, id)))[0]!;

const outboxKeys = async () => (await getDb().select().from(schema.mediaDeletionOutbox)).map((row) => row.objectKey);

async function bearer(scope: "read" | "write" | "admin"): Promise<Headers_> {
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

/** A second PostgreSQL connection, outside the application pool. */
async function secondConnection<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Resolves once some backend of this database is blocked on a lock. */
async function someoneWaitsForALock() {
  await vi.waitFor(
    async () => {
      const { rows } = await secondConnection((client) =>
        client.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        ),
      );
      expect(rows.length).toBeGreaterThan(0);
    },
    { timeout: 2_000, interval: 20 },
  );
}

beforeAll(async () => {
  database = await createMigratedDb("ver004_write_routes");
  mediaDir = await mkdtemp(join(tmpdir(), "ver004-write-"));
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "55".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    COHOST_ALLOWLIST: HOST_EMAIL,
    COHOST_SESSION_GENERATION: "1",
    API_TOKEN_GENERATION: "1",
    MEDIA_STORE_MODE: "local",
    LOCAL_MEDIA_DIR: mediaDir,
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  resetMediaBlobStoreForTest();
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());

  await getDb()
    .insert(schema.userProfiles)
    .values({ id: hostId, googleSub: "sub-host", displayName: "Host", verifiedEmail: HOST_EMAIL });
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.userSessions)
    .values({
      id: uuidv7(),
      userProfileId: hostId,
      tokenHash: sha256Bytes(raw),
      deploymentGen: "1",
      expiresAt: new Date(Date.now() + DAY),
    });
  host = { cookie: `hb_identity=${raw}`, origin: ORIGIN };
});

afterEach(() => setCatalogWriteAdaptersForTest());

afterAll(async () => {
  await closeDb();
  await database.drop();
  await rm(mediaDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  resetEnvForTest();
  resetMediaBlobStoreForTest();
});

const fieldsOf = (result: { error: { details: { fields: Array<{ field: string }> } } }) =>
  result.error.details.fields.map((entry) => entry.field);

// ---------------------------------------------------------------------------

describe("T16 create, replace and patch Cocktails", () => {
  it("creates with 201, normalizes text, and replays the same Idempotency-Key", async () => {
    const gin = await ingredient();
    const body = recipe(gin, {
      name: "  Gin Stir\t",
      description: " \n ",
      baseSpirit: " GIN ",
      flavorProfiles: ["Citrus", "citrus ", "Dry"],
      recipeItems: [item(gin, { quantity: null, unit: " To Taste " })],
    });
    const headers = { ...host, "idempotency-key": "create-cocktail-1" };
    const first = await postCocktail(body, headers);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      name: "Gin Stir",
      description: null,
      baseSpirit: "gin",
      flavorProfiles: ["citrus", "dry"],
      tags: [],
      isMakeable: true,
      totalReviewCount: 0,
    });
    expect(first.body.recipeItems[0]).toMatchObject({ quantity: null, unit: "To Taste", isRequired: true });

    const replay = await postCocktail(body, headers);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(await countRows("cocktails", "name", "Gin Stir")).toBe(1);

    const mismatch = await postCocktail({ ...body, name: "Other" }, headers);
    expect([mismatch.status, mismatch.error.code]).toEqual([409, "IDEMPOTENCY_KEY_CONFLICT"]);
  });

  it("omits totalReviewCount for a write token and sends it to an admin token", async () => {
    const gin = await ingredient();
    const write = await postCocktail(recipe(gin), await bearer("write"));
    expect(write.status).toBe(201);
    expect(write.body).not.toHaveProperty("totalReviewCount");
    expect(write.headers.get("x-ratelimit-limit")).not.toBeNull();
    const admin = await postCocktail(recipe(gin), await bearer("admin"));
    expect(admin.body.totalReviewCount).toBe(0);
  });

  it("rejects a case-insensitive duplicate name with 409", async () => {
    const gin = await ingredient();
    await postCocktail(recipe(gin, { name: "Negroni" }));
    const duplicate = await postCocktail(recipe(gin, { name: " negroni " }));
    expect([duplicate.status, duplicate.error.code]).toEqual([409, "DUPLICATE_RESOURCE"]);
    const other = await cocktail(gin);
    const renamed = await patchCocktail(other, { name: "NEGRONI" });
    expect([renamed.status, renamed.error.code]).toEqual([409, "DUPLICATE_RESOURCE"]);
  });

  it("returns 422 with field names for invalid recipes, writing nothing", async () => {
    const gin = await ingredient();
    const vodka = await ingredient();
    const vodkaBottle = await bottle(vodka);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ recipeItems: [] }, "recipeItems"],
      [{ recipeItems: Array.from({ length: 51 }, () => item(gin)) }, "recipeItems"],
      [{ preparationSteps: [] }, "preparationSteps"],
      [{ name: "\t\n " }, "name"],
      [{ name: "a\u0000b" }, "name"],
      [{ recipeItems: [item(gin, { pinnedBottleId: vodkaBottle })] }, "recipeItems[0].pinnedBottleId"],
      [{ recipeItems: [item(gin, { pinnedBottleId: MISSING })] }, "recipeItems[0].pinnedBottleId"],
      [{ recipeItems: [item(gin), item(MISSING)] }, "recipeItems[1].ingredientId"],
      [{ recipeItems: [item(gin, { quantity: null })] }, "recipeItems[0].quantity"],
      [{ recipeItems: [item(gin, { quantity: 0.0004 })] }, "recipeItems[0].quantity"],
      [{ recipeItems: [item(gin, { quantity: 10_000 })] }, "recipeItems[0].quantity"],
      [{ recipeItems: [item(gin, { displayOrder: 3_000_000_000 })] }, "recipeItems[0].displayOrder"],
    ];
    for (const [change, field] of cases) {
      const body = recipe(gin, change);
      const result = await postCocktail(body);
      expect([result.status, result.error?.code], field).toEqual([422, "VALIDATION_ERROR"]);
      expect(fieldsOf(result)).toContain(field);
      if (!String(body.name).includes("\u0000")) expect(await countRows("cocktails", "name", String(body.name))).toBe(0);
    }
  });

  it("rejects an unpaired surrogate but keeps paired emoji", async () => {
    const gin = await ingredient();
    for (const name of ["a\ud800", "\udc00b"]) {
      const result = await postCocktail(recipe(gin, { name }));
      expect([result.status, result.error?.code]).toEqual([422, "VALIDATION_ERROR"]);
      expect(fieldsOf(result)).toEqual(["name"]);
    }
    const paired = await postCocktail(recipe(gin, { name: "Sour \u{1F378}" }));
    expect(paired.status).toBe(201);
    expect(paired.body.name).toBe("Sour \u{1F378}");
  });

  it("rejects more than 3 decimal places on POST, PUT and PATCH, keeping the stored amount", async () => {
    const gin = await ingredient();
    const created = await postCocktail(recipe(gin));
    const recipeItems = (quantity: number) => [item(gin, { quantity })];
    for (const quantity of [1.2345, 1.23456, 0.0015]) {
      const body = recipe(gin, { recipeItems: recipeItems(quantity) });
      const results = [
        await postCocktail(body),
        await putCocktail(created.body.id, body),
        await patchCocktail(created.body.id, { recipeItems: recipeItems(quantity) }),
      ];
      for (const result of results) {
        expect([result.status, result.error?.code], String(quantity)).toEqual([422, "VALIDATION_ERROR"]);
        expect(result.error.details.fields).toContainEqual(
          expect.objectContaining({
            field: "recipeItems[0].quantity",
            message: "must have at most 3 decimal places",
          }),
        );
      }
      expect(await countRows("cocktails", "name", String(body.name))).toBe(0);
    }
    const stored = await getDb().select().from(schema.recipeItems).where(eq(schema.recipeItems.cocktailId, created.body.id));
    expect(stored.map((row) => Number(row.quantity))).toEqual([created.body.recipeItems[0].quantity]);
  });

  it("stores 3-decimal amounts that floating point cannot hold exactly", async () => {
    const gin = await ingredient();
    for (const quantity of [0.29, 1.005, 0.125]) {
      const result = await postCocktail(recipe(gin, { recipeItems: [item(gin, { quantity })] }));
      expect([result.status, result.body.recipeItems[0].quantity]).toEqual([201, quantity]);
    }
  });

  it("accepts the quantity bounds", async () => {
    const gin = await ingredient();
    const result = await postCocktail(
      recipe(gin, { recipeItems: [item(gin, { quantity: 0.001 }), item(gin, { quantity: 9999.999 })] }),
    );
    expect(result.status).toBe(201);
    const quantities = result.body.recipeItems.map((row: { quantity: number }) => row.quantity).sort();
    expect(quantities).toEqual([0.001, 9999.999]);
  });

  it.each(["ingredient", "pinned bottle"])("maps an FK race on a deleted %s to 422", async (target) => {
    const gin = await ingredient();
    const pinned = await bottle(gin);
    const lonely = await ingredient();
    setCatalogWriteAdaptersForTest({
      beforeRecipeInsert: () =>
        secondConnection(async (client) => {
          if (target === "ingredient") await client.query("DELETE FROM canonical_ingredients WHERE id = $1", [lonely]);
          else await client.query("DELETE FROM stocked_bottles WHERE id = $1", [pinned]);
        }),
    });
    const body = recipe(gin, {
      recipeItems: [target === "ingredient" ? item(lonely) : item(gin, { pinnedBottleId: pinned })],
    });
    const result = await postCocktail(body);
    expect([result.status, result.error.code]).toEqual([422, "VALIDATION_ERROR"]);
    expect(fieldsOf(result)).toEqual(["recipeItems"]);
    expect(await countRows("cocktails", "name", String(body.name))).toBe(0);
  });

  it("PUT replaces everything and PATCH only what it names, both bumping updatedAt", async () => {
    const gin = await ingredient();
    const rum = await ingredient();
    const created = await postCocktail(recipe(gin, { description: "Old", tags: ["a"] }));
    const id: string = created.body.id;
    const age = () => getDb().update(schema.cocktails).set({ updatedAt: LONG_AGO }).where(eq(schema.cocktails.id, id));
    await photo(id, 0);

    await age();
    const patched = await patchCocktail(id, { description: "New" });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ description: "New", tags: ["a"] });
    expect(patched.body.recipeItems[0].id).toBe(created.body.recipeItems[0].id);
    expect(patched.body.photos).toHaveLength(1);
    expect((await cocktailRow(id))!.updatedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());

    await age();
    const recipeOnly = await patchCocktail(id, { recipeItems: [item(rum)] });
    expect(recipeOnly.body.recipeItems).toHaveLength(1);
    expect(recipeOnly.body.recipeItems[0].ingredient.id).toBe(rum);
    expect((await cocktailRow(id))!.updatedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());

    await age();
    const replaced = await putCocktail(id, recipe(gin, { name: "Replaced" }));
    expect(replaced.status).toBe(200);
    expect(replaced.body).toMatchObject({ name: "Replaced", description: null, tags: [] });
    expect((await cocktailRow(id))!.updatedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());

    const empty = await patchCocktail(id, {});
    expect([empty.status, empty.error.code]).toEqual([422, "VALIDATION_ERROR"]);
    const missing = await patchCocktail(MISSING, { description: "x" });
    expect([missing.status, missing.error.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("answers 415, 400 and 403 before touching the catalog", async () => {
    const plain = await call(cocktailPostRoute, "POST", {
      body: "{}",
      headers: { ...host, "content-type": "text/plain" },
    });
    expect(plain.status).toBe(415);
    const broken = await postCocktail("{");
    expect(broken.status).toBe(400);
    const badId = await patchCocktail("nope", { description: "x" });
    expect(badId.status).toBe(400);
    const read = await postCocktail({}, await bearer("read"));
    expect([read.status, read.error.code]).toEqual([403, "API_TOKEN_INSUFFICIENT_SCOPE"]);

    const [policy] = await getDb().select().from(schema.guestAccessPolicy);
    const iat = Math.floor(Date.now() / 1000);
    const pass = signGuestPassToken({ v: 1, ep: policy!.accessEpoch, iat, exp: iat + 3600, src: "code" });
    const asGuest = await postCocktail({}, { cookie: `hb_guest_pass=${pass}`, origin: ORIGIN });
    expect([asGuest.status, asGuest.error.code]).toEqual([403, "FORBIDDEN_COHOST_REQUIRED"]);
  });
});

// ---------------------------------------------------------------------------

describe("T17 guarded Cocktail deletion", () => {
  async function seeded(reviewCount: number, photoCount = 2) {
    const id = await cocktail(await ingredient());
    const keys: string[] = [];
    for (let order = 0; order < photoCount; order++) keys.push(...(await photo(id, order)));
    for (let index = 0; index < reviewCount; index++) await review(id, index === 0 ? "hidden" : "visible");
    return { id, keys };
  }

  it("requires admin scope", async () => {
    const { id } = await seeded(0, 0);
    const denied = await deleteCocktail(id, "", await bearer("write"));
    expect([denied.status, denied.error.code]).toEqual([403, "API_TOKEN_INSUFFICIENT_SCOPE"]);
    expect(denied.error.details).toEqual({ requiredScope: "admin", actualScope: "write" });
    expect((await deleteCocktail(id, "", await bearer("admin"))).status).toBe(200);
    const again = await deleteCocktail(id);
    expect([again.status, again.error.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("logs the request ID when the review count cannot be read (#140)", async () => {
    const { id } = await seeded(0, 0);
    setCatalogWriteAdaptersForTest({
      getCocktailTotalReviewCount: async () => {
        throw new Error("unavailable");
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await deleteCocktail(id, "", { ...host, "x-request-id": "req_delete140" });
      expect(result.status).toBe(503);
      expect(warn.mock.calls.map(([line]) => JSON.parse(line as string))).toContainEqual(
        expect.objectContaining({ event: "review_projection_unavailable", requestId: "req_delete140" }),
      );
    } finally {
      warn.mockRestore();
      setCatalogWriteAdaptersForTest();
    }
  });

  it("validates query parameters", async () => {
    const { id } = await seeded(0, 0);
    for (const query of [
      "?confirmDeleteReviews=yes",
      "?confirmDeleteReviews=",
      "?expectedReviewCount=-1",
      "?expectedReviewCount=1.5",
      "?expectedReviewCount=a",
    ]) {
      const result = await deleteCocktail(id, query);
      expect([result.status, result.error.code], query).toEqual([422, "VALIDATION_ERROR"]);
    }
    expect(await cocktailRow(id)).toBeDefined();
  });

  it("refuses unconfirmed or stale deletes, then cascades a confirmed one", async () => {
    const { id, keys } = await seeded(2);
    await getDb().insert(schema.reviewHides).values({
      id: uuidv7(),
      cocktailId: id,
      authorUserId: await guest(),
      hiddenByActorType: "cohost",
    });
    await getDb().insert(schema.promotionCocktailOverrides).values({ cocktailId: id, overrideType: "excluded" });

    const unconfirmed = await deleteCocktail(id);
    expect([unconfirmed.status, unconfirmed.error.code]).toEqual([409, "CONFIRMATION_REQUIRED"]);
    expect(unconfirmed.error.details).toEqual({
      reviewCount: 2,
      photoCount: 2,
      confirmationParam: "confirmDeleteReviews=true",
      expectedReviewCountParam: "expectedReviewCount",
    });
    for (const query of ["?expectedReviewCount=0", "?confirmDeleteReviews=true&expectedReviewCount=1"]) {
      const stale = await deleteCocktail(id, query);
      expect([stale.status, stale.error.details.reviewCount]).toEqual([409, 2]);
    }
    expect(await countRows("reviews", "cocktail_id", id)).toBe(2);
    expect(await countRows("cocktail_photos", "cocktail_id", id)).toBe(2);
    expect((await outboxKeys()).filter((key) => keys.includes(key))).toEqual([]);

    const trigger = vi.fn();
    setCatalogWriteAdaptersForTest({ triggerOutboxDrain: trigger });
    const done = await deleteCocktail(id, "?confirmDeleteReviews=true&expectedReviewCount=2");
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ id, deleted: true, deletedReviewCount: 2, deletedPhotoCount: 2 });
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(await cocktailRow(id)).toBeUndefined();
    for (const table of ["recipe_items", "cocktail_photos", "reviews", "review_hides", "promotion_cocktail_overrides"]) {
      expect(await countRows(table, "cocktail_id", id), table).toBe(0);
    }
    expect(keys).toHaveLength(6);
    expect((await outboxKeys()).filter((key) => keys.includes(key)).sort()).toEqual([...keys].sort());

    const { drainMediaDeletionOutbox } = await import("@/modules/media/outbox");
    await drainMediaDeletionOutbox();
    for (const key of keys) expect(await getMediaBlobStore().getStream(key)).toBeNull();
  });

  it("drains the blobs through the real post-commit trigger", async () => {
    const { id, keys } = await seeded(0, 1);
    expect((await deleteCocktail(id)).status).toBe(200);
    await vi.waitFor(async () => {
      expect((await outboxKeys()).filter((key) => keys.includes(key))).toEqual([]);
    });
    for (const key of keys) expect(await getMediaBlobStore().getStream(key)).toBeNull();
  });

  it("lets an admin confirm without expectedReviewCount", async () => {
    const { id } = await seeded(3, 0);
    const done = await deleteCocktail(id, "?confirmDeleteReviews=true", await bearer("admin"));
    expect(done.body).toMatchObject({ deleted: true, deletedReviewCount: 3, deletedPhotoCount: 0 });
  });

  const INSERT_REVIEW =
    "INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars) VALUES ($1, $2, $3, 8)";

  it("sees a Review that commits first and returns 409", async () => {
    const { id } = await seeded(0, 1);
    const author = await guest();
    const result = await secondConnection(async (client) => {
      await client.query("BEGIN");
      await client.query(INSERT_REVIEW, [uuidv7(), id, author]);
      const pending = deleteCocktail(id, "?expectedReviewCount=0");
      await someoneWaitsForALock();
      await client.query("COMMIT");
      return pending;
    });
    expect([result.status, result.error.code]).toEqual([409, "CONFIRMATION_REQUIRED"]);
    expect(result.error.details.reviewCount).toBe(1);
    expect(await cocktailRow(id)).toBeDefined();
    expect(await countRows("reviews", "cocktail_id", id)).toBe(1);
    expect(await countRows("cocktail_photos", "cocktail_id", id)).toBe(1);
  });

  it("makes a Review insert fail with 23503 when the delete commits first", async () => {
    const { id } = await seeded(0, 0);
    const author = await guest();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    setCatalogWriteAdaptersForTest({
      getCocktailTotalReviewCount: async (tx, cocktailId) => {
        const total = await getCocktailTotalReviewCount(tx, cocktailId);
        locked();
        await gate;
        return total;
      },
    });
    const pending = deleteCocktail(id, "?expectedReviewCount=0");
    await holding;
    await secondConnection(async (client) => {
      const insert = client.query(INSERT_REVIEW, [uuidv7(), id, author]).then(
        () => null,
        (error: { code?: string }) => error.code,
      );
      await someoneWaitsForALock();
      release();
      expect((await pending).status).toBe(200);
      expect(await insert).toBe("23503");
    });
    expect(await countRows("reviews", "cocktail_id", id)).toBe(0);
  });

  it("T14: fails closed with 503 and removes nothing when the Review count fails", async () => {
    const { id, keys } = await seeded(1);
    setCatalogWriteAdaptersForTest({
      getCocktailTotalReviewCount: () => Promise.reject(new Error("review store down")),
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await deleteCocktail(id, "?confirmDeleteReviews=true");
    expect([result.status, result.error.code, result.error.retryable]).toEqual([503, "SERVICE_UNAVAILABLE", true]);
    expect(await cocktailRow(id)).toBeDefined();
    expect(await countRows("recipe_items", "cocktail_id", id)).toBe(1);
    expect(await countRows("cocktail_photos", "cocktail_id", id)).toBe(2);
    expect(await countRows("reviews", "cocktail_id", id)).toBe(1);
    expect((await outboxKeys()).filter((key) => keys.includes(key))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe("T18 direct stock and Ingredient edits", () => {
  it("creates an Ingredient and replays it", async () => {
    const name = unique("Aperitif");
    const headers = { ...host, "idempotency-key": "create-ingredient-1" };
    const first = await postIngredient({ name: ` ${name} `, category: "liqueur" }, headers);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      name,
      category: "liqueur",
      stockMode: "direct",
      directInStock: false,
      inStock: false,
      bottleCount: 0,
      bottles: [],
    });
    expect((await postIngredient({ name: ` ${name} `, category: "liqueur" }, headers)).body).toEqual(first.body);
    const mismatch = await postIngredient({ name, category: "spirit" }, headers);
    expect(mismatch.error.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    const duplicate = await postIngredient({ name: name.toUpperCase(), category: "spirit" });
    expect([duplicate.status, duplicate.error.code]).toEqual([409, "DUPLICATE_RESOURCE"]);
    expect((await postIngredient({ name: "\t", category: "spirit" })).status).toBe(422);
    expect((await postIngredient({ name: unique("X"), category: "beer" })).status).toBe(422);
  });

  it("toggles direct stock with an accurate affected count while there are no bottles", async () => {
    const gin = await ingredient(false);
    const out = await ingredient(false);
    await cocktail(gin);
    await cocktail(gin);
    const blocked = await cocktail(gin);
    await getDb()
      .insert(schema.recipeItems)
      .values({ id: uuidv7(), cocktailId: blocked, ingredientId: out, quantity: "1", unit: "oz", displayOrder: 1 });

    const on = await stockIngredient(gin, true);
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ inStock: true, affectedMakeableCocktailCount: 2 });
    expect((await ingredientRow(gin)).updatedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());
    expect((await stockIngredient(gin, true)).body.affectedMakeableCocktailCount).toBe(0);
    const off = await patchIngredient(gin, { inStock: false });
    expect(off.body).toMatchObject({ inStock: false, affectedMakeableCocktailCount: 2 });
    expect((await stockIngredient(MISSING, true)).status).toBe(404);
    expect((await patchIngredient(gin, {})).status).toBe(422);
  });

  it("rejects a direct toggle with bottles but allows name and category", async () => {
    const gin = await ingredient(false);
    await bottle(gin);
    for (const result of [await stockIngredient(gin, true), await patchIngredient(gin, { inStock: false })]) {
      expect([result.status, result.error.code]).toEqual([422, "VALIDATION_ERROR"]);
      expect(fieldsOf(result)).toEqual(["inStock"]);
    }
    const name = unique("Renamed");
    const renamed = await patchIngredient(gin, { name, category: "other" });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ name, category: "other", affectedMakeableCocktailCount: 0 });
    expect((await ingredientRow(gin)).updatedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());
  });
});

// ---------------------------------------------------------------------------

describe("T19 Stocked Bottles", () => {
  const touched = async (id: string) => (await ingredientRow(id)).updatedAt.getTime() > LONG_AGO.getTime();
  const age = (id: string) =>
    getDb()
      .update(schema.canonicalIngredients)
      .set({ updatedAt: LONG_AGO })
      .where(eq(schema.canonicalIngredients.id, id));

  it("flips the parent to bottle-derived on the first bottle and reports affected Cocktails", async () => {
    const gin = await ingredient(true);
    await cocktail(gin);
    const headers = { ...host, "idempotency-key": "create-bottle-1" };
    const body = { brandName: " Sipsmith ", inStock: false, note: " " };
    const first = await postBottle(gin, body, headers);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      bottle: { ingredientId: gin, brandName: "Sipsmith", inStock: false, note: null, pinnedCocktailCount: 0 },
      ingredient: { stockMode: "bottle_derived", inStock: false, bottleCount: 1, inStockBottleCount: 0 },
      affectedMakeableCocktailCount: 1,
    });
    expect((await ingredientRow(gin)).directInStock).toBe(false);
    expect(await touched(gin)).toBe(true);
    expect((await postBottle(gin, body, headers)).body).toEqual(first.body);
    expect((await postBottle(gin, { brandName: "Other" }, headers)).error.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    const duplicate = await postBottle(gin, { brandName: "SIPSMITH" });
    expect([duplicate.status, duplicate.error.code]).toEqual([409, "DUPLICATE_RESOURCE"]);
    expect((await postBottle(MISSING, { brandName: "x" })).status).toBe(404);

    const bottleId: string = first.body.bottle.id;
    await age(gin);
    const on = await stockBottle(bottleId, true);
    expect(on.body).toMatchObject({ ingredient: { inStock: true }, affectedMakeableCocktailCount: 1 });
    expect(await touched(gin)).toBe(true);
    await age(gin);
    const patched = await patchBottle(bottleId, { note: "juniper", inStock: false });
    expect(patched.body).toMatchObject({ bottle: { note: "juniper" }, affectedMakeableCocktailCount: 1 });
    expect(await touched(gin)).toBe(true);

    const second = await postBottle(gin, { brandName: "Plymouth" });
    expect(second.body.ingredient).toMatchObject({ bottleCount: 2, inStockBottleCount: 1 });
    const clash = await patchBottle(bottleId, { brandName: "plymouth" });
    expect([clash.status, clash.error.code]).toEqual([409, "DUPLICATE_RESOURCE"]);
  });

  it("refuses ingredientId and empty patches", async () => {
    const gin = await ingredient();
    const id = await bottle(gin);
    const moved = await patchBottle(id, { ingredientId: await ingredient() });
    expect([moved.status, moved.error.code]).toEqual([422, "VALIDATION_ERROR"]);
    expect(fieldsOf(moved)).toContain("ingredientId");
    expect((await patchBottle(id, {})).status).toBe(422);
    expect((await patchBottle(MISSING, { inStock: true })).status).toBe(404);
    expect((await stockBottle(MISSING, true)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------

describe("T20 concurrent last-bottle delete", () => {
  it("serializes on the ingredient and reverts to direct out of stock", async () => {
    for (let round = 0; round < 5; round++) {
      const vodka = await ingredient(true);
      const first = await bottle(vodka);
      const second = await bottle(vodka);
      const drink = await cocktail(vodka);

      const results = await Promise.all([deleteBottle(first), deleteBottle(second)]);
      expect(results.map((result) => result.status)).toEqual([200, 200]);
      const bodies = results
        .map((result) => result.body)
        .sort((a, b) => b.ingredient.bottleCount - a.ingredient.bottleCount);
      expect(bodies[0]).toMatchObject({ revertedToDirectOutOfStock: false, ingredient: { bottleCount: 1 } });
      expect(bodies[1]).toMatchObject({
        revertedToDirectOutOfStock: true,
        ingredient: { bottleCount: 0, stockMode: "direct", inStock: false },
      });
      expect((await ingredientRow(vodka)).directInStock).toBe(false);
      const detail = await patchCocktail(drink, { description: "check" });
      expect(detail.body.isMakeable).toBe(false);
    }
  });

  it("answers 404 to the loser of two deletes of one bottle", async () => {
    const id = await bottle(await ingredient());
    const results = await Promise.all([deleteBottle(id), deleteBottle(id)]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 404]);
  });
});

// ---------------------------------------------------------------------------

describe("T21 referential conflicts and CSRF", () => {
  it("lists referencing Cocktails on ingredient and bottle deletes", async () => {
    const gin = await ingredient();
    const pinned = await bottle(gin);
    const drink = await cocktail(gin, pinned);
    const named = { id: drink, name: (await cocktailRow(drink))!.name };

    const blockedIngredient = await deleteIngredient(gin);
    expect([blockedIngredient.status, blockedIngredient.error.code]).toEqual([409, "REFERENCE_CONFLICT"]);
    expect(blockedIngredient.error.details).toEqual({ referencingCocktails: [named], stockedBottleCount: 1 });
    const blockedBottle = await deleteBottle(pinned);
    expect([blockedBottle.status, blockedBottle.error.code]).toEqual([409, "REFERENCE_CONFLICT"]);
    expect(blockedBottle.error.details).toEqual({ referencingCocktails: [named] });

    const stocked = await ingredient();
    await bottle(stocked);
    expect((await deleteIngredient(stocked)).error.details).toEqual({
      referencingCocktails: [],
      stockedBottleCount: 1,
    });

    const free = await ingredient();
    expect((await deleteIngredient(free)).body).toEqual({ deletedIngredientId: free, deleted: true });
    expect((await deleteIngredient(free)).status).toBe(404);
  });

  it("returns 400 csrf_origin_mismatch for a foreign Origin on every mutation", async () => {
    const headers = { ...host, origin: "https://evil.example" };
    const params = { cocktailId: MISSING, ingredientId: MISSING, bottleId: MISSING };
    const mutations: Array<[unknown, string]> = [
      [cocktailPostRoute, "POST"],
      [cocktailPutRoute, "PUT"],
      [cocktailPatchRoute, "PATCH"],
      [cocktailDeleteRoute, "DELETE"],
      [ingredientPostRoute, "POST"],
      [ingredientPatchRoute, "PATCH"],
      [ingredientStockRoute, "PUT"],
      [ingredientDeleteRoute, "DELETE"],
      [bottlePostRoute, "POST"],
      [bottlePatchRoute, "PATCH"],
      [bottleStockRoute, "PUT"],
      [bottleDeleteRoute, "DELETE"],
    ];
    expect(mutations).toHaveLength(12);
    for (const [route, method] of mutations) {
      const result = await call(route, method, { params, headers, body: method === "DELETE" ? undefined : {} });
      expect([result.status, result.error.code]).toEqual([400, "BAD_REQUEST"]);
      expect(result.error.details).toEqual({ reason: "csrf_origin_mismatch" });
    }
  });
});

// ---------------------------------------------------------------------------

describe("OpenAPI", () => {
  it("registers all twelve mutations", () => {
    const paths = buildOpenApiDocument().paths as Record<string, Record<string, { description?: string }>>;
    const expected: Record<string, string[]> = {
      "/api/v1/cocktails": ["post"],
      "/api/v1/cocktails/{cocktailId}": ["put", "patch", "delete"],
      "/api/v1/ingredients": ["post"],
      "/api/v1/ingredients/{ingredientId}": ["patch", "delete"],
      "/api/v1/ingredients/{ingredientId}/stock": ["put"],
      "/api/v1/ingredients/{ingredientId}/bottles": ["post"],
      "/api/v1/bottles/{bottleId}": ["patch", "delete"],
      "/api/v1/bottles/{bottleId}/stock": ["put"],
    };
    for (const [path, methods] of Object.entries(expected)) {
      for (const method of methods) expect(paths[path]?.[method], `${method} ${path}`).toBeDefined();
    }
    expect(paths["/api/v1/cocktails/{cocktailId}"]!.delete!.description).toContain("admin");
    expect(JSON.stringify(paths["/api/v1/cocktails"])).toContain("Idempotency-Key");
  });
});

describe("unknown request body keys", () => {
  it("names the key on every Catalog write, writing nothing", async () => {
    const gin = await ingredient();
    const bottleId = await bottle(await ingredient());
    const drink = await cocktail(gin);
    const name = unique("Rejected");
    const nested = [item(gin, { preparationNotes: "typo" })];
    for (const [send, field] of [
      [() => postCocktail({ ...recipe(gin), name, tag: [] }), "tag"],
      [() => postCocktail({ ...recipe(gin), name, recipeItems: nested }), "recipeItems[0].preparationNotes"],
      [() => putCocktail(drink, { ...recipe(gin), name, id: drink }), "id"],
      [() => patchCocktail(drink, { name, descripton: "typo" }), "descripton"],
      [() => patchCocktail(drink, { recipeItems: nested }), "recipeItems[0].preparationNotes"],
      [() => postIngredient({ name, category: "spirit", instock: true }), "instock"],
      [() => patchIngredient(gin, { name, instock: true }), "instock"],
      [() => call(ingredientStockRoute, "PUT", { params: { ingredientId: gin }, body: { inStock: false, x: 1 } }), "x"],
      [() => postBottle(gin, { brandName: name, notes: "typo" }), "notes"],
      [() => call(bottleStockRoute, "PUT", { params: { bottleId }, body: { inStock: false, x: 1 } }), "x"],
    ] as const) {
      const result = await send();
      expect([result.status, result.error?.code], field).toEqual([422, "VALIDATION_ERROR"]);
      expect(fieldsOf(result)).toContain(field);
    }
    expect(await countRows("cocktails", "name", name)).toBe(0);
    expect(await countRows("canonical_ingredients", "name", name)).toBe(0);
    expect(await countRows("stocked_bottles", "brand_name", name)).toBe(0);
    expect((await ingredientRow(gin)).directInStock).toBe(true);
    expect((await cocktailRow(drink))!.updatedAt).toEqual(LONG_AGO);
  });
});
