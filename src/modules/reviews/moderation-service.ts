// STR-028 moderation queries and mutations (CTR-005, DOM-005), with their strict request parsers.
// Callers authenticate first: nothing here decides who may moderate.
import { and, asc, count, desc, eq, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";

import { guardedTransaction, type DbTransaction } from "@/db";
import { userProfiles } from "@/db/schema/access";
import { reviewHides, reviews, type ReviewHideActorType, type ReviewVisibility } from "@/db/schema/reviews";
import {
  AppError,
  badRequest,
  conflict,
  notFound,
  payloadTooLarge,
  rejectUnknownKeys,
  unauthorized,
  unsupportedMediaType,
  validationError,
} from "@/lib/http/errors";
import { getEnv } from "@/env";
import { formatUtcIso } from "@/lib/http/headers";
import { DEFAULT_MAX_JSON_BODY_BYTES } from "@/lib/http/json";
import { buildPaginatedResponse, parsePaginationParams, parseSortParam } from "@/lib/http/pagination";
import { getUserProfilePublic, getUserProfilesPublic, isAllowlistedCoHost } from "@/modules/access/projections";
import type { AuthContext } from "@/modules/access/types";
import { isUuid } from "@/modules/catalog/makeable";
import { getCocktailSummaries } from "@/modules/catalog/projections";
import {
  buildGatedAvatarUrl,
  getAggregateRatings,
  halfStarsToRating,
  type AggregateRating,
  type ReviewAuthorSummary,
} from "./projections";
import { lockAuthorReviews, lockReviewPair, normalizePlainText, retryOnConflict } from "./review-service";

export const MAX_REASON_CODE_POINTS = 250;

export const MODERATION_REVIEW_SORTS = [
  "-updatedAt",
  "updatedAt",
  "-createdAt",
  "createdAt",
  "-rating",
  "rating",
] as const;
export const RETAINED_HIDE_SORTS = ["-hiddenAt", "hiddenAt"] as const;
export const VISIBILITY_FILTERS = ["all", "visible", "hidden"] as const;

export type ReasonAction = { mode: "preserve" } | { mode: "clear" } | { mode: "replace"; value: string };

export type Moderator =
  | { actorType: "cohost"; userId: string; apiTokenId: null }
  | { actorType: "api_token"; userId: null; apiTokenId: string };

export interface ModerationInfo {
  hiddenAt: string;
  hiddenByActorType: ReviewHideActorType;
  reason: string | null;
}

export interface ModerationReview {
  id: string;
  cocktailId: string;
  cocktailName: string;
  author: ReviewAuthorSummary;
  rating: number;
  comment: string | null;
  visibility: ReviewVisibility;
  moderation: ModerationInfo | null;
  createdAt: string;
  updatedAt: string;
}

export interface RetainedHide {
  id: string;
  cocktailId: string;
  cocktailName: string;
  authorUserId: string;
  authorDisplayName: string;
  hasActiveReview: boolean;
  reviewId: string | null;
  hiddenAt: string;
  hiddenByActorType: ReviewHideActorType;
  reason: string | null;
}

/** A non-Co-Host profile, with what still stands between it and the Step-2 purge. */
export interface ModerationGuestProfile {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  reviewCount: number;
  hideCount: number;
  profilePurgeEligible: boolean;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Request parsing
// ---------------------------------------------------------------------------

export function parsePathUuid(raw: string, name: string): string {
  if (!isUuid(raw)) throw badRequest(`The ${name} is not a valid UUID.`);
  return raw.toLowerCase();
}

function parseUuidFilter(searchParams: URLSearchParams, field: string): string | null {
  const raw = searchParams.get(field);
  if (raw === null) return null;
  if (!isUuid(raw)) throw validationError([{ field, code: "invalid_value", message: `${field} must be a UUID` }]);
  return raw.toLowerCase();
}

function parseChoice<T extends string>(
  searchParams: URLSearchParams,
  field: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = searchParams.get(field);
  if (raw === null) return fallback;
  const match = allowed.find((value) => value === raw);
  if (match === undefined) {
    throw validationError([
      { field, code: "invalid_value", message: `${field} must be one of: ${allowed.join(", ")}` },
    ]);
  }
  return match;
}

export function parseModerationReviewsQuery(searchParams: URLSearchParams) {
  return {
    cocktailId: parseUuidFilter(searchParams, "cocktailId"),
    authorId: parseUuidFilter(searchParams, "authorId"),
    visibility: parseChoice(searchParams, "visibility", VISIBILITY_FILTERS, "all"),
    sort: parseSortParam(searchParams, MODERATION_REVIEW_SORTS, "-updatedAt"),
    ...parsePaginationParams(searchParams),
  };
}

export function parseRetainedHidesQuery(searchParams: URLSearchParams) {
  return {
    cocktailId: parseUuidFilter(searchParams, "cocktailId"),
    authorUserId: parseUuidFilter(searchParams, "authorUserId"),
    orphanedOnly: parseChoice(searchParams, "orphanedOnly", ["true", "false"], "false") === "true",
    sort: parseSortParam(searchParams, RETAINED_HIDE_SORTS, "-hiddenAt"),
    ...parsePaginationParams(searchParams),
  };
}

export function parseGuestProfilesQuery(searchParams: URLSearchParams) {
  return parsePaginationParams(searchParams);
}

export function assertBulkRemovalConfirmed(searchParams: URLSearchParams): void {
  if (searchParams.get("confirm") === "true") return;
  throw conflict("CONFIRMATION_REQUIRED", "Removing all of a user's reviews must be confirmed.", {
    requiredField: "confirm",
    impact: "permanently_deletes_all_user_reviews_and_retained_hides",
  });
}

const JSON_MEDIA_TYPE = /^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i;

/** An absent body is allowed, so the bytes are read before the Content-Type is judged. */
async function readOptionalBody(request: Request): Promise<Buffer> {
  if (Number(request.headers.get("content-length")) > DEFAULT_MAX_JSON_BODY_BYTES) throw payloadTooLarge();
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > DEFAULT_MAX_JSON_BODY_BYTES) {
      void reader.cancel().catch(() => {});
      throw payloadTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Call before opening a transaction, so a slow client holds no lock. */
export async function parseHideRequestBody(request: Request): Promise<ReasonAction> {
  const bytes = await readOptionalBody(request);
  if (bytes.length === 0) return { mode: "preserve" };
  if (!JSON_MEDIA_TYPE.test(request.headers.get("content-type")?.trim() ?? "")) throw unsupportedMediaType();
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw badRequest("The request body is not valid JSON.", { reason: "invalid_json" });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("The request body must be a JSON object.", { reason: "invalid_body" });
  }
  rejectUnknownKeys(body, ["reason"]);
  if (!Object.hasOwn(body, "reason")) return { mode: "preserve" };
  const { reason } = body as { reason: unknown };
  if (reason !== null && typeof reason !== "string") {
    throw validationError([{ field: "reason", code: "invalid_type", message: "Must be a string or null." }]);
  }
  const value = normalizePlainText(reason, MAX_REASON_CODE_POINTS, "reason");
  return value === null ? { mode: "clear" } : { mode: "replace", value };
}

export function moderatorOf(auth: AuthContext): Moderator {
  if (auth.principalType === "COHOST_BROWSER" && auth.userProfileId) {
    return { actorType: "cohost", userId: auth.userProfileId, apiTokenId: null };
  }
  if (auth.principalType === "API_TOKEN" && auth.apiTokenId) {
    return { actorType: "api_token", userId: null, apiTokenId: auth.apiTokenId };
  }
  // The route policies admit no other principal.
  throw new Error("moderation route reached without a moderator");
}

// ---------------------------------------------------------------------------
// Shared reads
// ---------------------------------------------------------------------------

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

// Explicit columns: hidden_by_api_token_id is written here and never read back.
const HIDE_COLUMNS = {
  hiddenAt: reviewHides.hiddenAt,
  hiddenByActorType: reviewHides.hiddenByActorType,
  reason: reviewHides.reason,
};

const samePair = and(
  eq(reviews.cocktailId, reviewHides.cocktailId),
  eq(reviews.authorUserId, reviewHides.authorUserId),
);

type ReviewRecord = {
  [Key in keyof typeof REVIEW_COLUMNS]: (typeof reviews.$inferSelect)[Key];
} & { hiddenAt: Date | null; hiddenByActorType: ReviewHideActorType | null; reason: string | null };

/** One query for all authors and one for all cocktail names, on the caller's transaction. */
async function hydrate(tx: DbTransaction, rows: { authorUserId: string; cocktailId: string }[]) {
  const profiles = await getUserProfilesPublic(rows.map((row) => row.authorUserId), tx);
  const cocktails = await getCocktailSummaries(rows.map((row) => row.cocktailId), tx);
  return {
    authorOf(userId: string): ReviewAuthorSummary {
      const key = userId.toLowerCase();
      const profile = profiles.get(key);
      return {
        userId: key,
        displayName: profile?.displayName ?? "Bar Guest",
        avatarUrl: buildGatedAvatarUrl(key, profile?.avatarHash16 ?? null),
      };
    },
    cocktailNameOf(cocktailId: string): string {
      const cocktail = cocktails.get(cocktailId.toLowerCase());
      if (!cocktail) throw notFound();
      return cocktail.name;
    },
  };
}

async function toModerationReviews(tx: DbTransaction, rows: ReviewRecord[]): Promise<ModerationReview[]> {
  const { authorOf, cocktailNameOf } = await hydrate(tx, rows);
  return rows.map((row) => ({
    id: row.id,
    cocktailId: row.cocktailId,
    cocktailName: cocktailNameOf(row.cocktailId),
    author: authorOf(row.authorUserId),
    rating: halfStarsToRating(row.ratingHalfStars),
    comment: row.comment,
    visibility: row.visibility,
    moderation:
      row.visibility === "hidden" && row.hiddenAt && row.hiddenByActorType
        ? { hiddenAt: formatUtcIso(row.hiddenAt), hiddenByActorType: row.hiddenByActorType, reason: row.reason }
        : null,
    createdAt: formatUtcIso(row.createdAt),
    updatedAt: formatUtcIso(row.updatedAt),
  }));
}

const selectReviews = (tx: DbTransaction) =>
  tx
    .select({ ...REVIEW_COLUMNS, ...HIDE_COLUMNS })
    .from(reviews)
    .leftJoin(reviewHides, samePair);

const aggregateOf = async (cocktailId: string, tx: DbTransaction): Promise<AggregateRating> =>
  (await getAggregateRatings([cocktailId], tx)).get(cocktailId)!;

/** A count and its page come from one snapshot. */
const readSnapshot = <T>(work: (tx: DbTransaction) => Promise<T>): Promise<T> =>
  guardedTransaction(work, { isolationLevel: "repeatable read", accessMode: "read only" });

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

const REVIEW_ORDER: Record<(typeof MODERATION_REVIEW_SORTS)[number], SQL> = {
  "-updatedAt": desc(reviews.updatedAt),
  updatedAt: asc(reviews.updatedAt),
  "-createdAt": desc(reviews.createdAt),
  createdAt: asc(reviews.createdAt),
  "-rating": desc(reviews.ratingHalfStars),
  rating: asc(reviews.ratingHalfStars),
};

export async function listModerationReviews(query: ReturnType<typeof parseModerationReviewsQuery>) {
  const { cocktailId, authorId, visibility, sort, limit, offset } = query;
  const filter = and(
    cocktailId ? eq(reviews.cocktailId, cocktailId) : undefined,
    authorId ? eq(reviews.authorUserId, authorId) : undefined,
    visibility === "all" ? undefined : eq(reviews.visibility, visibility),
  );
  return readSnapshot(async (tx) => {
    const [total] = await tx.select({ value: count() }).from(reviews).where(filter);
    const rows = await selectReviews(tx)
      .where(filter)
      .orderBy(REVIEW_ORDER[sort], asc(reviews.id))
      .limit(limit)
      .offset(offset);
    return buildPaginatedResponse(await toModerationReviews(tx, rows), total!.value, { limit, offset });
  });
}

export async function listRetainedHides(query: ReturnType<typeof parseRetainedHidesQuery>) {
  const { cocktailId, authorUserId, orphanedOnly, sort, limit, offset } = query;
  const filter = and(
    cocktailId ? eq(reviewHides.cocktailId, cocktailId) : undefined,
    authorUserId ? eq(reviewHides.authorUserId, authorUserId) : undefined,
    orphanedOnly ? isNull(reviews.id) : undefined,
  );
  const order = sort === "hiddenAt" ? asc(reviewHides.hiddenAt) : desc(reviewHides.hiddenAt);
  return readSnapshot(async (tx) => {
    const [total] = await tx.select({ value: count() }).from(reviewHides).leftJoin(reviews, samePair).where(filter);
    const rows = await tx
      .select({
        id: reviewHides.id,
        cocktailId: reviewHides.cocktailId,
        authorUserId: reviewHides.authorUserId,
        reviewId: reviews.id,
        ...HIDE_COLUMNS,
      })
      .from(reviewHides)
      .leftJoin(reviews, samePair)
      .where(filter)
      .orderBy(order, asc(reviewHides.id))
      .limit(limit)
      .offset(offset);
    const { authorOf, cocktailNameOf } = await hydrate(tx, rows);
    const items: RetainedHide[] = rows.map((row) => ({
      id: row.id,
      cocktailId: row.cocktailId,
      cocktailName: cocktailNameOf(row.cocktailId),
      authorUserId: row.authorUserId,
      authorDisplayName: authorOf(row.authorUserId).displayName,
      hasActiveReview: row.reviewId !== null,
      reviewId: row.reviewId,
      hiddenAt: formatUtcIso(row.hiddenAt),
      hiddenByActorType: row.hiddenByActorType,
      reason: row.reason,
    }));
    return buildPaginatedResponse(items, total!.value, { limit, offset });
  });
}

/**
 * Purge-eligible profiles first, then by name. Co-Hosts are left out: the purge refuses them.
 * The verified email is only filtered on, never selected.
 */
export async function listModerationGuestProfiles(query: ReturnType<typeof parseGuestProfilesQuery>) {
  const { limit, offset } = query;
  const isGuest = or(
    isNull(userProfiles.verifiedEmail),
    notInArray(sql`lower(${userProfiles.verifiedEmail})`, [...getEnv().COHOST_ALLOWLIST]),
  );
  return readSnapshot(async (tx) => {
    // Visible and hidden alike, as the purge's REFERENCE_CONFLICT check counts them.
    const reviewTotals = tx
      .select({ userId: reviews.authorUserId, reviewCount: count().as("review_count") })
      .from(reviews)
      .groupBy(reviews.authorUserId)
      .as("review_totals");
    const hideTotals = tx
      .select({ userId: reviewHides.authorUserId, hideCount: count().as("hide_count") })
      .from(reviewHides)
      .groupBy(reviewHides.authorUserId)
      .as("hide_totals");
    const reviewCount = sql<number>`coalesce(${reviewTotals.reviewCount}, 0)`.mapWith(Number);
    const hideCount = sql<number>`coalesce(${hideTotals.hideCount}, 0)`.mapWith(Number);
    const [total] = await tx.select({ value: count() }).from(userProfiles).where(isGuest);
    const rows = await tx
      .select({
        id: userProfiles.id,
        displayName: userProfiles.displayName,
        avatarHash16: userProfiles.avatarHash16,
        createdAt: userProfiles.createdAt,
        updatedAt: userProfiles.updatedAt,
        reviewCount,
        hideCount,
      })
      .from(userProfiles)
      .leftJoin(reviewTotals, eq(reviewTotals.userId, userProfiles.id))
      .leftJoin(hideTotals, eq(hideTotals.userId, userProfiles.id))
      .where(isGuest)
      .orderBy(
        desc(sql`(${reviewTotals.userId} is null and ${hideTotals.userId} is null)`),
        asc(userProfiles.displayName),
        asc(userProfiles.id),
      )
      .limit(limit)
      .offset(offset);
    const items: ModerationGuestProfile[] = rows.map((row) => ({
      userId: row.id,
      displayName: row.displayName,
      avatarUrl: buildGatedAvatarUrl(row.id, row.avatarHash16),
      reviewCount: row.reviewCount,
      hideCount: row.hideCount,
      profilePurgeEligible: row.reviewCount === 0 && row.hideCount === 0,
      createdAt: formatUtcIso(row.createdAt),
      updatedAt: formatUtcIso(row.updatedAt),
    }));
    return buildPaginatedResponse(items, total!.value, { limit, offset });
  });
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/** Drizzle wraps the driver error, so the cause chain is searched. */
function foreignKeyViolation(error: unknown): string | null {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    const { code, constraint } = current as { code?: unknown; constraint?: string };
    if (code === "23503") return constraint ?? null;
    current = current.cause;
  }
  return null;
}

/** A parent row can be deleted between our reads and the hide upsert. */
function mapForeignKeyRace(error: unknown): unknown {
  switch (foreignKeyViolation(error)) {
    case "review_hides_cocktail_id_fkey":
    case "review_hides_author_user_id_fkey":
      return notFound();
    case "review_hides_hidden_by_user_id_fkey":
      return unauthorized("COHOST_SESSION_EXPIRED");
    case "review_hides_hidden_by_api_token_id_fkey":
      return unauthorized("API_TOKEN_INVALID");
    default:
      return error;
  }
}

async function write<T>(work: (tx: DbTransaction) => Promise<T>): Promise<T> {
  try {
    return await retryOnConflict(() => guardedTransaction(work));
  } catch (error) {
    throw error instanceof AppError ? error : mapForeignKeyRace(error);
  }
}

interface Pair {
  cocktailId: string;
  authorUserId: string;
}

/** DOM-005 Invariant 2: author lock first, then pair lock. Re-read the target after this. */
async function lockPair(tx: DbTransaction, pair: Pair | undefined): Promise<Pair> {
  if (!pair) throw notFound();
  await lockAuthorReviews(tx, pair.authorUserId, "shared");
  await lockReviewPair(tx, pair.cocktailId, pair.authorUserId);
  return pair;
}

async function findReviewPair(tx: DbTransaction, reviewId: string): Promise<Pair | undefined> {
  const [row] = await tx
    .select({ cocktailId: reviews.cocktailId, authorUserId: reviews.authorUserId })
    .from(reviews)
    .where(eq(reviews.id, reviewId));
  return row;
}

async function lockReview(tx: DbTransaction, reviewId: string): Promise<Pair> {
  const pair = await lockPair(tx, await findReviewPair(tx, reviewId));
  // It may have been deleted while we waited for the locks.
  if (!(await findReviewPair(tx, reviewId))) throw notFound();
  return pair;
}

const hidePairOf = ({ cocktailId, authorUserId }: Pair) =>
  and(eq(reviewHides.cocktailId, cocktailId), eq(reviewHides.authorUserId, authorUserId));

/** Sets the visibility alone: updated_at belongs to the author's edits. */
async function setVisibility(tx: DbTransaction, reviewId: string, visibility: ReviewVisibility): Promise<void> {
  const rows = await tx.update(reviews).set({ visibility }).where(eq(reviews.id, reviewId)).returning({ id: reviews.id });
  // Only a cocktail cascade removes the row without taking the pair lock.
  if (rows.length === 0) throw notFound();
}

async function moderatedReview(tx: DbTransaction, reviewId: string, cocktailId: string) {
  const rows = await selectReviews(tx).where(eq(reviews.id, reviewId));
  const [review] = await toModerationReviews(tx, rows);
  if (!review) throw notFound();
  return { review, aggregate: await aggregateOf(cocktailId, tx) };
}

export async function moderateHideReview(input: { reviewId: string; moderator: Moderator; reason: ReasonAction }) {
  const reviewId = input.reviewId.toLowerCase();
  const { moderator, reason } = input;
  return write(async (tx) => {
    const pair = await lockReview(tx, reviewId);
    const attribution = {
      hiddenAt: new Date(),
      hiddenByActorType: moderator.actorType,
      hiddenByUserId: moderator.userId,
      hiddenByApiTokenId: moderator.apiTokenId,
    };
    const replacement = reason.mode === "replace" ? reason.value : null;
    await tx
      .insert(reviewHides)
      .values({ id: uuidv7(), ...pair, ...attribution, reason: replacement })
      .onConflictDoUpdate({
        target: [reviewHides.cocktailId, reviewHides.authorUserId],
        set: { ...attribution, ...(reason.mode === "preserve" ? {} : { reason: replacement }) },
      });
    await setVisibility(tx, reviewId, "hidden");
    return moderatedReview(tx, reviewId, pair.cocktailId);
  });
}

export async function moderateUnhideReview(input: { reviewId: string }) {
  const reviewId = input.reviewId.toLowerCase();
  return write(async (tx) => {
    const pair = await lockReview(tx, reviewId);
    await tx.delete(reviewHides).where(hidePairOf(pair));
    await setVisibility(tx, reviewId, "visible");
    return moderatedReview(tx, reviewId, pair.cocktailId);
  });
}

export async function clearRetainedHide(input: { hideId: string }) {
  const hideId = input.hideId.toLowerCase();
  return write(async (tx) => {
    const [found] = await tx
      .select({ cocktailId: reviewHides.cocktailId, authorUserId: reviewHides.authorUserId })
      .from(reviewHides)
      .where(eq(reviewHides.id, hideId));
    const pair = await lockPair(tx, found);
    const cleared = await tx.delete(reviewHides).where(eq(reviewHides.id, hideId)).returning({ id: reviewHides.id });
    if (cleared.length === 0) throw notFound();
    const restored = await tx
      .update(reviews)
      .set({ visibility: "visible" })
      .where(
        and(
          eq(reviews.cocktailId, pair.cocktailId),
          eq(reviews.authorUserId, pair.authorUserId),
          eq(reviews.visibility, "hidden"),
        ),
      )
      .returning({ id: reviews.id });
    return { clearedHideId: hideId, ...pair, restoredReviewVisibility: restored.length > 0 };
  });
}

export async function moderateHardDeleteReview(input: { reviewId: string }) {
  const reviewId = input.reviewId.toLowerCase();
  return write(async (tx) => {
    const pair = await lockPair(tx, await findReviewPair(tx, reviewId));
    const deleted = await tx.delete(reviews).where(eq(reviews.id, reviewId)).returning({ id: reviews.id });
    if (deleted.length === 0) throw notFound();
    const hides = await tx.delete(reviewHides).where(hidePairOf(pair)).returning({ id: reviewHides.id });
    return {
      deleted: true as const,
      reviewId,
      cocktailId: pair.cocktailId,
      clearedRetainedHide: hides.length > 0,
      aggregate: await aggregateOf(pair.cocktailId, tx),
    };
  });
}

/** Step 1 of guest data removal. The profile and its sessions are CTR-002's to delete. */
export async function bulkRemoveUserReviews(input: { userId: string }) {
  const userId = input.userId.toLowerCase();
  return write(async (tx) => {
    // Exclusive: waits out this author's upserts and hides, and holds off new ones until commit.
    await lockAuthorReviews(tx, userId, "exclusive");
    if (!(await getUserProfilePublic(userId, tx))) throw notFound();
    const deletedReviews = await tx.delete(reviews).where(eq(reviews.authorUserId, userId)).returning({ id: reviews.id });
    const deletedHides = await tx
      .delete(reviewHides)
      .where(eq(reviewHides.authorUserId, userId))
      .returning({ id: reviewHides.id });
    return {
      userId,
      deletedReviews: deletedReviews.length,
      deletedHides: deletedHides.length,
      profilePurgeEligible: !(await isAllowlistedCoHost(userId, tx)),
    };
  });
}
