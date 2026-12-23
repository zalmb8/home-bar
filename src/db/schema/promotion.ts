import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, timestamp, uuid, varchar } from "drizzle-orm/pg-core";

import { cocktails } from "./catalog";

// DOM-006 tables, owned by CMP-004. The migration hand-appends the singleton settings seed, which
// Drizzle cannot express. Keep it when regenerating.

export const PROMOTION_SETTINGS_SINGLETON_ID = 1;
export const DEFAULT_SLIDE_DURATION_SECONDS = 15;
export const MIN_SLIDE_DURATION_SECONDS = 5;
export const MAX_SLIDE_DURATION_SECONDS = 60;
export const DEFAULT_ROTATE_COMMENTS_WITHIN_SLIDE = true;
export const DEFAULT_COMMENT_ROTATION_SECONDS = 5;
export const MIN_COMMENT_ROTATION_SECONDS = 3;
export const MAX_COMMENT_ROTATION_SECONDS = 20;
export const MAX_PROMOTION_OVERRIDE_IDS = 500;

export type PromotionOverrideType = "pinned" | "excluded";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

// DDL cannot take bind parameters, so numeric constants are inlined with sql.raw.
const literal = (value: number) => sql.raw(String(value));

export const promotionModeSettings = pgTable(
  "promotion_mode_settings",
  {
    id: integer("id").primaryKey().default(PROMOTION_SETTINGS_SINGLETON_ID),
    slideDurationSeconds: integer("slide_duration_seconds").notNull().default(DEFAULT_SLIDE_DURATION_SECONDS),
    rotateCommentsWithinSlide: boolean("rotate_comments_within_slide")
      .notNull()
      .default(DEFAULT_ROTATE_COMMENTS_WITHIN_SLIDE),
    commentRotationSeconds: integer("comment_rotation_seconds").notNull().default(DEFAULT_COMMENT_ROTATION_SECONDS),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check("chk_promotion_mode_settings_singleton", sql`${table.id} = ${literal(PROMOTION_SETTINGS_SINGLETON_ID)}`),
    check(
      "chk_promotion_mode_settings_slide_duration",
      sql`${table.slideDurationSeconds} BETWEEN ${literal(MIN_SLIDE_DURATION_SECONDS)} AND ${literal(MAX_SLIDE_DURATION_SECONDS)}`,
    ),
    check(
      "chk_promotion_mode_settings_comment_rotation",
      sql`${table.commentRotationSeconds} BETWEEN ${literal(MIN_COMMENT_ROTATION_SECONDS)} AND ${literal(MAX_COMMENT_ROTATION_SECONDS)}`,
    ),
  ],
);

// The cocktail_id primary key allows one override per cocktail, so it is never both pinned and excluded.
export const promotionCocktailOverrides = pgTable(
  "promotion_cocktail_overrides",
  {
    cocktailId: uuid("cocktail_id")
      .primaryKey()
      .references(() => cocktails.id, { onDelete: "cascade" }),
    overrideType: varchar("override_type", { length: 16 }).$type<PromotionOverrideType>().notNull(),
    pinOrder: integer("pin_order"),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check("chk_promotion_cocktail_overrides_type", sql`${table.overrideType} IN ('pinned', 'excluded')`),
    check(
      "chk_promotion_cocktail_overrides_pin_order",
      sql`(${table.overrideType} = 'pinned' AND ${table.pinOrder} IS NOT NULL AND ${table.pinOrder} >= 0) OR (${table.overrideType} = 'excluded' AND ${table.pinOrder} IS NULL)`,
    ),
    index("idx_promotion_overrides_type_order").on(table.overrideType, table.pinOrder, table.cocktailId),
  ],
);

export type PromotionModeSettingsRow = typeof promotionModeSettings.$inferSelect;
export type NewPromotionModeSettingsRow = typeof promotionModeSettings.$inferInsert;
export type PromotionCocktailOverrideRow = typeof promotionCocktailOverrides.$inferSelect;
export type NewPromotionCocktailOverrideRow = typeof promotionCocktailOverrides.$inferInsert;
