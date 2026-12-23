// CTR-006 in-process projections consumed by CMP-005. Nothing is cached, so changes take effect at
// once, and database errors propagate. Only ensurePromotionModeSettings writes.
import { and, asc, eq, sql } from "drizzle-orm";

import { db, type DbExecutor } from "@/db";
import {
  DEFAULT_COMMENT_ROTATION_SECONDS,
  DEFAULT_ROTATE_COMMENTS_WITHIN_SLIDE,
  DEFAULT_SLIDE_DURATION_SECONDS,
  PROMOTION_SETTINGS_SINGLETON_ID,
  promotionCocktailOverrides,
  promotionModeSettings,
  type PromotionModeSettingsRow,
  type PromotionOverrideType,
} from "@/db/schema/promotion";
import { formatUtcIso } from "@/lib/http/headers";

export interface ExportedPromotionModeSettings {
  slideDurationSeconds: number;
  rotateCommentsWithinSlide: boolean;
  commentRotationSeconds: number;
  updatedAt: string; // ISO-8601 UTC Z
}

export interface ExportedPromotionCocktailOverride {
  cocktailId: string;
  overrideType: PromotionOverrideType;
  pinOrder: number | null; // 0..N-1 for pinned, null for excluded
  updatedAt: string; // ISO-8601 UTC Z
}

export interface PromotionExportProjection {
  promotionModeSettings: ExportedPromotionModeSettings;
  promotionCocktailOverrides: ExportedPromotionCocktailOverride[];
}

// PostgreSQL rejects a malformed uuid with an error; to this lookup it is just an unknown id.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EXCLUDED: PromotionOverrideType = "excluded";

export async function isCocktailExcludedFromPromotion(cocktailId: string, txOrDb: DbExecutor = db): Promise<boolean> {
  if (!UUID.test(cocktailId)) return false;
  const rows = await txOrDb
    .select({ found: sql<number>`1` })
    .from(promotionCocktailOverrides)
    .where(
      and(eq(promotionCocktailOverrides.cocktailId, cocktailId), eq(promotionCocktailOverrides.overrideType, EXCLUDED)),
    )
    .limit(1);
  return rows.length > 0;
}

export async function getExcludedCocktailIds(txOrDb: DbExecutor = db): Promise<Set<string>> {
  const rows = await txOrDb
    .select({ cocktailId: promotionCocktailOverrides.cocktailId })
    .from(promotionCocktailOverrides)
    .where(eq(promotionCocktailOverrides.overrideType, EXCLUDED));
  return new Set(rows.map((row) => row.cocktailId));
}

async function readSettings(txOrDb: DbExecutor): Promise<PromotionModeSettingsRow | undefined> {
  const [row] = await txOrDb
    .select()
    .from(promotionModeSettings)
    .where(eq(promotionModeSettings.id, PROMOTION_SETTINGS_SINGLETON_ID));
  return row;
}

/**
 * Strictly read-only: CTR-007 export calls this inside a READ ONLY transaction. Pass that
 * transaction so both reads come from one snapshot.
 */
export async function getPromotionExportProjection(txOrDb: DbExecutor = db): Promise<PromotionExportProjection> {
  const settings = (await readSettings(txOrDb)) ?? {
    slideDurationSeconds: DEFAULT_SLIDE_DURATION_SECONDS,
    rotateCommentsWithinSlide: DEFAULT_ROTATE_COMMENTS_WITHIN_SLIDE,
    commentRotationSeconds: DEFAULT_COMMENT_ROTATION_SECONDS,
    updatedAt: new Date(0),
  };
  const overrides = await txOrDb
    .select()
    .from(promotionCocktailOverrides)
    .orderBy(
      asc(promotionCocktailOverrides.overrideType),
      sql`${promotionCocktailOverrides.pinOrder} ASC NULLS LAST`,
      asc(promotionCocktailOverrides.cocktailId),
    );
  return {
    promotionModeSettings: {
      slideDurationSeconds: settings.slideDurationSeconds,
      rotateCommentsWithinSlide: settings.rotateCommentsWithinSlide,
      commentRotationSeconds: settings.commentRotationSeconds,
      updatedAt: formatUtcIso(settings.updatedAt),
    },
    promotionCocktailOverrides: overrides.map((row) => ({
      cocktailId: row.cocktailId,
      overrideType: row.overrideType,
      pinOrder: row.pinOrder,
      updatedAt: formatUtcIso(row.updatedAt),
    })),
  };
}

/** For writable callers only. An existing row is never modified. */
export async function ensurePromotionModeSettings(txOrDb: DbExecutor = db): Promise<PromotionModeSettingsRow> {
  await txOrDb
    .insert(promotionModeSettings)
    .values({ id: PROMOTION_SETTINGS_SINGLETON_ID })
    .onConflictDoNothing({ target: promotionModeSettings.id });
  const row = await readSettings(txOrDb);
  if (!row) throw new Error("promotion_mode_settings singleton is missing after insert");
  return row;
}
