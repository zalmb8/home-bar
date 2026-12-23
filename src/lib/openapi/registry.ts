import {
  extendZodWithOpenApi,
  OpenApiGeneratorV31,
  OpenAPIRegistry,
} from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { API_ERROR_CODES } from "../http/errors";

extendZodWithOpenApi(z);

export const openApiRegistry = new OpenAPIRegistry();

export const ApiErrorCodeSchema = openApiRegistry.register("ApiErrorCode", z.enum(API_ERROR_CODES));

export const ApiErrorEnvelopeSchema = openApiRegistry.register(
  "ApiErrorEnvelope",
  z.object({
    error: z.object({
      code: ApiErrorCodeSchema,
      message: z.string(),
      retryable: z.boolean(),
      requestId: z.string(),
      details: z.record(z.string(), z.unknown()).nullable(),
    }),
  }),
);

export const PaginationMetaSchema = openApiRegistry.register(
  "PaginationMeta",
  z.object({
    limit: z.int().min(1).max(100),
    offset: z.int().min(0),
    total: z.int().min(0),
    hasMore: z.boolean(),
  }),
);

export function createPaginatedSchema<T extends z.ZodType>(itemSchema: T) {
  return z.object({ items: z.array(itemSchema), pagination: PaginationMetaSchema });
}

openApiRegistry.registerComponent("securitySchemes", "BearerAuth", {
  type: "http",
  scheme: "bearer",
  bearerFormat: "hb_tok_<8-char-base62>_<43-char-base64url>",
  description:
    "API Token. Scopes are ordered read < write < admin. No API Token, including admin, may " +
    "manage API Tokens, render Promotion Mode, or submit, edit or author-delete Reviews.",
});

for (const [schemeName, cookieName] of [
  ["CoHostCookie", "hb_identity"],
  ["GuestPassCookie", "hb_guest_pass"],
  ["DisplaySessionCookie", "hb_display"],
] as const) {
  openApiRegistry.registerComponent("securitySchemes", schemeName, {
    type: "apiKey",
    in: "cookie",
    name: cookieName,
  });
}

/** Static interface definitions only: never pass live data or environment values in here. */
export function buildOpenApiDocumentFrom(registry: OpenAPIRegistry) {
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: "3.1.0",
    info: { title: "Home Bar API", version: "1.0.0" },
    servers: [{ url: "/" }],
  });
}
