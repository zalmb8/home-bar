// VER-004 T1-T4 (STR-018): the real migrations on a fresh PostgreSQL 18 database.
import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const { canonicalIngredients, cocktailPhotos, cocktails, recipeItems, stockedBottles } = schema;

const CATALOG_TABLES = ["canonical_ingredients", "cocktail_photos", "cocktails", "recipe_items", "stocked_bottles"];

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;

/** The SQLSTATE and constraint name of a failing statement or transaction. */
async function violation(work: PromiseLike<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await work;
  } catch (error) {
    // Drizzle wraps query errors; COMMIT and BEGIN errors may arrive unwrapped.
    const { code, constraint } = ((error as { cause?: unknown }).cause ?? error) as pg.DatabaseError;
    return { code, constraint };
  }
  throw new Error("expected the statement to fail");
}

const foreignKey = (constraint: string) => ({ code: "23503", constraint });
// PostgreSQL 18 reports ON DELETE RESTRICT as restrict_violation, not foreign_key_violation.
const restricted = (constraint: string) => ({ code: "23001", constraint });
const unique = (constraint: string) => ({ code: "23505", constraint });
const checkViolation = (constraint: string) => ({ code: "23514", constraint });

async function ingredient(name = `ingredient-${randomUUID()}`): Promise<string> {
  const id = randomUUID();
  await db.insert(canonicalIngredients).values({ id, name, category: "spirit" });
  return id;
}

async function bottle(ingredientId: string, brandName = `brand-${randomUUID()}`): Promise<string> {
  const id = randomUUID();
  await db.insert(stockedBottles).values({ id, ingredientId, brandName });
  return id;
}

async function cocktail(name = `cocktail-${randomUUID()}`): Promise<string> {
  const id = randomUUID();
  await db.insert(cocktails).values({ id, name, preparationSteps: ["Stir"] });
  return id;
}

const item = (cocktailId: string, ingredientId: string, extra: Partial<schema.NewRecipeItemRow> = {}) => ({
  id: randomUUID(),
  cocktailId,
  ingredientId,
  quantity: "1.500",
  unit: "oz",
  displayOrder: 0,
  ...extra,
});

const photo = (cocktailId: string, displayOrder: number, extra: Partial<schema.NewCocktailPhotoRow> = {}) => ({
  id: randomUUID(),
  cocktailId,
  displayOrder,
  thumbWidth: 640,
  thumbHeight: 480,
  thumbByteSize: 10,
  detailWidth: 1200,
  detailHeight: 900,
  detailByteSize: 20,
  displayWidth: 2048,
  displayHeight: 1536,
  displayByteSize: 30,
  ...extra,
});

async function orders(cocktailId: string): Promise<[string, number][]> {
  const rows = await db
    .select({ id: cocktailPhotos.id, displayOrder: cocktailPhotos.displayOrder })
    .from(cocktailPhotos)
    .where(eq(cocktailPhotos.cocktailId, cocktailId))
    .orderBy(cocktailPhotos.displayOrder);
  return rows.map((row) => [row.id, row.displayOrder]);
}

beforeAll(async () => {
  database = await createMigratedDb("ver004_catalog");
  pool = new pg.Pool({ connectionString: database.url, max: 2 });
  db = drizzle(pool, { schema });
});

afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    await database?.drop();
  }
});

describe("T1: migration, indexes and referential integrity", () => {
  it("creates pg_trgm and all five tables", async () => {
    const extension = await pool.query("SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'");
    expect(extension.rowCount).toBe(1);
    const tables = await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY tablename",
      [CATALOG_TABLES],
    );
    expect(tables.rows.map((row) => row.tablename)).toEqual(CATALOG_TABLES);
  });

  it("creates every named index with the specified definition", async () => {
    const { rows } = await pool.query(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ANY($1)",
      [CATALOG_TABLES],
    );
    const definitions = new Map<string, string>(rows.map((row) => [row.indexname, row.indexdef]));
    const trigram = {
      canonical_ingredients_name_trgm_idx: "name",
      stocked_bottles_brand_name_trgm_idx: "brand_name",
      stocked_bottles_note_trgm_idx: "note",
      cocktails_name_trgm_idx: "name",
      cocktails_description_trgm_idx: "description",
      cocktails_attribution_trgm_idx: "attribution",
    };
    for (const [name, column] of Object.entries(trigram)) {
      expect(definitions.get(name), name).toContain(`USING gin (${column} gin_trgm_ops)`);
    }
    const expected: Record<string, RegExp> = {
      cocktails_flavor_profiles_gin_idx: /USING gin \(flavor_profiles\)$/,
      cocktails_tags_gin_idx: /USING gin \(tags\)$/,
      cocktails_base_spirit_idx: /\(base_spirit\)$/,
      canonical_ingredients_name_lower_uniq: /^CREATE UNIQUE .*lower\(btrim\(name\)\)/,
      canonical_ingredients_category_name_idx: /\(category, name\)$/,
      stocked_bottles_ingredient_brand_lower_uniq: /^CREATE UNIQUE .*\(ingredient_id, lower\(btrim\(brand_name\)\)\)/,
      stocked_bottles_ingredient_in_stock_idx: /\(ingredient_id, in_stock\)$/,
      stocked_bottles_id_ingredient_id_uniq: /^CREATE UNIQUE .*\(id, ingredient_id\)$/,
      cocktails_name_lower_uniq: /^CREATE UNIQUE .*lower\(btrim\(name\)\)/,
      recipe_items_cocktail_order_idx: /\(cocktail_id, display_order, id\)$/,
      recipe_items_ingredient_id_idx: /\(ingredient_id\)$/,
      recipe_items_pinned_bottle_id_idx: /\(pinned_bottle_id\) WHERE \(pinned_bottle_id IS NOT NULL\)$/,
      cocktail_photos_one_hero_per_cocktail_uniq: /^CREATE UNIQUE .*\(cocktail_id\) WHERE \(is_hero = true\)$/,
      cocktail_photos_cocktail_display_order_uniq: /^CREATE UNIQUE .*\(cocktail_id, display_order\)$/,
      cocktail_photos_cocktail_order_tiebreak_idx: /\(cocktail_id, display_order, created_at, id\)$/,
    };
    for (const [name, pattern] of Object.entries(expected)) expect(definitions.get(name), name).toMatch(pattern);

    const deferred = await pool.query(
      "SELECT condeferrable, condeferred FROM pg_constraint WHERE conname = 'cocktail_photos_cocktail_display_order_uniq'",
    );
    expect(deferred.rows).toEqual([{ condeferrable: true, condeferred: true }]);
  });

  it("rejects a pin belonging to another ingredient and accepts a matching or NULL pin", async () => {
    const [vodka, gin, drink] = [await ingredient(), await ingredient(), await cocktail()];
    const [ginBottle, vodkaBottle] = [await bottle(gin), await bottle(vodka)];
    expect(await violation(db.insert(recipeItems).values(item(drink, vodka, { pinnedBottleId: ginBottle })))).toEqual(
      foreignKey("recipe_items_pinned_bottle_fk"),
    );
    await db.insert(recipeItems).values(item(drink, vodka, { pinnedBottleId: null }));
    await db.insert(recipeItems).values(item(drink, vodka, { pinnedBottleId: vodkaBottle }));
    expect(await violation(db.insert(recipeItems).values(item(drink, randomUUID())))).toEqual(
      foreignKey("recipe_items_ingredient_id_fkey"),
    );
  });

  it("restricts deleting a referenced ingredient or a pinned bottle", async () => {
    const [used, stocked, drink] = [await ingredient(), await ingredient(), await cocktail()];
    const pinned = await bottle(used);
    await bottle(stocked);
    await db.insert(recipeItems).values(item(drink, used, { pinnedBottleId: pinned }));

    expect((await violation(db.delete(stockedBottles).where(eq(stockedBottles.id, pinned)))).constraint).toBe(
      "recipe_items_pinned_bottle_fk",
    );
    expect((await violation(db.delete(canonicalIngredients).where(eq(canonicalIngredients.id, used)))).code).toBe(
      "23001",
    );
    // Referenced by a bottle only.
    expect((await violation(db.delete(canonicalIngredients).where(eq(canonicalIngredients.id, stocked)))).code).toBe(
      "23001",
    );

    // Referenced by a recipe item only.
    const recipeOnly = await ingredient();
    await db.insert(recipeItems).values(item(drink, recipeOnly));
    expect(await violation(db.delete(canonicalIngredients).where(eq(canonicalIngredients.id, recipeOnly)))).toEqual(
      restricted("recipe_items_ingredient_id_fkey"),
    );
  });

  it("cascades a cocktail delete to its recipe items and photos only", async () => {
    const [gin, drink] = [await ingredient(), await cocktail()];
    const pinned = await bottle(gin);
    await db.insert(recipeItems).values(item(drink, gin, { pinnedBottleId: pinned }));
    await db.insert(cocktailPhotos).values(photo(drink, 0, { isHero: true }));

    await db.delete(cocktails).where(eq(cocktails.id, drink));

    expect(await db.select().from(recipeItems).where(eq(recipeItems.cocktailId, drink))).toEqual([]);
    expect(await orders(drink)).toEqual([]);
    expect(await db.select().from(canonicalIngredients).where(eq(canonicalIngredients.id, gin))).toHaveLength(1);
    expect(await db.select().from(stockedBottles).where(eq(stockedBottles.id, pinned))).toHaveLength(1);
  });

  it("enforces the column checks", async () => {
    const drink = await cocktail();
    expect(
      await violation(db.insert(cocktailPhotos).values(photo(drink, 0, { mimeType: "image/jpeg" }))),
    ).toEqual(checkViolation("cocktail_photos_mime_type_check"));
    expect(await violation(db.insert(cocktailPhotos).values(photo(drink, 0, { thumbWidth: 800 })))).toEqual(
      checkViolation("cocktail_photos_thumb_width_check"),
    );
    expect(
      await violation(
        db.insert(canonicalIngredients).values({ id: randomUUID(), name: "   ", category: "spirit" }),
      ),
    ).toEqual(checkViolation("canonical_ingredients_name_check"));
    expect(
      await violation(
        db.execute(sql`INSERT INTO canonical_ingredients (id, name, category) VALUES (${randomUUID()}, 'Ice', 'ice')`),
      ),
    ).toEqual(checkViolation("canonical_ingredients_category_check"));
    expect(
      await violation(db.insert(cocktails).values({ id: randomUUID(), name: "No steps", preparationSteps: [] })),
    ).toEqual(checkViolation("cocktails_preparation_steps_check"));
    expect(
      await violation(
        db
          .insert(cocktails)
          .values({ id: randomUUID(), name: "Loud", preparationSteps: ["Stir"], baseSpirit: "Gin" }),
      ),
    ).toEqual(checkViolation("cocktails_base_spirit_check"));
  });
});

describe("T2: Hero index and deferred display order", () => {
  it("allows one Hero per cocktail and any number of non-Heroes", async () => {
    const [drink, other] = [await cocktail(), await cocktail()];
    await db.insert(cocktailPhotos).values([photo(drink, 0, { isHero: true }), photo(drink, 1), photo(drink, 2)]);
    await db.insert(cocktailPhotos).values(photo(other, 0, { isHero: true }));
    expect(await violation(db.insert(cocktailPhotos).values(photo(drink, 3, { isHero: true })))).toEqual(
      unique("cocktail_photos_one_hero_per_cocktail_uniq"),
    );
  });

  it("swaps 0 and 1 and shifts by +1 inside a transaction", async () => {
    const drink = await cocktail();
    const [first, second] = [photo(drink, 0), photo(drink, 1)];
    await db.insert(cocktailPhotos).values([first, second]);

    await db.transaction(async (tx) => {
      await tx.update(cocktailPhotos).set({ displayOrder: 1 }).where(eq(cocktailPhotos.id, first.id));
      await tx.update(cocktailPhotos).set({ displayOrder: 0 }).where(eq(cocktailPhotos.id, second.id));
    });
    expect(await orders(drink)).toEqual([
      [second.id, 0],
      [first.id, 1],
    ]);

    await db.transaction(async (tx) => {
      await tx
        .update(cocktailPhotos)
        .set({ displayOrder: sql`${cocktailPhotos.displayOrder} + 1` })
        .where(eq(cocktailPhotos.cocktailId, drink));
    });
    expect(await orders(drink)).toEqual([
      [second.id, 1],
      [first.id, 2],
    ]);
  });

  it("fails a duplicate display order at COMMIT, not at the statement", async () => {
    const drink = await cocktail();
    await db.insert(cocktailPhotos).values(photo(drink, 0));
    const duplicate = photo(drink, 0);
    let statementSucceeded = false;

    const failure = await violation(
      db.transaction(async (tx) => {
        await tx.insert(cocktailPhotos).values(duplicate);
        statementSucceeded = true;
      }),
    );

    expect(statementSucceeded).toBe(true);
    expect(failure).toEqual(unique("cocktail_photos_cocktail_display_order_uniq"));
    expect(await orders(drink)).toHaveLength(1);
  });
});

describe("T3: case-insensitive uniqueness", () => {
  it("rejects case and whitespace duplicates", async () => {
    await cocktail("Negroni");
    expect(await violation(cocktail(" negroni "))).toEqual(unique("cocktails_name_lower_uniq"));

    const vermouth = await ingredient("Sweet Vermouth");
    expect(await violation(ingredient("  SWEET vermouth "))).toEqual(unique("canonical_ingredients_name_lower_uniq"));

    await bottle(vermouth, "House Reserve");
    expect(await violation(bottle(vermouth, " house RESERVE  "))).toEqual(
      unique("stocked_bottles_ingredient_brand_lower_uniq"),
    );
    await bottle(await ingredient(), "House Reserve");
  });
});

describe("T4: quantity and unmeasured units", () => {
  it("accepts a NULL quantity only for unmeasured units, in any case", async () => {
    const [gin, drink] = [await ingredient(), await cocktail()];
    for (const unit of [...schema.UNMEASURED_UNITS, "Rinse", " TOP "]) {
      await db.insert(recipeItems).values(item(drink, gin, { quantity: null, unit }));
    }
    for (const quantity of [null, "0", "-1"]) {
      expect(await violation(db.insert(recipeItems).values(item(drink, gin, { quantity })))).toEqual(
        checkViolation("recipe_items_quantity_unit_chk"),
      );
    }
  });
});
