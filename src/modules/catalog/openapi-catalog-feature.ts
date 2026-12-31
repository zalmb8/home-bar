// Handler-free: route policies, request schema and OpenAPI registration of the catalog feature routes.
import { z } from "zod";

import { MAX_FEATURED_NOTE_LENGTH } from "@/db/schema/catalog";
import { ApiErrorEnvelopeSchema, openApiRegistry } from "@/lib/openapi/registry";
import type { RoutePolicy } from "@/modules/access/types";

export const GET_CATALOG_FEATURE_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER", "API_TOKEN"],
  requiredApiTokenScope: "read",
  isPromotionRoute: false,
  isCoHostOnly: true,
  isCheckIn: false,
  rateLimitBucket: "api_read",
  failureMode: "api_json",
} satisfies RoutePolicy;

export const PUT_CATALOG_FEATURE_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER", "API_TOKEN"],
  requiredApiTokenScope: "write",
  isPromotionRoute: false,
  isCoHostOnly: true,
  isCheckIn: false,
  rateLimitBucket: "api_mutation",
  failureMode: "api_json",
} satisfies RoutePolicy;

// NUL is not storable in PostgreSQL text, and a lone surrogate has no UTF-8 encoding.
const featuredNote = z
  .string()
  .refine((value) => !value.includes("\0") && !/\p{Surrogate}/u.test(value), "Contains a character that cannot be stored.")
  .transform((value) => value.trim() || null)
  // Code points, as PostgreSQL's char_length counts them.
  .refine(
    (value) => value === null || [...value].length <= MAX_FEATURED_NOTE_LENGTH,
    `Must be at most ${MAX_FEATURED_NOTE_LENGTH} characters.`,
  )
  .nullable()
  .default(null)
  .openapi({
    type: ["string", "null"],
    description: `Trimmed; empty becomes null; at most ${MAX_FEATURED_NOTE_LENGTH} characters. Dropped when no cocktail is featured.`,
  });

export const updateCatalogFeatureBody = z.strictObject({
  featuredCocktailId: z.uuid().nullable(),
  featuredNote,
  showFavouritesShelf: z.boolean(),
  pinFirstOnTv: z
    .boolean()
    .optional()
    .default(false)
    .openapi({ description: "Also pin the featured cocktail first in Promotion Mode. Needs a Hero Photo." }),
});

const uuid = z.string().openapi({ format: "uuid" });

// Not strict: clients ignore response fields they do not know (ADR-004).
export const catalogFeatureResponse = z.object({
  featuredCocktailId: uuid.nullable(),
  featuredNote: z.string().nullable(),
  showFavouritesShelf: z.boolean(),
  updatedAt: z.string().openapi({ format: "date-time" }),
  featuredCocktail: z
    .object({
      id: uuid,
      name: z.string(),
      isMakeable: z.boolean(),
      hasHeroPhoto: z.boolean(),
      isPinnedFirstOnTv: z.boolean(),
    })
    .nullable(),
});

const ERRORS = {
  400: "BAD_REQUEST: malformed JSON, or CSRF origin mismatch (details.reason csrf_origin_mismatch).",
  401: "Missing, expired or revoked credential.",
  403: "FORBIDDEN_SCOPE, FORBIDDEN_COHOST_REQUIRED or API_TOKEN_INSUFFICIENT_SCOPE.",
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

const success = { description: "Success", content: json(catalogFeatureResponse) };

export function registerCatalogFeatureRoutes(): void {
  openApiRegistry.registerPath({
    method: "get",
    path: "/api/v1/catalog/feature",
    summary: "Read the Cocktail of the Week and favourites shelf settings.",
    description: "Co-Host session, or API Token with read scope or higher.",
    security: [{ CoHostCookie: [] }, { BearerAuth: [] }],
    responses: { 200: success, ...errors(401, 403, 429, 500, 503, 504) },
  });

  openApiRegistry.registerPath({
    method: "put",
    path: "/api/v1/catalog/feature",
    summary: "Replace the Cocktail of the Week and favourites shelf settings.",
    description: "Co-Host session, or API Token with write scope or higher. Last write wins.",
    security: [{ CoHostCookie: [] }, { BearerAuth: [] }],
    request: { body: { required: true, content: json(updateCatalogFeatureBody) } },
    responses: { 200: success, ...errors(400, 401, 403, 413, 415, 422, 429, 500, 503, 504) },
  });
}
