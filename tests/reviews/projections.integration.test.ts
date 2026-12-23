// VER-005 T3-T7 (STR-026): the CTR-005 in-process projections on PostgreSQL 16.
import { randomBytes, randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { closeDb, type DbExecutor } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import {
  buildGatedAvatarUrl,
  getAggregateRatings,
  getAvatarReviewVisibility,
  getCocktailTotalReviewCount,
  getEligibleHighRaterComments,
  getReviewsExportProjection,
  getUserReviewAndHideCounts,
  halfStarsToRating,
  listVisibleReviews,
  type ListVisibleReviewsOptions,
} from "@/modules/reviews/projections";
import { createEphemeralDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const { apiTokens, cocktails, reviewHides, reviews, userProfiles } = schema;

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;

const T1 = new Date("2026-12-10T10:00:00.750Z");
const T2 = new Date("2026-12-09T10:00:00.000Z");
const SECRET_EMAIL = "private.person@example.com";

/** Ids that sort in the order of `n`, so tie-breaker assertions are exact. */
const orderedId = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

async function profile(extra: Partial<typeof userProfiles.$inferInsert> = {}, on: DbExecutor = db): Promise<string> {
  const id = randomUUID();
  await on
    .insert(userProfiles)
    .values({ id, googleSub: `sub-${id}`, displayName: "Guest", verifiedEmail: `${id}@example.com`, ...extra });
  return id;
}

async function cocktail(on: DbExecutor = db): Promise<string> {
  const id = randomUUID();
  await on.insert(cocktails).values({ id, name: `cocktail-${id}`, preparationSteps: ["Stir"] });
  return id;
}

async function review(
  cocktailId: string,
  ratingHalfStars: number,
  extra: Partial<schema.NewReviewRow> = {},
  on: DbExecutor = db,
): Promise<schema.ReviewRow> {
  const authorUserId = extra.authorUserId ?? (await profile({}, on));
  const [row] = await on
    .insert(reviews)
    .values({ id: randomUUID(), createdAt: T2, updatedAt: T2, ...extra, cocktailId, authorUserId, ratingHalfStars })
    .returning();
  return row!;
}

async function hide(cocktailId: string, authorUserId: string, extra: Partial<schema.NewReviewHideRow> = {}) {
  const id = extra.id ?? randomUUID();
  await db
    .insert(reviewHides)
    .values({ id, cocktailId, authorUserId, hiddenByActorType: "cohost", hiddenAt: T1, ...extra });
  return id;
}

/** Fails the test if a projection touches the database at all. */
const untouchable = new Proxy({} as DbExecutor, {
  get: (_target, property) => {
    throw new Error(`unexpected query through ${String(property)}`);
  },
});

const options = (extra: Partial<ListVisibleReviewsOptions> = {}): ListVisibleReviewsOptions => ({
  limit: 50,
  offset: 0,
  sort: "-updatedAt",
  ...extra,
});

beforeAll(async () => {
  database = await createEphemeralDb("ver005_projections");
  pool = new pg.Pool({ connectionString: database.url, max: 3 });
  db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
  // The default executor of the projections points at the same ephemeral database.
  const env = {
    APP_ENV: "test",
    APP_ORIGIN: "http://localhost:3000",
    DATABASE_URL: database.url,
    APP_SIGNING_SECRET: randomBytes(32).toString("base64"),
    COHOST_ALLOWLIST: "casey@example.com",
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  resetEnvForTest();
});

beforeEach(async () => {
  await pool.query("TRUNCATE review_hides, reviews, cocktails, api_tokens, user_profiles CASCADE");
});

afterAll(async () => {
  try {
    await closeDb();
    vi.unstubAllEnvs();
    resetEnvForTest();
    await pool?.end();
  } finally {
    await database?.drop();
  }
});

describe("helpers", () => {
  it("converts every half-star value exactly", () => {
    expect([2, 3, 4, 5, 6, 7, 8, 9, 10].map(halfStarsToRating)).toEqual([1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5]);
  });

  it("builds only gated avatar URLs", () => {
    expect(buildGatedAvatarUrl("u1", "0123456789abcdef")).toBe("/api/v1/media/avatars/u1/0123456789abcdef");
    expect(buildGatedAvatarUrl("u1", null)).toBeNull();
  });
});

describe("T3: getAggregateRatings", () => {
  it("rounds half-up over visible reviews and reports unrated cocktails explicitly", async () => {
    const [c1, c2, c3, c4] = [await cocktail(), await cocktail(), await cocktail(), await cocktail()];
    await review(c1, 9); // Co-Host and Bar Guest rows are indistinguishable to the aggregate.
    await review(c1, 8);
    await review(c1, 2, { visibility: "hidden" });
    await review(c2, 7);
    await review(c2, 8);
    await review(c3, 10, { visibility: "hidden" });

    expect(await getAggregateRatings([c1, c2, c3, c4, c1])).toEqual(
      new Map([
        [c1, { averageRating: 4.3, reviewCount: 2 }],
        [c2, { averageRating: 3.8, reviewCount: 2 }],
        [c3, { averageRating: null, reviewCount: 0 }],
        [c4, { averageRating: null, reviewCount: 0 }],
      ]),
    );
  });

  it("returns an empty map for no ids without querying", async () => {
    expect(await getAggregateRatings([], untouchable)).toEqual(new Map());
  });

  it("matches ids case-insensitively and treats a malformed id as unrated", async () => {
    const drink = await cocktail();
    await review(drink, 6);
    expect(await getAggregateRatings([drink.toUpperCase(), "nope"])).toEqual(
      new Map([
        [drink.toUpperCase(), { averageRating: 3, reviewCount: 1 }],
        ["nope", { averageRating: null, reviewCount: 0 }],
      ]),
    );
  });
});

describe("T4: listVisibleReviews", () => {
  async function seed() {
    const drink = await cocktail();
    const author = await profile({ displayName: "Casey", avatarHash16: "0123456789abcdef" });
    // Inserted out of id order, so ties cannot pass by insertion order.
    await review(drink, 8, { id: orderedId(3), updatedAt: T1 });
    await review(drink, 8, { id: orderedId(1), updatedAt: T1, authorUserId: author, comment: "Bright" });
    await review(drink, 10, { id: orderedId(4), updatedAt: T2 });
    await review(drink, 8, { id: orderedId(2), updatedAt: T1 });
    await review(drink, 4, { id: orderedId(5), updatedAt: new Date("2026-12-11T00:00:00Z") });
    const moderated = await profile();
    await review(drink, 2, { id: orderedId(6), authorUserId: moderated, visibility: "hidden", comment: "Meh" });
    await hide(drink, moderated, { reason: "Internal note" });
    return { drink, author, moderated };
  }

  it.each([
    ["-updatedAt", [5, 1, 2, 3, 4]],
    ["updatedAt", [4, 1, 2, 3, 5]],
    ["-rating", [4, 1, 2, 3, 5]],
    ["rating", [5, 1, 2, 3, 4]],
  ] as const)("pages %s with an id tie-breaker and no skips or duplicates", async (sort, expected) => {
    const { drink } = await seed();
    const seen: string[] = [];
    for (let offset = 0; offset < 5; offset += 2) {
      const page = await listVisibleReviews(drink, options({ sort, limit: 2, offset }));
      expect(page.pagination).toEqual({ limit: 2, offset, total: 5, hasMore: offset < 4 });
      seen.push(...page.items.map((item) => item.id));
    }
    expect(seen).toEqual(expected.map(orderedId));
  });

  it("hydrates authors and shows the viewer only their own hidden review", async () => {
    const { drink, author, moderated } = await seed();
    const page = await listVisibleReviews(drink, options({ viewerUserId: moderated }));
    expect(page.viewerReview).toEqual({
      id: orderedId(6),
      rating: 1,
      comment: "Meh",
      visibility: "hidden",
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T10:00:00Z",
    });
    expect(page.items.map((item) => item.id)).not.toContain(orderedId(6));
    expect(page.aggregate).toEqual({ averageRating: 3.8, reviewCount: 5 });
    expect(page.items.find((item) => item.id === orderedId(1))).toEqual({
      id: orderedId(1),
      cocktailId: drink,
      author: {
        userId: author,
        displayName: "Casey",
        avatarUrl: `/api/v1/media/avatars/${author}/0123456789abcdef`,
      },
      rating: 4,
      comment: "Bright",
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-10T10:00:00Z",
    });
    const json = JSON.stringify(page);
    expect(json).not.toContain("Internal note");
    expect(json).not.toContain("@example.com");
  });

  it("returns no viewer review to a signed-in viewer who has not reviewed the cocktail", async () => {
    const { drink } = await seed(); // includes another author's hidden review
    const viewerUserId = await profile();
    // A review on another cocktail must not be picked up either.
    await review(await cocktail(), 8, { authorUserId: viewerUserId });
    const page = await listVisibleReviews(drink, options({ viewerUserId }));
    expect(page.viewerReview).toBeNull();
    expect(page.items.map((item) => item.id)).not.toContain(orderedId(6));
    expect(JSON.stringify(page)).not.toContain("Meh");
  });

  it("returns no viewer review without a viewer, and an empty page for an unrated cocktail", async () => {
    const { drink } = await seed();
    for (const viewerUserId of [null, undefined, ""]) {
      expect((await listVisibleReviews(drink, options({ viewerUserId }))).viewerReview).toBeNull();
    }
    const other = await cocktail();
    expect(await listVisibleReviews(other, options())).toEqual({
      cocktailId: other,
      aggregate: { averageRating: null, reviewCount: 0 },
      viewerReview: null,
      items: [],
      pagination: { limit: 50, offset: 0, total: 0, hasMore: false },
    });
  });
});

describe("T5: counts inside the caller's transaction", () => {
  it("counts visible and hidden reviews, and orphaned tombstones", async () => {
    const [c1, c2, c3] = [await cocktail(), await cocktail(), await cocktail()];
    const user = await profile();
    await review(c1, 8, { authorUserId: user });
    await review(c3, 4, { authorUserId: user, visibility: "hidden" });
    await review(c1, 8);
    await review(c1, 8, { visibility: "hidden" });
    await hide(c3, user);
    await hide(c2, user); // no review on c2: DeletedWithRetainedHide

    await db.transaction(async (tx) => {
      expect(await getCocktailTotalReviewCount(tx, c1)).toBe(3);
      expect((await getAggregateRatings([c1], tx)).get(c1)!.reviewCount).toBe(2);
      expect(await getUserReviewAndHideCounts(tx, user)).toEqual({ remainingReviews: 2, retainedHides: 2 });
      expect(await getCocktailTotalReviewCount(tx, c2)).toBe(0);
      // Uncommitted writes are visible, so the counts run on the transaction's own connection.
      await review(c2, 6, { authorUserId: user }, tx);
      expect(await getCocktailTotalReviewCount(tx, c2)).toBe(1);
      expect(await getUserReviewAndHideCounts(tx, user)).toEqual({ remainingReviews: 3, retainedHides: 2 });
    });
  });

  it("runs every projection, author hydration included, on the given executor", async () => {
    const rollback = new Error("rollback");
    await expect(
      db.transaction(async (tx) => {
        const drink = await cocktail(tx);
        const author = await profile({ displayName: "Uncommitted" }, tx);
        await review(drink, 10, { authorUserId: author, comment: "Yes" }, tx);

        const page = await listVisibleReviews(drink, options({ viewerUserId: author }), tx);
        expect(page.items[0]!.author.displayName).toBe("Uncommitted");
        expect(page.viewerReview).not.toBeNull();
        const comments = await getEligibleHighRaterComments([drink], tx);
        expect(comments.get(drink)![0]!.authorDisplayName).toBe("Uncommitted");
        expect((await getAvatarReviewVisibility(author, tx)).hasVisibleReview).toBe(true);
        expect((await getReviewsExportProjection(tx)).reviews).toHaveLength(1);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});

describe("T6: High-Rater Comments and avatar visibility", () => {
  it("applies the predicate and orders by rating, updatedAt, id", async () => {
    const [c1, c2] = [await cocktail(), await cocktail()];
    const first = await profile({ displayName: "Ada", avatarHash16: "fedcba9876543210" });
    const hiddenOnly = await profile();
    const r3 = await review(c1, 8, { id: orderedId(3), comment: "Crisp", updatedAt: T2 });
    const r1 = await review(c1, 10, { id: orderedId(9), comment: "Great", updatedAt: T2, authorUserId: first });
    const r2 = await review(c1, 8, { id: orderedId(2), comment: "Nice", updatedAt: T2 });
    const newer = await review(c1, 8, { id: orderedId(8), comment: "Newer", updatedAt: T1 });
    await review(c1, 9);
    await review(c1, 7, { comment: "Too sweet" });
    await review(c1, 10, { comment: "   " });
    await review(c1, 10, { comment: "Hidden", visibility: "hidden", authorUserId: hiddenOnly });
    await review(c2, 7, { comment: "Fine" });

    const result = await getEligibleHighRaterComments([c1, c2, c1]);
    expect([...result.keys()]).toEqual([c1, c2]);
    expect(result.get(c2)).toEqual([]);
    expect(result.get(c1)!.map((item) => item.reviewId)).toEqual([r1.id, newer.id, r2.id, r3.id]);
    expect(result.get(c1)![0]).toEqual({
      reviewId: r1.id,
      cocktailId: c1,
      rating: 5,
      comment: "Great",
      authorDisplayName: "Ada",
      authorAvatarUrl: `/api/v1/media/avatars/${first}/fedcba9876543210`,
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T10:00:00Z",
    });
    expect(result.get(c1)![1]!.authorAvatarUrl).toBeNull();
    expect(JSON.stringify([...result])).not.toContain("@example.com");

    expect(await getAvatarReviewVisibility(hiddenOnly)).toEqual({
      hasVisibleReview: false,
      eligibleHighRaterCocktailIds: [],
    });
    expect(await getAvatarReviewVisibility(first)).toEqual({
      hasVisibleReview: true,
      eligibleHighRaterCocktailIds: [c1],
    });
  });

  it("lists eligible cocktails ascending and counts ineligible visible reviews", async () => {
    const drinks = [await cocktail(), await cocktail(), await cocktail()].sort();
    const author = await profile();
    await review(drinks[2]!, 8, { authorUserId: author, comment: "c" });
    await review(drinks[0]!, 10, { authorUserId: author, comment: "a" });
    await review(drinks[1]!, 7, { authorUserId: author, comment: "b" });
    expect(await getAvatarReviewVisibility(author)).toEqual({
      hasVisibleReview: true,
      eligibleHighRaterCocktailIds: [drinks[0], drinks[2]],
    });
    const lowOnly = await profile();
    await review(drinks[0]!, 8, { authorUserId: lowOnly });
    expect(await getAvatarReviewVisibility(lowOnly)).toEqual({
      hasVisibleReview: true,
      eligibleHighRaterCocktailIds: [],
    });
    expect(await getAvatarReviewVisibility(await profile())).toEqual({
      hasVisibleReview: false,
      eligibleHighRaterCocktailIds: [],
    });
  });

  it("does not treat a whitespace-only comment as a High-Rater Comment for avatars", async () => {
    const author = await profile();
    await review(await cocktail(), 10, { authorUserId: author, comment: " \n\t " });
    expect(await getAvatarReviewVisibility(author)).toEqual({
      hasVisibleReview: true,
      eligibleHighRaterCocktailIds: [],
    });
  });

  it("returns an empty map for no ids without querying", async () => {
    expect(await getEligibleHighRaterComments([], untouchable)).toEqual(new Map());
  });
});

describe("T7: getReviewsExportProjection", () => {
  it("exports allowlisted fields ordered by id, with tombstones and no token id or email", async () => {
    const [c1, c2] = [await cocktail(), await cocktail()];
    const author = await profile({ verifiedEmail: SECRET_EMAIL });
    const moderator = await profile();
    const token = randomUUID();
    await db.insert(apiTokens).values({
      id: token,
      tokenPrefix: "abcd1234",
      tokenHash: randomBytes(32),
      label: "moderator",
      scope: "admin",
      deploymentGen: "1",
      createdByDisplayName: "Casey",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await review(c1, 3, { id: orderedId(2), authorUserId: author, visibility: "hidden", comment: "No" });
    await review(c1, 9, { id: orderedId(1), authorUserId: moderator });
    await hide(c2, author, { id: orderedId(12), hiddenByUserId: moderator });
    await hide(c1, author, {
      id: orderedId(11),
      hiddenByActorType: "api_token",
      hiddenByApiTokenId: token,
      reason: "Spam",
    });

    const projection = await db.transaction((tx) => getReviewsExportProjection(tx), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    const common = { authorUserId: author, hiddenAt: "2026-12-10T10:00:00Z" };
    const times = { createdAt: "2026-12-09T10:00:00Z", updatedAt: "2026-12-09T10:00:00Z" };
    expect(projection).toStrictEqual({
      reviews: [
        {
          id: orderedId(1),
          cocktailId: c1,
          authorUserId: moderator,
          rating: 4.5,
          comment: null,
          visibility: "visible",
          ...times,
        },
        {
          id: orderedId(2),
          cocktailId: c1,
          authorUserId: author,
          rating: 1.5,
          comment: "No",
          visibility: "hidden",
          ...times,
        },
      ],
      reviewHides: [
        {
          id: orderedId(11),
          cocktailId: c1,
          ...common,
          hiddenByActorType: "api_token",
          hiddenByUserId: null,
          reason: "Spam",
        },
        {
          id: orderedId(12),
          cocktailId: c2,
          ...common,
          hiddenByActorType: "cohost",
          hiddenByUserId: moderator,
          reason: null,
        },
      ],
    });
    const json = JSON.stringify(projection);
    for (const forbidden of ["hiddenByApiTokenId", "hidden_by_api_token_id", token, SECRET_EMAIL, "@"]) {
      expect(json).not.toContain(forbidden);
    }
  });
});

describe("database errors", () => {
  it("propagates from every projection instead of fabricating empty results", async () => {
    const id = randomUUID();
    await db.transaction(async (tx) => {
      // An aborted transaction rejects every further statement with 25P02.
      await expect(tx.execute(sql`SELECT 1 / 0`)).rejects.toThrow();
      for (const call of [
        () => getAggregateRatings([id], tx),
        () => listVisibleReviews(id, options(), tx),
        () => getCocktailTotalReviewCount(tx, id),
        () => getUserReviewAndHideCounts(tx, id),
        () => getEligibleHighRaterComments([id], tx),
        () => getAvatarReviewVisibility(id, tx),
        () => getReviewsExportProjection(tx),
      ]) {
        await expect(call()).rejects.toMatchObject({ cause: { code: "25P02" } });
      }
    });
  });
});
