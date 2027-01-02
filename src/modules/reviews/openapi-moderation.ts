// Handler-free: route policies and OpenAPI registration of the STR-028 moderation routes (CTR-005).
import { z } from "zod";

import { ApiErrorEnvelopeSchema, createPaginatedSchema, openApiRegistry } from "@/lib/openapi/registry";
import type { RoutePolicy } from "@/modules/access/types";

// isCoHostOnly refuses every other browser caller before the handler, so before any lookup.
export const MODERATION_READ_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER", "API_TOKEN"],
  requiredApiTokenScope: "admin",
  isCoHostOnly: true,
  isPromotionRoute: false,
  isCheckIn: false,
  rateLimitBucket: "api_read",
  failureMode: "api_json",
} satisfies RoutePolicy;

export const MODERATION_MUTATION_POLICY = {
  ...MODERATION_READ_POLICY,
  rateLimitBucket: "api_mutation",
} satisfies RoutePolicy;

const uuid = z.string().openapi({ format: "uuid" });
const dateTime = z.string().openapi({ format: "date-time" });
const rating = z.number().min(1).max(5).multipleOf(0.5);
const actorType = z.enum(["cohost", "api_token"]);
const total = z.int().min(0);

const aggregate = z.object({ averageRating: z.number().min(1).max(5).nullable(), reviewCount: total });
const author = z.object({ userId: uuid, displayName: z.string(), avatarUrl: z.string().nullable() });
const moderation = z.object({ hiddenAt: dateTime, hiddenByActorType: actorType, reason: z.string().nullable() });
const review = z.object({
  id: uuid,
  cocktailId: uuid,
  cocktailName: z.string(),
  author,
  rating,
  comment: z.string().nullable(),
  visibility: z.enum(["visible", "hidden"]),
  moderation: moderation.nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
});
const retainedHide = z.object({
  id: uuid,
  cocktailId: uuid,
  cocktailName: z.string(),
  authorUserId: uuid,
  authorDisplayName: z.string(),
  hasActiveReview: z.boolean(),
  reviewId: uuid.nullable(),
  hiddenAt: dateTime,
  hiddenByActorType: actorType,
  reason: z.string().nullable(),
});
const reviewResponse = z.object({ review, aggregate });
const guestProfile = author.extend({
  reviewCount: total,
  hideCount: total,
  profilePurgeEligible: z.boolean(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

const limit = z.int().min(1).max(100).default(50).optional();
const offset = z.int().min(0).default(0).optional();

const hideBody = z.strictObject({
  reason: z.string().nullable().optional().openapi({
    description:
      "Plain text of at most 250 code points after line endings become \\n, control characters are removed, " +
      "and it is trimmed and NFC-normalized. Omit to keep the stored reason; null or blank clears it.",
  }),
});

const ERRORS = {
  400: "BAD_REQUEST: malformed path UUID or JSON, a body that is not an object, or CSRF origin mismatch.",
  401: "Missing, expired or revoked credential.",
  403: "FORBIDDEN_COHOST_REQUIRED, FORBIDDEN_SCOPE, or API_TOKEN_INSUFFICIENT_SCOPE below admin scope.",
  404: "NOT_FOUND.",
  409: "CONFIRMATION_REQUIRED: confirm=true is missing.",
  413: "PAYLOAD_TOO_LARGE.",
  415: "UNSUPPORTED_MEDIA_TYPE: the body is not JSON.",
  422: "VALIDATION_ERROR, with the offending fields in details.fields.",
  429: "RATE_LIMITED. Includes Retry-After.",
  500: "INTERNAL_ERROR.",
  503: "SERVICE_UNAVAILABLE: a dependency is temporarily unavailable. Retryable.",
  504: "GATEWAY_TIMEOUT. Retryable.",
} as const;

type ErrorStatus = keyof typeof ERRORS;

const json = <T>(schema: T) => ({ "application/json": { schema } });

interface Route {
  method: "get" | "post" | "delete";
  path: string;
  summary: string;
  description?: string;
  response: z.ZodType;
  errors: ErrorStatus[];
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
}

const reviewParams = z.object({ reviewId: uuid });

const ROUTES: Route[] = [
  {
    method: "get",
    path: "/api/v1/moderation/reviews",
    summary: "List visible and hidden Reviews for moderation.",
    description: "Ties are broken by id ascending.",
    query: z.object({
      cocktailId: uuid.optional(),
      authorId: uuid.optional(),
      visibility: z.enum(["all", "visible", "hidden"]).default("all").optional(),
      limit,
      offset,
      sort: z
        .enum(["-updatedAt", "updatedAt", "-createdAt", "createdAt", "-rating", "rating"])
        .default("-updatedAt")
        .optional(),
    }),
    response: createPaginatedSchema(review),
    errors: [422],
  },
  {
    method: "get",
    path: "/api/v1/moderation/hides",
    summary: "List retained hides, including those whose Review the author deleted.",
    description: "Ties are broken by id ascending.",
    query: z.object({
      cocktailId: uuid.optional(),
      authorUserId: uuid.optional(),
      orphanedOnly: z.enum(["true", "false"]).default("false").optional(),
      limit,
      offset,
      sort: z.enum(["-hiddenAt", "hiddenAt"]).default("-hiddenAt").optional(),
    }),
    response: createPaginatedSchema(retainedHide),
    errors: [422],
  },
  {
    method: "delete",
    path: "/api/v1/moderation/hides/{hideId}",
    summary: "Clear one retained hide, restoring its Review if one exists.",
    params: z.object({ hideId: uuid }),
    response: z.object({
      clearedHideId: uuid,
      cocktailId: uuid,
      authorUserId: uuid,
      restoredReviewVisibility: z.boolean(),
    }),
    errors: [400, 404],
  },
  {
    method: "post",
    path: "/api/v1/reviews/{reviewId}/hide",
    summary: "Soft-hide a Review and retain the hide.",
    description: "The body is optional. A body that is sent must be a JSON object.",
    params: reviewParams,
    body: hideBody,
    response: reviewResponse,
    errors: [400, 404, 413, 415, 422],
  },
  {
    method: "post",
    path: "/api/v1/reviews/{reviewId}/unhide",
    summary: "Restore a Review and clear its retained hide.",
    params: reviewParams,
    response: reviewResponse,
    errors: [400, 404],
  },
  {
    method: "delete",
    path: "/api/v1/reviews/{reviewId}",
    summary: "Permanently delete a Review and its retained hide.",
    description: "Authors delete their own Review with DELETE /api/v1/cocktails/{cocktailId}/reviews/me.",
    params: reviewParams,
    response: z.object({
      deleted: z.literal(true),
      reviewId: uuid,
      cocktailId: uuid,
      clearedRetainedHide: z.boolean(),
      aggregate,
    }),
    errors: [400, 404],
  },
  {
    method: "get",
    path: "/api/v1/moderation/users",
    summary: "List guest profiles with their Review and retained hide counts.",
    description:
      "Co-Host profiles are left out. Purge-eligible profiles come first, then by displayName; " +
      "ties are broken by userId ascending.",
    query: z.object({ limit, offset }),
    response: createPaginatedSchema(guestProfile),
    errors: [422],
  },
  {
    method: "delete",
    path: "/api/v1/moderation/users/{userId}/reviews",
    summary: "Delete all of a user's Reviews and retained hides.",
    description:
      "Step 1 of guest data removal. The profile is kept; when profilePurgeEligible is true, " +
      "DELETE /api/v1/users/{userId}?confirm=true removes it.",
    params: z.object({ userId: uuid }),
    query: z.object({ confirm: z.literal("true") }),
    response: z.object({
      userId: uuid,
      deletedReviews: total,
      deletedHides: total,
      profilePurgeEligible: z.boolean(),
    }),
    errors: [400, 404, 409],
  },
];

const ACCESS = "Co-Host session, or API Token with admin scope.";

export function registerModerationRoutes(): void {
  for (const route of ROUTES) {
    const statuses: ErrorStatus[] = [...route.errors, 401, 403, 429, 500, 503, 504];
    // A cookie write can fail the CSRF origin check.
    if (route.method !== "get" && !statuses.includes(400)) statuses.push(400);
    openApiRegistry.registerPath({
      method: route.method,
      path: route.path,
      summary: route.summary,
      description: route.description ? `${ACCESS} ${route.description}` : ACCESS,
      security: [{ CoHostCookie: [] }, { BearerAuth: [] }],
      request: {
        params: route.params,
        query: route.query,
        body: route.body && { required: false, content: json(route.body) },
      },
      responses: {
        200: { description: "Success", content: json(route.response) },
        ...Object.fromEntries(
          statuses.map((status) => [status, { description: ERRORS[status], content: json(ApiErrorEnvelopeSchema) }]),
        ),
      },
    });
  }
}
