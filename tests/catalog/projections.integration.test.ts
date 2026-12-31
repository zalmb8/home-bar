// VER-004 T10-T11 (STR-019), plus T5-T9 through the SQL builders, on PostgreSQL 18.
import { randomUUID } from "node:crypto";

import { and, asc, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { alias } from "drizzle-orm/pg-core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closeDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import {
  cocktailIsMakeableSql,
  cocktailMatchesBottleFilterSql,
  cocktailMatchesFreeTextSql,
  ingredientEffectiveInStockSql,
} from "@/modules/catalog/makeable";
import * as projections from "@/modules/catalog/projections";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const { canonicalIngredients, cocktailPhotos, cocktails, recipeItems, stockedBottles } = schema;

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;

const ingredientIds: Record<string, string> = {};
const bottleIds: Record<string, string> = {};
const cocktailIds: Record<string, string> = {};
const photoIds: Record<string, string> = {};
const createdAt = new Date("2026-12-10T18:30:00.750Z");

async function ingredient(name: string, directInStock = false) {
  const id = (ingredientIds[name] = randomUUID());
  await db
    .insert(canonicalIngredients)
    .values({ id, name, category: "spirit", directInStock, createdAt, updatedAt: createdAt });
}

async function bottle(ingredientName: string, brandName: string, inStock: boolean) {
  const id = (bottleIds[brandName] = randomUUID());
  await db
    .insert(stockedBottles)
    .values({ id, ingredientId: ingredientIds[ingredientName]!, brandName, inStock, createdAt, updatedAt: createdAt });
}

type ItemSpec = [ingredient: string, extra?: { pin?: string; optional?: boolean }];

async function cocktail(
  name: string,
  items: ItemSpec[],
  extra: Partial<schema.NewCocktailRow> & { hero?: boolean } = {},
) {
  const { hero = true, ...columns } = extra;
  const id = (cocktailIds[name] = randomUUID());
  await db
    .insert(cocktails)
    .values({ id, name, preparationSteps: ["Stir"], createdAt, updatedAt: createdAt, ...columns });
  if (items.length > 0) {
    await db.insert(recipeItems).values(
      items.map(([ingredientName, { pin, optional } = {}], displayOrder) => ({
        id: randomUUID(),
        cocktailId: id,
        ingredientId: ingredientIds[ingredientName]!,
        pinnedBottleId: pin ? bottleIds[pin]! : null,
        quantity: optional ? null : "1.500",
        unit: optional ? "garnish" : "oz",
        isRequired: !optional,
        displayOrder,
      }))
        // Inserted last-first, so reads that rely on insertion order fail.
        .reverse(),
    );
  }
  if (hero) await photo(name, 0, true);
}

async function photo(cocktailName: string, displayOrder: number, isHero: boolean) {
  const id = randomUUID();
  if (isHero) photoIds[cocktailName] = id;
  await db.insert(cocktailPhotos).values({
    id,
    cocktailId: cocktailIds[cocktailName]!,
    isHero,
    displayOrder,
    createdAt,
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
}

beforeAll(async () => {
  database = await createMigratedDb("ver004_projections");
  pool = new pg.Pool({ connectionString: database.url, max: 3 });
  db = drizzle(pool, { schema });

  for (const name of ["Vodka", "Gin"]) await ingredient(name);
  for (const name of ["Vermouth", "Lime", "Sugar", "Bitters", "Soda", "Campari"]) await ingredient(name, true);
  await ingredient("Simple Syrup", true);
  await ingredient("Orange Peel", false);
  await bottle("Vodka", "Grey Goose", true);
  await bottle("Vodka", "Tito's", false);
  await bottle("Gin", "Beefeater London Dry", true);
  await bottle("Gin", "Beefeater 24", false);
  await bottle("Gin", "Empress 1908 Gin", true);

  await cocktail("Vodka Martini", [["Vodka"], ["Orange Peel", { optional: true }]]);
  await cocktail("Goose Gimlet", [["Vodka", { pin: "Grey Goose" }]]);
  await cocktail("Tito's Mule", [["Vodka", { pin: "Tito's" }]]);
  await cocktail("Negroni", [["Gin"], ["Campari"]], {
    description: "Stirred, 100% bitter a_b\\c",
    attribution: "Classic",
    baseSpirit: "gin",
    flavorProfiles: ["herbal"],
    tags: ["aperitivo"],
  });
  await cocktail("Split Gin Fizz", [["Gin", { pin: "Empress 1908 Gin" }], ["Gin"]]);
  await cocktail("Syrup Water", [["Simple Syrup"]], { hero: false });
  await cocktail("Big Build", [
    ["Vodka"],
    ["Gin", { pin: "Empress 1908 Gin" }],
    ["Vodka"],
    ["Orange Peel", { optional: true }],
    ["Vermouth"],
    ["Lime"],
    ["Sugar"],
    ["Bitters"],
    ["Soda"],
  ]);
  await photo("Negroni", 1, false);
});

afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    await database?.drop();
  }
});

type Search = { brand?: string; bottleId?: string; q?: string };

/** The list filter as STR-020 composes it, over an aliased table. */
async function search(query: Search, makeableOnly: boolean): Promise<string[]> {
  const c = alias(cocktails, "c");
  const rows = await db
    .select({ name: c.name })
    .from(c)
    .where(
      and(
        makeableOnly ? cocktailIsMakeableSql(c.id) : undefined,
        cocktailMatchesBottleFilterSql(c.id, { ...query, makeableOnly }),
        cocktailMatchesFreeTextSql(c, query.q ?? null, makeableOnly),
      ),
    )
    .orderBy(asc(c.name));
  return rows.map((row) => row.name);
}

async function makeable(name: string): Promise<boolean> {
  // A join-free select field: the case where Drizzle would otherwise drop the outer table name.
  const [row] = await db
    .select({ value: cocktailIsMakeableSql(cocktails.id) })
    .from(cocktails)
    .where(eq(cocktails.id, cocktailIds[name]!));
  return row!.value;
}

const setBottle = (brandName: string, inStock: boolean) =>
  db.update(stockedBottles).set({ inStock }).where(eq(stockedBottles.id, bottleIds[brandName]!));

describe("SQL builders", () => {
  it("derives effective stock from bottles, else from directInStock", async () => {
    const rows = await db
      .select({
        name: canonicalIngredients.name,
        inStock: ingredientEffectiveInStockSql(canonicalIngredients.id, canonicalIngredients.directInStock),
      })
      .from(canonicalIngredients);
    const stock = Object.fromEntries(rows.map((row) => [row.name, row.inStock]));
    expect(stock).toMatchObject({ Vodka: true, Gin: true, "Simple Syrup": true, "Orange Peel": false });
  });

  it("evaluates Makeable live, ignoring optional items", async () => {
    expect(await makeable("Vodka Martini")).toBe(true);
    expect(await makeable("Tito's Mule")).toBe(false);
    await setBottle("Grey Goose", false);
    try {
      expect(await makeable("Vodka Martini")).toBe(false);
      expect(await makeable("Goose Gimlet")).toBe(false);
    } finally {
      await setBottle("Grey Goose", true);
    }
  });

  it("T6: Grey Goose and Tito's truth table", async () => {
    const goose = ["Big Build", "Goose Gimlet", "Vodka Martini"];
    expect(await search({ brand: "grey goose" }, true)).toEqual(goose);
    expect(await search({ brand: "grey goose" }, false)).toEqual(goose);
    expect(await search({ brand: "Tito's" }, true)).toEqual([]);
    expect(await search({ brand: "Tito's" }, false)).toEqual(["Big Build", "Tito's Mule", "Vodka Martini"]);
  });

  it("T7: substring across bottles and per-item exclusion", async () => {
    for (const makeableOnly of [true, false]) {
      expect(await search({ brand: "Beefeater" }, makeableOnly)).toEqual(["Negroni", "Split Gin Fizz"]);
    }
  });

  it("T8: q follows the brand stock rule and intersects with brand", async () => {
    expect(await search({ q: "Tito's" }, true)).toEqual([]);
    // "Tito's Mule" also hits q by its own name, which has no stock rule outside the Makeable view.
    expect(await search({ q: "Tito's" }, false)).toEqual(["Big Build", "Tito's Mule", "Vodka Martini"]);
    expect(await search({ q: "Tito's", brand: "Grey Goose" }, false)).toEqual(["Big Build", "Vodka Martini"]);
  });

  it("T8: q reaches every text field, facet and ingredient name", async () => {
    for (const q of ["negro", "STIRRED", "classic", "gin", "erbal", "periti", "campar"]) {
      expect(await search({ q }, false), q).toContain("Negroni");
    }
  });

  it("T8: wildcards and backslashes match literally", async () => {
    expect(await search({ q: "100%" }, false)).toEqual(["Negroni"]);
    expect(await search({ q: "a_b\\c" }, false)).toEqual(["Negroni"]);
    expect(await search({ q: "%" }, false)).toEqual(["Negroni"]);
    for (const brand of ["%", "_", "a_b", "\\"]) expect(await search({ brand }, false), brand).toEqual([]);
  });

  it("T9: bottleId", async () => {
    const goose = bottleIds["Grey Goose"]!;
    const titos = bottleIds["Tito's"]!;
    expect(await search({ bottleId: goose }, true)).toEqual(["Big Build", "Goose Gimlet", "Vodka Martini"]);
    expect(await search({ bottleId: titos }, true)).toEqual([]);
    expect(await search({ bottleId: titos }, false)).toEqual(["Big Build", "Tito's Mule", "Vodka Martini"]);
    expect(await search({ bottleId: goose, brand: "Tito" }, false)).toEqual([]);
    expect(await search({ bottleId: randomUUID() }, false)).toEqual([]);
    expect(await search({ bottleId: "not-a-uuid" }, false)).toEqual([]);
  });
});

describe("T10: CTR-003 projections", () => {
  it("looks up cocktails, treating malformed ids as unknown", async () => {
    const id = cocktailIds.Negroni!;
    expect(await projections.cocktailExists(id, db)).toBe(true);
    expect(await projections.cocktailExists(randomUUID(), db)).toBe(false);
    expect(await projections.cocktailExists("not-a-uuid", db)).toBe(false);
    expect(await projections.getCocktailSummary(id, db)).toEqual({ id, name: "Negroni" });
    expect(await projections.getCocktailSummary(randomUUID(), db)).toBeNull();
    expect(await projections.getCocktailSummary("'; --", db)).toBeNull();

    const other = cocktailIds["Goose Gimlet"]!;
    const map = await projections.getCocktailSummaries([id, other, id, randomUUID(), "nope"], db);
    expect([...map.keys()].sort()).toEqual([id, other].sort());
    expect(map.get(other)).toEqual({ id: other, name: "Goose Gimlet" });
    expect(await projections.getCocktailSummaries([], db)).toEqual(new Map());
  });

  it("lists Makeable cocktails with a hero, by name", async () => {
    const list = await projections.listMakeableCocktailsWithHeroAndKeyIngredients(undefined, db);
    expect(list.map((entry) => entry.name)).toEqual([
      "Big Build",
      "Goose Gimlet",
      "Negroni",
      "Split Gin Fizz",
      "Vodka Martini",
    ]);
    const photoId = photoIds.Negroni!;
    expect(list[2]).toEqual({
      cocktailId: cocktailIds.Negroni,
      name: "Negroni",
      description: "Stirred, 100% bitter a_b\\c",
      tags: ["aperitivo"],
      isMakeable: true,
      heroPhoto: {
        photoId,
        displayUrl: `/api/v1/media/cocktails/${photoId}/display`,
        thumbUrl: `/api/v1/media/cocktails/${photoId}/thumb`,
        width: 1536,
        height: 2048,
      },
      keyIngredients: ["Gin", "Campari"],
    });
  });

  it("derives keyIngredients from required items, deduplicated and capped at 6", async () => {
    const [big] = await projections.listMakeableCocktailsWithHeroAndKeyIngredients({}, db);
    expect(big!.keyIngredients).toEqual(["Vodka", "Empress 1908 Gin", "Vermouth", "Lime", "Sugar", "Bitters"]);
  });

  it("adds requested ineligible cocktails with their reasons", async () => {
    const list = await projections.listMakeableCocktailsWithHeroAndKeyIngredients(
      { includeCocktailIds: [cocktailIds["Tito's Mule"]!, cocktailIds["Syrup Water"]!, "nope"] },
      db,
    );
    const byName = new Map(list.map((entry) => [entry.name, entry]));
    expect(list).toHaveLength(7);
    expect(byName.get("Tito's Mule")).toMatchObject({ isMakeable: false, keyIngredients: ["Tito's"] });
    expect(byName.get("Syrup Water")).toMatchObject({ isMakeable: true, heroPhoto: null });
  });

  it("describes media eligibility from live stock", async () => {
    const photoId = photoIds["Tito's Mule"]!;
    const cocktailId = cocktailIds["Tito's Mule"]!;
    const variant = (name: string, width: number, height: number, byteSize: number) => ({
      key: `cocktails/${cocktailId}/${photoId}/${name}.webp`,
      width,
      height,
      byteSize,
      mimeType: "image/webp",
    });
    expect(await projections.getMediaEligibility(photoId, db)).toEqual({
      photoId,
      cocktailId,
      isHero: true,
      isMakeable: false,
      variants: {
        thumb: variant("thumb", 480, 640, 10),
        detail: variant("detail", 900, 1200, 20),
        display: variant("display", 1536, 2048, 30),
      },
    });
    expect((await projections.getMediaEligibility(photoIds.Negroni!, db))!.isMakeable).toBe(true);
    expect(await projections.getMediaEligibility(randomUUID(), db)).toBeNull();
    expect(await projections.getMediaEligibility("not-a-uuid", db)).toBeNull();
  });
});

describe("T11: export projection", () => {
  it("exports allowlisted, ordered rows inside a REPEATABLE READ READ ONLY transaction", async () => {
    const data = await db.transaction((tx) => projections.getCatalogExportProjection(tx), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    expect(await projections.getCatalogExportProjection(db)).toEqual(data);

    const { catalogFeatureSettings, ...tables } = data;
    expect(Object.keys(catalogFeatureSettings).sort()).toEqual([
      "featuredCocktailId",
      "featuredNote",
      "showFavouritesShelf",
      "updatedAt",
    ]);
    const keys = Object.fromEntries(
      Object.entries(tables).map(([name, rows]) => [name, Object.keys(rows[0]!).sort()]),
    );
    expect(keys).toEqual({
      canonicalIngredients: ["category", "createdAt", "directInStock", "id", "name", "updatedAt"],
      stockedBottles: ["brandName", "createdAt", "id", "inStock", "ingredientId", "note", "updatedAt"],
      cocktails: [
        "attribution",
        "baseSpirit",
        "createdAt",
        "description",
        "flavorProfiles",
        "id",
        "name",
        "preparationNotes",
        "preparationSteps",
        "tags",
        "updatedAt",
      ],
      recipeItems: [
        "cocktailId",
        "displayOrder",
        "id",
        "ingredientId",
        "isRequired",
        "pinnedBottleId",
        "preparationNote",
        "quantity",
        "unit",
      ],
      cocktailPhotos: ["altText", "cocktailId", "createdAt", "displayOrder", "id", "isHero", "mimeType", "variants"],
    });

    for (const rows of [data.canonicalIngredients, data.stockedBottles, data.cocktails]) {
      const ids = rows.map((row) => row.id);
      expect(ids).toEqual([...ids].sort());
      expect(rows.every((row) => row.createdAt === "2026-12-10T18:30:00Z" && row.updatedAt === row.createdAt)).toBe(true);
    }
    for (const rows of [data.recipeItems, data.cocktailPhotos]) {
      const order = rows.map((row) => `${row.cocktailId}:${String(row.displayOrder).padStart(4, "0")}`);
      expect(order).toEqual([...order].sort());
    }
    expect(new Set(data.recipeItems.map((row) => row.quantity))).toEqual(new Set([1.5, null]));
    expect(data.cocktails[0]!.createdAt).toBe("2026-12-10T18:30:00Z");

    const negroniHero = data.cocktailPhotos.find((row) => row.id === photoIds.Negroni)!;
    const prefix = `cocktails/${cocktailIds.Negroni}/${photoIds.Negroni}`;
    expect(negroniHero.variants).toEqual({
      thumb: { key: `${prefix}/thumb.webp`, width: 480, height: 640, byteSize: 10 },
      detail: { key: `${prefix}/detail.webp`, width: 900, height: 1200, byteSize: 20 },
      display: { key: `${prefix}/display.webp`, width: 1536, height: 2048, byteSize: 30 },
    });
  });
});

describe("default executor", () => {
  it("uses the shared db when no executor is passed", async () => {
    const env = {
      DATABASE_URL: database.url,
      APP_ENV: "test",
      APP_ORIGIN: "http://127.0.0.1:3000",
      APP_SIGNING_SECRET: "33".repeat(32),
      GOOGLE_CLIENT_ID: "test-client",
      GOOGLE_CLIENT_SECRET: "test-secret",
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    resetEnvForTest();
    try {
      expect(await projections.cocktailExists(cocktailIds.Negroni!)).toBe(true);
      expect(await projections.getCatalogExportProjection()).toEqual(
        await projections.getCatalogExportProjection(db),
      );
    } finally {
      await closeDb();
      vi.unstubAllEnvs();
      resetEnvForTest();
    }
  });
});
