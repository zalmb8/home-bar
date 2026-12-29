// The Stock header's household-wide totals, and the shelf order of `sort=category`.
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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
