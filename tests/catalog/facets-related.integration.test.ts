// #242: live disjunctive facet counts (GET /api/v1/cocktails/facets) and related Makeable cocktails.
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { GET as facetsRoute } from "@/app/api/v1/cocktails/facets/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { catalogFacets, cocktailCard } from "@/modules/catalog/openapi-catalog-read";
import {
  getCatalogFacetCounts,
  getRelatedMakeableCocktails,
  listCocktails,
  parseCocktailFacetsQuery,
  parseCocktailListQuery,
} from "@/modules/catalog/read-service";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const MISSING = "01941f2a-0000-7000-8000-00000000dead";

let database: EphemeralDb;
const ingredients: Record<string, string> = {};
const drinks: Record<string, string> = {};
const users = [uuidv7(), uuidv7()];
let bottleId: string;

async function ingredient(name: string, inStock: boolean) {
  const id = (ingredients[name] = uuidv7());
  await getDb().insert(schema.canonicalIngredients).values({ id, name, category: "other", directInStock: inStock });
}

async function cocktail(name: string, items: string[], extra: Partial<schema.NewCocktailRow> = {}) {
  const id = (drinks[name] = uuidv7());
  await getDb().insert(schema.cocktails).values({ id, name, preparationSteps: ["Stir"], ...extra });
  await getDb()
    .insert(schema.recipeItems)
    .values(
      items.map((item, displayOrder) => ({
        id: uuidv7(),
        cocktailId: id,
        ingredientId: ingredients[item]!,
        unit: "top",
        displayOrder,
      })),
    );
}

async function review(cocktailName: string, author: number, stars: number) {
  await getDb().insert(schema.reviews).values({
    id: uuidv7(),
    cocktailId: drinks[cocktailName]!,
    authorUserId: users[author]!,
    ratingHalfStars: stars * 2,
  });
}

beforeAll(async () => {
  database = await createMigratedDb("catalog_facets_related");
  vi.stubEnv("DATABASE_URL", database.url);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("APP_ORIGIN", ORIGIN);
  vi.stubEnv("APP_SIGNING_SECRET", "66".repeat(32));
  vi.stubEnv("GOOGLE_CLIENT_ID", "test-client");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-secret");
  vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-forwarded-for");
  vi.stubEnv("COHOST_ALLOWLIST", "cohost@example.com");
  vi.stubEnv("COHOST_SESSION_GENERATION", "1");
  vi.stubEnv("API_TOKEN_GENERATION", "1");
  resetEnvForTest();
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());

  for (const [index, id] of users.entries()) {
    await getDb()
      .insert(schema.userProfiles)
      .values({ id, googleSub: `sub-${index}`, displayName: `Guest ${index}`, verifiedEmail: `g${index}@example.com` });
  }
  for (const name of ["Gin", "Lime", "Syrup", "Soda", "Water", "Salt"]) await ingredient(name, true);
  await ingredient("Mezcal", false);
  bottleId = uuidv7();
  await getDb()
    .insert(schema.stockedBottles)
    .values({ id: bottleId, ingredientId: ingredients["Gin"]!, brandName: "Example Gin", inStock: true });

  await cocktail("Source", ["Gin", "Lime", "Syrup"], {
    baseSpirit: "gin",
    flavorProfiles: ["citrus", "sweet"],
    tags: ["classic", "sour"],
  });
  // Scores against Source are in the trailing comments.
  await cocktail("Base Only", ["Water"], { baseSpirit: "gin" }); // 4
  await cocktail("Flavors", ["Water"], { baseSpirit: "rum", flavorProfiles: ["citrus", "sweet"] }); // 4
  await cocktail("Tagged", ["Water"], { tags: ["classic"] }); // 1
  await cocktail("Lime Fizz", ["Lime", "Soda"]); // 1
  await cocktail("Twin", ["Gin", "Lime", "Syrup"], {
    baseSpirit: "gin",
    flavorProfiles: ["citrus"],
    tags: ["sour"],
  }); // 4 + 2 + 1 + 3 = 10
  await cocktail("Zebra", ["Salt"]); // 0
  await cocktail("apple", ["Salt"]); // 0
  await cocktail("Rated", ["Salt"]); // 0
  await cocktail("Out Of Reach", ["Gin", "Mezcal"], {
    baseSpirit: "mezcal",
    flavorProfiles: ["smoky", "citrus"],
    tags: ["classic"],
  });
  await review("Rated", 0, 3);
});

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

const facetsFor = (query: string) => getCatalogFacetCounts(parseCocktailFacetsQuery(new URLSearchParams(query)));
const counts = (facet: Array<{ value: string; count: number }>) => facet.map((f) => [f.value, f.count]);

describe("getCatalogFacetCounts", () => {
  it("counts every catalog value, Makeable only by default, zeros included", async () => {
    const result = catalogFacets.strict().parse(await facetsFor(""));
    expect(result).toMatchObject({ total: 9, makeableTotal: 9, allTotal: 10 });
    expect(counts(result.baseSpirits)).toEqual([["gin", 3], ["mezcal", 0], ["rum", 1]]);
    expect(counts(result.flavorProfiles)).toEqual([["citrus", 3], ["smoky", 0], ["sweet", 2]]);
    expect(counts(result.tags)).toEqual([["classic", 2], ["sour", 2]]);
  });

  it("clears only a group's own selection when counting that group", async () => {
    const result = await facetsFor("makeableOnly=false&baseSpirit=GIN&flavorProfile=citrus");
    expect(result).toMatchObject({ total: 2, makeableTotal: 2, allTotal: 2 });
    // Flavor citrus still applies; the gin selection does not.
    expect(counts(result.baseSpirits)).toEqual([["gin", 2], ["mezcal", 1], ["rum", 1]]);
    // Gin still applies; the citrus selection does not.
    expect(counts(result.flavorProfiles)).toEqual([["citrus", 2], ["smoky", 0], ["sweet", 1]]);
    // Both apply.
    expect(counts(result.tags)).toEqual([["classic", 1], ["sour", 2]]);
  });

  it("keeps a selected value that no cocktail has", async () => {
    const result = await facetsFor("baseSpirit=absinthe&tag=nothing");
    expect(result.total).toBe(0);
    expect(counts(result.baseSpirits)[0]).toEqual(["absinthe", 0]);
    expect(counts(result.tags)).toContainEqual(["nothing", 0]);
  });

  it.each([
    "",
    "q=lime",
    "brand=Example",
    `ingredientId=${MISSING}`,
    "tag=classic&makeableOnly=false",
    "baseSpirit=gin&baseSpirit=mezcal",
  ])("agrees with listCocktails for %j", async (query) => {
    const listed = async (extra: string) => {
      const params = new URLSearchParams(query);
      if (extra) params.set("makeableOnly", extra);
      return (await listCocktails(parseCocktailListQuery(params))).pagination.total;
    };
    expect(await facetsFor(query)).toMatchObject({
      total: await listed(""),
      makeableTotal: await listed("true"),
      allTotal: await listed("false"),
    });
  });

  it("applies bottleId", async () => {
    expect(await facetsFor(`bottleId=${bottleId}&makeableOnly=false`)).toMatchObject({ total: 3, makeableTotal: 2 });
  });
});

describe("GET /api/v1/cocktails/facets", () => {
  const call = (query: string, headers: Record<string, string>) =>
    facetsRoute(new Request(`${ORIGIN}/api/v1/cocktails/facets?${query}`, { headers }));

  async function guest() {
    const [policy] = await getDb().select().from(schema.guestAccessPolicy);
    const iat = Math.floor(Date.now() / 1000);
    const pass = signGuestPassToken({ v: 1, ep: policy!.accessEpoch, iat, exp: iat + 3600, src: "code" });
    return { cookie: `hb_guest_pass=${pass}` };
  }

  it("serves a Guest Pass and a read API Token, ignoring pagination and sort", async () => {
    const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
    await getDb().insert(schema.apiTokens).values({
      id: uuidv7(),
      tokenPrefix,
      tokenHash,
      label: "read script",
      scope: "read",
      deploymentGen: "1",
      createdByDisplayName: "Host",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    for (const headers of [await guest(), { authorization: `Bearer ${rawToken}` }]) {
      const response = await call("limit=0&sort=bogus&offset=-1", headers);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(catalogFacets.strict().parse(await response.json()).total).toBe(9);
    }
  });

  it("refuses anonymous and Promotion Display callers before validating", async () => {
    expect((await call("makeableOnly=x", {})).status).toBe(401);
    const raw = generateOpaqueToken();
    await getDb().insert(schema.promotionDisplaySessions).values({
      id: uuidv7(),
      tokenHash: sha256Bytes(raw),
      pairedByActorType: "cohost_browser",
      pairedByLabel: "Host",
    });
    expect((await call("", { cookie: `hb_display=${raw}` })).status).toBe(403);
  });

  it("answers 422 naming every invalid filter", async () => {
    const response = await call("makeableOnly=yes&bottleId=x&ingredientId=y&tag=%00", await guest());
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error.details.fields.map((f: { field: string }) => f.field)).toEqual([
      "makeableOnly",
      "bottleId",
      "ingredientId",
      "tag",
    ]);
  });

  it("is published with the filter parameters and response schemas", () => {
    const document = buildOpenApiDocument();
    const operation = document.paths!["/api/v1/cocktails/facets"]!.get!;
    expect((operation.parameters as Array<{ name: string }>).map((p) => p.name)).toEqual([
      "makeableOnly",
      "q",
      "brand",
      "bottleId",
      "ingredientId",
      "baseSpirit",
      "flavorProfile",
      "tag",
    ]);
    expect(Object.keys(operation.responses!)).toEqual(expect.arrayContaining(["200", "401", "403", "422", "429"]));
    expect(document.components!.schemas).toHaveProperty("CocktailFacetCount");
    expect(document.components!.schemas).toHaveProperty("CatalogFacetsResponse");
  });
});

describe("getRelatedMakeableCocktails", () => {
  const related = async (name: string, opts?: Parameters<typeof getRelatedMakeableCocktails>[1]) =>
    (await getRelatedMakeableCocktails(drinks[name]!, opts)).map((card) => card.name);

  it("orders by score, then rating, review count and name, and drops unrelated or unavailable ones", async () => {
    expect(await related("Source", { limit: 20 })).toEqual(["Twin", "Base Only", "Flavors", "Lime Fizz", "Tagged"]);
  });

  it("returns four by default, as cards without matched bottles", async () => {
    const cards = await getRelatedMakeableCocktails(drinks["Source"]!);
    expect(cards.map((card) => card.name)).toEqual(["Twin", "Base Only", "Flavors", "Lime Fizz"]);
    for (const card of cards) {
      expect(cocktailCard.strict().parse(card)).toMatchObject({ isMakeable: true, matchedBottles: [] });
    }
  });

  it("fills with the top-rated then A-Z Makeable cocktails after the related ones", async () => {
    expect(await related("Source", { limit: 20, fallbackToAnyMakeable: true })).toEqual([
      "Twin",
      "Base Only",
      "Flavors",
      "Lime Fizz",
      "Tagged",
      "Rated",
      "apple",
      "Zebra",
    ]);
  });

  it("breaks score ties by average rating then review count", async () => {
    await review("Tagged", 0, 5);
    await review("Lime Fizz", 0, 4);
    await review("Base Only", 0, 5);
    await review("Flavors", 0, 5);
    await review("Flavors", 1, 5);
    try {
      expect(await related("Source", { limit: 20 })).toEqual(["Twin", "Flavors", "Base Only", "Tagged", "Lime Fizz"]);
    } finally {
      await getDb().delete(schema.reviews);
    }
  });

  it("returns [] for a malformed or unknown id", async () => {
    expect(await getRelatedMakeableCocktails("nope", { fallbackToAnyMakeable: true })).toEqual([]);
    expect(await getRelatedMakeableCocktails(MISSING, { fallbackToAnyMakeable: true })).toEqual([]);
  });
});
