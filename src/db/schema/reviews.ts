import { sql } from "drizzle-orm";
import { check, foreignKey, index, pgTable, smallint, text, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";

import { apiTokens, userProfiles } from "./access";
import { cocktails } from "./catalog";

// DOM-005 tables, owned by CMP-003. Entity ids are UUIDv7 supplied by the caller (ADR-004).
// STR-027 maps 23503 races and STR-005's restore relies on the foreign key constraint names.
// author_user_id is RESTRICT so purging a profile can never silently drop reviews or retained hides.

export type ReviewVisibility = "visible" | "hidden";
export type ReviewHideActorType = "cohost" | "api_token";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey(),
    cocktailId: uuid("cocktail_id").notNull(),
    authorUserId: uuid("author_user_id").notNull(),
    // rating = rating_half_stars / 2.0
    ratingHalfStars: smallint("rating_half_stars").notNull(),
    comment: text("comment"),
    visibility: varchar("visibility", { length: 16 }).$type<ReviewVisibility>().notNull().default("visible"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "reviews_cocktail_id_fkey",
      columns: [table.cocktailId],
      foreignColumns: [cocktails.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "reviews_author_user_id_fkey",
      columns: [table.authorUserId],
      foreignColumns: [userProfiles.id],
    }).onDelete("restrict"),
    unique("uq_reviews_cocktail_author").on(table.cocktailId, table.authorUserId),
    check("chk_reviews_rating_half_stars", sql`${table.ratingHalfStars} BETWEEN 2 AND 10`),
    // char_length counts code points, and the lower bound rejects empty strings.
    check("chk_reviews_comment_length", sql`${table.comment} IS NULL OR char_length(${table.comment}) BETWEEN 1 AND 1000`),
    check("chk_reviews_visibility", sql`${table.visibility} IN ('visible', 'hidden')`),
    // nullsFirst() is PostgreSQL's default for DESC; Drizzle would otherwise emit DESC NULLS LAST.
    index("idx_reviews_cocktail_visible")
      .on(table.cocktailId, table.updatedAt.desc().nullsFirst(), table.id.asc())
      .where(sql`${table.visibility} = 'visible'`),
    index("idx_reviews_moderation_queue").on(table.visibility, table.updatedAt.desc().nullsFirst(), table.id.asc()),
    index("idx_reviews_author").on(table.authorUserId),
  ],
);

// Retained soft-hide tombstone: it outlives the review it was applied to.
export const reviewHides = pgTable(
  "review_hides",
  {
    id: uuid("id").primaryKey(),
    cocktailId: uuid("cocktail_id").notNull(),
    authorUserId: uuid("author_user_id").notNull(),
    hiddenAt: timestamptz("hidden_at").notNull().defaultNow(),
    hiddenByActorType: varchar("hidden_by_actor_type", { length: 16 }).$type<ReviewHideActorType>().notNull(),
    hiddenByUserId: uuid("hidden_by_user_id"),
    hiddenByApiTokenId: uuid("hidden_by_api_token_id"),
    reason: text("reason"),
  },
  (table) => [
    foreignKey({
      name: "review_hides_cocktail_id_fkey",
      columns: [table.cocktailId],
      foreignColumns: [cocktails.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "review_hides_author_user_id_fkey",
      columns: [table.authorUserId],
      foreignColumns: [userProfiles.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "review_hides_hidden_by_user_id_fkey",
      columns: [table.hiddenByUserId],
      foreignColumns: [userProfiles.id],
    }).onDelete("set null"),
    foreignKey({
      name: "review_hides_hidden_by_api_token_id_fkey",
      columns: [table.hiddenByApiTokenId],
      foreignColumns: [apiTokens.id],
    }).onDelete("set null"),
    unique("uq_review_hides_cocktail_author").on(table.cocktailId, table.authorUserId),
    check("chk_review_hides_actor_type", sql`${table.hiddenByActorType} IN ('cohost', 'api_token')`),
    // Only the other actor's column must be NULL, so ON DELETE SET NULL and restores stay valid.
    check(
      "chk_review_hides_moderator_attribution",
      sql`(${table.hiddenByActorType} = 'cohost' AND ${table.hiddenByApiTokenId} IS NULL) OR (${table.hiddenByActorType} = 'api_token' AND ${table.hiddenByUserId} IS NULL)`,
    ),
    check("chk_review_hides_reason_length", sql`${table.reason} IS NULL OR char_length(${table.reason}) BETWEEN 1 AND 250`),
    index("idx_review_hides_author").on(table.authorUserId),
    index("idx_review_hides_hidden_at").on(table.hiddenAt.desc().nullsFirst(), table.id.asc()),
  ],
);

export type ReviewRow = typeof reviews.$inferSelect;
export type NewReviewRow = typeof reviews.$inferInsert;
export type ReviewHideRow = typeof reviewHides.$inferSelect;
export type NewReviewHideRow = typeof reviewHides.$inferInsert;
