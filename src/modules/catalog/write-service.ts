// CTR-004 Cocktail, Canonical Ingredient and Stocked Bottle mutations (STR-021, DOM-003, DOM-004).
// Callers authenticate and validate the request first, so no body is read while a lock is held.
import { asc, count, eq, inArray, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { z } from "zod";

import { guardedTransaction, type DbTransaction } from "@/db";
import {
  canonicalIngredients,
  cocktailPhotos,
  cocktails,
  recipeItems,
  stockedBottles,
  type CanonicalIngredientRow,
  type StockedBottleRow,
} from "@/db/schema/catalog";
import {
  badRequest,
  conflict,
  MAX_VALIDATION_ISSUES,
  MAX_VALIDATION_MESSAGE_LENGTH,
  notFound,
  serviceUnavailable,
  validationError,
  type ValidationFieldIssue,
} from "@/lib/http/errors";
import { formatUtcIso } from "@/lib/http/headers";
import { withIdempotencyKey } from "@/modules/access/idempotency";
import { logDbWarning } from "@/modules/access/rate-limit";
import { enqueueMediaDeletions, triggerOutboxDrain } from "@/modules/media/outbox";
import { buildCocktailPhotoKeys } from "@/modules/media/photo-pipeline";
import { getCocktailTotalReviewCount } from "@/modules/reviews/projections";
import { cocktailIsMakeableSql, computeEffectiveInStock, isUuid, byName } from "./makeable";
import type {
  BottleInput,
  BottlePatchInput,
  CocktailInput,
  CocktailPatchInput,
  IngredientInput,
  IngredientPatchInput,
  RecipeItemInput,
} from "./openapi-catalog-write";
import { getCocktailDetail, getIngredientDetail, type CocktailDetail } from "./read-service";

// ---------------------------------------------------------------------------
// CTR-005 and CTR-007 adapters
// ---------------------------------------------------------------------------

const realAdapters = {
  getCocktailTotalReviewCount,
  enqueueMediaDeletions,
  triggerOutboxDrain,
  /** Runs between the reference pre-check and the recipe insert. A test seam for the FK race. */
  beforeRecipeInsert: async (): Promise<void> => {},
};

export type CatalogWriteAdapters = typeof realAdapters;

let adapters: CatalogWriteAdapters = realAdapters;

/** Replaces adapters in tests; no argument restores the real ones. */
export function setCatalogWriteAdaptersForTest(overrides: Partial<CatalogWriteAdapters> = {}): void {
  adapters = { ...realAdapters, ...overrides };
}

// ---------------------------------------------------------------------------
// Request parsing
// ---------------------------------------------------------------------------

export function requireUuid(value: string, resource: string): string {
  if (!isUuid(value)) throw badRequest(`The ${resource} id is not a valid UUID.`);
  return value.toLowerCase();
}

const bounded = (value: string) => value.slice(0, MAX_VALIDATION_MESSAGE_LENGTH);

const fieldPath = (path: PropertyKey[]) =>
  path.reduce<string>(
    (field, key) => (typeof key === "number" ? `${field}[${key}]` : field ? `${field}.${String(key)}` : String(key)),
    "",
  );

/** A 422 naming each field as `recipeItems[0].unit`. An unknown key is reported as its own field. */
export function parseInput<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const fields = result.error.issues.flatMap((issue): ValidationFieldIssue[] => {
    const paths =
      issue.code === "unrecognized_keys" ? issue.keys.map((key) => [...issue.path, key]) : [issue.path];
    return paths.map((path) => ({
      field: bounded(fieldPath(path) || "body"),
      code: issue.code,
      message: bounded(issue.message),
    }));
  });
  throw validationError(fields.slice(0, MAX_VALIDATION_ISSUES));
}

export interface CocktailDeleteQuery {
  confirmDeleteReviews: boolean;
  expectedReviewCount: number | null;
}

export function parseCocktailDeleteQuery(searchParams: URLSearchParams): CocktailDeleteQuery {
  const issues: ValidationFieldIssue[] = [];
  const single = (field: string, valid: (raw: string) => boolean, message: string): string | null => {
    const values = searchParams.getAll(field);
    if (values.length === 0) return null;
    if (values.length === 1 && valid(values[0]!)) return values[0]!;
    issues.push({ field, code: "invalid_value", message });
    return null;
  };
  const confirm = single(
    "confirmDeleteReviews",
    (raw) => raw === "true" || raw === "false",
    "confirmDeleteReviews must be true or false",
  );
  const expected = single(
    "expectedReviewCount",
    (raw) => /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)),
    "expectedReviewCount must be a non-negative integer",
  );
  if (issues.length > 0) throw validationError(issues);
  return { confirmDeleteReviews: confirm === "true", expectedReviewCount: expected === null ? null : Number(expected) };
}

// ---------------------------------------------------------------------------
// Database errors
// ---------------------------------------------------------------------------

/** Drizzle wraps the driver error, so the cause chain is searched. */
function pgError(error: unknown): { code?: string; constraint?: string } {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    if (typeof (current as { code?: unknown }).code === "string") return current as { code?: string };
    current = current.cause;
  }
  return {};
}

const DUPLICATES: Record<string, string> = {
  cocktails_name_lower_uniq: "A Cocktail with this name already exists.",
  canonical_ingredients_name_lower_uniq: "An Ingredient with this name already exists.",
  stocked_bottles_ingredient_brand_lower_uniq: "This Ingredient already has a bottle with this brand name.",
};

/** A reference that disappeared between the pre-check and the write. */
const REFERENCES: Record<string, ValidationFieldIssue> = {
  recipe_items_ingredient_id_fkey: {
    field: "recipeItems",
    code: "invalid_reference",
    message: "A referenced ingredient does not exist",
  },
  recipe_items_pinned_bottle_fk: {
    field: "recipeItems",
    code: "invalid_reference",
    message: "A pinned bottle does not exist for its ingredient",
  },
};

async function mappingWriteErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const { code, constraint = "" } = pgError(error);
    if (code === "23505" && DUPLICATES[constraint]) throw conflict("DUPLICATE_RESOURCE", DUPLICATES[constraint]);
    if (code === "23503" && REFERENCES[constraint]) throw validationError([REFERENCES[constraint]]);
    throw error;
  }
}

const write = <T>(work: (tx: DbTransaction) => Promise<T>): Promise<T> =>
  mappingWriteErrors(() => guardedTransaction(work));

export interface IdempotentRequest {
  actorKey: string;
  idempotencyKey: string | null;
  path: string;
  rawBytes: Buffer;
  /** Only names the request in logs. */
  requestId?: string;
}

/** A 201 POST whose response is cached for replay when an Idempotency-Key is supplied. */
async function create<T>(request: IdempotentRequest, work: (tx: DbTransaction) => Promise<T>) {
  const { statusCode, body } = await mappingWriteErrors(() =>
    withIdempotencyKey({
      actorKey: request.actorKey,
      idempotencyKey: request.idempotencyKey,
      method: "POST",
      path: request.path,
      requestFingerprint: request.rawBytes,
      requestId: request.requestId,
      execute: async (tx) => ({ statusCode: 201, body: await work(tx) }),
    }),
  );
  return { status: statusCode, body };
}

// ---------------------------------------------------------------------------
// Cocktails
// ---------------------------------------------------------------------------

export interface CocktailViewer {
  includeTotalReviewCount: boolean;
  requestId?: string;
}

const emptyToNull = (value: string | null | undefined): string | null => value || null;

/** Only the keys the caller sent, so a PATCH leaves the rest alone. */
function cocktailColumns(input: CocktailPatchInput) {
  const nullable = ["description", "preparationNotes", "attribution", "baseSpirit"] as const;
  return {
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.preparationSteps === undefined ? {} : { preparationSteps: input.preparationSteps }),
    ...(input.flavorProfiles === undefined ? {} : { flavorProfiles: input.flavorProfiles }),
    ...(input.tags === undefined ? {} : { tags: input.tags }),
    ...Object.fromEntries(
      nullable.filter((key) => input[key] !== undefined).map((key) => [key, emptyToNull(input[key])]),
    ),
  };
}

async function insertRecipe(tx: DbTransaction, cocktailId: string, items: RecipeItemInput[]): Promise<void> {
  const ingredientIds = [...new Set(items.map((item) => item.ingredientId.toLowerCase()))];
  const pinnedIds = [...new Set(items.flatMap((item) => item.pinnedBottleId?.toLowerCase() ?? []))];
  const ingredients = await tx
    .select({ id: canonicalIngredients.id })
    .from(canonicalIngredients)
    .where(inArray(canonicalIngredients.id, ingredientIds));
  const bottles =
    pinnedIds.length === 0
      ? []
      : await tx
          .select({ id: stockedBottles.id, ingredientId: stockedBottles.ingredientId })
          .from(stockedBottles)
          .where(inArray(stockedBottles.id, pinnedIds));
  const known = new Set(ingredients.map((row) => row.id));
  const parentOf = new Map(bottles.map((row) => [row.id, row.ingredientId]));

  const issues: ValidationFieldIssue[] = [];
  const invalid = (index: number, key: string, message: string) =>
    issues.push({ field: `recipeItems[${index}].${key}`, code: "invalid_reference", message });
  const rows = items.map((item, index) => {
    const ingredientId = item.ingredientId.toLowerCase();
    const pinnedBottleId = item.pinnedBottleId?.toLowerCase() ?? null;
    if (!known.has(ingredientId)) invalid(index, "ingredientId", "The ingredient does not exist");
    if (pinnedBottleId !== null) {
      const parent = parentOf.get(pinnedBottleId);
      if (parent === undefined) invalid(index, "pinnedBottleId", "The bottle does not exist");
      else if (parent !== ingredientId) invalid(index, "pinnedBottleId", "The bottle belongs to another ingredient");
    }
    return {
      id: uuidv7(),
      cocktailId,
      ingredientId,
      pinnedBottleId,
      quantity: item.quantity === null ? null : String(item.quantity),
      unit: item.unit,
      preparationNote: emptyToNull(item.preparationNote),
      isRequired: item.isRequired,
      displayOrder: item.displayOrder,
    };
  });
  if (issues.length > 0) throw validationError(issues.slice(0, MAX_VALIDATION_ISSUES));

  await adapters.beforeRecipeInsert();
  await tx.insert(recipeItems).values(rows);
}

async function detailOf(tx: DbTransaction, cocktailId: string, viewer: CocktailViewer): Promise<CocktailDetail> {
  return (await getCocktailDetail(cocktailId, viewer, tx))!;
}

export function createCocktail(input: CocktailInput, viewer: CocktailViewer, request: IdempotentRequest) {
  return create(request, async (tx) => {
    const id = uuidv7();
    const now = new Date();
    await tx.insert(cocktails).values({
      ...cocktailColumns(input),
      id,
      name: input.name,
      preparationSteps: input.preparationSteps,
      createdAt: now,
      updatedAt: now,
    });
    await insertRecipe(tx, id, input.recipeItems);
    return detailOf(tx, id, viewer);
  });
}

async function lockCocktail(tx: DbTransaction, id: string): Promise<void> {
  const [row] = await tx.select({ id: cocktails.id }).from(cocktails).where(eq(cocktails.id, id)).for("update");
  if (!row) throw notFound();
}

export function updateCocktail(id: string, input: CocktailPatchInput, viewer: CocktailViewer) {
  return write(async (tx) => {
    await lockCocktail(tx, id);
    await tx
      .update(cocktails)
      .set({ ...cocktailColumns(input), updatedAt: new Date() })
      .where(eq(cocktails.id, id));
    if (input.recipeItems) {
      await tx.delete(recipeItems).where(eq(recipeItems.cocktailId, id));
      await insertRecipe(tx, id, input.recipeItems);
    }
    return detailOf(tx, id, viewer);
  });
}

/** PUT: every optional field the caller left out is reset. */
export function replaceCocktail(id: string, input: CocktailInput, viewer: CocktailViewer) {
  return updateCocktail(
    id,
    {
      ...input,
      description: input.description ?? null,
      preparationNotes: input.preparationNotes ?? null,
      attribution: input.attribution ?? null,
      baseSpirit: input.baseSpirit ?? null,
      flavorProfiles: input.flavorProfiles ?? [],
      tags: input.tags ?? [],
    },
    viewer,
  );
}

/** Fails closed: without an authoritative count nothing is deleted. */
async function totalReviews(tx: DbTransaction, cocktailId: string, requestId?: string): Promise<number> {
  try {
    return await adapters.getCocktailTotalReviewCount(tx, cocktailId);
  } catch (error) {
    logDbWarning("review_projection_unavailable", error, requestId);
    throw serviceUnavailable();
  }
}

export async function deleteCocktail(id: string, query: CocktailDeleteQuery, requestId?: string) {
  const result = await write(async (tx) => {
    // Blocks review inserts, whose foreign key needs a share lock on this row, until commit.
    await lockCocktail(tx, id);
    const reviewCount = await totalReviews(tx, id, requestId);
    const photos = await tx.select({ id: cocktailPhotos.id }).from(cocktailPhotos).where(eq(cocktailPhotos.cocktailId, id));
    const photoCount = photos.length;

    const changed = query.expectedReviewCount !== null && reviewCount !== query.expectedReviewCount;
    if (changed || (reviewCount >= 1 && !query.confirmDeleteReviews)) {
      throw conflict(
        "CONFIRMATION_REQUIRED",
        `Cocktail has ${reviewCount} existing review(s) that will be permanently deleted. ` +
          "Re-submit with ?confirmDeleteReviews=true to confirm.",
        {
          reviewCount,
          photoCount,
          confirmationParam: "confirmDeleteReviews=true",
          expectedReviewCountParam: "expectedReviewCount",
        },
      );
    }

    await adapters.enqueueMediaDeletions(
      tx,
      photos.flatMap((photo) => Object.values(buildCocktailPhotoKeys(id, photo.id))),
    );
    await tx.delete(cocktails).where(eq(cocktails.id, id));
    return { id, deleted: true, deletedReviewCount: reviewCount, deletedPhotoCount: photoCount };
  });
  try {
    adapters.triggerOutboxDrain();
  } catch (error) {
    // The delete has committed; the retry sweeper drains what this missed.
    logDbWarning("outbox_drain_trigger_failed", error, requestId);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Canonical Ingredients
// ---------------------------------------------------------------------------

/** The lock that serializes every stock and bottle change under one ingredient. */
async function lockIngredient(tx: DbTransaction, id: string): Promise<CanonicalIngredientRow> {
  const [row] = await tx.select().from(canonicalIngredients).where(eq(canonicalIngredients.id, id)).for("update");
  if (!row) throw notFound();
  return row;
}

const bottlesOf = (tx: DbTransaction, ingredientId: string) =>
  tx
    .select({ inStock: stockedBottles.inStock })
    .from(stockedBottles)
    .where(eq(stockedBottles.ingredientId, ingredientId));

async function makeableByCocktail(tx: DbTransaction, ingredientId: string): Promise<Map<string, boolean>> {
  const rows = await tx
    .select({ id: cocktails.id, isMakeable: cocktailIsMakeableSql(cocktails.id) })
    .from(cocktails)
    .where(
      sql`EXISTS (SELECT 1 FROM recipe_items used
        WHERE used.cocktail_id = cocktails.id AND used.ingredient_id = ${ingredientId})`,
    );
  return new Map(rows.map((row) => [row.id, row.isMakeable]));
}

/**
 * How many referencing Cocktails `mutate` flips. Call with the ingredient row locked.
 *
 * An informational delta: the lock covers only this ingredient. Under READ COMMITTED, when two ingredients
 * of one Cocktail change stock at once, neither transaction sees the other's uncommitted change, so the
 * counts can slightly misreport (both may report 0 for a Cocktail that flipped). Stored stock and Makeable
 * state stay exact, because Makeable is derived on read.
 */
export async function computeAffectedMakeableCount<T>(
  tx: DbTransaction,
  ingredientId: string,
  mutate: () => Promise<T>,
): Promise<{ result: T; affectedMakeableCocktailCount: number }> {
  const before = await makeableByCocktail(tx, ingredientId);
  const result = await mutate();
  const after = await makeableByCocktail(tx, ingredientId);
  const affectedMakeableCocktailCount = [...after].filter(([id, state]) => before.get(id) !== state).length;
  return { result, affectedMakeableCocktailCount };
}

export function createIngredient(input: IngredientInput, request: IdempotentRequest) {
  return create(request, async (tx) => {
    const id = uuidv7();
    const now = new Date();
    await tx.insert(canonicalIngredients).values({
      id,
      name: input.name,
      category: input.category,
      directInStock: input.inStock,
      createdAt: now,
      updatedAt: now,
    });
    return (await getIngredientDetail(id, tx))!;
  });
}

/** PATCH and the direct stock PUT. */
export function updateIngredient(id: string, input: IngredientPatchInput) {
  return write(async (tx) => {
    await lockIngredient(tx, id);
    if (input.inStock !== undefined && (await bottlesOf(tx, id)).length > 0) {
      throw validationError([
        {
          field: "inStock",
          code: "bottle_derived",
          message: "Stock is derived from this ingredient's bottles; change a bottle instead",
        },
      ]);
    }
    const apply = () =>
      tx
        .update(canonicalIngredients)
        .set({
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.category === undefined ? {} : { category: input.category }),
          ...(input.inStock === undefined ? {} : { directInStock: input.inStock }),
          updatedAt: new Date(),
        })
        .where(eq(canonicalIngredients.id, id));
    let affectedMakeableCocktailCount = 0;
    if (input.inStock === undefined) await apply();
    else ({ affectedMakeableCocktailCount } = await computeAffectedMakeableCount(tx, id, apply));
    return { ...(await getIngredientDetail(id, tx))!, affectedMakeableCocktailCount };
  });
}

const referencingCocktails = (
  tx: DbTransaction,
  column: typeof recipeItems.ingredientId | typeof recipeItems.pinnedBottleId,
  id: string,
) =>
  tx
    .select({ id: cocktails.id, name: cocktails.name })
    .from(recipeItems)
    .innerJoin(cocktails, eq(cocktails.id, recipeItems.cocktailId))
    .where(eq(column, id))
    // One row per cocktail. DISTINCT would not allow ordering by a collated name.
    .groupBy(cocktails.id)
    .orderBy(asc(byName(cocktails.name)), asc(cocktails.id));

export function deleteIngredient(id: string) {
  return write(async (tx) => {
    await lockIngredient(tx, id);
    const referencing = await referencingCocktails(tx, recipeItems.ingredientId, id);
    const [bottles] = await tx
      .select({ total: count() })
      .from(stockedBottles)
      .where(eq(stockedBottles.ingredientId, id));
    const stockedBottleCount = bottles!.total;
    if (referencing.length > 0 || stockedBottleCount > 0) {
      throw conflict("REFERENCE_CONFLICT", "The ingredient is still used by Cocktails or bottles.", {
        referencingCocktails: referencing,
        stockedBottleCount,
      });
    }
    await tx.delete(canonicalIngredients).where(eq(canonicalIngredients.id, id));
    return { deletedIngredientId: id, deleted: true };
  });
}

// ---------------------------------------------------------------------------
// Stocked Bottles
// ---------------------------------------------------------------------------

async function ingredientSummary(tx: DbTransaction, ingredientId: string) {
  const [row] = await tx.select().from(canonicalIngredients).where(eq(canonicalIngredients.id, ingredientId));
  const stock = computeEffectiveInStock(row!.directInStock, await bottlesOf(tx, ingredientId));
  return {
    id: row!.id,
    name: row!.name,
    stockMode: stock.stockMode,
    inStock: stock.effectiveInStock,
    bottleCount: stock.bottleCount,
    inStockBottleCount: stock.inStockBottleCount,
  };
}

async function bottleResult(tx: DbTransaction, bottle: StockedBottleRow, affectedMakeableCocktailCount: number) {
  const pinnedBy = await referencingCocktails(tx, recipeItems.pinnedBottleId, bottle.id);
  return {
    bottle: {
      id: bottle.id,
      ingredientId: bottle.ingredientId,
      brandName: bottle.brandName,
      inStock: bottle.inStock,
      note: bottle.note,
      pinnedCocktailCount: pinnedBy.length,
      createdAt: formatUtcIso(bottle.createdAt),
      updatedAt: formatUtcIso(bottle.updatedAt),
    },
    ingredient: await ingredientSummary(tx, bottle.ingredientId),
    affectedMakeableCocktailCount,
  };
}

const touchIngredient = (tx: DbTransaction, id: string, now: Date, extra: { directInStock?: boolean } = {}) =>
  tx
    .update(canonicalIngredients)
    .set({ ...extra, updatedAt: now })
    .where(eq(canonicalIngredients.id, id));

export function createBottle(ingredientId: string, input: BottleInput, request: IdempotentRequest) {
  return create(request, async (tx) => {
    await lockIngredient(tx, ingredientId);
    const isFirst = (await bottlesOf(tx, ingredientId)).length === 0;
    const { result, affectedMakeableCocktailCount } = await computeAffectedMakeableCount(tx, ingredientId, async () => {
      const now = new Date();
      const [bottle] = await tx
        .insert(stockedBottles)
        .values({
          id: uuidv7(),
          ingredientId,
          brandName: input.brandName,
          inStock: input.inStock,
          note: emptyToNull(input.note),
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await touchIngredient(tx, ingredientId, now, isFirst ? { directInStock: false } : {});
      return bottle!;
    });
    return bottleResult(tx, result, affectedMakeableCocktailCount);
  });
}

/**
 * Locks the bottle's ingredient, then re-reads the bottle: it may have been deleted while this
 * transaction waited for the lock.
 */
async function lockBottle(tx: DbTransaction, id: string): Promise<StockedBottleRow> {
  const byId = () => tx.select().from(stockedBottles).where(eq(stockedBottles.id, id));
  const [found] = await byId();
  if (!found) throw notFound();
  await lockIngredient(tx, found.ingredientId);
  const [bottle] = await byId();
  if (!bottle) throw notFound();
  return bottle;
}

/** PATCH and the bottle stock PUT. */
export function updateBottle(id: string, input: BottlePatchInput) {
  return write(async (tx) => {
    const { ingredientId } = await lockBottle(tx, id);
    const { result, affectedMakeableCocktailCount } = await computeAffectedMakeableCount(tx, ingredientId, async () => {
      const now = new Date();
      const [bottle] = await tx
        .update(stockedBottles)
        .set({
          ...(input.brandName === undefined ? {} : { brandName: input.brandName }),
          ...(input.note === undefined ? {} : { note: emptyToNull(input.note) }),
          ...(input.inStock === undefined ? {} : { inStock: input.inStock }),
          updatedAt: now,
        })
        .where(eq(stockedBottles.id, id))
        .returning();
      await touchIngredient(tx, ingredientId, now);
      return bottle!;
    });
    return bottleResult(tx, result, affectedMakeableCocktailCount);
  });
}

export function deleteBottle(id: string) {
  return write(async (tx) => {
    const { ingredientId } = await lockBottle(tx, id);
    const pinnedBy = await referencingCocktails(tx, recipeItems.pinnedBottleId, id);
    if (pinnedBy.length > 0) {
      throw conflict("REFERENCE_CONFLICT", "The bottle is pinned by Cocktail recipes.", {
        referencingCocktails: pinnedBy,
      });
    }
    await tx.delete(stockedBottles).where(eq(stockedBottles.id, id));
    const reverted = (await bottlesOf(tx, ingredientId)).length === 0;
    await touchIngredient(tx, ingredientId, new Date(), reverted ? { directInStock: false } : {});
    return {
      deletedBottleId: id,
      ingredient: await ingredientSummary(tx, ingredientId),
      revertedToDirectOutOfStock: reverted,
    };
  });
}
