// STR-027 author review mutations (CTR-005, DOM-005), plus the text rules and locks STR-028 reuses.
import { and, eq, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";

import { guardedTransaction, type DbTransaction } from "@/db";
import { reviewHides, reviews, type ReviewVisibility } from "@/db/schema/reviews";
import { AppError, notFound, serviceUnavailable, unauthorized, validationError } from "@/lib/http/errors";
import { formatUtcIso } from "@/lib/http/headers";
import { getUserProfilePublic } from "@/modules/access/projections";
import { logDbWarning } from "@/modules/access/rate-limit";
import { getCocktailSummary } from "@/modules/catalog/projections";
import {
  buildGatedAvatarUrl,
  getAggregateRatings,
  halfStarsToRating,
  type AggregateRating,
  type ReviewAuthorSummary,
} from "./projections";

export const MAX_COMMENT_CODE_POINTS = 1000;

export function normalizePlainText(
  raw: string | null | undefined,
  maxCodePoints: number,
  fieldName: string,
): string | null {
  if (raw === null || raw === undefined) return null;
  // PostgreSQL would store an unpaired surrogate as U+FFFD.
  if (/\p{Surrogate}/u.test(raw)) {
    throw validationError([{ field: fieldName, code: "invalid_value", message: "Must be valid Unicode text." }]);
  }
  const tooBig = () =>
    validationError([
      { field: fieldName, code: "too_big", message: `Must be at most ${maxCodePoints} characters.` },
    ]);
  const trimmed = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
  // NFC is quadratic in a long run of combining marks, so bound the input first. One composed code point can
  // decompose to 6 UTF-16 units (U+16126), so 8 per code point refuses no text that could fit.
  if (trimmed.length > maxCodePoints * 8) throw tooBig();
  const normalized = trimmed.normalize("NFC");
  if (normalized.length === 0) return null;
  // Code points, as PostgreSQL's char_length counts them.
  if (Array.from(normalized).length > maxCodePoints) throw tooBig();
  return normalized;
}

export function parseRatingToHalfStars(rating: unknown): number {
  const halfStars = typeof rating === "number" && Number.isFinite(rating) ? rating * 2 : Number.NaN;
  if (!Number.isInteger(halfStars) || halfStars < 2 || halfStars > 10) {
    throw validationError([
      { field: "rating", code: "invalid_value", message: "Must be a number from 1 to 5 in steps of 0.5." },
    ]);
  }
  return halfStars;
}

// DOM-005 Invariant 2: every transaction that writes reviews or review_hides takes the author lock,
// then the pair lock. Keys are lowercased so no UUID spelling gets a lock of its own.
export async function lockAuthorReviews(
  tx: DbTransaction,
  authorUserId: string,
  mode: "shared" | "exclusive",
): Promise<void> {
  const lock = mode === "shared" ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  await tx.execute(sql`SELECT ${lock}(hashtextextended(${`author:${authorUserId.toLowerCase()}`}, 0))`);
}

export async function lockReviewPair(tx: DbTransaction, cocktailId: string, authorUserId: string): Promise<void> {
  const key = `${cocktailId.toLowerCase()}:${authorUserId.toLowerCase()}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Drizzle wraps the driver error, so the cause chain is searched. */
function findPgError(error: unknown, codes: readonly string[]): { constraint?: string } | null {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    const { code } = current as { code?: unknown };
    if (typeof code === "string" && codes.includes(code)) return current as { constraint?: string };
    current = current.cause;
  }
  return null;
}

// serialization_failure and deadlock_detected.
const RETRYABLE_CODES = ["40001", "40P01"] as const;

/** Runs `work` again once if PostgreSQL aborted it for concurrency, then answers 503. */
export async function retryOnConflict<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!findPgError(error, RETRYABLE_CODES)) throw error;
      if (attempt === 2) {
        logDbWarning("review_conflict_retry_exhausted", error);
        throw serviceUnavailable();
      }
    }
  }
}

const googleAuthRequired = (): AppError => unauthorized("GOOGLE_AUTH_REQUIRED", "Sign in with Google to continue.");

/** The parent row can be deleted between our checks and the insert. */
function mapForeignKeyRace(error: unknown): unknown {
  const constraint = findPgError(error, ["23503"])?.constraint;
  if (constraint === "reviews_cocktail_id_fkey") return notFound();
  if (constraint === "reviews_author_user_id_fkey") return googleAuthRequired();
  return error;
}

/** One locked transaction on the pair, with the cocktail known to exist. */
async function mutateOwnReview<T>(
  cocktailId: string,
  authorUserId: string,
  work: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
  try {
    return await retryOnConflict(() =>
      guardedTransaction(async (tx) => {
        await lockAuthorReviews(tx, authorUserId, "shared");
        await lockReviewPair(tx, cocktailId, authorUserId);
        if (!(await getCocktailSummary(cocktailId, tx))) throw notFound();
        return work(tx);
      }),
    );
  } catch (error) {
    throw mapForeignKeyRace(error);
  }
}

const aggregateOf = async (cocktailId: string, tx: DbTransaction): Promise<AggregateRating> =>
  (await getAggregateRatings([cocktailId], tx)).get(cocktailId)!;

export interface OwnReview {
  id: string;
  cocktailId: string;
  author: ReviewAuthorSummary;
  rating: number;
  comment: string | null;
  visibility: ReviewVisibility;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertOwnReviewInput {
  cocktailId: string;
  authorUserId: string;
  ratingHalfStars: number;
  comment: string | null;
}

export async function upsertOwnReview(
  input: UpsertOwnReviewInput,
): Promise<{ created: boolean; review: OwnReview; aggregate: AggregateRating }> {
  const { ratingHalfStars, comment } = input;
  const cocktailId = input.cocktailId.toLowerCase();
  const authorUserId = input.authorUserId.toLowerCase();

  return mutateOwnReview(cocktailId, authorUserId, async (tx) => {
    const pair = and(eq(reviews.cocktailId, cocktailId), eq(reviews.authorUserId, authorUserId));
    // A retained hide applies to edits and to resubmission after a self-delete.
    const [hide] = await tx
      .select({ id: reviewHides.id })
      .from(reviewHides)
      .where(and(eq(reviewHides.cocktailId, cocktailId), eq(reviewHides.authorUserId, authorUserId)));
    const visibility: ReviewVisibility = hide ? "hidden" : "visible";
    const [existing] = await tx.select({ id: reviews.id }).from(reviews).where(pair);

    const now = new Date();
    const values = { ratingHalfStars, comment, visibility, updatedAt: now };
    const [row] = existing
      ? await tx.update(reviews).set(values).where(pair).returning()
      : await tx
          .insert(reviews)
          .values({ ...values, id: uuidv7(), cocktailId, authorUserId, createdAt: now })
          .returning();
    // Only a cocktail cascade removes the row without taking the pair lock.
    if (!row) throw notFound();

    const profile = await getUserProfilePublic(authorUserId, tx);
    if (!profile) throw googleAuthRequired();
    return {
      created: !existing,
      review: {
        id: row.id,
        cocktailId: row.cocktailId,
        author: {
          userId: authorUserId,
          displayName: profile.displayName,
          avatarUrl: buildGatedAvatarUrl(authorUserId, profile.avatarHash16),
        },
        rating: halfStarsToRating(row.ratingHalfStars),
        comment: row.comment,
        visibility: row.visibility,
        createdAt: formatUtcIso(row.createdAt),
        updatedAt: formatUtcIso(row.updatedAt),
      },
      aggregate: await aggregateOf(cocktailId, tx),
    };
  });
}

/** Deletes the review only: a retained hide stays until a Co-Host clears it. */
export async function deleteOwnReview(input: {
  cocktailId: string;
  authorUserId: string;
}): Promise<{ deleted: true; cocktailId: string; aggregate: AggregateRating }> {
  const cocktailId = input.cocktailId.toLowerCase();
  const authorUserId = input.authorUserId.toLowerCase();

  return mutateOwnReview(cocktailId, authorUserId, async (tx) => {
    const deleted = await tx
      .delete(reviews)
      .where(and(eq(reviews.cocktailId, cocktailId), eq(reviews.authorUserId, authorUserId)))
      .returning({ id: reviews.id });
    if (deleted.length === 0) throw notFound();
    return { deleted: true as const, cocktailId, aggregate: await aggregateOf(cocktailId, tx) };
  });
}
