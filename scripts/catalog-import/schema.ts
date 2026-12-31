// Strict schema of the local catalog import manifest (#350). The limits mirror the /api/v1 request
// schemas, so a manifest that parses here is not refused by the server for its shape.
import { z } from "zod";

import { INGREDIENT_CATEGORIES, UNMEASURED_UNITS } from "../../src/db/schema/catalog";

export const MAX_RECIPE_ITEMS = 50;
export const MAX_PHOTOS_PER_COCKTAIL = 20;
export const MAX_ALT_TEXT = 200;
export const MAX_PHOTO_DISPLAY_ORDER = 2_000_000_000;
export const MAX_RECIPE_DISPLAY_ORDER = 2_147_483_647;
export const MIN_QUANTITY = 0.001;
export const MAX_QUANTITY = 9999.999;

/** Matches PostgreSQL `LOWER(BTRIM(...))`, which the catalog's unique indexes use. */
export function normalizeCatalogKey(value: string): string {
  return value.trim().toLowerCase();
}

/** Lengths count code points, as PostgreSQL's char_length does. */
const text = (min: number, max: number, base = z.string().trim()) =>
  base
    .refine((value) => !value.includes("\0"), "must not contain a NUL character")
    .refine((value) => !/\p{Surrogate}/u.test(value), "must not contain an unpaired surrogate")
    .refine((value) => [...value].length >= min, `must be at least ${min} character(s)`)
    .refine((value) => [...value].length <= max, `must be at most ${max} characters`);

const lowered = (min: number, max: number) => text(min, max, z.string().trim().toLowerCase());

/** Omitted, null, empty and whitespace-only all come out as null. */
const optionalText = (max: number, base = z.string().trim()) =>
  text(0, max, base)
    .nullable()
    .default(null)
    .transform((value) => value || null);

const tokenList = (maxItems: number) =>
  z
    .array(lowered(1, 40))
    .overwrite((values) => [...new Set(values)])
    .max(maxItems)
    .default([]);

const withDefaultOrder = <T extends { displayOrder?: number | undefined }>(items: T[]) =>
  items.map((item, index) => ({ ...item, displayOrder: item.displayOrder ?? index }));

const bottle = z.strictObject({
  brandName: text(1, 120),
  inStock: z.boolean().default(true),
  note: optionalText(200),
});

const ingredient = z.strictObject({
  name: text(1, 100),
  category: z.enum(INGREDIENT_CATEGORIES),
  // Left undefined when omitted: it must not be set on an ingredient that has bottles.
  inStock: z.boolean().optional(),
  bottles: z.array(bottle).default([]),
});

const recipeItem = z
  .strictObject({
    ingredient: text(1, 100),
    pinnedBottle: optionalText(120),
    quantity: z
      .number()
      .min(MIN_QUANTITY)
      .max(MAX_QUANTITY)
      // The server's rule.
      .refine((value) => Number(value.toFixed(3)) === value, "must have at most 3 decimal places")
      .nullable()
      .default(null),
    unit: text(1, 32),
    preparationNote: optionalText(150),
    isRequired: z.boolean().default(true),
    displayOrder: z.int().min(0).max(MAX_RECIPE_DISPLAY_ORDER).optional(),
  })
  .refine(
    (item) =>
      item.quantity !== null ||
      typeof item.unit !== "string" ||
      (UNMEASURED_UNITS as readonly string[]).includes(item.unit.toLowerCase()),
    {
      path: ["quantity"],
      message: `quantity may be null only when unit is one of: ${UNMEASURED_UNITS.join(", ")}`,
      // Runs even when a sibling field is invalid, so one pass reports everything.
      when: ({ value }) => typeof value === "object" && value !== null,
    },
  );

const photo = z.strictObject({
  file: text(1, 1024),
  isHero: z.boolean().default(false),
  displayOrder: z.int().min(0).max(MAX_PHOTO_DISPLAY_ORDER).optional(),
  altText: optionalText(MAX_ALT_TEXT),
});

const photos = z
  .array(photo)
  .max(MAX_PHOTOS_PER_COCKTAIL)
  .refine((items) => items.filter((item) => item?.isHero === true).length <= 1, {
    message: "at most one photo per cocktail may set isHero",
    when: ({ value }) => Array.isArray(value),
  })
  .transform(withDefaultOrder)
  .default([]);

const cocktail = z.strictObject({
  name: text(1, 120),
  description: optionalText(500),
  preparationSteps: z.array(text(1, 500)).min(1).max(30),
  preparationNotes: optionalText(1000),
  attribution: optionalText(200),
  baseSpirit: optionalText(50, z.string().trim().toLowerCase()),
  flavorProfiles: tokenList(10),
  tags: tokenList(15),
  recipeItems: z.array(recipeItem).min(1).max(MAX_RECIPE_ITEMS).transform(withDefaultOrder),
  photos,
});

export const catalogManifestSchema = z.strictObject({
  version: z.literal(1),
  ingredients: z.array(ingredient),
  cocktails: z.array(cocktail),
});

export type CatalogManifest = z.output<typeof catalogManifestSchema>;
export type ManifestIngredient = CatalogManifest["ingredients"][number];
export type ManifestBottle = ManifestIngredient["bottles"][number];
export type ManifestCocktail = CatalogManifest["cocktails"][number];
export type ManifestRecipeItem = ManifestCocktail["recipeItems"][number];
export type ManifestPhoto = ManifestCocktail["photos"][number];
