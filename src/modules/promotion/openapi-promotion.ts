// Handler-free: route policies, request schema and OpenAPI registration of the STR-031 routes (CTR-006).
import { z } from "zod";

import {
  MAX_COMMENT_ROTATION_SECONDS,
  MAX_PROMOTION_OVERRIDE_IDS,
  MAX_SLIDE_DURATION_SECONDS,
  MIN_COMMENT_ROTATION_SECONDS,
  MIN_SLIDE_DURATION_SECONDS,
} from "@/db/schema/promotion";
import { ApiErrorEnvelopeSchema, openApiRegistry } from "@/lib/openapi/registry";
import type { RoutePolicy } from "@/modules/access/types";

export const DECK_ROUTE_POLICY = {
  allowedPrincipals: ["DISPLAY_SESSION"],
  hardBanReason: "PROMOTION_MODE_FORBIDDEN",
  isPromotionRoute: true,
  isCheckIn: true,
  rateLimitBucket: "promotion_checkin",
  failureMode: "api_json",
} satisfies RoutePolicy;

export const PREVIEW_ROUTE_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER"],
  hardBanReason: "PROMOTION_MODE_FORBIDDEN",
  isPromotionRoute: false,
  isCoHostOnly: true,
  isCheckIn: false,
  failureMode: "api_json",
} satisfies RoutePolicy;

export const GET_SETTINGS_ROUTE_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER", "API_TOKEN"],
  requiredApiTokenScope: "read",
  isPromotionRoute: false,
  isCoHostOnly: true,
  isCheckIn: false,
  rateLimitBucket: "api_read",
  failureMode: "api_json",
} satisfies RoutePolicy;

export const PUT_SETTINGS_ROUTE_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER", "API_TOKEN"],
  requiredApiTokenScope: "write",
  isPromotionRoute: false,
  isCoHostOnly: true,
  isCheckIn: false,
  rateLimitBucket: "api_mutation",
  failureMode: "api_json",
} satisfies RoutePolicy;

const rotationSettings = z.strictObject({
  slideDurationSeconds: z.int().min(MIN_SLIDE_DURATION_SECONDS).max(MAX_SLIDE_DURATION_SECONDS),
  rotateCommentsWithinSlide: z.boolean(),
  commentRotationSeconds: z.int().min(MIN_COMMENT_ROTATION_SECONDS).max(MAX_COMMENT_ROTATION_SECONDS),
});

const overrideIds = z.array(z.uuid()).max(MAX_PROMOTION_OVERRIDE_IDS);

export const updateSettingsBody = z.strictObject({
  rotationSettings,
  pinnedCocktailIds: overrideIds.openapi({ description: "Unique. Array position is the pin order." }),
  excludedCocktailIds: overrideIds.openapi({ description: "Unique, and disjoint from pinnedCocktailIds." }),
  expectedUpdatedAt: z.iso.datetime().optional(),
});

// Not strict: clients ignore response fields they do not know (ADR-004).
const rotationResponse = z.object(rotationSettings.shape);

const uuid = z.string().openapi({ format: "uuid" });
const dateTime = z.string().openapi({ format: "date-time" });

const comment = z.object({
  reviewId: uuid,
  cocktailId: uuid,
  rating: z.number().min(4).max(5).multipleOf(0.5),
  comment: z.string(),
  authorDisplayName: z.string(),
  authorAvatarUrl: z.string().nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
});
const heroPhoto = z.object({ photoId: uuid, displayUrl: z.string(), width: z.int(), height: z.int() });
const slide = z.object({
  cocktailId: uuid,
  name: z.string(),
  description: z.string().nullable(),
  isPinned: z.boolean(),
  tags: z.array(z.string()),
  keyIngredients: z.array(z.string()).max(6),
  heroPhoto,
  aggregateRating: z.object({ averageRating: z.number().min(1).max(5).nullable(), reviewCount: z.int().min(0) }),
  highRaterComments: z.array(comment),
  qrUrl: z.string(),
});
const deckResponse = z.object({
  deckVersion: z.string(),
  serverTime: dateTime,
  qrTokenExpiresAt: dateTime,
  rotationSettings: rotationResponse,
  standbyQrUrl: z.string(),
  slides: z.array(slide),
});
const ineligiblePinned = z.array(
  z.object({
    cocktailId: uuid,
    name: z.string(),
    pinOrder: z.int().min(0),
    reasons: z.array(z.enum(["NOT_MAKEABLE", "NO_HERO_PHOTO"])).min(1),
  }),
);
const previewResponse = z.object({
  generatedAt: dateTime,
  qrTokenExpiresAt: z.null(),
  standbyQrUrl: z.null(),
  rotationSettings: rotationResponse,
  eligibleCount: z.int().min(0),
  excludedCount: z.int().min(0),
  slides: z.array(slide.extend({ heroPhoto: heroPhoto.extend({ thumbUrl: z.string() }), qrUrl: z.null() })),
  ineligiblePinnedCocktails: ineligiblePinned,
});
const settingsResponse = z.object({
  rotationSettings: rotationResponse,
  pinnedCocktailIds: z.array(uuid),
  excludedCocktailIds: z.array(uuid),
  ineligiblePinnedCocktails: ineligiblePinned,
  updatedAt: dateTime,
});

const ERRORS = {
  400: "BAD_REQUEST: malformed JSON, or CSRF origin mismatch (details.reason csrf_origin_mismatch).",
  401: "Missing, expired or revoked credential, including DISPLAY_SESSION_INVALID, _REVOKED and _EXPIRED.",
  403:
    "FORBIDDEN_SCOPE, FORBIDDEN_COHOST_REQUIRED, PROMOTION_DISPLAY_REQUIRED, API_TOKEN_ACTION_FORBIDDEN or " +
    "API_TOKEN_INSUFFICIENT_SCOPE.",
  409: "CONFLICT: the concurrency token is stale. details.currentUpdatedAt holds the current one.",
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
  "Hard Ban 2 (ADR-002): every API Token, including admin, gets 403 API_TOKEN_ACTION_FORBIDDEN with " +
  "details.reason PROMOTION_MODE_FORBIDDEN.";

export function registerPromotionRoutes(): void {
  openApiRegistry.registerPath({
    method: "get",
    path: "/api/v1/promotion/deck",
    summary: "Promotion Deck check-in for a paired display.",
    description: `Promotion Display Session only. Supports If-None-Match; 200 and 304 both check in. ${HARD_BAN}`,
    security: [{ DisplaySessionCookie: [] }],
    request: { headers: z.object({ "If-None-Match": z.string().optional() }) },
    responses: {
      200: success("Success, with a strong ETag equal to the quoted deckVersion.", deckResponse),
      304: { description: "Not Modified. Empty body." },
      ...errors(401, 403, 429, 500, 503, 504),
    },
  });

  openApiRegistry.registerPath({
    method: "get",
    path: "/api/v1/promotion/preview",
    summary: "Co-Host preview of the Promotion Deck. Mints no Rolling QR Tokens.",
    description: `Co-Host session only. ${HARD_BAN}`,
    security: [{ CoHostCookie: [] }],
    responses: { 200: success("Success", previewResponse), ...errors(401, 403, 500, 503, 504) },
  });

  openApiRegistry.registerPath({
    method: "get",
    path: "/api/v1/promotion/settings",
    summary: "Read Promotion Mode settings.",
    description: "Co-Host session, or API Token with read scope or higher.",
    security: [{ CoHostCookie: [] }, { BearerAuth: [] }],
    responses: { 200: success("Success", settingsResponse), ...errors(401, 403, 429, 500, 503, 504) },
  });

  openApiRegistry.registerPath({
    method: "put",
    path: "/api/v1/promotion/settings",
    summary: "Replace Promotion Mode settings and all pin and exclude overrides.",
    description:
      "Co-Host session, or API Token with write scope or higher. Last write wins unless If-Match or " +
      "expectedUpdatedAt is supplied; if both are, they must name the same time.",
    security: [{ CoHostCookie: [] }, { BearerAuth: [] }],
    request: {
      headers: z.object({
        "If-Match": z.string().optional().openapi({ description: "The quoted updatedAt of the settings read." }),
      }),
      body: { required: true, content: json(updateSettingsBody) },
    },
    responses: {
      200: success("Success", settingsResponse),
      ...errors(400, 401, 403, 409, 413, 415, 422, 429, 500, 503, 504),
    },
  });
}
