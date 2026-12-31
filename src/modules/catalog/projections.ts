// CTR-003 in-process read and export projections consumed by CMP-001, CMP-003, CMP-004 and CMP-005.
import { and, asc, eq, exists, is, or, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";

import { db, guardedTransaction, type DbExecutor } from "@/db";
import {
  CATALOG_FEATURE_SETTINGS_SINGLETON_ID,
  canonicalIngredients,
  catalogFeatureSettings,
  cocktailPhotos,
  cocktails,
  recipeItems,
  stockedBottles,
  type IngredientCategory,
} from "@/db/schema/catalog";
import { formatUtcIso } from "@/lib/http/headers";
import { cocktailIsMakeableSql, isUuid, byName } from "./makeable";

const KEY_INGREDIENT_LIMIT = 6;

export interface CocktailSummary {
  id: string;
  name: string;
}

export interface PromotionCandidateHeroPhoto {
  photoId: string;
  displayUrl: string;
  thumbUrl: string;
  width: number;
  height: number;
}

export interface PromotionCandidateCocktail {
  cocktailId: string;
  name: string;
  description: string | null;
  tags: string[];
  isMakeable: boolean;
  heroPhoto: PromotionCandidateHeroPhoto | null;
  keyIngredients: string[];
}

export interface ExportMediaVariant {
  key: string;
  width: number;
  height: number;
  byteSize: number;
}

export interface MediaVariantDescriptor extends ExportMediaVariant {
  mimeType: "image/webp";
}

export interface CocktailPhotoMediaEligibility {
  photoId: string;
  cocktailId: string;
  isHero: boolean;
  isMakeable: boolean;
  variants: {
    thumb: MediaVariantDescriptor;
    detail: MediaVariantDescriptor;
    display: MediaVariantDescriptor;
  };
}

export interface CatalogExportProjection {
  canonicalIngredients: Array<{
    id: string;
    name: string;
    category: IngredientCategory;
    directInStock: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
  stockedBottles: Array<{
    id: string;
    ingredientId: string;
    brandName: string;
    inStock: boolean;
    note: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
  cocktails: Array<{
    id: string;
    name: string;
    description: string | null;
    preparationSteps: string[];
    preparationNotes: string | null;
    attribution: string | null;
    baseSpirit: string | null;
    flavorProfiles: string[];
    tags: string[];
    createdAt: string;
    updatedAt: string;
  }>;
  recipeItems: Array<{
    id: string;
    cocktailId: string;
    ingredientId: string;
    pinnedBottleId: string | null;
    quantity: number | null;
    unit: string;
    preparationNote: string | null;
    isRequired: boolean;
    displayOrder: number;
  }>;
  cocktailPhotos: Array<{
    id: string;
    cocktailId: string;
    isHero: boolean;
    displayOrder: number;
    altText: string | null;
    mimeType: "image/webp";
    variants: { thumb: ExportMediaVariant; detail: ExportMediaVariant; display: ExportMediaVariant };
    createdAt: string;
  }>;
  catalogFeatureSettings: {
    featuredCocktailId: string | null;
    featuredNote: string | null;
    showFavouritesShelf: boolean;
    updatedAt: string;
  };
}

type PhotoDimensions = Pick<
  typeof cocktailPhotos.$inferSelect,
  | "id"
  | "cocktailId"
  | "thumbWidth"
  | "thumbHeight"
  | "thumbByteSize"
  | "detailWidth"
  | "detailHeight"
  | "detailByteSize"
  | "displayWidth"
  | "displayHeight"
  | "displayByteSize"
>;

const PHOTO_COLUMNS = {
  id: cocktailPhotos.id,
  cocktailId: cocktailPhotos.cocktailId,
  isHero: cocktailPhotos.isHero,
  thumbWidth: cocktailPhotos.thumbWidth,
  thumbHeight: cocktailPhotos.thumbHeight,
  thumbByteSize: cocktailPhotos.thumbByteSize,
  detailWidth: cocktailPhotos.detailWidth,
  detailHeight: cocktailPhotos.detailHeight,
  detailByteSize: cocktailPhotos.detailByteSize,
  displayWidth: cocktailPhotos.displayWidth,
  displayHeight: cocktailPhotos.displayHeight,
  displayByteSize: cocktailPhotos.displayByteSize,
};

/** ADR-003 object keys and dimensions for the three derivatives of one photo. */
function photoVariants(photo: PhotoDimensions) {
  const variant = (name: "thumb" | "detail" | "display"): ExportMediaVariant => ({
    key: `cocktails/${photo.cocktailId}/${photo.id}/${name}.webp`,
    width: photo[`${name}Width`],
    height: photo[`${name}Height`],
    byteSize: photo[`${name}ByteSize`],
  });
  return { thumb: variant("thumb"), detail: variant("detail"), display: variant("display") };
}

export async function cocktailExists(cocktailId: string, txOrDb: DbExecutor = db): Promise<boolean> {
  if (!isUuid(cocktailId)) return false;
  const rows = await txOrDb
    .select({ one: sql`1` })
    .from(cocktails)
    .where(eq(cocktails.id, cocktailId))
    .limit(1);
  return rows.length > 0;
}

export async function getCocktailSummary(
  cocktailId: string,
  txOrDb: DbExecutor = db,
): Promise<CocktailSummary | null> {
  if (!isUuid(cocktailId)) return null;
  const [row] = await txOrDb
    .select({ id: cocktails.id, name: cocktails.name })
    .from(cocktails)
    .where(eq(cocktails.id, cocktailId))
    .limit(1);
  return row ?? null;
}

export async function getCocktailSummaries(
  cocktailIds: string[],
  txOrDb: DbExecutor = db,
): Promise<Map<string, CocktailSummary>> {
  const ids = [...new Set(cocktailIds)].filter(isUuid);
  if (ids.length === 0) return new Map();
  const rows = await txOrDb
    .select({ id: cocktails.id, name: cocktails.name })
    .from(cocktails)
    .where(sql`${cocktails.id} = ANY(${sql.param(ids)}::uuid[])`);
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Holds each existing cocktail against deletion until the caller's transaction ends, which is the lock
 * a foreign key to it takes. Ids are locked in ascending order.
 */
export async function lockCocktailsForKeyShare(cocktailIds: string[], tx: DbExecutor): Promise<void> {
  const ids = [...new Set(cocktailIds)].filter(isUuid);
  if (ids.length === 0) return;
  await tx
    .select({ id: cocktails.id })
    .from(cocktails)
    .where(sql`${cocktails.id} = ANY(${sql.param(ids)}::uuid[])`)
    .orderBy(asc(cocktails.id))
    .for("key share");
}

/** One statement, so stock, hero photo and ingredients all come from the same snapshot. */
export async function listMakeableCocktailsWithHeroAndKeyIngredients(
  opts: { includeCocktailIds?: string[] } = {},
  txOrDb: DbExecutor = db,
): Promise<PromotionCandidateCocktail[]> {
  const includeIds = [...new Set(opts.includeCocktailIds ?? [])].filter(isUuid);
  const isMakeable = cocktailIsMakeableSql(cocktails.id);
  const hasHero = exists(
    txOrDb
      .select({ one: sql`1` })
      .from(cocktailPhotos)
      .where(and(eq(cocktailPhotos.cocktailId, cocktails.id), eq(cocktailPhotos.isHero, true))),
  );
  const eligible = and(isMakeable, hasHero);

  const rows = await txOrDb
    .select({
      cocktailId: cocktails.id,
      name: cocktails.name,
      description: cocktails.description,
      tags: cocktails.tags,
      isMakeable,
      photoId: cocktailPhotos.id,
      width: cocktailPhotos.displayWidth,
      height: cocktailPhotos.displayHeight,
      requiredNames: sql<string[]>`ARRAY(
        SELECT CASE WHEN ri.pinned_bottle_id IS NOT NULL THEN pb.brand_name ELSE ci.name END
        FROM recipe_items ri
        INNER JOIN canonical_ingredients ci ON ci.id = ri.ingredient_id
        LEFT JOIN stocked_bottles pb ON pb.id = ri.pinned_bottle_id
        WHERE ri.cocktail_id = ${sql`${cocktails}.${sql.identifier(cocktails.id.name)}`}
          AND ri.is_required = true
        ORDER BY ri.display_order, ri.id
      )`,
    })
    .from(cocktails)
    .leftJoin(cocktailPhotos, and(eq(cocktailPhotos.cocktailId, cocktails.id), eq(cocktailPhotos.isHero, true)))
    .where(
      includeIds.length > 0
        ? or(eligible, sql`${cocktails.id} = ANY(${sql.param(includeIds)}::uuid[])`)
        : eligible,
    )
    .orderBy(asc(byName(cocktails.name)), asc(cocktails.id));

  return rows.map(({ photoId, width, height, requiredNames, ...row }) => ({
    ...row,
    heroPhoto:
      photoId === null
        ? null
        : {
            photoId,
            displayUrl: `/api/v1/media/cocktails/${photoId}/display`,
            thumbUrl: `/api/v1/media/cocktails/${photoId}/thumb`,
            width: width!,
            height: height!,
          },
    keyIngredients: [...new Set(requiredNames.map((name) => name.trim()))].slice(0, KEY_INGREDIENT_LIMIT),
  }));
}

export async function getMediaEligibility(
  photoId: string,
  txOrDb: DbExecutor = db,
): Promise<CocktailPhotoMediaEligibility | null> {
  if (!isUuid(photoId)) return null;
  const [row] = await txOrDb
    .select({ ...PHOTO_COLUMNS, isMakeable: cocktailIsMakeableSql(cocktailPhotos.cocktailId) })
    .from(cocktailPhotos)
    .where(eq(cocktailPhotos.id, photoId))
    .limit(1);
  if (!row) return null;
  const { thumb, detail, display } = photoVariants(row);
  const mimeType = "image/webp" as const;
  return {
    photoId: row.id,
    cocktailId: row.cocktailId,
    isHero: row.isHero,
    isMakeable: row.isMakeable,
    variants: {
      thumb: { ...thumb, mimeType },
      detail: { ...detail, mimeType },
      display: { ...display, mimeType },
    },
  };
}

// Every column is named so that a column added to the schema never reaches data.json by accident.
async function readExport(tx: DbExecutor): Promise<CatalogExportProjection> {
  const ingredientRows = await tx
    .select({
      id: canonicalIngredients.id,
      name: canonicalIngredients.name,
      category: canonicalIngredients.category,
      directInStock: canonicalIngredients.directInStock,
      createdAt: canonicalIngredients.createdAt,
      updatedAt: canonicalIngredients.updatedAt,
    })
    .from(canonicalIngredients)
    .orderBy(asc(canonicalIngredients.id));
  const bottleRows = await tx
    .select({
      id: stockedBottles.id,
      ingredientId: stockedBottles.ingredientId,
      brandName: stockedBottles.brandName,
      inStock: stockedBottles.inStock,
      note: stockedBottles.note,
      createdAt: stockedBottles.createdAt,
      updatedAt: stockedBottles.updatedAt,
    })
    .from(stockedBottles)
    .orderBy(asc(stockedBottles.id));
  const cocktailRows = await tx
    .select({
      id: cocktails.id,
      name: cocktails.name,
      description: cocktails.description,
      preparationSteps: cocktails.preparationSteps,
      preparationNotes: cocktails.preparationNotes,
      attribution: cocktails.attribution,
      baseSpirit: cocktails.baseSpirit,
      flavorProfiles: cocktails.flavorProfiles,
      tags: cocktails.tags,
      createdAt: cocktails.createdAt,
      updatedAt: cocktails.updatedAt,
    })
    .from(cocktails)
    .orderBy(asc(cocktails.id));
  const itemRows = await tx
    .select({
      id: recipeItems.id,
      cocktailId: recipeItems.cocktailId,
      ingredientId: recipeItems.ingredientId,
      pinnedBottleId: recipeItems.pinnedBottleId,
      quantity: recipeItems.quantity,
      unit: recipeItems.unit,
      preparationNote: recipeItems.preparationNote,
      isRequired: recipeItems.isRequired,
      displayOrder: recipeItems.displayOrder,
    })
    .from(recipeItems)
    .orderBy(asc(recipeItems.cocktailId), asc(recipeItems.displayOrder), asc(recipeItems.id));
  const photoRows = await tx
    .select({
      ...PHOTO_COLUMNS,
      displayOrder: cocktailPhotos.displayOrder,
      altText: cocktailPhotos.altText,
      createdAt: cocktailPhotos.createdAt,
    })
    .from(cocktailPhotos)
    .orderBy(asc(cocktailPhotos.cocktailId), asc(cocktailPhotos.displayOrder), asc(cocktailPhotos.id));

  const [feature] = await tx
    .select({
      featuredCocktailId: catalogFeatureSettings.featuredCocktailId,
      featuredNote: catalogFeatureSettings.featuredNote,
      showFavouritesShelf: catalogFeatureSettings.showFavouritesShelf,
      updatedAt: catalogFeatureSettings.updatedAt,
    })
    .from(catalogFeatureSettings)
    .where(eq(catalogFeatureSettings.id, CATALOG_FEATURE_SETTINGS_SINGLETON_ID));
  // Strictly read-only (the export transaction is READ ONLY), so a missing row is defaulted, not created.
  const featureSettings = feature ?? {
    featuredCocktailId: null,
    featuredNote: null,
    showFavouritesShelf: true,
    updatedAt: new Date(0),
  };

  const timestamps = <T extends { createdAt: Date; updatedAt: Date }>(row: T) => ({
    ...row,
    createdAt: formatUtcIso(row.createdAt),
    updatedAt: formatUtcIso(row.updatedAt),
  });

  return {
    canonicalIngredients: ingredientRows.map(timestamps),
    stockedBottles: bottleRows.map(timestamps),
    cocktails: cocktailRows.map(timestamps),
    recipeItems: itemRows.map((row) => ({
      ...row,
      quantity: row.quantity === null ? null : Number(row.quantity),
    })),
    cocktailPhotos: photoRows.map((row) => ({
      id: row.id,
      cocktailId: row.cocktailId,
      isHero: row.isHero,
      displayOrder: row.displayOrder,
      altText: row.altText,
      mimeType: "image/webp" as const,
      variants: photoVariants(row),
      createdAt: formatUtcIso(row.createdAt),
    })),
    catalogFeatureSettings: {
      ...featureSettings,
      // ON DELETE SET NULL clears only the cocktail id, which leaves the note behind.
      featuredNote: featureSettings.featuredCocktailId === null ? null : featureSettings.featuredNote,
      updatedAt: formatUtcIso(featureSettings.updatedAt),
    },
  };
}

/** A caller's transaction is used as is; otherwise the reads share one read-only snapshot. */
export async function getCatalogExportProjection(txOrDb: DbExecutor = db): Promise<CatalogExportProjection> {
  if (is(txOrDb, PgTransaction)) return readExport(txOrDb);
  return guardedTransaction(readExport, { isolationLevel: "repeatable read", accessMode: "read only" }, txOrDb);
}
