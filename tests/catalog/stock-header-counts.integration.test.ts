// The Stock header's household-wide totals, and the Stock list's `sort=shelf` order (`sort=category` stays alphabetical).
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { SHELVES } from "@/components/catalog/admin/stock-helpers";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { getInventoryHeaderCounts, listIngredients, parseIngredientListQuery } from "@/modules/catalog/read-service";

import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

let database: EphemeralDb;

async function ingredient(name: string, category: schema.IngredientCategory, directInStock: boolean) {
  const id = uuidv7();
  await getDb().insert(schema.canonicalIngredients).values({ id, name, category, directInStock });
  return id;
}

async function drink(name: string, ingredientId: string) {
  const id = uuidv7();
  await getDb().insert(schema.cocktails).values({ id, name, preparationSteps: ["Stir"] });
  await getDb()
    .insert(schema.recipeItems)
    .values({ id: uuidv7(), cocktailId: id, ingredientId, quantity: "1", unit: "oz", isRequired: true, displayOrder: 0 });
}

beforeAll(async () => {
  database = await createMigratedDb("stock_counts");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: "http://127.0.0.1:3000",
    APP_SIGNING_SECRET: "44".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    COHOST_ALLOWLIST: "cohost@example.com",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();

  const gin = await ingredient("Gin", "spirit", false);
  await getDb().insert(schema.stockedBottles).values({ id: uuidv7(), ingredientId: gin, brandName: "Dry", inStock: true });
  const rum = await ingredient("Rum", "spirit", true);
  const absinthe = await ingredient("Absinthe", "spirit", false);
  await ingredient("Tonic", "mixer", false);
  await drink("Martini", gin);
  await drink("Daiquiri", rum);
  await drink("Sazerac", absinthe);
});

afterAll(async () => {
  await closeDb();
  vi.unstubAllEnvs();
  resetEnvForTest();
  await database?.drop();
});

describe("Stock header counts", () => {
  it("counts Makeable drinks and out-of-stock ingredients across the household", async () => {
    await expect(getInventoryHeaderCounts()).resolves.toEqual({ makeableCocktailCount: 2, outOfStockIngredientCount: 2 });
  });

  it("orders by category, then name", async () => {
    const page = await listIngredients(parseIngredientListQuery(new URLSearchParams("sort=category")));
    expect(page.items.map((item) => item.name)).toEqual(["Tonic", "Absinthe", "Gin", "Rum"]);
  });
});

// Runs after the header counts above, whose totals these rows would change.
describe("shelf order across pages (#363)", () => {
  // Inserted in reverse, so neither insertion order nor id order gives the answer.
  const names = (category: string) => [`${category} b`, `${category} C`, `${category} a`];

  beforeAll(async () => {
    for (const category of [...schema.INGREDIENT_CATEGORIES].reverse()) {
      // Seven of each: 63 rows, plus the four above, so more than one page of 50.
      for (const name of [...names(category), ...["d", "e", "f", "g"].map((suffix) => `${category} ${suffix}`)]) {
        await ingredient(name, category, true);
      }
    }
  });

  const read = (query: string) => listIngredients(parseIngredientListQuery(new URLSearchParams(query)));

  it("keeps bar-shelf order, then name ignoring case, over page boundaries", async () => {
    const first = await read("sort=shelf&limit=50");
    const second = await read("sort=shelf&limit=50&offset=50");
    const all = [...first.items, ...second.items];
    expect(first.pagination.total).toBeGreaterThan(50);
    expect(all).toHaveLength(first.pagination.total);
    expect(new Set(all.map((item) => item.id)).size).toBe(all.length);

    const ranks = all.map((item) => schema.INGREDIENT_CATEGORIES.indexOf(item.category));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect([...new Set(all.map((item) => item.category))]).toEqual(SHELVES.map(([category]) => category));
    expect(first.items[0]!.category).toBe("spirit");
    expect(first.items.some((item) => item.category === "garnish")).toBe(false);
    expect(all.filter((item) => item.category === "bitters").map((item) => item.name)).toEqual(
      ["a", "b", "C", "d", "e", "f", "g"].map((suffix) => `bitters ${suffix}`),
    );

    const small: string[] = [];
    for (let offset = 0; offset < first.pagination.total; offset += 8) {
      small.push(...(await read(`sort=shelf&limit=8&offset=${offset}`)).items.map((item) => item.id));
    }
    expect(small).toEqual(all.map((item) => item.id));
  });

  it("leaves `sort=category` alphabetical", async () => {
    const page = await read("sort=category&limit=100");
    const categories = page.items.map((item) => item.category);
    expect([...new Set(categories)]).toEqual([...schema.INGREDIENT_CATEGORIES].sort());
  });
});
