// VER-005 T1-T2 (STR-025): the real migrations on a fresh PostgreSQL 18 database.
import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const { apiTokens, cocktails, reviewHides, reviews, userProfiles } = schema;

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;

/** The SQLSTATE and constraint name of a failing statement. */
async function violation(work: PromiseLike<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await work;
  } catch (error) {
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

async function profile(): Promise<string> {
  const id = randomUUID();
  await db.insert(userProfiles).values({ id, googleSub: `sub-${id}`, displayName: "Guest" });
  return id;
}

async function cocktail(): Promise<string> {
  const id = randomUUID();
  await db.insert(cocktails).values({ id, name: `cocktail-${id}`, preparationSteps: ["Stir"] });
  return id;
}

async function apiToken(): Promise<string> {
  const id = randomUUID();
  await db.insert(apiTokens).values({
    id,
    tokenPrefix: "abcd1234",
    tokenHash: randomBytes(32),
    label: "moderator",
    scope: "admin",
    deploymentGen: "1",
    createdByDisplayName: "Casey",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return id;
}

const review = (cocktailId: string, authorUserId: string, extra: Partial<schema.NewReviewRow> = {}) => ({
  id: randomUUID(),
  cocktailId,
  authorUserId,
  ratingHalfStars: 8,
  ...extra,
});

const hide = (cocktailId: string, authorUserId: string, extra: Partial<schema.NewReviewHideRow> = {}) => ({
  id: randomUUID(),
  cocktailId,
  authorUserId,
  hiddenByActorType: "cohost" as const,
  ...extra,
});

const deleteProfile = (id: string) => db.delete(userProfiles).where(eq(userProfiles.id, id));

beforeAll(async () => {
  database = await createMigratedDb("ver005_reviews");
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

describe("T1: migration, constraints and indexes", () => {
  it("creates every named constraint with its definition", async () => {
    const { rows } = await pool.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid IN ('public.reviews'::regclass, 'public.review_hides'::regclass) AND contype <> 'p'
          AND contype <> 'n'`,
    );
    const definitions = Object.fromEntries(rows.map((row) => [row.conname, row.def]));
    const fk = (column: string, parent: string, action: string) =>
      `FOREIGN KEY (${column}) REFERENCES ${parent}(id) ON DELETE ${action}`;
    expect(definitions).toEqual({
      reviews_cocktail_id_fkey: fk("cocktail_id", "cocktails", "CASCADE"),
      reviews_author_user_id_fkey: fk("author_user_id", "user_profiles", "RESTRICT"),
      review_hides_cocktail_id_fkey: fk("cocktail_id", "cocktails", "CASCADE"),
      review_hides_author_user_id_fkey: fk("author_user_id", "user_profiles", "RESTRICT"),
      review_hides_hidden_by_user_id_fkey: fk("hidden_by_user_id", "user_profiles", "SET NULL"),
      review_hides_hidden_by_api_token_id_fkey: fk("hidden_by_api_token_id", "api_tokens", "SET NULL"),
      uq_reviews_cocktail_author: "UNIQUE (cocktail_id, author_user_id)",
      uq_review_hides_cocktail_author: "UNIQUE (cocktail_id, author_user_id)",
      chk_reviews_rating_half_stars: expect.stringContaining("rating_half_stars"),
      chk_reviews_comment_length: expect.stringContaining("char_length(comment)"),
      chk_reviews_visibility: expect.stringContaining("visibility"),
      chk_review_hides_actor_type: expect.stringContaining("hidden_by_actor_type"),
      chk_review_hides_moderator_attribution: expect.stringContaining("hidden_by_api_token_id IS NULL"),
      chk_review_hides_reason_length: expect.stringContaining("char_length(reason)"),
    });
  });

  it("creates the partial and moderation indexes with exact ordering", async () => {
    const { rows } = await pool.query(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE 'idx\\_review%'",
    );
    const definitions = Object.fromEntries(
      rows.map((row) => [row.indexname, String(row.indexdef).split(" USING btree ")[1]]),
    );
    expect(definitions).toEqual({
      idx_reviews_cocktail_visible: "(cocktail_id, updated_at DESC, id) WHERE ((visibility)::text = 'visible'::text)",
      idx_reviews_moderation_queue: "(visibility, updated_at DESC, id)",
      idx_reviews_author: "(author_user_id)",
      idx_review_hides_author: "(author_user_id)",
      idx_review_hides_hidden_at: "(hidden_at DESC, id)",
    });
  });

  it("applies the column defaults", async () => {
    const [drink, author] = [await cocktail(), await profile()];
    const [row] = await db.insert(reviews).values(review(drink, author)).returning();
    expect(row).toMatchObject({ visibility: "visible", comment: null });
    expect(row!.createdAt).toBeInstanceOf(Date);
    expect(row!.updatedAt).toBeInstanceOf(Date);
    const [hidden] = await db.insert(reviewHides).values(hide(drink, author)).returning();
    expect(hidden).toMatchObject({ reason: null, hiddenByUserId: null, hiddenByApiTokenId: null });
    expect(hidden!.hiddenAt).toBeInstanceOf(Date);
  });

  it("bounds the rating to 2..10 half stars", async () => {
    const drink = await cocktail();
    for (const ratingHalfStars of [1, 11]) {
      const row = review(drink, await profile(), { ratingHalfStars });
      expect(await violation(db.insert(reviews).values(row))).toEqual(checkViolation("chk_reviews_rating_half_stars"));
    }
    for (const ratingHalfStars of [2, 10]) {
      await db.insert(reviews).values(review(drink, await profile(), { ratingHalfStars }));
    }
  });

  it("rejects an unknown visibility and actor type", async () => {
    const [drink, author] = [await cocktail(), await profile()];
    const visibility = "removed" as schema.ReviewVisibility;
    expect(await violation(db.insert(reviews).values(review(drink, author, { visibility })))).toEqual(
      checkViolation("chk_reviews_visibility"),
    );
    // An unknown actor type also fails the attribution check; PostgreSQL reports the first by name.
    const hiddenByActorType = "bot" as schema.ReviewHideActorType;
    expect(await violation(db.insert(reviewHides).values(hide(drink, author, { hiddenByActorType })))).toEqual(
      checkViolation("chk_review_hides_actor_type"),
    );
  });

  it("counts comment length in code points and rejects the empty string", async () => {
    const drink = await cocktail();
    const insert = async (comment: string) => db.insert(reviews).values(review(drink, await profile(), { comment }));
    const emoji = "🍸".repeat(1000);
    expect(Buffer.byteLength(emoji, "utf8")).toBe(4000);
    await insert(emoji);
    await insert("a");
    for (const comment of ["", "a".repeat(1001), "🍸".repeat(1001)]) {
      expect(await violation(insert(comment))).toEqual(checkViolation("chk_reviews_comment_length"));
    }
  });

  it("counts reason length in code points and rejects the empty string", async () => {
    const drink = await cocktail();
    const insert = async (reason: string) => db.insert(reviewHides).values(hide(drink, await profile(), { reason }));
    await insert("🍸".repeat(250));
    for (const reason of ["", "a".repeat(251)]) {
      expect(await violation(insert(reason))).toEqual(checkViolation("chk_review_hides_reason_length"));
    }
  });

  it("allows one review and one hide per cocktail and author", async () => {
    const [drink, other, author] = [await cocktail(), await cocktail(), await profile()];
    await db.insert(reviews).values(review(drink, author));
    await db.insert(reviewHides).values(hide(drink, author));
    expect(await violation(db.insert(reviews).values(review(drink, author)))).toEqual(
      unique("uq_reviews_cocktail_author"),
    );
    expect(await violation(db.insert(reviewHides).values(hide(drink, author)))).toEqual(
      unique("uq_review_hides_cocktail_author"),
    );
    await db.insert(reviews).values(review(other, author));
    await db.insert(reviewHides).values(hide(other, author));
  });

  it("enforces moderator attribution symmetry", async () => {
    const [drink, moderator, token] = [await cocktail(), await profile(), await apiToken()];
    const insert = async (extra: Partial<schema.NewReviewHideRow>) =>
      db.insert(reviewHides).values(hide(drink, await profile(), extra));
    const rejected: Partial<schema.NewReviewHideRow>[] = [
      { hiddenByActorType: "cohost", hiddenByApiTokenId: token },
      { hiddenByActorType: "api_token", hiddenByUserId: moderator },
      { hiddenByActorType: "cohost", hiddenByUserId: moderator, hiddenByApiTokenId: token },
    ];
    for (const extra of rejected) {
      expect(await violation(insert(extra))).toEqual(checkViolation("chk_review_hides_moderator_attribution"));
    }
    await insert({ hiddenByActorType: "cohost", hiddenByUserId: moderator });
    await insert({ hiddenByActorType: "cohost" });
    await insert({ hiddenByActorType: "api_token", hiddenByApiTokenId: token });
    await insert({ hiddenByActorType: "api_token" });
  });

  it("names the foreign key violated by a missing parent", async () => {
    const [drink, author, missing] = [await cocktail(), await profile(), randomUUID()];
    const cases: [PromiseLike<unknown>, string][] = [
      [db.insert(reviews).values(review(missing, author)), "reviews_cocktail_id_fkey"],
      [db.insert(reviews).values(review(drink, missing)), "reviews_author_user_id_fkey"],
      [db.insert(reviewHides).values(hide(missing, author)), "review_hides_cocktail_id_fkey"],
      [db.insert(reviewHides).values(hide(drink, missing)), "review_hides_author_user_id_fkey"],
      [
        db.insert(reviewHides).values(hide(drink, author, { hiddenByUserId: missing })),
        "review_hides_hidden_by_user_id_fkey",
      ],
      [
        db.insert(reviewHides).values(
          hide(drink, author, { hiddenByActorType: "api_token", hiddenByApiTokenId: missing }),
        ),
        "review_hides_hidden_by_api_token_id_fkey",
      ],
    ];
    for (const [work, constraint] of cases) expect(await violation(work)).toEqual(foreignKey(constraint));
  });
});

describe("T2: referential actions", () => {
  it("restricts purging an author with an active review or an orphaned retained hide", async () => {
    const [drink, author] = [await cocktail(), await profile()];
    await db.insert(reviews).values(review(drink, author));
    expect(await violation(deleteProfile(author))).toEqual(restricted("reviews_author_user_id_fkey"));

    await db.update(reviews).set({ visibility: "hidden" }).where(eq(reviews.authorUserId, author));
    await db.insert(reviewHides).values(hide(drink, author));
    await db.delete(reviews).where(eq(reviews.authorUserId, author));
    expect(await violation(deleteProfile(author))).toEqual(restricted("review_hides_author_user_id_fkey"));

    await db.delete(reviewHides).where(eq(reviewHides.authorUserId, author));
    expect((await deleteProfile(author)).rowCount).toBe(1);
  });

  it("nulls moderator references and keeps the tombstone", async () => {
    const [drink, author, moderator, token] = [await cocktail(), await profile(), await profile(), await apiToken()];
    const byCohost = hide(drink, author, { hiddenByUserId: moderator });
    const byToken = hide(await cocktail(), author, { hiddenByActorType: "api_token", hiddenByApiTokenId: token });
    await db.insert(reviewHides).values([byCohost, byToken]);

    expect((await deleteProfile(moderator)).rowCount).toBe(1);
    expect((await db.delete(apiTokens).where(eq(apiTokens.id, token))).rowCount).toBe(1);

    const rows = await db.select().from(reviewHides).where(eq(reviewHides.authorUserId, author));
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(byCohost.id)).toMatchObject({ hiddenByActorType: "cohost", hiddenByUserId: null });
    expect(byId.get(byToken.id)).toMatchObject({ hiddenByActorType: "api_token", hiddenByApiTokenId: null });
  });

  it("cascades a cocktail delete to its reviews and hides only", async () => {
    const [drink, other, author] = [await cocktail(), await cocktail(), await profile()];
    for (const id of [drink, other]) {
      await db.insert(reviews).values(review(id, author, { visibility: "hidden" }));
      await db.insert(reviewHides).values(hide(id, author));
    }
    await db.delete(cocktails).where(eq(cocktails.id, drink));

    const remaining = async (table: typeof reviews | typeof reviewHides) =>
      (await db.select().from(table).where(eq(table.authorUserId, author))).map((row) => row.cocktailId);
    expect(await remaining(reviews)).toEqual([other]);
    expect(await remaining(reviewHides)).toEqual([other]);
  });
});
