// CTR-005 in-process read and export projections consumed by CMP-001, CMP-002, CMP-004 and CMP-005.
// Nothing is cached, so moderation and edits take effect at once, and database errors propagate.
import { and, asc, count, desc, eq, gte, inArray, isNotNull, sql, type SQL } from "drizzle-orm";

import { db, type DbExecutor } from "@/db";
import { reviewHides, reviews, type ReviewVisibility } from "@/db/schema/reviews";
import { formatUtcIso } from "@/lib/http/headers";
import { getUserProfilesPublic } from "@/modules/access/projections";

export interface AggregateRating {
  averageRating: number | null; // 1.0–5.0 rounded half-up to 1 decimal, or null when reviewCount === 0
  reviewCount: number; // >= 0 count of visibility = 'visible' Reviews only
}

export interface ReviewAuthorSummary {
  userId: string;
  displayName: string;
  avatarUrl: string | null; // "/api/v1/media/avatars/{userId}/{avatarHash16}" or null
}

export interface VisibleReviewItem {
  id: string;
  cocktailId: string;
  author: ReviewAuthorSummary;
  rating: number;
  comment: string | null;
  createdAt: string; // ISO-8601 UTC Z
  updatedAt: string; // ISO-8601 UTC Z
}

export interface ViewerReview {
  id: string;
  rating: number;
  comment: string | null;
  visibility: "visible" | "hidden";
  createdAt: string;
  updatedAt: string;
}

export interface ListVisibleReviewsOptions {
  limit: number; // 1–100, default 50
  offset: number; // >= 0, default 0
  sort: "-updatedAt" | "updatedAt" | "-rating" | "rating";
  viewerUserId?: string | null;
}

export interface VisibleReviewsPage {
  cocktailId: string;
  aggregate: AggregateRating;
  viewerReview: ViewerReview | null;
  items: VisibleReviewItem[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
    hasMore: boolean;
  };
}

export interface UserReviewAndHideCounts {
  remainingReviews: number; // total visible + hidden rows in reviews for userId
  retainedHides: number; // total rows in review_hides for userId
}

export interface HighRaterComment {
  reviewId: string;
  cocktailId: string;
  rating: number; // >= 4.0 in 0.5-star increments
  comment: string; // non-empty trimmed plain text
  authorDisplayName: string;
  authorAvatarUrl: string | null;
  createdAt: string; // ISO-8601 UTC Z (for slide display)
  updatedAt: string; // ISO-8601 UTC Z (for ADR-004 strong ETag invalidation on edits)
}

export interface AvatarReviewVisibility {
  hasVisibleReview: boolean;
  eligibleHighRaterCocktailIds: string[];
}

export interface ExportedReview {
  id: string;
  cocktailId: string;
  authorUserId: string;
  rating: number;
  comment: string | null;
  visibility: "visible" | "hidden";
  createdAt: string;
  updatedAt: string;
}

export interface ExportedReviewHide {
  id: string;
  cocktailId: string;
  authorUserId: string;
  hiddenAt: string;
  hiddenByActorType: "cohost" | "api_token";
  hiddenByUserId: string | null;
  reason: string | null;
}

export interface ReviewsExportProjection {
  reviews: ExportedReview[];
  reviewHides: ExportedReviewHide[];
}

const HIGH_RATER_MIN_HALF_STARS = 8;

// PostgreSQL rejects a malformed uuid with an error; to these lookups it is just an unknown id.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VISIBLE: ReviewVisibility = "visible";

export function halfStarsToRating(ratingHalfStars: number): number {
  return ratingHalfStars / 2;
}

export function buildGatedAvatarUrl(userId: string, avatarHash16: string | null): string | null {
  return avatarHash16 ? `/api/v1/media/avatars/${userId}/${avatarHash16}` : null;
}

/**
 * One entry per distinct requested id, keyed as the caller spelled it. PostgreSQL returns uuids in
 * lowercase, so `keysFor` maps a row back to the requested spelling.
 */
function requestedIds<T>(cocktailIds: string[], empty: () => T) {
  const result = new Map<string, T>();
  const keys = new Map<string, string[]>();
  for (const id of new Set(cocktailIds)) {
    result.set(id, empty());
    if (!UUID.test(id)) continue;
    const canonical = id.toLowerCase();
    keys.set(canonical, [...(keys.get(canonical) ?? []), id]);
  }
  return { result, ids: [...keys.keys()], keysFor: (rowId: string) => keys.get(rowId) ?? [] };
}

/** Public profile columns only, read on the caller's executor so no second pool connection is taken. */
async function loadAuthors(authorUserIds: string[], txOrDb: DbExecutor) {
  const profiles = await getUserProfilesPublic(authorUserIds, txOrDb);
  return (userId: string): ReviewAuthorSummary => {
    const profile = profiles.get(userId);
    return {
      userId,
      displayName: profile?.displayName ?? "Bar Guest",
      avatarUrl: buildGatedAvatarUrl(userId, profile?.avatarHash16 ?? null),
    };
  };
}

export async function getAggregateRatings(
  cocktailIds: string[],
  txOrDb: DbExecutor = db,
): Promise<Map<string, AggregateRating>> {
  const { result, ids, keysFor } = requestedIds<AggregateRating>(cocktailIds, () => ({
    averageRating: null,
    reviewCount: 0,
  }));
  if (ids.length === 0) return result;
  const rows = await txOrDb
    .select({
      cocktailId: reviews.cocktailId,
      // numeric ROUND is half-up; rounding a float8 would not be.
      averageRating: sql<number>`ROUND(AVG(${reviews.ratingHalfStars}::numeric / 2.0), 1)::float8`,
      reviewCount: sql<number>`COUNT(*)::int`,
    })
    .from(reviews)
    .where(and(eq(reviews.visibility, VISIBLE), inArray(reviews.cocktailId, ids)))
    .groupBy(reviews.cocktailId);
  for (const { cocktailId, averageRating, reviewCount } of rows) {
    for (const key of keysFor(cocktailId)) result.set(key, { averageRating, reviewCount });
  }
  return result;
}

const SORT_ORDER: Record<ListVisibleReviewsOptions["sort"], SQL> = {
  "-updatedAt": desc(reviews.updatedAt),
  updatedAt: asc(reviews.updatedAt),
  "-rating": desc(reviews.ratingHalfStars),
  rating: asc(reviews.ratingHalfStars),
};

const REVIEW_COLUMNS = {
  id: reviews.id,
  cocktailId: reviews.cocktailId,
  authorUserId: reviews.authorUserId,
  ratingHalfStars: reviews.ratingHalfStars,
  comment: reviews.comment,
  visibility: reviews.visibility,
  createdAt: reviews.createdAt,
  updatedAt: reviews.updatedAt,
};

async function readViewerReview(
  cocktailId: string,
  viewerUserId: string | null | undefined,
  txOrDb: DbExecutor,
): Promise<ViewerReview | null> {
  if (!viewerUserId || !UUID.test(viewerUserId) || !UUID.test(cocktailId)) return null;
  // Any visibility: a moderated author can still edit or delete their own review.
  const [row] = await txOrDb
    .select(REVIEW_COLUMNS)
    .from(reviews)
    .where(and(eq(reviews.cocktailId, cocktailId), eq(reviews.authorUserId, viewerUserId)));
  if (!row) return null;
  return {
    id: row.id,
    rating: halfStarsToRating(row.ratingHalfStars),
    comment: row.comment,
    visibility: row.visibility,
    createdAt: formatUtcIso(row.createdAt),
    updatedAt: formatUtcIso(row.updatedAt),
  };
}

export async function listVisibleReviews(
  cocktailId: string,
  opts: ListVisibleReviewsOptions,
  txOrDb: DbExecutor = db,
): Promise<VisibleReviewsPage> {
  const { limit, offset, sort, viewerUserId } = opts;
  const aggregates = await getAggregateRatings([cocktailId], txOrDb);
  const aggregate = aggregates.get(cocktailId) ?? { averageRating: null, reviewCount: 0 };

  const rows = UUID.test(cocktailId)
    ? await txOrDb
        .select(REVIEW_COLUMNS)
        .from(reviews)
        .where(and(eq(reviews.cocktailId, cocktailId), eq(reviews.visibility, VISIBLE)))
        .orderBy(SORT_ORDER[sort], asc(reviews.id))
        .limit(limit)
        .offset(offset)
    : [];
  const authorOf = await loadAuthors(rows.map((row) => row.authorUserId), txOrDb);
  const items = rows.map((row) => ({
    id: row.id,
    cocktailId: row.cocktailId,
    author: authorOf(row.authorUserId),
    rating: halfStarsToRating(row.ratingHalfStars),
    comment: row.comment,
    createdAt: formatUtcIso(row.createdAt),
    updatedAt: formatUtcIso(row.updatedAt),
  }));

  const total = aggregate.reviewCount;
  return {
    cocktailId,
    aggregate,
    viewerReview: await readViewerReview(cocktailId, viewerUserId, txOrDb),
    items,
    pagination: { limit, offset, total, hasMore: offset + items.length < total },
  };
}

/** Visible and hidden alike: CTR-004 must not delete a cocktail's hidden reviews unannounced. */
export async function getCocktailTotalReviewCount(txOrDb: DbExecutor, cocktailId: string): Promise<number> {
  if (!UUID.test(cocktailId)) return 0;
  const [row] = await txOrDb.select({ total: count() }).from(reviews).where(eq(reviews.cocktailId, cocktailId));
  return row!.total;
}

export async function getUserReviewAndHideCounts(
  txOrDb: DbExecutor,
  userId: string,
): Promise<UserReviewAndHideCounts> {
  if (!UUID.test(userId)) return { remainingReviews: 0, retainedHides: 0 };
  // One statement, so both counts come from the same snapshot.
  const { rows } = await txOrDb.execute<{ remaining_reviews: number; retained_hides: number }>(sql`
    SELECT
      (SELECT COUNT(*)::int FROM ${reviews} WHERE ${reviews.authorUserId} = ${userId}) AS remaining_reviews,
      (SELECT COUNT(*)::int FROM ${reviewHides} WHERE ${reviewHides.authorUserId} = ${userId}) AS retained_hides
  `);
  const [row] = rows;
  return { remainingReviews: row!.remaining_reviews, retainedHides: row!.retained_hides };
}

export async function getEligibleHighRaterComments(
  cocktailIds: string[],
  txOrDb: DbExecutor = db,
): Promise<Map<string, HighRaterComment[]>> {
  const { result, ids, keysFor } = requestedIds<HighRaterComment[]>(cocktailIds, () => []);
  if (ids.length === 0) return result;
  const rows = await txOrDb
    .select(REVIEW_COLUMNS)
    .from(reviews)
    .where(
      and(
        inArray(reviews.cocktailId, ids),
        eq(reviews.visibility, VISIBLE),
        gte(reviews.ratingHalfStars, HIGH_RATER_MIN_HALF_STARS),
        isNotNull(reviews.comment),
        sql`char_length(btrim(${reviews.comment})) > 0`,
      ),
    )
    .orderBy(desc(reviews.ratingHalfStars), desc(reviews.updatedAt), asc(reviews.id));
  const authorOf = await loadAuthors(rows.map((row) => row.authorUserId), txOrDb);
  for (const row of rows) {
    const author = authorOf(row.authorUserId);
    for (const key of keysFor(row.cocktailId)) {
      result.get(key)!.push({
        reviewId: row.id,
        cocktailId: row.cocktailId,
        rating: halfStarsToRating(row.ratingHalfStars),
        comment: row.comment!,
        authorDisplayName: author.displayName,
        authorAvatarUrl: author.avatarUrl,
        createdAt: formatUtcIso(row.createdAt),
        updatedAt: formatUtcIso(row.updatedAt),
      });
    }
  }
  return result;
}

export async function getAvatarReviewVisibility(
  userId: string,
  txOrDb: DbExecutor = db,
): Promise<AvatarReviewVisibility> {
  const rows = UUID.test(userId)
    ? await txOrDb
        .select({
          cocktailId: reviews.cocktailId,
          ratingHalfStars: reviews.ratingHalfStars,
          comment: reviews.comment,
        })
        .from(reviews)
        .where(and(eq(reviews.authorUserId, userId), eq(reviews.visibility, VISIBLE)))
    : [];
  const eligible = rows.filter(
    (row) => row.ratingHalfStars >= HIGH_RATER_MIN_HALF_STARS && row.comment !== null && row.comment.trim().length > 0,
  );
  return {
    hasVisibleReview: rows.length > 0,
    eligibleHighRaterCocktailIds: [...new Set(eligible.map((row) => row.cocktailId))].sort(),
  };
}

export async function getReviewsExportProjection(txOrDb: DbExecutor = db): Promise<ReviewsExportProjection> {
  const reviewRows = await txOrDb.select(REVIEW_COLUMNS).from(reviews).orderBy(asc(reviews.id));
  // An explicit column list: hidden_by_api_token_id must never be selected here.
  const hideRows = await txOrDb
    .select({
      id: reviewHides.id,
      cocktailId: reviewHides.cocktailId,
      authorUserId: reviewHides.authorUserId,
      hiddenAt: reviewHides.hiddenAt,
      hiddenByActorType: reviewHides.hiddenByActorType,
      hiddenByUserId: reviewHides.hiddenByUserId,
      reason: reviewHides.reason,
    })
    .from(reviewHides)
    .orderBy(asc(reviewHides.id));
  return {
    reviews: reviewRows.map((row) => ({
      id: row.id,
      cocktailId: row.cocktailId,
      authorUserId: row.authorUserId,
      rating: halfStarsToRating(row.ratingHalfStars),
      comment: row.comment,
      visibility: row.visibility,
      createdAt: formatUtcIso(row.createdAt),
      updatedAt: formatUtcIso(row.updatedAt),
    })),
    reviewHides: hideRows.map((row) => ({
      id: row.id,
      cocktailId: row.cocktailId,
      authorUserId: row.authorUserId,
      hiddenAt: formatUtcIso(row.hiddenAt),
      hiddenByActorType: row.hiddenByActorType,
      hiddenByUserId: row.hiddenByUserId,
      reason: row.reason,
    })),
  };
}
