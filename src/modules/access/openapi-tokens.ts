// Handler-free: request schemas, route policies and OpenAPI registrations of STR-011.
// Ranges and confirmation are enforced outside the parsing schemas, so keep the two in step.
import { z } from "zod";

import { ApiErrorEnvelopeSchema, createPaginatedSchema, openApiRegistry } from "@/lib/openapi/registry";
import { adminPolicy } from "./openapi-access";
import type { RoutePolicy } from "./types";

export const TOKEN_MANAGEMENT_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER"],
  hardBanReason: "API_TOKEN_MANAGEMENT_REQUIRES_COHOST_BROWSER",
  isCoHostOnly: true,
  isPromotionRoute: false,
  failureMode: "api_json",
} satisfies RoutePolicy;

export const PURGE_POLICY = adminPolicy("admin");
export const DISCOVERY_POLICY = adminPolicy("read");

export const TOKEN_TTL = { default: 7_776_000, min: 3600, max: 31_536_000 } as const;

const scope = z.enum(["read", "write", "admin"]);
export const tokenStatusFilter = z.enum(["active", "expired", "revoked", "all"]);

export const createTokenBody = z.strictObject({
  label: z
    .string()
    .trim()
    // Counted in code points. PostgreSQL text cannot hold NUL, and a lone surrogate would be stored altered.
    .refine(
      (value) =>
        value.length > 0 &&
        Array.from(value).length <= 80 &&
        !value.includes("\u0000") &&
        !/\p{Surrogate}/u.test(value),
      "label must be 1 to 80 well-formed characters without NUL",
    ),
  scope,
  // The range is checked by the service, which reports it as `out_of_range`.
  ttlSeconds: z.int().optional(),
  expiresAt: z.iso.datetime().optional(),
});

const time = z.string();
const id = z.string();

const tokenFields = {
  id,
  label: z.string(),
  tokenPrefix: z.string(),
  maskedToken: z.string(),
  scope,
  createdAt: time,
  expiresAt: time,
  lastUsedAt: time.nullable(),
  createdByDisplayName: z.string(),
  creatorIsFormerCoHost: z.boolean(),
};

const createdToken = z.object({ ...tokenFields, token: z.string(), status: z.literal("active") });
const listedToken = z.object({
  ...tokenFields,
  status: z.enum(["active", "expired", "revoked"]),
  revokedAt: time.nullable(),
  revokedReason: z.enum(["individual", "revoke_all", "deployment_kill_switch", "cli_revoke_all"]).nullable(),
});

const coHost = { CoHostCookie: [] };
const bearer = { BearerAuth: [] };

const MANAGEMENT =
  "Co-Host browser session only. Hard ban: every API Token, including admin, receives " +
  "403 API_TOKEN_ACTION_FORBIDDEN (API_TOKEN_MANAGEMENT_REQUIRES_COHOST_BROWSER).";

interface Route {
  method: "get" | "post" | "delete";
  path: string;
  summary: string;
  description: string;
  security: Record<string, string[]>[];
  status?: 201;
  response: z.ZodType;
  body?: z.ZodType;
  query?: z.ZodObject;
  params?: z.ZodObject;
}

const ROUTES: Route[] = [
  {
    method: "post",
    path: "/api/v1/tokens",
    summary: "Create an API Token. The secret is returned once.",
    description:
      `${MANAGEMENT} Supply at most one of ttlSeconds and expiresAt. Either must give a lifetime of ` +
      `${TOKEN_TTL.min} to ${TOKEN_TTL.max} seconds. Idempotency-Key is not supported.`,
    security: [coHost],
    status: 201,
    body: z.strictObject({
      label: z.string().min(1).max(80),
      scope,
      ttlSeconds: z
        .int()
        .min(TOKEN_TTL.min)
        .max(TOKEN_TTL.max)
        .default(TOKEN_TTL.default)
        .optional()
        .describe("Do not send with expiresAt. The default applies only when expiresAt is also omitted."),
      expiresAt: z.iso
        .datetime()
        .optional()
        .describe(
          `UTC with a Z suffix, ${TOKEN_TTL.min} to ${TOKEN_TTL.max} seconds from now. Do not send with ttlSeconds.`,
        ),
    }),
    response: createdToken,
  },
  {
    method: "get",
    path: "/api/v1/tokens",
    summary: "List API Tokens, newest first.",
    description: MANAGEMENT,
    security: [coHost],
    query: z.object({
      limit: z.int().min(1).max(100).default(50).optional(),
      offset: z.int().min(0).default(0).optional(),
      status: tokenStatusFilter.default("active").optional(),
    }),
    response: createPaginatedSchema(listedToken),
  },
  {
    method: "delete",
    path: "/api/v1/tokens",
    summary: "Revoke every API Token.",
    description: MANAGEMENT,
    security: [coHost],
    response: z.object({ revokedCount: z.int(), revokedAt: time }),
  },
  {
    method: "delete",
    path: "/api/v1/tokens/{id}",
    summary: "Revoke one API Token.",
    description: MANAGEMENT,
    security: [coHost],
    params: z.object({ id }),
    response: z.object({ id, status: z.literal("revoked"), alreadyRevoked: z.boolean(), revokedAt: time }),
  },
  {
    method: "delete",
    path: "/api/v1/users/{userId}",
    summary: "Purge a guest User Profile. Co-Host or admin scope.",
    description:
      "Step 2 of the two-step purge: delete the user's Reviews first. Without confirm=true the answer is " +
      "409 CONFIRMATION_REQUIRED. An active Co-Host, or a user with Reviews or retained hides, gets " +
      "409 REFERENCE_CONFLICT.",
    security: [coHost, bearer],
    params: z.object({ userId: id }),
    query: z.object({ confirm: z.literal("true") }),
    response: z.object({
      id,
      purged: z.literal(true),
      sessionsRevoked: z.int(),
      avatarCleanupEnqueued: z.boolean(),
    }),
  },
  {
    method: "get",
    path: "/api/v1/openapi.json",
    summary: "This OpenAPI document. Co-Host or any API Token scope.",
    description: "Static interface definitions only. API Tokens need read scope or higher.",
    security: [coHost, bearer],
    response: z.record(z.string(), z.unknown()),
  },
];

const json = (schema: z.ZodType) => ({ "application/json": { schema } });

export function registerTokenRoutes(): void {
  for (const route of ROUTES) {
    openApiRegistry.registerPath({
      method: route.method,
      path: route.path,
      summary: route.summary,
      description: route.description,
      security: route.security,
      request: {
        query: route.query,
        params: route.params,
        body: route.body && { required: true, content: json(route.body) },
      },
      responses: {
        [route.status ?? 200]: { description: "Success", content: json(route.response) },
        default: { description: "Error", content: json(ApiErrorEnvelopeSchema) },
      },
    });
  }
}
