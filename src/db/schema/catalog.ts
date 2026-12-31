import { relations, sql, type AnyColumn } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// DOM-003 and DOM-004 tables, owned by CMP-002. Entity ids are UUIDv7 supplied by the caller (ADR-004).
// The migration hand-adds what Drizzle cannot express: the pg_trgm extension and DEFERRABLE on
// cocktail_photos_cocktail_display_order_uniq. Keep both when regenerating.

export const INGREDIENT_CATEGORIES = [
  "spirit",
  "liqueur",
  "fortified_wine",
  "mixer",
  "juice",
  "syrup",
  "bitters",
  "garnish",
  "other",
] as const;
export type IngredientCategory = (typeof INGREDIENT_CATEGORIES)[number];

export const UNMEASURED_UNITS = ["top", "rinse", "to taste", "garnish"] as const;
export type UnmeasuredUnit = (typeof UNMEASURED_UNITS)[number];

export const CATALOG_FEATURE_SETTINGS_SINGLETON_ID = 1;
export const MAX_FEATURED_NOTE_LENGTH = 120;

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

// DDL cannot take bind parameters, so constants are inlined with sql.raw. None contains a quote.
const literals = (values: readonly string[]) => sql.raw(values.map((value) => `'${value}'`).join(", "));
const trimmedLength = (column: AnyColumn, max: number) =>
  sql`char_length(btrim(${column})) BETWEEN 1 AND ${sql.raw(String(max))}`;
const optionalTrimmedLength = (column: AnyColumn, max: number) =>
  sql`${column} IS NULL OR ${trimmedLength(column, max)}`;
const positiveUpTo = (column: AnyColumn, max: number) => sql`${column} > 0 AND ${column} <= ${sql.raw(String(max))}`;

export const canonicalIngredients = pgTable(
  "canonical_ingredients",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    category: text("category", { enum: INGREDIENT_CATEGORIES }).notNull(),
    // Authoritative only while the ingredient has no stocked bottles (DOM-004).
    directInStock: boolean("direct_in_stock").notNull().default(false),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check("canonical_ingredients_name_check", trimmedLength(table.name, 100)),
    check("canonical_ingredients_category_check", sql`${table.category} IN (${literals(INGREDIENT_CATEGORIES)})`),
    uniqueIndex("canonical_ingredients_name_lower_uniq").on(sql`LOWER(BTRIM(${table.name}))`),
    index("canonical_ingredients_name_trgm_idx").using("gin", table.name.op("gin_trgm_ops")),
    index("canonical_ingredients_category_name_idx").on(table.category, table.name),
  ],
);

export const stockedBottles = pgTable(
  "stocked_bottles",
  {
    id: uuid("id").primaryKey(),
    ingredientId: uuid("ingredient_id")
      .notNull()
      .references(() => canonicalIngredients.id, { onDelete: "restrict" }),
    brandName: text("brand_name").notNull(),
    inStock: boolean("in_stock").notNull().default(true),
    note: text("note"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check("stocked_bottles_brand_name_check", trimmedLength(table.brandName, 120)),
    check("stocked_bottles_note_check", optionalTrimmedLength(table.note, 200)),
    // Target of the recipe_items composite foreign key.
    unique("stocked_bottles_id_ingredient_id_uniq").on(table.id, table.ingredientId),
    uniqueIndex("stocked_bottles_ingredient_brand_lower_uniq").on(
      table.ingredientId,
      sql`LOWER(BTRIM(${table.brandName}))`,
    ),
    index("stocked_bottles_brand_name_trgm_idx").using("gin", table.brandName.op("gin_trgm_ops")),
    index("stocked_bottles_note_trgm_idx").using("gin", table.note.op("gin_trgm_ops")),
    index("stocked_bottles_ingredient_in_stock_idx").on(table.ingredientId, table.inStock),
  ],
);

export const cocktails = pgTable(
  "cocktails",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    preparationSteps: text("preparation_steps").array().notNull(),
    preparationNotes: text("preparation_notes"),
    attribution: text("attribution"),
    baseSpirit: text("base_spirit"),
    flavorProfiles: text("flavor_profiles")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    tags: text("tags")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check("cocktails_name_check", trimmedLength(table.name, 120)),
    check("cocktails_description_check", optionalTrimmedLength(table.description, 500)),
    check("cocktails_preparation_steps_check", sql`cardinality(${table.preparationSteps}) BETWEEN 1 AND 30`),
    check("cocktails_preparation_notes_check", optionalTrimmedLength(table.preparationNotes, 1000)),
    check("cocktails_attribution_check", optionalTrimmedLength(table.attribution, 200)),
    check(
      "cocktails_base_spirit_check",
      sql`${table.baseSpirit} IS NULL OR (char_length(${table.baseSpirit}) BETWEEN 1 AND 50 AND ${table.baseSpirit} = LOWER(BTRIM(${table.baseSpirit})))`,
    ),
    check("cocktails_flavor_profiles_check", sql`cardinality(${table.flavorProfiles}) <= 10`),
    check("cocktails_tags_check", sql`cardinality(${table.tags}) <= 15`),
    uniqueIndex("cocktails_name_lower_uniq").on(sql`LOWER(BTRIM(${table.name}))`),
    index("cocktails_name_trgm_idx").using("gin", table.name.op("gin_trgm_ops")),
    index("cocktails_description_trgm_idx").using("gin", table.description.op("gin_trgm_ops")),
    index("cocktails_attribution_trgm_idx").using("gin", table.attribution.op("gin_trgm_ops")),
    index("cocktails_flavor_profiles_gin_idx").using("gin", table.flavorProfiles),
    index("cocktails_tags_gin_idx").using("gin", table.tags),
    index("cocktails_base_spirit_idx").on(table.baseSpirit),
  ],
);

export const recipeItems = pgTable(
  "recipe_items",
  {
    id: uuid("id").primaryKey(),
    cocktailId: uuid("cocktail_id")
      .notNull()
      .references(() => cocktails.id, { onDelete: "cascade" }),
    ingredientId: uuid("ingredient_id").notNull(),
    pinnedBottleId: uuid("pinned_bottle_id"),
    quantity: numeric("quantity", { precision: 8, scale: 3 }),
    unit: text("unit").notNull(),
    preparationNote: text("preparation_note"),
    isRequired: boolean("is_required").notNull().default(true),
    displayOrder: integer("display_order").notNull(),
  },
  (table) => [
    // STR-021 maps 23503 races by these two constraint names.
    foreignKey({
      name: "recipe_items_ingredient_id_fkey",
      columns: [table.ingredientId],
      foreignColumns: [canonicalIngredients.id],
    }).onDelete("restrict"),
    // MATCH SIMPLE: a NULL pin is unchecked; a non-null pin must belong to ingredient_id.
    foreignKey({
      name: "recipe_items_pinned_bottle_fk",
      columns: [table.pinnedBottleId, table.ingredientId],
      foreignColumns: [stockedBottles.id, stockedBottles.ingredientId],
    }).onDelete("restrict"),
    check("recipe_items_unit_check", trimmedLength(table.unit, 32)),
    check("recipe_items_preparation_note_check", optionalTrimmedLength(table.preparationNote, 150)),
    check("recipe_items_display_order_check", sql`${table.displayOrder} >= 0`),
    check(
      "recipe_items_quantity_unit_chk",
      sql`(${table.quantity} IS NOT NULL AND ${table.quantity} > 0) OR (${table.quantity} IS NULL AND LOWER(BTRIM(${table.unit})) IN (${literals(UNMEASURED_UNITS)}))`,
    ),
    index("recipe_items_cocktail_order_idx").on(table.cocktailId, table.displayOrder, table.id),
    index("recipe_items_ingredient_id_idx").on(table.ingredientId),
    index("recipe_items_pinned_bottle_id_idx")
      .on(table.pinnedBottleId)
      .where(sql`${table.pinnedBottleId} IS NOT NULL`),
  ],
);

export const cocktailPhotos = pgTable(
  "cocktail_photos",
  {
    id: uuid("id").primaryKey(),
    cocktailId: uuid("cocktail_id")
      .notNull()
      .references(() => cocktails.id, { onDelete: "cascade" }),
    isHero: boolean("is_hero").notNull().default(false),
    displayOrder: integer("display_order").notNull(),
    altText: text("alt_text"),
    mimeType: text("mime_type").notNull().default("image/webp"),
    thumbWidth: integer("thumb_width").notNull(),
    thumbHeight: integer("thumb_height").notNull(),
    thumbByteSize: integer("thumb_byte_size").notNull(),
    detailWidth: integer("detail_width").notNull(),
    detailHeight: integer("detail_height").notNull(),
    detailByteSize: integer("detail_byte_size").notNull(),
    displayWidth: integer("display_width").notNull(),
    displayHeight: integer("display_height").notNull(),
    displayByteSize: integer("display_byte_size").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    check("cocktail_photos_display_order_check", sql`${table.displayOrder} >= 0`),
    check("cocktail_photos_alt_text_check", optionalTrimmedLength(table.altText, 200)),
    check("cocktail_photos_mime_type_check", sql`${table.mimeType} = 'image/webp'`),
    check("cocktail_photos_thumb_width_check", positiveUpTo(table.thumbWidth, 640)),
    check("cocktail_photos_thumb_height_check", positiveUpTo(table.thumbHeight, 640)),
    check("cocktail_photos_thumb_byte_size_check", sql`${table.thumbByteSize} > 0`),
    check("cocktail_photos_detail_width_check", positiveUpTo(table.detailWidth, 1200)),
    check("cocktail_photos_detail_height_check", positiveUpTo(table.detailHeight, 1200)),
    check("cocktail_photos_detail_byte_size_check", sql`${table.detailByteSize} > 0`),
    check("cocktail_photos_display_width_check", positiveUpTo(table.displayWidth, 2048)),
    check("cocktail_photos_display_height_check", positiveUpTo(table.displayHeight, 2048)),
    check("cocktail_photos_display_byte_size_check", sql`${table.displayByteSize} > 0`),
    uniqueIndex("cocktail_photos_one_hero_per_cocktail_uniq")
      .on(table.cocktailId)
      .where(sql`${table.isHero} = true`),
    // DEFERRABLE INITIALLY DEFERRED in the migration, so in-transaction reorders do not collide.
    unique("cocktail_photos_cocktail_display_order_uniq").on(table.cocktailId, table.displayOrder),
    index("cocktail_photos_cocktail_order_tiebreak_idx").on(
      table.cocktailId,
      table.displayOrder.asc(),
      table.createdAt.asc(),
      table.id.asc(),
    ),
  ],
);

/** Singleton guest catalog settings. The migration hand-appends the seed row; keep it when regenerating. */
export const catalogFeatureSettings = pgTable(
  "catalog_feature_settings",
  {
    id: integer("id").primaryKey().default(CATALOG_FEATURE_SETTINGS_SINGLETON_ID),
    featuredCocktailId: uuid("featured_cocktail_id").references(() => cocktails.id, { onDelete: "set null" }),
    featuredNote: text("featured_note"),
    showFavouritesShelf: boolean("show_favourites_shelf").notNull().default(true),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check("chk_catalog_feature_settings_singleton", sql`${table.id} = ${sql.raw(String(CATALOG_FEATURE_SETTINGS_SINGLETON_ID))}`),
    check(
      "chk_catalog_feature_settings_note_length",
      optionalTrimmedLength(table.featuredNote, MAX_FEATURED_NOTE_LENGTH),
    ),
    index("idx_catalog_feature_settings_featured_cocktail").on(table.featuredCocktailId),
  ],
);

export const canonicalIngredientsRelations = relations(canonicalIngredients, ({ many }) => ({
  stockedBottles: many(stockedBottles),
  recipeItems: many(recipeItems),
}));

export const stockedBottlesRelations = relations(stockedBottles, ({ one, many }) => ({
  ingredient: one(canonicalIngredients, {
    fields: [stockedBottles.ingredientId],
    references: [canonicalIngredients.id],
  }),
  pinnedBy: many(recipeItems),
}));

export const cocktailsRelations = relations(cocktails, ({ many }) => ({
  recipeItems: many(recipeItems),
  photos: many(cocktailPhotos),
}));

export const recipeItemsRelations = relations(recipeItems, ({ one }) => ({
  cocktail: one(cocktails, { fields: [recipeItems.cocktailId], references: [cocktails.id] }),
  ingredient: one(canonicalIngredients, {
    fields: [recipeItems.ingredientId],
    references: [canonicalIngredients.id],
  }),
  pinnedBottle: one(stockedBottles, { fields: [recipeItems.pinnedBottleId], references: [stockedBottles.id] }),
}));

export const cocktailPhotosRelations = relations(cocktailPhotos, ({ one }) => ({
  cocktail: one(cocktails, { fields: [cocktailPhotos.cocktailId], references: [cocktails.id] }),
}));

export type CanonicalIngredientRow = typeof canonicalIngredients.$inferSelect;
export type NewCanonicalIngredientRow = typeof canonicalIngredients.$inferInsert;
export type StockedBottleRow = typeof stockedBottles.$inferSelect;
export type NewStockedBottleRow = typeof stockedBottles.$inferInsert;
export type CocktailRow = typeof cocktails.$inferSelect;
export type NewCocktailRow = typeof cocktails.$inferInsert;
export type RecipeItemRow = typeof recipeItems.$inferSelect;
export type NewRecipeItemRow = typeof recipeItems.$inferInsert;
export type CocktailPhotoRow = typeof cocktailPhotos.$inferSelect;
export type NewCocktailPhotoRow = typeof cocktailPhotos.$inferInsert;
