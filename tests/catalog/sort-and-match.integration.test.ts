// #80: names and brands sort by ICU English whatever the database default is, and a brand that
// SQL matched is the brand `matchedBottles` reports. PostgreSQL 16.
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { listMakeableCocktailsWithHeroAndKeyIngredients } from "@/modules/catalog/projections";
import {
  getCocktailDetail,
  getIngredientDetail,
  listBottles,
  listCocktails,
  listIngredients,
  parseBottleListQuery,
  parseCocktailListQuery,
  parseIngredientListQuery,
} from "@/modules/catalog/read-service";
import { deleteIngredient } from "@/modules/catalog/write-service";
import { createEphemeralDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

// Byte order would give: Eclair, Zed, apple, banana, Éclair.
const SORTED = ["apple", "banana", "Eclair", "Éclair", "Zed"];
const SHUFFLED = ["Zed", "Éclair", "banana", "Eclair", "apple"];

let database: EphemeralDb;
let shelfId: string;
let drinkId: string;
let istanblueDrinkId: string;

const names = (page: { items: Array<{ name: string }> }) => page.items.map((item) => item.name);
const brands = (items: Array<{ brandName: string }>) => items.map((item) => item.brandName);
const cocktailsFor = (query: string) => listCocktails(parseCocktailListQuery(new URLSearchParams(query)));

async function ingredient(name: string) {
  const id = uuidv7();
  await getDb().insert(schema.canonicalIngredients).values({ id, name, category: "spirit", directInStock: true });
  return id;
}

async function bottle(ingredientId: string, brandName: string, inStock = true) {
  await getDb().insert(schema.stockedBottles).values({ id: uuidv7(), ingredientId, brandName, inStock });
}

async function cocktail(name: string, ingredientId: string) {
  const id = uuidv7();
  await getDb().insert(schema.cocktails).values({ id, name, preparationSteps: ["Stir"] });
  await getDb()
    .insert(schema.recipeItems)
    .values({ id: uuidv7(), cocktailId: id, ingredientId, displayOrder: 0, unit: "top" });
  return id;
}

beforeAll(async () => {
  database = await createEphemeralDb("catalog_sort_match");
  vi.stubEnv("DATABASE_URL", database.url);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("APP_ORIGIN", "http://127.0.0.1:3000");
  vi.stubEnv("APP_SIGNING_SECRET", "55".repeat(32));
  vi.stubEnv("GOOGLE_CLIENT_ID", "test-client");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-secret");
  vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-forwarded-for");
  vi.stubEnv("COHOST_ALLOWLIST", "cohost@example.com");
  resetEnvForTest();
  await migrate(getDb(), { migrationsFolder: "./drizzle" });

  shelfId = await ingredient("Shelf");
  // One in-stock ingredient per name, so every list has the same five to order.
  for (const name of SHUFFLED) {
    await ingredient(name);
    await bottle(shelfId, name);
    const id = await cocktail(name, shelfId);
    drinkId ??= id;
  }
  const gin = await ingredient("Gin");
  await bottle(gin, "İstanblue");
  istanblueDrinkId = await cocktail("Bosphorus", gin);
});

afterAll(async () => {
  try {
    await closeDb();
  } finally {
    vi.unstubAllEnvs();
    resetEnvForTest();
    await database?.drop();
  }
});

const ALL_COCKTAILS = ["apple", "banana", "Bosphorus", "Eclair", "Éclair", "Zed"];

describe("name and brand order", () => {
  it.each(["name", "rating", "-rating"])("orders cocktails by name for sort=%s, one page at a time", async (sort) => {
    expect(names(await cocktailsFor(`sort=${sort}`))).toEqual(ALL_COCKTAILS);
    const paged: string[] = [];
    for (let offset = 0; offset < 6; offset += 2) {
      paged.push(...names(await cocktailsFor(`sort=${sort}&limit=2&offset=${offset}`)));
    }
    expect(paged).toEqual(ALL_COCKTAILS);
  });

  it("reverses for sort=-name", async () => {
    expect(names(await cocktailsFor("sort=-name"))).toEqual([...ALL_COCKTAILS].reverse());
  });

  it("orders ingredients and bottles", async () => {
    const ingredients = await listIngredients(parseIngredientListQuery(new URLSearchParams("sort=name")));
    expect(names(ingredients).filter((name) => SORTED.includes(name))).toEqual(SORTED);
    const bottles = async (sort: string) =>
      brands((await listBottles(parseBottleListQuery(new URLSearchParams(`ingredientId=${shelfId}&sort=${sort}`)))).items);
    expect(await bottles("brandName")).toEqual(SORTED);
    expect(await bottles("-brandName")).toEqual([...SORTED].reverse());
  });

  it("orders child bottles, recipe bottles and matched bottles", async () => {
    expect(brands((await getIngredientDetail(shelfId))!.bottles!)).toEqual(SORTED);
    expect(brands((await getCocktailDetail(drinkId, {}))!.recipeItems[0]!.availableBottles)).toEqual(SORTED);
    // "a" is in apple and banana, "e" in apple, Eclair and Zed: one query over the shelf.
    const [card] = (await cocktailsFor("q=e&limit=100")).items.filter((item) => item.name === "Zed");
    expect(brands(card!.matchedBottles)).toEqual(["apple", "Eclair", "Zed"]);
  });

  it("orders promotion candidates and referencing cocktails", async () => {
    const all = (await cocktailsFor("sort=name")).items.map((item) => item.id);
    const candidates = await listMakeableCocktailsWithHeroAndKeyIngredients({ includeCocktailIds: all });
    expect(candidates.map((item) => item.name)).toEqual(ALL_COCKTAILS);
    await expect(deleteIngredient(shelfId)).rejects.toMatchObject({
      details: { referencingCocktails: SORTED.map((name) => expect.objectContaining({ name })) },
    });
  });
});

describe("a brand SQL matched is listed in matchedBottles", () => {
  it.each(["brand=is", "q=is", "brand=istan", "q=%C4%B0stan"])("%s finds İstanblue", async (query) => {
    const card = (await cocktailsFor(query)).items.find((item) => item.id === istanblueDrinkId);
    expect(brands(card!.matchedBottles)).toEqual(["İstanblue"]);
  });
});
