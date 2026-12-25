// Handler-free: request schemas, route policies and OpenAPI registrations of the STR-022 gallery routes (CTR-004).
import { z } from "zod";

import { ApiErrorEnvelopeSchema, openApiRegistry } from "@/lib/openapi/registry";
import type { RoutePolicy } from "@/modules/access/types";

const coHostWrite = <B extends "photo_upload" | "api_mutation">(rateLimitBucket: B) =>
  ({
    allowedPrincipals: ["COHOST_BROWSER", "API_TOKEN"],
    requiredApiTokenScope: "write",
    isCoHostOnly: true,
    isPromotionRoute: false,
    isCheckIn: false,
    failureMode: "api_json",
    rateLimitBucket,
  }) satisfies RoutePolicy;

export const PHOTO_UPLOAD_POLICY = coHostWrite("photo_upload");
export const PHOTO_MUTATION_POLICY = coHostWrite("api_mutation");

export const MAX_ALT_TEXT = 200;
/** Leaves headroom in the int4 column for later shifts and appends. */
export const MAX_DISPLAY_ORDER = 2_000_000_000;

export const updatePhotoBody = z
  .strictObject({
    isHero: z.boolean().optional(),
    // Trimmed and length-checked by the service, which counts code points.
    altText: z.string().nullable().openapi({ maxLength: MAX_ALT_TEXT }).optional(),
  })
  // Enforced by the route handler.
  .openapi({ minProperties: 1 });

export const reorderPhotosBody = z.strictObject({ photoIds: z.array(z.uuid()) });

const variant = z.object({
  url: z.string(),
  width: z.int(),
  height: z.int(),
  byteSize: z.int(),
  mimeType: z.literal("image/webp"),
});

const cocktailPhoto = z.object({
  id: z.string(),
  isHero: z.boolean(),
  displayOrder: z.int().min(0),
  altText: z.string().nullable(),
  variants: z.object({ thumb: variant, detail: variant, display: variant }),
  createdAt: z.string(),
});

const uploadForm = z.object({
  file: z.string().openapi({
    format: "binary",
    description: "JPEG, PNG, still WebP, HEIC or HEIF, at most 10,485,760 bytes.",
  }),
  isHero: z.enum(["true", "false"]).optional(),
  displayOrder: z.int().min(0).max(MAX_DISPLAY_ORDER).optional(),
  altText: z.string().max(MAX_ALT_TEXT).optional(),
});

const ERRORS = {
  400: "Malformed path parameter, body or multipart framing, a missing file part, or a failed Origin check.",
  401: "Missing, expired or revoked credential.",
  403: "Not a Co-Host, a Promotion Display Session, or an API Token below write scope.",
  404: "No such Cocktail or photo.",
  409: "IDEMPOTENCY_KEY_CONFLICT: the Idempotency-Key was used for a different request.",
  413: "The body or the uploaded file is too large.",
  415: "Wrong Content-Type, or a disallowed image format.",
  422: "VALIDATION_ERROR, including the 20 photo gallery limit.",
  429: "Rate limit exceeded.",
  500: "INTERNAL_ERROR: an unexpected server failure.",
  503: "SERVICE_UNAVAILABLE. A busy upload or image pipeline sends Retry-After: 5.",
  504: "GATEWAY_TIMEOUT. Retryable.",
} as const;

type Status = keyof typeof ERRORS;

const errors = (statuses: Status[]) =>
  Object.fromEntries(
    statuses.map((status) => [
      status,
      {
        description: ERRORS[status],
        content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
        ...(status === 503 && {
          headers: z.object({
            "Retry-After": z.string().optional().openapi({ description: "5 when an upload is refused as busy." }),
          }),
        }),
      },
    ]),
  );

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});

const SECURITY: Record<string, string[]>[] = [{ CoHostCookie: [] }, { BearerAuth: [] }];
const BASE = "/api/v1/cocktails/{cocktailId}/photos";
const cocktailParams = z.object({ cocktailId: z.uuid() });
const photoParams = cocktailParams.extend({ photoId: z.uuid() });

export function registerCatalogPhotoRoutes(): void {
  openApiRegistry.registerPath({
    method: "post",
    path: BASE,
    summary: "Upload a Cocktail Photo.",
    description:
      "Co-Host browser or write API Token; 10 uploads per minute. The first photo is always the Hero. " +
      "A colliding displayOrder shifts that photo and later ones up by one.",
    security: SECURITY,
    request: {
      params: cocktailParams,
      headers: z.object({ "Idempotency-Key": z.string().max(128).optional() }),
      body: { required: true, content: { "multipart/form-data": { schema: uploadForm } } },
    },
    responses: {
      201: json("The stored photo.", cocktailPhoto),
      ...errors([400, 401, 403, 404, 409, 413, 415, 422, 429, 500, 503, 504]),
    },
  });

  openApiRegistry.registerPath({
    method: "patch",
    path: `${BASE}/{photoId}`,
    summary: "Designate the Hero Photo or edit alt text.",
    description: "At least one field. isHero false is refused on the Hero; reorder with PUT .../order.",
    security: SECURITY,
    request: {
      params: photoParams,
      body: { required: true, content: { "application/json": { schema: updatePhotoBody } } },
    },
    responses: {
      200: json("The updated photo.", cocktailPhoto),
      ...errors([400, 401, 403, 404, 413, 415, 422, 429, 500, 503, 504]),
    },
  });

  openApiRegistry.registerPath({
    method: "put",
    path: `${BASE}/order`,
    summary: "Reorder the whole gallery.",
    description: "photoIds must list every photo of the Cocktail exactly once.",
    security: SECURITY,
    request: {
      params: cocktailParams,
      body: { required: true, content: { "application/json": { schema: reorderPhotosBody } } },
    },
    responses: {
      200: json("The reordered gallery.", z.object({ cocktailId: z.string(), photos: z.array(cocktailPhoto) })),
      ...errors([400, 401, 403, 404, 413, 415, 422, 429, 500, 503, 504]),
    },
  });

  openApiRegistry.registerPath({
    method: "delete",
    path: `${BASE}/{photoId}`,
    summary: "Delete a Cocktail Photo.",
    description: "Deleting the Hero promotes the remaining photo that sorts first.",
    security: SECURITY,
    request: { params: photoParams },
    responses: {
      200: json(
        "What was deleted and promoted.",
        z.object({
          deletedPhotoId: z.string(),
          promotedHeroPhotoId: z.string().nullable(),
          remainingPhotoCount: z.int().min(0),
        }),
      ),
      ...errors([400, 401, 403, 404, 429, 500, 503, 504]),
    },
  });
}
