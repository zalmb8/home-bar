// Handler-free: route policies and OpenAPI registration of the STR-027 review routes (CTR-005).
import { z } from "zod";

import { ApiErrorEnvelopeSchema, openApiRegistry, PaginationMetaSchema } from "@/lib/openapi/registry";
import type { RoutePolicy } from "@/modules/access/types";

export const LIST_REVIEWS_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER", "GUEST_PASS", "BAR_GUEST_AUTH_UNLOCKED", "API_TOKEN"],
  requiredApiTokenScope: "read",
  isPromotionRoute: false,
  isCheckIn: false,
  rateLimitBucket: "api_read",
  failureMode: "api_json",
} satisfies RoutePolicy;

/** ADR-002 Hard Ban 3. GUEST_PASS is listed so the handler can answer GOOGLE_AUTH_REQUIRED. */
export const AUTHOR_REVIEW_MUTATION_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER", "BAR_GUEST_AUTH_UNLOCKED", "GUEST_PASS"],
  hardBanReason: "review_authorship_requires_google_profile",
  isPromotionRoute: false,
  isCheckIn: false,
  rateLimitBucket: "review_mutation",
  failureMode: "api_json",
} satisfies RoutePolicy;

export const REVIEW_SORTS = ["-updatedAt", "updatedAt", "-rating", "rating"] as const;

const uuid = z.string().openapi({ format: "uuid" });
const dateTime = z.string().openapi({ format: "date-time" });
const rating = z.number().min(1).max(5).multipleOf(0.5);
const comment = z.string().nullable();

const aggregate = z.object({ averageRating: z.number().min(1).max(5).nullable(), reviewCount: z.int().min(0) });
const author = z.object({ userId: uuid, displayName: z.string(), avatarUrl: z.string().nullable() });
const viewerReview = z.object({
  id: uuid,
  rating,
  comment,
  visibility: z.enum(["visible", "hidden"]),
  createdAt: dateTime,
  updatedAt: dateTime,
});
const item = z.object({ id: uuid, cocktailId: uuid, author, rating, comment, createdAt: dateTime, updatedAt: dateTime });

const listResponse = z.object({
  cocktailId: uuid,
  aggregate,
  viewerReview: viewerReview.nullable(),
  items: z.array(item),
  pagination: PaginationMetaSchema,
});
const upsertBody = z.strictObject({
  rating,
  comment: z.string().nullable().optional().openapi({
    description:
      "Plain text. Line endings become \\n, control characters are removed, then it is trimmed and NFC-normalized. " +
      "At most 1000 code points after that; blank is stored as null.",
  }),
});
const upsertResponse = z.object({
  review: item.extend({ visibility: z.enum(["visible", "hidden"]) }),
  aggregate,
});
const deleteResponse = z.object({ deleted: z.literal(true), cocktailId: uuid, aggregate });

const ERRORS = {
  400: "BAD_REQUEST: malformed path UUID or JSON, a body that is not an object, or CSRF origin mismatch.",
  401: "Missing, expired or revoked credential. GOOGLE_AUTH_REQUIRED when a review write has no Google sign-in.",
  403: "FORBIDDEN_SCOPE, or API_TOKEN_ACTION_FORBIDDEN for any API Token on a review write.",
  404: "NOT_FOUND.",
  413: "PAYLOAD_TOO_LARGE.",
  415: "UNSUPPORTED_MEDIA_TYPE: the body is not JSON.",
  422: "VALIDATION_ERROR, with the offending fields in details.fields.",
  429: "RATE_LIMITED. Includes Retry-After.",
  500: "INTERNAL_ERROR.",
  503: "SERVICE_UNAVAILABLE: a dependency is temporarily unavailable. Retryable.",
  504: "GATEWAY_TIMEOUT. Retryable.",
} as const;

const json = <T>(schema: T) => ({ "application/json": { schema } });

const errors = (...statuses: (keyof typeof ERRORS)[]) =>
  Object.fromEntries(
    statuses.map((status) => [status, { description: ERRORS[status], content: json(ApiErrorEnvelopeSchema) }]),
  );

const success = (description: string, schema: z.ZodType) => ({ description, content: json(schema) });

const HARD_BAN =
  "Google-signed-in browser only: a Co-Host session, or a Guest Pass with hb_identity. Hard Ban 3 (ADR-002): " +
  "every API Token, including admin, gets 403 API_TOKEN_ACTION_FORBIDDEN with " +
  "details.reason review_authorship_requires_google_profile.";

const AUTHOR_SECURITY: Record<string, string[]>[] = [{ CoHostCookie: [] }, { CoHostCookie: [], GuestPassCookie: [] }];
const params = z.object({ cocktailId: uuid });

export function registerReviewRoutes(): void {
  openApiRegistry.registerPath({
    method: "get",
    path: "/api/v1/cocktails/{cocktailId}/reviews",
    summary: "List a Cocktail's visible Reviews and Aggregate Rating.",
    description:
      "Co-Host session, Guest Pass, or API Token with read scope or higher. viewerReview is the signed-in " +
      "caller's own Review, and null otherwise.",
    security: [{ CoHostCookie: [] }, { GuestPassCookie: [] }, { BearerAuth: [] }],
    request: {
      params,
      query: z.object({
        limit: z.int().min(1).max(100).default(50).optional(),
        offset: z.int().min(0).default(0).optional(),
        sort: z.enum(REVIEW_SORTS).default("-updatedAt").optional(),
      }),
    },
    responses: { 200: success("Success", listResponse), ...errors(400, 401, 403, 404, 422, 429, 500, 503, 504) },
  });

  openApiRegistry.registerPath({
    method: "put",
    path: "/api/v1/cocktails/{cocktailId}/reviews/me",
    summary: "Create or update the caller's Review.",
    description: `${HARD_BAN} A retained moderation hide keeps the saved Review hidden.`,
    security: AUTHOR_SECURITY,
    request: { params, body: { required: true, content: json(upsertBody) } },
    responses: {
      200: success("Updated", upsertResponse),
      201: success("Created", upsertResponse),
      ...errors(400, 401, 403, 404, 413, 415, 422, 429, 500, 503, 504),
    },
  });

  openApiRegistry.registerPath({
    method: "delete",
    path: "/api/v1/cocktails/{cocktailId}/reviews/me",
    summary: "Delete the caller's Review.",
    description: `${HARD_BAN} A retained moderation hide is kept.`,
    security: AUTHOR_SECURITY,
    request: { params },
    responses: { 200: success("Success", deleteResponse), ...errors(400, 401, 403, 404, 429, 500, 503, 504) },
  });
}
