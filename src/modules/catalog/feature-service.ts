// Catalog feature settings (Cocktail of the Week, favourites shelf) and the optional TV pin.
// Callers authorize first.
import { and, asc, eq, exists, is, min, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";

import { db, guardedTransaction, type DbExecutor } from "@/db";
import {
  CATALOG_FEATURE_SETTINGS_SINGLETON_ID,
  catalogFeatureSettings,
  cocktailPhotos,
  cocktails,
} from "@/db/schema/catalog";
import { PROMOTION_SETTINGS_SINGLETON_ID, promotionCocktailOverrides, promotionModeSettings } from "@/db/schema/promotion";
import { AppError, serviceUnavailable, validationError } from "@/lib/http/errors";
import { formatUtcIso } from "@/lib/http/headers";
import { logDbWarning } from "@/modules/access/rate-limit";
import { ensurePromotionModeSettings } from "@/modules/promotion/projections";
import { cocktailIsMakeableSql } from "./makeable";
import { updateCatalogFeatureBody } from "./openapi-catalog-feature";
import { lockCocktailsForKeyShare } from "./projections";
import { isDatabaseFailure } from "./read-service";

export interface FeaturedCocktail {
  id: string;
  name: string;
  isMakeable: boolean;
  hasHeroPhoto: boolean;
  isPinnedFirstOnTv: boolean;
}

export interface CatalogFeatureSettings {
  featuredCocktailId: string | null;
  featuredNote: string | null;
  showFavouritesShelf: boolean;
  updatedAt: string;
  featuredCocktail: FeaturedCocktail | null;
}

const singleton = eq(catalogFeatureSettings.id, CATALOG_FEATURE_SETTINGS_SINGLETON_ID);
const PINNED = eq(promotionCocktailOverrides.overrideType, "pinned");
const FEATURED_FKEY = "catalog_feature_settings_featured_cocktail_id_cocktails_id_fk";

const unknownCocktail = () =>
  validationError([{ field: "featuredCocktailId", code: "not_found", message: "Selected cocktail does not exist" }]);

/** Any PostgreSQL failure becomes a retryable 503. */
async function failClosed<T>(requestId: string | undefined, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppError || !isDatabaseFailure(error)) throw error;
    logDbWarning("catalog_feature_database_unavailable", error, requestId);
    throw serviceUnavailable();
  }
}

/** Drizzle wraps the driver error, so the causes are searched. */
function isFeaturedFkViolation(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (code === "23503" && constraint === FEATURED_FKEY) return true;
    current = current.cause;
  }
  return false;
}

/** For writable callers only. An existing row is neither modified nor locked. */
async function ensureSettings(txOrDb: DbExecutor): Promise<void> {
  await txOrDb
    .insert(catalogFeatureSettings)
    .values({ id: CATALOG_FEATURE_SETTINGS_SINGLETON_ID })
    .onConflictDoNothing();
}

async function featuredCocktail(id: string, tx: DbExecutor): Promise<FeaturedCocktail | null> {
  const [row] = await tx
    .select({
      id: cocktails.id,
      name: cocktails.name,
      isMakeable: cocktailIsMakeableSql(cocktails.id),
      hasHeroPhoto: sql<boolean>`${exists(
        tx
          .select({ one: sql`1` })
          .from(cocktailPhotos)
          .where(and(eq(cocktailPhotos.cocktailId, id), eq(cocktailPhotos.isHero, true))),
      )}`,
    })
    .from(cocktails)
    .where(eq(cocktails.id, id));
  if (!row) return null;
  const [pin] = await tx
    .select({ pinOrder: promotionCocktailOverrides.pinOrder })
    .from(promotionCocktailOverrides)
    .where(and(eq(promotionCocktailOverrides.cocktailId, id), PINNED));
  const [first] = await tx
    .select({ pinOrder: min(promotionCocktailOverrides.pinOrder) })
    .from(promotionCocktailOverrides)
    .where(PINNED);
  return { ...row, isPinnedFirstOnTv: pin !== undefined && pin.pinOrder === first!.pinOrder };
}

/** Null when the singleton row does not exist. */
async function readSettings(tx: DbExecutor): Promise<CatalogFeatureSettings | null> {
  const [row] = await tx.select().from(catalogFeatureSettings).where(singleton);
  if (!row) return null;
  return {
    featuredCocktailId: row.featuredCocktailId,
    // ON DELETE SET NULL clears only the cocktail id, which leaves the note behind.
    featuredNote: row.featuredCocktailId === null ? null : row.featuredNote,
    showFavouritesShelf: row.showFavouritesShelf,
    updatedAt: formatUtcIso(row.updatedAt),
    featuredCocktail: row.featuredCocktailId === null ? null : await featuredCocktail(row.featuredCocktailId, tx),
  };
}

/** A caller's transaction is used as is, and nothing is written in it. */
export async function getCatalogFeatureSettings(
  requestId?: string,
  txOrDb: DbExecutor = db,
): Promise<CatalogFeatureSettings> {
  const defaults = (): CatalogFeatureSettings => ({
    featuredCocktailId: null,
    featuredNote: null,
    showFavouritesShelf: true,
    updatedAt: formatUtcIso(new Date(0)),
    featuredCocktail: null,
  });
  return failClosed(requestId, async () => {
    if (is(txOrDb, PgTransaction)) return (await readSettings(txOrDb)) ?? defaults();
    const read = () =>
      guardedTransaction(readSettings, { isolationLevel: "repeatable read", accessMode: "read only" }, txOrDb);
    const found = await read();
    if (found) return found;
    await ensureSettings(txOrDb);
    return (await read()) ?? defaults();
  });
}

/** Holds the cocktail against deletion until the transaction ends. */
async function assertCocktailLocked(id: string, tx: DbExecutor): Promise<void> {
  const rows = await tx.select({ id: cocktails.id }).from(cocktails).where(eq(cocktails.id, id)).for("key share");
  if (rows.length === 0) throw unknownCocktail();
}

/**
 * Puts the cocktail first among the TV pins, renumbering the rest behind it. The promotion settings row
 * lock serializes this with Promotion Mode saves, in the same lock order: settings, then cocktails.
 */
async function pinFirst(cocktailId: string, tx: DbExecutor): Promise<void> {
  await ensurePromotionModeSettings(tx);
  const promotionSingleton = eq(promotionModeSettings.id, PROMOTION_SETTINGS_SINGLETON_ID);
  await tx.select().from(promotionModeSettings).where(promotionSingleton).for("update");

  const pinned = await tx
    .select({ cocktailId: promotionCocktailOverrides.cocktailId })
    .from(promotionCocktailOverrides)
    .where(PINNED)
    .orderBy(asc(promotionCocktailOverrides.pinOrder), asc(promotionCocktailOverrides.cocktailId));
  const others = pinned.map((row) => row.cocktailId).filter((id) => id !== cocktailId);
  // Before any override changes: deleteCocktail holds the cocktail and then waits for its override.
  await lockCocktailsForKeyShare([cocktailId, ...others], tx);
  await assertCocktailLocked(cocktailId, tx);
  const [hero] = await tx
    .select({ id: cocktailPhotos.id })
    .from(cocktailPhotos)
    .where(and(eq(cocktailPhotos.cocktailId, cocktailId), eq(cocktailPhotos.isHero, true)));
  if (!hero) {
    throw validationError([
      { field: "pinFirstOnTv", code: "no_hero_photo", message: "A cocktail needs a Hero Photo before it can be pinned on TV" },
    ]);
  }

  // The promotion concurrency token: distinct even for saves within one second, as formatUtcIso drops fractions.
  const [saved] = await tx
    .update(promotionModeSettings)
    .set({
      updatedAt: sql`date_trunc('second', GREATEST(NOW(), ${promotionModeSettings.updatedAt} + INTERVAL '1 second'))`,
    })
    .where(promotionSingleton)
    .returning({ updatedAt: promotionModeSettings.updatedAt });
  const { updatedAt } = saved!;

  await tx.delete(promotionCocktailOverrides).where(eq(promotionCocktailOverrides.cocktailId, cocktailId));
  for (const [index, id] of others.entries()) {
    await tx
      .update(promotionCocktailOverrides)
      .set({ pinOrder: index + 1, updatedAt })
      .where(eq(promotionCocktailOverrides.cocktailId, id));
  }
  await tx
    .insert(promotionCocktailOverrides)
    .values({ cocktailId, overrideType: "pinned", pinOrder: 0, updatedAt });
}

/** `body` must already be read, so a slow client holds neither a transaction nor a row lock. */
export async function updateCatalogFeatureSettings(
  requestId: string,
  body: unknown,
  database: DbExecutor = db,
): Promise<CatalogFeatureSettings> {
  // A Zod failure is rendered by the route wrapper as 422 with details.fields.
  const input = updateCatalogFeatureBody.parse(body);
  const featuredId = input.featuredCocktailId?.toLowerCase() ?? null;
  if (input.pinFirstOnTv && featuredId === null) {
    throw validationError([
      { field: "pinFirstOnTv", code: "invalid_value", message: "Select a featured cocktail before pinning it on TV" },
    ]);
  }

  // READ COMMITTED: ON CONFLICT DO NOTHING raises 40001 under a stricter level.
  const write = async (tx: DbExecutor) => {
    await ensureSettings(tx);
    if (featuredId !== null) {
      if (input.pinFirstOnTv) await pinFirst(featuredId, tx);
      else await assertCocktailLocked(featuredId, tx);
    }
    // Last, so the cocktail is locked before this row, as a cocktail deletion does it.
    await tx
      .update(catalogFeatureSettings)
      .set({
        featuredCocktailId: featuredId,
        featuredNote: featuredId === null ? null : input.featuredNote,
        showFavouritesShelf: input.showFavouritesShelf,
        updatedAt: sql`now()`,
      })
      .where(singleton);
    return (await readSettings(tx))!;
  };

  return failClosed(requestId, async () => {
    try {
      return await guardedTransaction(write, { isolationLevel: "read committed" }, database);
    } catch (error) {
      if (isFeaturedFkViolation(error)) throw unknownCocktail();
      throw error;
    }
  });
}
