import { badRequest, rejectUnknownKeys, unauthorized, validationError } from "@/lib/http/errors";
import { readJsonBody } from "@/lib/http/json";
import { accessRoute } from "@/modules/access/access-service";
import type { AuthContext } from "@/modules/access/types";
import { isUuid } from "@/modules/catalog/makeable";
import { AUTHOR_REVIEW_MUTATION_POLICY } from "@/modules/reviews/openapi-reviews";
import {
  deleteOwnReview,
  MAX_COMMENT_CODE_POINTS,
  normalizePlainText,
  parseRatingToHalfStars,
  upsertOwnReview,
} from "@/modules/reviews/review-service";

type Context = { params: Promise<{ cocktailId: string }> };

/** The policy admits GUEST_PASS only so that it gets this answer instead of a generic refusal. */
function authorOf(auth: AuthContext): string {
  if (auth.principalType === "GUEST_PASS" || !auth.userProfileId) {
    throw unauthorized("GOOGLE_AUTH_REQUIRED", "Sign in with Google to continue.");
  }
  return auth.userProfileId;
}

async function cocktailIdOf(context: Context): Promise<string> {
  const { cocktailId } = await context.params;
  if (!isUuid(cocktailId)) throw badRequest("The cocktail id is not a valid UUID.");
  return cocktailId.toLowerCase();
}

function parseReviewBody(body: unknown) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("The request body must be a JSON object.", { reason: "invalid_body" });
  }
  rejectUnknownKeys(body, ["rating", "comment"]);
  const { rating, comment } = body as { rating?: unknown; comment?: unknown };
  const ratingHalfStars = parseRatingToHalfStars(rating);
  if (comment !== undefined && comment !== null && typeof comment !== "string") {
    throw validationError([{ field: "comment", code: "invalid_type", message: "Must be a string or null." }]);
  }
  return { ratingHalfStars, comment: normalizePlainText(comment, MAX_COMMENT_CODE_POINTS, "comment") };
}

export const PUT = (request: Request, context: Context): Promise<Response> =>
  accessRoute(request, AUTHOR_REVIEW_MUTATION_POLICY, async (auth) => {
    const authorUserId = authorOf(auth);
    const cocktailId = await cocktailIdOf(context);
    // Read in full before any transaction or lock, so a slow client holds neither.
    const input = parseReviewBody(await readJsonBody(request));
    const { created, review, aggregate } = await upsertOwnReview({ cocktailId, authorUserId, ...input });
    return { status: created ? 201 : 200, body: { review, aggregate } };
  });

export const DELETE = (request: Request, context: Context): Promise<Response> =>
  accessRoute(request, AUTHOR_REVIEW_MUTATION_POLICY, async (auth) => {
    const authorUserId = authorOf(auth);
    const cocktailId = await cocktailIdOf(context);
    return { body: await deleteOwnReview({ cocktailId, authorUserId }) };
  });
