// CTR-003 Catalog Viewer reads (STR-020), shared by the GET routes and by server components.
// Callers authenticate first, except for the gate teaser (ADR-0002). Each read runs on one snapshot, so filters and hydrated fields agree.
import { and, asc, count, desc, eq, inArray, is, ne, or, sql, type SQL } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { z } from "zod";

import { db, guardedTransaction, type DbExecutor } from "@/db";
import {
  CATALOG_FEATURE_SETTINGS_SINGLETON_ID,
  canonicalIngredients,
  catalogFeatureSettings,
  cocktailPhotos,
  cocktails,
  INGREDIENT_CATEGORIES,
  recipeItems,
  stockedBottles,
  type IngredientCategory,
} from "@/db/schema/catalog";
import { AppError, serviceUnavailable, validationError, ValidationError, type ValidationFieldIssue } from "@/lib/http/errors";
import { formatUtcIso } from "@/lib/http/headers";
import { buildPaginatedResponse, parsePaginationParams, parseSearchQuery, parseSortParam } from "@/lib/http/pagination";
import { isTransientDbError } from "@/modules/access/access-service";
import { logDbWarning } from "@/modules/access/rate-limit";
import * as reviews from "@/modules/reviews/projections";
import type { AggregateRating } from "@/modules/reviews/projections";
import {
  cocktailIsMakeableSql,
  cocktailMatchesBottleFilterSql,
  cocktailMatchesFreeTextSql,
  byName,
  computeCocktailMakeableState,
  computeEffectiveInStock,
  computeItemSatisfied,
  computeMatchedBottles,
  contains,
  ingredientEffectiveInStockSql,
  isUuid,
} from "./makeable";
import { getMediaEligibility } from "./projections";
import {
  BOTTLE_SORTS,
  COCKTAIL_SORTS,
  INGREDIENT_SORTS,
  type bottleListItem,
  type bottleSummary as bottleSummarySchema,
  type catalogFacets,
  type cocktailCard,
  type cocktailDetail,
  type ingredientListItem,
  type recipeBottle as recipeBottleSchema,
  type variant,
  type variants,
} from "./openapi-catalog-read";

const MAX_BRAND_LENGTH = 120;

export { BOTTLE_SORTS, COCKTAIL_SORTS, INGREDIENT_SORTS };

export type CocktailSort = (typeof COCKTAIL_SORTS)[number];
export type IngredientSort = (typeof INGREDIENT_SORTS)[number];
export type BottleSort = (typeof BOTTLE_SORTS)[number];

interface Page {
  limit: number;
  offset: number;
}

export interface CocktailFacetsQuery {
  makeableOnly: boolean;
  q: string | null;
  brand: string | null;
  bottleId: string | null;
  ingredientIds: string[];
  baseSpirits: string[];
  flavorProfiles: string[];
  tags: string[];
}

export interface CocktailListQuery extends CocktailFacetsQuery, Page {
  sort: CocktailSort;
}

export interface IngredientListQuery extends Page {
  q: string | null;
  categories: IngredientCategory[];
  inStock: boolean | null;
  includeBottles: boolean;
  sort: IngredientSort;
}

export interface BottleListQuery extends Page {
  q: string | null;
  ingredientId: string | null;
  inStock: boolean | null;
  sort: BottleSort;
}

// Derived from the published schemas, so a response and its OpenAPI description cannot drift.
export type PhotoVariant = z.infer<typeof variant>;
export type PhotoVariants = z.infer<typeof variants>;
export type CocktailCard = z.infer<typeof cocktailCard>;
export type CatalogFacets = z.infer<typeof catalogFacets>;
export type RecipeBottle = z.infer<typeof recipeBottleSchema>;
export type CocktailDetail = z.infer<typeof cocktailDetail>;
export type CocktailDetailRecipeItem = CocktailDetail["recipeItems"][number];
export type StockedBottleSummary = z.infer<typeof bottleSummarySchema>;
export type IngredientResource = z.infer<typeof ingredientListItem>;
export type BottleListItem = z.infer<typeof bottleListItem>;

export interface DetailOptions {
  includeTotalReviewCount?: boolean;
  /** Ties a failed review read to its response in the log. */
  requestId?: string;
}

// ---------------------------------------------------------------------------
// CTR-005 adapter
// ---------------------------------------------------------------------------

export type ReviewProjections = Pick<typeof reviews, "getAggregateRatings" | "getCocktailTotalReviewCount">;

let reviewOverrides: Partial<ReviewProjections> = {};

/** Replaces CTR-005 calls in tests; no argument restores the real projections. */
export function setReviewProjectionsForTest(overrides: Partial<ReviewProjections> = {}): void {
  reviewOverrides = overrides;
}

// SQLSTATE: five characters, at least one of them a digit, so that errno names such as EPERM do not count.
const SQLSTATE = /^(?=.*[0-9])[0-9A-Z]{5}$/;

/** A transient failure or any PostgreSQL error. Drizzle wraps the driver error, so the causes are searched. */
export function isDatabaseFailure(error: unknown): boolean {
  if (isTransientDbError(error)) return true;
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    const { code } = current as { code?: unknown };
    if (typeof code === "string" && SQLSTATE.test(code)) return true;
    current = current.cause;
  }
  return false;
}

/**
 * Fails closed: a review read the database did not complete is a 503, never a null or partial rating
 * (CTR-003). Anything else is a defect and stays a 500.
 */
async function fromReviews<T>(
  requestId: string | undefined,
  read: (projections: ReviewProjections) => Promise<T>,
): Promise<T> {
  try {
    return await read({ ...reviews, ...reviewOverrides });
  } catch (error) {
    if (error instanceof AppError || !isDatabaseFailure(error)) throw error;
    logDbWarning("review_projection_unavailable", error, requestId);
    throw serviceUnavailable();
  }
}

async function ratingsFor(
  cocktailIds: string[],
  tx: DbExecutor,
  requestId: string | undefined,
): Promise<(id: string) => AggregateRating> {
  const ratings = await fromReviews(requestId, (projections) => projections.getAggregateRatings(cocktailIds, tx));
  return (id) => ratings.get(id) ?? { averageRating: null, reviewCount: 0 };
}

// ---------------------------------------------------------------------------
// Query parsing. Everything bound to PostgreSQL text is checked for NUL first.
// ---------------------------------------------------------------------------

const invalid = (field: string, code: string, message: string) => validationError([{ field, code, message }]);

function assertNoNul(field: string, values: string[]): void {
  if (values.some((value) => value.includes("\0"))) {
    throw invalid(field, "invalid_string", `${field} must not contain a NUL character`);
  }
}

function parseSearchParam(searchParams: URLSearchParams): string | null {
  assertNoNul("q", searchParams.getAll("q"));
  return parseSearchQuery(searchParams);
}

function parseBrandParam(searchParams: URLSearchParams): string | null {
  assertNoNul("brand", searchParams.getAll("brand"));
  const brand = searchParams.get("brand")?.trim();
  if (!brand) return null;
  if ([...brand].length > MAX_BRAND_LENGTH) {
    throw invalid("brand", "too_big", `brand must be at most ${MAX_BRAND_LENGTH} characters`);
  }
  return brand;
}

/** Only `true` or `false`; an absent or empty value takes the fallback. */
export function parseStrictBooleanParam<T extends boolean | null>(
  searchParams: URLSearchParams,
  field: string,
  fallback: T,
): boolean | T {
  const raw = searchParams.get(field);
  if (raw === null || raw === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw invalid(field, "invalid_value", `${field} must be true or false`);
}

function parseUuidValues(searchParams: URLSearchParams, field: string): string[] {
  const values = searchParams.getAll(field);
  if (!values.every(isUuid)) throw invalid(field, "invalid_format", `${field} must be a UUID`);
  return [...new Set(values.map((value) => value.toLowerCase()))];
}

function parseFacet(searchParams: URLSearchParams, field: string): string[] {
  const values = searchParams.getAll(field);
  assertNoNul(field, values);
  return [...new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean))];
}

function parseCategories(searchParams: URLSearchParams): IngredientCategory[] {
  const values = parseFacet(searchParams, "category");
  const known = INGREDIENT_CATEGORIES.filter((category) => values.includes(category));
  if (known.length !== values.length) {
    throw invalid("category", "invalid_value", `category must be one of: ${INGREDIENT_CATEGORIES.join(", ")}`);
  }
  return known;
}

/** Runs every parser before failing, so one 422 lists all the offending parameters. */
function parseAll<T extends object>(parsers: { [K in keyof T]: () => T[K] }): T {
  const issues: ValidationFieldIssue[] = [];
  const result: Record<string, unknown> = {};
  for (const [key, parse] of Object.entries(parsers as Record<string, () => unknown>)) {
    try {
      result[key] = parse();
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      issues.push(...(error.details!.fields as ValidationFieldIssue[]));
    }
  }
  if (issues.length > 0) throw validationError(issues);
  return result as T;
}

function cocktailFilterParsers(searchParams: URLSearchParams) {
  return {
    makeableOnly: () => parseStrictBooleanParam(searchParams, "makeableOnly", true),
    q: () => parseSearchParam(searchParams),
    brand: () => parseBrandParam(searchParams),
    bottleId: () => (searchParams.has("bottleId") ? parseUuidValues(searchParams, "bottleId")[0]! : null),
    ingredientIds: () => parseUuidValues(searchParams, "ingredientId"),
    baseSpirits: () => parseFacet(searchParams, "baseSpirit"),
    flavorProfiles: () => parseFacet(searchParams, "flavorProfile"),
    tags: () => parseFacet(searchParams, "tag"),
  };
}

export function parseCocktailListQuery(searchParams: URLSearchParams): CocktailListQuery {
  const { page, ...query } = parseAll<Omit<CocktailListQuery, keyof Page> & { page: Page }>({
    page: () => parsePaginationParams(searchParams),
    ...cocktailFilterParsers(searchParams),
    sort: () => parseSortParam(searchParams, COCKTAIL_SORTS, "name"),
  });
  return { ...page, ...query };
}

/** The filters of `parseCocktailListQuery`; pagination and sort are ignored. */
export function parseCocktailFacetsQuery(searchParams: URLSearchParams): CocktailFacetsQuery {
  return parseAll<CocktailFacetsQuery>(cocktailFilterParsers(searchParams));
}

export function parseIngredientListQuery(searchParams: URLSearchParams): IngredientListQuery {
  const { page, ...query } = parseAll<Omit<IngredientListQuery, keyof Page> & { page: Page }>({
    page: () => parsePaginationParams(searchParams),
    q: () => parseSearchParam(searchParams),
    categories: () => parseCategories(searchParams),
    inStock: () => parseStrictBooleanParam(searchParams, "inStock", null),
    includeBottles: () => parseStrictBooleanParam(searchParams, "includeBottles", false),
    sort: () => parseSortParam(searchParams, INGREDIENT_SORTS, "name"),
  });
  return { ...page, ...query };
}

export function parseBottleListQuery(searchParams: URLSearchParams): BottleListQuery {
  const { page, ...query } = parseAll<Omit<BottleListQuery, keyof Page> & { page: Page }>({
    page: () => parsePaginationParams(searchParams),
    q: () => parseSearchParam(searchParams),
    ingredientId: () =>
      searchParams.has("ingredientId") ? parseUuidValues(searchParams, "ingredientId")[0]! : null,
    inStock: () => parseStrictBooleanParam(searchParams, "inStock", null),
    sort: () => parseSortParam(searchParams, BOTTLE_SORTS, "brandName"),
  });
  return { ...page, ...query };
}

// ---------------------------------------------------------------------------
// Shared hydration
// ---------------------------------------------------------------------------

/** A caller's transaction is used as is; otherwise the reads share one read-only snapshot. */
function onSnapshot<T>(txOrDb: DbExecutor, read: (tx: DbExecutor) => Promise<T>): Promise<T> {
  if (is(txOrDb, PgTransaction)) return read(txOrDb);
  return guardedTransaction(read, { isolationLevel: "repeatable read", accessMode: "read only" }, txOrDb);
}

const uuidArray = (ids: string[]) => sql`${sql.param(ids)}::uuid[]`;
const textArray = (values: string[]) => sql`${sql.param(values)}::text[]`;

const timestamps = (row: { createdAt: Date; updatedAt: Date }) => ({
  createdAt: formatUtcIso(row.createdAt),
  updatedAt: formatUtcIso(row.updatedAt),
});

function groupBy<T, K>(rows: T[], key: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

/** Bottles of the given ingredients, ordered `brandName ASC, id ASC`. */
async function bottlesByIngredient(ingredientIds: string[], tx: DbExecutor) {
  const rows =
    ingredientIds.length === 0
      ? []
      : await tx
          .select()
          .from(stockedBottles)
          .where(inArray(stockedBottles.ingredientId, ingredientIds))
          .orderBy(asc(byName(stockedBottles.brandName)), asc(stockedBottles.id));
  return groupBy(rows, (row) => row.ingredientId);
}

/** The bottles a `brand`, `bottleId` or `q` search can report, matched and ordered by PostgreSQL. */
async function bottleCandidates(
  ingredientIds: string[],
  { brand, bottleId, q }: CocktailListQuery,
  tx: DbExecutor,
) {
  if (ingredientIds.length === 0 || !(brand || bottleId || q)) return [];
  const brandName = sql`${stockedBottles.brandName}`;
  return tx
    .select({
      id: stockedBottles.id,
      ingredientId: stockedBottles.ingredientId,
      brandName: stockedBottles.brandName,
      inStock: stockedBottles.inStock,
      note: stockedBottles.note,
      brandMatches: brand ? sql<boolean>`${contains(brandName, brand)}` : sql<boolean>`true`,
      textMatches: q ? sql<boolean>`${contains(brandName, q)}` : sql<boolean>`false`,
    })
    .from(stockedBottles)
    .where(inArray(stockedBottles.ingredientId, ingredientIds))
    .orderBy(desc(stockedBottles.inStock), asc(byName(stockedBottles.brandName)), asc(stockedBottles.id));
}

/** Recipe items with their satisfaction state, per cocktail, plus the bottles behind them. */
async function loadRecipes(cocktailIds: string[], tx: DbExecutor) {
  const rows =
    cocktailIds.length === 0
      ? []
      : await tx
          .select({
            item: recipeItems,
            ingredientName: canonicalIngredients.name,
            category: canonicalIngredients.category,
            directInStock: canonicalIngredients.directInStock,
          })
          .from(recipeItems)
          .innerJoin(canonicalIngredients, eq(canonicalIngredients.id, recipeItems.ingredientId))
          .where(inArray(recipeItems.cocktailId, cocktailIds))
          .orderBy(asc(recipeItems.displayOrder), asc(recipeItems.id));
  const bottles = await bottlesByIngredient([...new Set(rows.map((row) => row.item.ingredientId))], tx);

  const items = rows.map(({ item, ingredientName, category, directInStock }) => {
    const siblings = bottles.get(item.ingredientId) ?? [];
    const stock = computeEffectiveInStock(directInStock, siblings);
    const pinned = siblings.find((bottle) => bottle.id === item.pinnedBottleId) ?? null;
    return {
      ...item,
      ingredientName,
      category,
      stockMode: stock.stockMode,
      ingredientInStock: stock.effectiveInStock,
      pinned,
      pinnedBottleName: pinned?.brandName ?? null,
      siblings,
      isSatisfied: computeItemSatisfied(item, stock.effectiveInStock, pinned?.inStock ?? null),
    };
  });
  return groupBy(items, (item) => item.cocktailId);
}

async function photosByCocktail(cocktailIds: string[], tx: DbExecutor) {
  const rows =
    cocktailIds.length === 0
      ? []
      : await tx
          .select()
          .from(cocktailPhotos)
          .where(inArray(cocktailPhotos.cocktailId, cocktailIds))
          .orderBy(asc(cocktailPhotos.displayOrder), asc(cocktailPhotos.createdAt), asc(cocktailPhotos.id));
  return groupBy(rows, (row) => row.cocktailId);
}

function variantsOf(photo: typeof cocktailPhotos.$inferSelect): PhotoVariants {
  const variant = (name: keyof PhotoVariants): PhotoVariant => ({
    url: `/api/v1/media/cocktails/${photo.id}/${name}`,
    width: photo[`${name}Width`],
    height: photo[`${name}Height`],
    byteSize: photo[`${name}ByteSize`],
    mimeType: "image/webp",
  });
  return { thumb: variant("thumb"), detail: variant("detail"), display: variant("display") };
}

// ---------------------------------------------------------------------------
// Cocktails
// ---------------------------------------------------------------------------

// Spelled out: Drizzle drops the table name in some join-free positions, rebinding "id" in a subquery.
const cocktailId = sql`cocktails.id`;

function cocktailFilters(query: CocktailFacetsQuery): SQL | undefined {
  const { makeableOnly, q, brand, bottleId, ingredientIds, baseSpirits, flavorProfiles, tags } = query;
  return and(
    makeableOnly ? cocktailIsMakeableSql(cocktails.id) : undefined,
    brand || bottleId ? cocktailMatchesBottleFilterSql(cocktails.id, { brand, bottleId, makeableOnly }) : undefined,
    q ? cocktailMatchesFreeTextSql(cocktails, q, makeableOnly) : undefined,
    ingredientIds.length > 0
      ? sql`EXISTS (SELECT 1 FROM recipe_items ri WHERE ri.cocktail_id = ${cocktailId}
          AND ri.ingredient_id = ANY(${uuidArray(ingredientIds)}))`
      : undefined,
    baseSpirits.length > 0 ? sql`${cocktails.baseSpirit} = ANY(${textArray(baseSpirits)})` : undefined,
    flavorProfiles.length > 0 ? sql`${cocktails.flavorProfiles} && ${textArray(flavorProfiles)}` : undefined,
    tags.length > 0 ? sql`${cocktails.tags} && ${textArray(tags)}` : undefined,
  );
}

const COCKTAIL_ORDER: Record<Exclude<CocktailSort, "rating" | "-rating">, SQL> = {
  name: asc(byName(cocktails.name)),
  "-name": desc(byName(cocktails.name)),
  createdAt: asc(cocktails.createdAt),
  "-createdAt": desc(cocktails.createdAt),
  updatedAt: asc(cocktails.updatedAt),
  "-updatedAt": desc(cocktails.updatedAt),
};

async function pageOfCocktails(query: CocktailListQuery, tx: DbExecutor, requestId: string | undefined) {
  const where = cocktailFilters(query);
  const { sort, limit, offset } = query;

  if (sort !== "rating" && sort !== "-rating") {
    const [counted] = await tx.select({ total: count() }).from(cocktails).where(where);
    const rows = await tx
      .select()
      .from(cocktails)
      .where(where)
      .orderBy(COCKTAIL_ORDER[sort], asc(cocktails.id))
      .limit(limit)
      .offset(offset);
    const ratingOf = await ratingsFor(rows.map((row) => row.id), tx, requestId);
    return { rows, ratingOf, total: counted!.total };
  }

  // Ratings belong to CMP-003, so they are ordered here rather than joined in SQL (< 500 cocktails).
  // They arrive in name order, which the stable sort keeps among equal ratings.
  const matching = await tx
    .select({ id: cocktails.id })
    .from(cocktails)
    .where(where)
    .orderBy(COCKTAIL_ORDER.name, asc(cocktails.id));
  const ratingOf = await ratingsFor(matching.map((row) => row.id), tx, requestId);
  const direction = sort === "rating" ? 1 : -1;
  matching.sort((a, b) => {
    const left = ratingOf(a.id);
    const right = ratingOf(b.id);
    return (
      Number(left.averageRating === null) - Number(right.averageRating === null) ||
      direction * ((left.averageRating ?? 0) - (right.averageRating ?? 0)) ||
      right.reviewCount - left.reviewCount
    );
  });
  const ids = matching.slice(offset, offset + limit).map((row) => row.id);
  const found = ids.length === 0 ? [] : await tx.select().from(cocktails).where(inArray(cocktails.id, ids));
  const byId = new Map(found.map((row) => [row.id, row]));
  return { rows: ids.map((id) => byId.get(id)!), ratingOf, total: matching.length };
}

/** Cards in the order of `rows`. Without a `search`, `matchedBottles` is empty. */
async function hydrateCards(
  rows: Array<typeof cocktails.$inferSelect>,
  ratingOf: (id: string) => AggregateRating,
  search: CocktailListQuery | null,
  tx: DbExecutor,
): Promise<CocktailCard[]> {
  const ids = rows.map((row) => row.id);
  const recipes = await loadRecipes(ids, tx);
  const photos = await photosByCocktail(ids, tx);
  const usedIngredients = [...recipes.values()].flat().map((item) => item.ingredientId);
  const candidates = search ? await bottleCandidates([...new Set(usedIngredients)], search, tx) : [];

  return rows.map((row): CocktailCard => {
    const recipe = recipes.get(row.id) ?? [];
    const gallery = photos.get(row.id) ?? [];
    const hero = gallery.find((photo) => photo.isHero);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      baseSpirit: row.baseSpirit,
      flavorProfiles: row.flavorProfiles,
      tags: row.tags,
      ...computeCocktailMakeableState(recipe),
      photoCount: gallery.length,
      heroPhoto: hero ? { id: hero.id, altText: hero.altText, variants: variantsOf(hero) } : null,
      aggregateRating: ratingOf(row.id),
      matchedBottles: search ? computeMatchedBottles(recipe, candidates, search) : [],
      ...timestamps(row),
    };
  });
}

export async function listCocktails(query: CocktailListQuery, txOrDb: DbExecutor = db, requestId?: string) {
  return onSnapshot(txOrDb, async (tx) => {
    const { rows, ratingOf, total } = await pageOfCocktails(query, tx, requestId);
    return buildPaginatedResponse(await hydrateCards(rows, ratingOf, query, tx), total, query);
  });
}

// ---------------------------------------------------------------------------
// Guest catalog discovery: Cocktail of the Week spotlight and House Favourites shelf
// ---------------------------------------------------------------------------

export const FAVOURITES_MIN_COUNT = 3;
export const FAVOURITES_MIN_RATING = 4.0;
export const FAVOURITES_MAX_CARDS = 8;

export interface CatalogDiscovery {
  mode: "none" | "spotlight" | "shelf";
  featuredCocktailId: string | null;
  featuredNote: string | null;
  cards: CocktailCard[];
}

/** Only Makeable drinks appear; a featured drink that is not one stays saved but hidden. */
export async function getCatalogDiscovery(txOrDb: DbExecutor = db, requestId?: string): Promise<CatalogDiscovery> {
  return onSnapshot(txOrDb, async (tx) => {
    const [stored] = await tx
      .select()
      .from(catalogFeatureSettings)
      .where(eq(catalogFeatureSettings.id, CATALOG_FEATURE_SETTINGS_SINGLETON_ID));
    const settings = stored ?? { featuredCocktailId: null, featuredNote: null, showFavouritesShelf: true };
    // Name order, which the stable sort below keeps among equal ratings.
    const rows = await tx
      .select()
      .from(cocktails)
      .where(cocktailIsMakeableSql(cocktails.id))
      .orderBy(COCKTAIL_ORDER.name, asc(cocktails.id));
    const ratingOf = await ratingsFor(rows.map((row) => row.id), tx, requestId);
    const featured = rows.find((row) => row.id === settings.featuredCocktailId) ?? null;

    const average = (id: string) => ratingOf(id).averageRating ?? 0;
    const favourites = settings.showFavouritesShelf
      ? rows
          .filter((row) => ratingOf(row.id).reviewCount > 0 && average(row.id) >= FAVOURITES_MIN_RATING)
          .sort((a, b) => average(b.id) - average(a.id) || ratingOf(b.id).reviewCount - ratingOf(a.id).reviewCount)
      : [];

    let mode: CatalogDiscovery["mode"];
    let chosen: typeof rows;
    if (favourites.length >= FAVOURITES_MIN_COUNT) {
      mode = "shelf";
      const others = favourites.filter((row) => row.id !== featured?.id);
      chosen = (featured ? [featured, ...others] : others).slice(0, FAVOURITES_MAX_CARDS);
    } else if (featured) {
      mode = "spotlight";
      chosen = [featured];
    } else {
      return { mode: "none", featuredCocktailId: null, featuredNote: null, cards: [] };
    }

    return {
      mode,
      featuredCocktailId: featured?.id ?? null,
      featuredNote: featured ? settings.featuredNote : null,
      cards: await hydrateCards(chosen, ratingOf, null, tx),
    };
  });
}

// ---------------------------------------------------------------------------
// House Code gate teaser: the only catalog data an unauthenticated visitor may see (ADR-0002)
// ---------------------------------------------------------------------------

export const GATE_TEASER_MAX_CARDS = 3;

export interface GateTeaserHeroPhoto {
  id: string;
  altText: string | null;
  width: number;
  height: number;
  previewUrl: string;
}

export interface GateTeaserCard {
  id: string;
  name: string;
  baseSpirit: string | null;
  featured: boolean;
  aggregateRating: { averageRating: number | null; reviewCount: number };
  heroPhoto: GateTeaserHeroPhoto | null;
}

export interface GateTeaser {
  mode: CatalogDiscovery["mode"];
  cards: GateTeaserCard[];
}

/** A strict allowlist. Every field is named, so a new card field never reaches the gate by accident. */
export function projectGateTeaser(discovery: CatalogDiscovery): GateTeaser {
  const { mode, featuredCocktailId, cards } = discovery;
  if (mode === "none" || cards.length === 0) return { mode: "none", cards: [] };
  return {
    mode,
    cards: cards.slice(0, mode === "spotlight" ? 1 : GATE_TEASER_MAX_CARDS).map((card): GateTeaserCard => ({
      id: card.id,
      name: card.name,
      baseSpirit: card.baseSpirit,
      featured: featuredCocktailId !== null && card.id === featuredCocktailId,
      aggregateRating: {
        averageRating: card.aggregateRating.averageRating,
        reviewCount: card.aggregateRating.reviewCount,
      },
      heroPhoto: card.heroPhoto
        ? {
            id: card.heroPhoto.id,
            altText: card.heroPhoto.altText,
            width: card.heroPhoto.variants.thumb.width,
            height: card.heroPhoto.variants.thumb.height,
            previewUrl: `/api/v1/media/gate-preview/${card.heroPhoto.id}`,
          }
        : null,
    })),
  };
}

type GatePreviewPhoto = { photoId: string; cocktailId: string; key: string; byteSize: number };

interface GateRead {
  teaser: GateTeaser;
  /** The teaser's servable hero thumbs by photo id. Server-only: `key` never joins `GateTeaser`. */
  photos: Map<string, GatePreviewPhoto>;
}

/** The teaser and its photos from one snapshot, so the two cannot disagree. */
function readGate(txOrDb: DbExecutor, requestId?: string): Promise<GateRead> {
  return onSnapshot(txOrDb, async (tx) => {
    const teaser = projectGateTeaser(await getCatalogDiscovery(tx, requestId));
    const photos = new Map<string, GatePreviewPhoto>();
    for (const { heroPhoto } of teaser.cards) {
      if (!heroPhoto) continue;
      const photo = await getMediaEligibility(heroPhoto.id, tx);
      if (!photo || !photo.isHero || !photo.isMakeable) continue;
      const { key, byteSize } = photo.variants.thumb;
      photos.set(photo.photoId, { photoId: photo.photoId, cocktailId: photo.cocktailId, key, byteSize });
    }
    return { teaser, photos };
  });
}

let gateReadInFlight: Promise<GateRead> | null = null;

/**
 * Anonymous visitors arriving together share one default-pool read (#315). It is forgotten as soon as it
 * settles, so nothing is cached. A caller's own executor is never shared.
 *
 * Next bundles the `/gate` page and the gate-preview route separately, so each has its own in-flight read:
 * at most 2 pool connections across the two. Do NOT move the promise to `globalThis` to join them: each
 * bundle has its own `AppError`, so a 503 from the other one would fail `instanceof` and `/gate` would
 * stop failing soft.
 */
function sharedGateRead(txOrDb: DbExecutor, requestId?: string): Promise<GateRead> {
  if (txOrDb !== db) return readGate(txOrDb, requestId);
  gateReadInFlight ??= readGate(db, requestId).finally(() => {
    gateReadInFlight = null;
  });
  return gateReadInFlight;
}

/** Fails soft: a catalog or review read failure hides the teaser and never blocks unlocking. */
export async function getGateTeaser(txOrDb: DbExecutor = db, requestId?: string): Promise<GateTeaser> {
  try {
    return (await sharedGateRead(txOrDb, requestId)).teaser;
  } catch (error) {
    if (!(error instanceof AppError && error.status === 503) && !isDatabaseFailure(error)) throw error;
    logDbWarning("gate_teaser_unavailable", error, requestId);
    return { mode: "none", cards: [] };
  }
}

/** The `thumb` of a photo now shown in the teaser, else null. Fails closed: a read error propagates. */
export async function getGatePreviewMediaEligibility(
  photoId: string,
  txOrDb: DbExecutor = db,
  requestId?: string,
): Promise<GatePreviewPhoto | null> {
  return (await sharedGateRead(txOrDb, requestId)).photos.get(photoId) ?? null;
}

// ---------------------------------------------------------------------------
// Facet counts
// ---------------------------------------------------------------------------

async function countCocktails(query: CocktailFacetsQuery, tx: DbExecutor): Promise<number> {
  const [counted] = await tx.select({ total: count() }).from(cocktails).where(cocktailFilters(query));
  return counted!.total;
}

/**
 * Every value of one facet group in the catalog, plus the selected ones, each with the number of
 * cocktails matching the query once this group's own selection is cleared.
 */
async function facetCounts(
  group: "baseSpirits" | "flavorProfiles" | "tags",
  values: SQL,
  query: CocktailFacetsQuery,
  tx: DbExecutor,
) {
  const matches = cocktailFilters({ ...query, [group]: [] }) ?? sql`true`;
  const { rows } = await tx.execute<{ value: string; count: number }>(sql`
    SELECT f.value, COUNT(DISTINCT f.id) FILTER (WHERE f.matches)::int AS "count"
    FROM (
      SELECT ${cocktails.id} AS id, ${values} AS value, (${matches}) AS matches FROM ${cocktails}
      UNION ALL
      SELECT NULL::uuid, unnest(${textArray(query[group])}), false
    ) f
    WHERE f.value IS NOT NULL
    GROUP BY f.value
    ORDER BY ${byName(sql`f.value`)}
  `);
  return rows;
}

/** Live match totals and disjunctive facet counts, filtered exactly as `listCocktails` filters. */
export async function getCatalogFacetCounts(
  query: CocktailFacetsQuery,
  txOrDb: DbExecutor = db,
): Promise<CatalogFacets> {
  return onSnapshot(txOrDb, async (tx) => {
    const makeableTotal = await countCocktails({ ...query, makeableOnly: true }, tx);
    const allTotal = await countCocktails({ ...query, makeableOnly: false }, tx);
    return {
      total: query.makeableOnly ? makeableTotal : allTotal,
      makeableTotal,
      allTotal,
      baseSpirits: await facetCounts("baseSpirits", sql`${cocktails.baseSpirit}`, query, tx),
      flavorProfiles: await facetCounts("flavorProfiles", sql`unnest(${cocktails.flavorProfiles})`, query, tx),
      tags: await facetCounts("tags", sql`unnest(${cocktails.tags})`, query, tx),
    };
  });
}

// ---------------------------------------------------------------------------
// Related drinks
// ---------------------------------------------------------------------------

const sharedCount = (mine: ReadonlySet<string>, theirs: string[]) =>
  [...new Set(theirs)].filter((value) => mine.has(value)).length;

/**
 * Other Makeable cocktails, most similar first: same base spirit +4, each shared flavor +2, tag +1
 * and canonical ingredient +1. `fallbackToAnyMakeable` also admits unrelated ones, after the related.
 */
export async function getRelatedMakeableCocktails(
  id: string,
  opts: { limit?: number; fallbackToAnyMakeable?: boolean; requestId?: string } = {},
  txOrDb: DbExecutor = db,
): Promise<CocktailCard[]> {
  const { limit = 4, fallbackToAnyMakeable = false, requestId } = opts;
  if (!isUuid(id)) return [];
  return onSnapshot(txOrDb, async (tx) => {
    const [source] = await tx.select().from(cocktails).where(eq(cocktails.id, id));
    if (!source) return [];
    // Name order, which the stable sort below keeps among equal scores and ratings.
    const candidates = await tx
      .select()
      .from(cocktails)
      .where(and(ne(cocktails.id, source.id), cocktailIsMakeableSql(cocktails.id)))
      .orderBy(COCKTAIL_ORDER.name, asc(cocktails.id));
    if (candidates.length === 0) return [];

    const items = await tx
      .select({ cocktailId: recipeItems.cocktailId, ingredientId: recipeItems.ingredientId })
      .from(recipeItems)
      .where(inArray(recipeItems.cocktailId, [source.id, ...candidates.map((row) => row.id)]));
    const ingredientsOf = groupBy(items, (item) => item.cocktailId);
    const ingredientIds = (cocktail: string) => (ingredientsOf.get(cocktail) ?? []).map((item) => item.ingredientId);

    const ingredients = new Set(ingredientIds(source.id));
    const flavors = new Set(source.flavorProfiles);
    const tags = new Set(source.tags);
    const scored = candidates.map((row) => ({
      row,
      score:
        (source.baseSpirit !== null && row.baseSpirit === source.baseSpirit ? 4 : 0) +
        2 * sharedCount(flavors, row.flavorProfiles) +
        sharedCount(tags, row.tags) +
        sharedCount(ingredients, ingredientIds(row.id)),
    }));
    const eligible = fallbackToAnyMakeable ? scored : scored.filter(({ score }) => score > 0);

    const ratingOf = await ratingsFor(eligible.map(({ row }) => row.id), tx, requestId);
    eligible.sort((a, b) => {
      const left = ratingOf(a.row.id);
      const right = ratingOf(b.row.id);
      return (
        b.score - a.score ||
        Number(left.averageRating === null) - Number(right.averageRating === null) ||
        (right.averageRating ?? 0) - (left.averageRating ?? 0) ||
        right.reviewCount - left.reviewCount
      );
    });
    return hydrateCards(eligible.slice(0, limit).map(({ row }) => row), ratingOf, null, tx);
  });
}

const recipeBottle = ({ id, brandName, inStock, note }: RecipeBottle): RecipeBottle => ({
  id,
  brandName,
  inStock,
  note,
});

export async function getCocktailDetail(
  id: string,
  opts: DetailOptions,
  txOrDb: DbExecutor = db,
): Promise<CocktailDetail | null> {
  if (!isUuid(id)) return null;
  return onSnapshot(txOrDb, async (tx) => {
    const [row] = await tx.select().from(cocktails).where(eq(cocktails.id, id));
    if (!row) return null;
    const recipe = (await loadRecipes([row.id], tx)).get(row.id) ?? [];
    const gallery = (await photosByCocktail([row.id], tx)).get(row.id) ?? [];
    const ratingOf = await ratingsFor([row.id], tx, opts.requestId);
    const totalReviewCount = opts.includeTotalReviewCount
      ? await fromReviews(opts.requestId, (projections) => projections.getCocktailTotalReviewCount(tx, row.id))
      : undefined;

    return {
      id: row.id,
      name: row.name,
      description: row.description,
      preparationSteps: row.preparationSteps,
      preparationNotes: row.preparationNotes,
      attribution: row.attribution,
      baseSpirit: row.baseSpirit,
      flavorProfiles: row.flavorProfiles,
      tags: row.tags,
      ...computeCocktailMakeableState(recipe),
      recipeItems: recipe.map((item) => ({
        id: item.id,
        displayOrder: item.displayOrder,
        quantity: item.quantity === null ? null : Number(item.quantity),
        unit: item.unit,
        preparationNote: item.preparationNote,
        isRequired: item.isRequired,
        isSatisfied: item.isSatisfied,
        ingredient: {
          id: item.ingredientId,
          name: item.ingredientName,
          category: item.category,
          stockMode: item.stockMode,
          inStock: item.ingredientInStock,
        },
        pinnedBottle: item.pinned ? recipeBottle(item.pinned) : null,
        availableBottles:
          item.pinnedBottleId === null ? item.siblings.filter((bottle) => bottle.inStock).map(recipeBottle) : [],
      })),
      photos: gallery.map((photo) => ({
        id: photo.id,
        isHero: photo.isHero,
        displayOrder: photo.displayOrder,
        altText: photo.altText,
        variants: variantsOf(photo),
        createdAt: formatUtcIso(photo.createdAt),
      })),
      aggregateRating: ratingOf(row.id),
      ...(totalReviewCount === undefined ? {} : { totalReviewCount }),
      ...timestamps(row),
    };
  });
}

// ---------------------------------------------------------------------------
// Ingredients and bottles
// ---------------------------------------------------------------------------

/** Distinct cocktails per ingredient or per pinned bottle. */
async function cocktailCounts(
  column: typeof recipeItems.ingredientId | typeof recipeItems.pinnedBottleId,
  ids: string[],
  tx: DbExecutor,
): Promise<(id: string) => number> {
  const rows =
    ids.length === 0
      ? []
      : await tx
          .select({ id: column, total: sql<number>`COUNT(DISTINCT ${recipeItems.cocktailId})::int` })
          .from(recipeItems)
          .where(inArray(column, ids))
          .groupBy(column);
  const totals = new Map(rows.map((row) => [row.id, row.total]));
  return (id) => totals.get(id) ?? 0;
}

const bottleSummary = (
  row: typeof stockedBottles.$inferSelect,
  pinnedCocktailCount: number,
): StockedBottleSummary => ({ ...recipeBottle(row), pinnedCocktailCount, ...timestamps(row) });

async function hydrateIngredients(
  rows: Array<typeof canonicalIngredients.$inferSelect>,
  includeBottles: boolean,
  tx: DbExecutor,
): Promise<IngredientResource[]> {
  const ids = rows.map((row) => row.id);
  const bottles = await bottlesByIngredient(ids, tx);
  const referencing = await cocktailCounts(recipeItems.ingredientId, ids, tx);
  const pinned = await cocktailCounts(
    recipeItems.pinnedBottleId,
    includeBottles ? [...bottles.values()].flat().map((bottle) => bottle.id) : [],
    tx,
  );
  return rows.map((row) => {
    const children = bottles.get(row.id) ?? [];
    const stock = computeEffectiveInStock(row.directInStock, children);
    return {
      id: row.id,
      name: row.name,
      category: row.category,
      stockMode: stock.stockMode,
      directInStock: row.directInStock,
      inStock: stock.effectiveInStock,
      bottleCount: stock.bottleCount,
      inStockBottleCount: stock.inStockBottleCount,
      referencingCocktailCount: referencing(row.id),
      bottles: includeBottles ? children.map((bottle) => bottleSummary(bottle, pinned(bottle.id))) : null,
      ...timestamps(row),
    };
  });
}

// `INGREDIENT_CATEGORIES` is listed in bar-shelf order; an unknown value sorts last.
const shelfRank = sql`CASE ${canonicalIngredients.category} ${sql.join(
  INGREDIENT_CATEGORIES.map((category, rank) => sql`WHEN ${category} THEN ${sql.raw(String(rank))}`),
  sql` `,
)} ELSE ${sql.raw(String(INGREDIENT_CATEGORIES.length))} END`;

const INGREDIENT_ORDER: Record<IngredientSort, SQL> = {
  name: asc(byName(canonicalIngredients.name)),
  "-name": desc(byName(canonicalIngredients.name)),
  category: asc(canonicalIngredients.category),
  shelf: asc(shelfRank),
  "-updatedAt": desc(canonicalIngredients.updatedAt),
};

export async function listIngredients(query: IngredientListQuery, txOrDb: DbExecutor = db) {
  const { q, categories, inStock, includeBottles, sort, limit, offset } = query;
  const effective = ingredientEffectiveInStockSql(canonicalIngredients.id, canonicalIngredients.directInStock);
  const where = and(
    q
      ? or(
          contains(sql`canonical_ingredients.name`, q),
          sql`EXISTS (SELECT 1 FROM stocked_bottles b WHERE b.ingredient_id = canonical_ingredients.id
            AND ${contains(sql`b.brand_name`, q)})`,
        )
      : undefined,
    categories.length > 0 ? inArray(canonicalIngredients.category, categories) : undefined,
    inStock === null ? undefined : sql`${effective} = ${inStock}`,
  );
  return onSnapshot(txOrDb, async (tx) => {
    const [counted] = await tx.select({ total: count() }).from(canonicalIngredients).where(where);
    const rows = await tx
      .select()
      .from(canonicalIngredients)
      .where(where)
      .orderBy(
        INGREDIENT_ORDER[sort],
        // Within a category, by name, so a bar shelf reads alphabetically across pages.
        ...(sort === "category" || sort === "shelf" ? [asc(byName(canonicalIngredients.name))] : []),
        asc(canonicalIngredients.id),
      )
      .limit(limit)
      .offset(offset);
    return buildPaginatedResponse(await hydrateIngredients(rows, includeBottles, tx), counted!.total, query);
  });
}

/** Household-wide totals for the Stock header, whichever page of ingredients is shown. */
export async function getInventoryHeaderCounts(txOrDb: DbExecutor = db) {
  const effective = ingredientEffectiveInStockSql(canonicalIngredients.id, canonicalIngredients.directInStock);
  return onSnapshot(txOrDb, async (tx) => {
    const [makeable] = await tx.select({ total: count() }).from(cocktails).where(cocktailIsMakeableSql(cocktails.id));
    const [out] = await tx.select({ total: count() }).from(canonicalIngredients).where(sql`${effective} = false`);
    return { makeableCocktailCount: makeable!.total, outOfStockIngredientCount: out!.total };
  });
}

/** `bottles` is always an array here. */
export async function getIngredientDetail(
  id: string,
  txOrDb: DbExecutor = db,
): Promise<IngredientResource | null> {
  if (!isUuid(id)) return null;
  return onSnapshot(txOrDb, async (tx) => {
    const rows = await tx.select().from(canonicalIngredients).where(eq(canonicalIngredients.id, id));
    const [resource] = await hydrateIngredients(rows, true, tx);
    return resource ?? null;
  });
}

const BOTTLE_ORDER: Record<BottleSort, SQL> = {
  brandName: asc(byName(stockedBottles.brandName)),
  "-brandName": desc(byName(stockedBottles.brandName)),
  "-updatedAt": desc(stockedBottles.updatedAt),
};

export async function listBottles(query: BottleListQuery, txOrDb: DbExecutor = db) {
  const { q, ingredientId, inStock, sort, limit, offset } = query;
  const where = and(
    q ? or(contains(sql`${stockedBottles.brandName}`, q), contains(sql`${stockedBottles.note}`, q)) : undefined,
    ingredientId === null ? undefined : eq(stockedBottles.ingredientId, ingredientId),
    inStock === null ? undefined : eq(stockedBottles.inStock, inStock),
  );
  return onSnapshot(txOrDb, async (tx) => {
    const [counted] = await tx.select({ total: count() }).from(stockedBottles).where(where);
    const rows = await tx
      .select({
        bottle: stockedBottles,
        ingredientName: canonicalIngredients.name,
        ingredientCategory: canonicalIngredients.category,
      })
      .from(stockedBottles)
      .innerJoin(canonicalIngredients, eq(canonicalIngredients.id, stockedBottles.ingredientId))
      .where(where)
      .orderBy(BOTTLE_ORDER[sort], asc(stockedBottles.id))
      .limit(limit)
      .offset(offset);
    const pinned = await cocktailCounts(recipeItems.pinnedBottleId, rows.map((row) => row.bottle.id), tx);
    const items = rows.map(({ bottle, ingredientName, ingredientCategory }): BottleListItem => ({
      ...bottleSummary(bottle, pinned(bottle.id)),
      ingredientId: bottle.ingredientId,
      ingredientName,
      ingredientCategory,
    }));
    return buildPaginatedResponse(items, counted!.total, query);
  });
}
