// Handler-free: request schemas, shared route policies and the OpenAPI registrations of STR-010.
// The exported schemas are what handlers parse with. Where a handler enforces a rule outside its
// schema (lengths, ranges, confirmation), ROUTES states that rule separately: keep the two in step.
import { z } from "zod";

import { ApiErrorEnvelopeSchema, createPaginatedSchema, openApiRegistry } from "@/lib/openapi/registry";
import { HOUSE_CODE_LENGTH } from "./house-code";
import type { ApiTokenScope, RoutePolicy } from "./types";

export const BROWSER_AUTH_POLICY = {
  allowedPrincipals: [
    "ANONYMOUS",
    "GUEST_PASS",
    "BAR_GUEST_AUTH_UNLOCKED",
    "BAR_GUEST_AUTH_LOCKED",
    "COHOST_BROWSER",
  ],
  hardBanReason: "browser_auth_only",
  isPromotionRoute: false,
  failureMode: "api_json",
} satisfies RoutePolicy;

export const PAIRING_BROWSER_POLICY = {
  ...BROWSER_AUTH_POLICY,
  hardBanReason: "browser_pairing_only",
} satisfies RoutePolicy;

export const adminPolicy = (scope: ApiTokenScope) =>
  ({
    allowedPrincipals: ["COHOST_BROWSER", "API_TOKEN"],
    requiredApiTokenScope: scope,
    isCoHostOnly: true,
    isPromotionRoute: false,
    failureMode: "api_json",
  }) satisfies RoutePolicy;

/** A paired display runs Promotion Mode, so approving one is closed to API Tokens of every scope. */
export const PAIRING_APPROVE_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER"],
  hardBanReason: "PROMOTION_MODE_FORBIDDEN",
  isCoHostOnly: true,
  isPromotionRoute: false,
  failureMode: "api_json",
} satisfies RoutePolicy;

export const INVITE_TTL = { default: 86_400, min: 3600, max: 604_800 } as const;

/** A printed code lets guests in for as long as it lives, so its management is closed to API Tokens. */
export const PRINTED_CODE_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER"],
  hardBanReason: "printed_codes_require_cohost_browser",
  isCoHostOnly: true,
  isPromotionRoute: false,
  failureMode: "api_json",
} satisfies RoutePolicy;

// Shared by display and printed code labels.
const label = z
  .string()
  .trim()
  // PostgreSQL text cannot hold NUL.
  .refine(
    (value) => value.length > 0 && Array.from(value).length <= 80 && !value.includes("\u0000"),
    "label must be 1 to 80 characters without NUL",
  );

export const emptyBody = z.strictObject({});
export const logoutBody = z.strictObject({ clearGuestPass: z.boolean().optional() });
export const unlockBody = z.strictObject({ houseCode: z.string().min(1).max(128) });
export const rotateBody = z.strictObject({
  houseCode: z.string().nullable().optional(),
  // Anything but `true` is a 409, not a 422.
  confirmEpochRotation: z.unknown().optional(),
});
// The range is checked by the handler, which reports it as `out_of_range`.
export const inviteBody = z.strictObject({ ttlSeconds: z.int().optional() });
export const approveBody = z.strictObject({
  pairingCode: z.string(),
  label: label.nullable().optional(),
});
export const printedCodeBody = z.strictObject({ label });
export const printedCodeStatusFilter = z.enum(["active", "revoked", "ended", "all"]);
export const displayStatusFilter = z.enum(["active", "revoked", "idle_expired", "all"]);

const time = z.string();
const id = z.string();

const rotatedCode = z.object({ houseCode: z.string().nullable(), accessEpoch: z.int(), rotatedAt: time });
const pairingClaim = z.object({
  status: z.enum(["pending", "claimed"]),
  displaySessionId: id.nullable(),
  label: z.string().nullable(),
  expiresAt: time,
  serverTime: time,
});
const displayItem = z.object({
  id,
  label: z.string().nullable(),
  status: z.enum(["active", "revoked", "idle_expired"]),
  createdAt: time,
  lastCheckInAt: time.nullable(),
  revokedAt: time.nullable(),
  pairedByLabel: z.string(),
});

const printedCodeItem = z.object({
  id,
  label: z.string(),
  status: z.enum(["active", "revoked", "ended"]),
  entryUrl: z.string().nullable(),
  createdAt: time,
  createdByLabel: z.string(),
  lastScannedAt: time.nullable(),
  revokedAt: time.nullable(),
});

const bearer = { BearerAuth: [] };
const coHost = { CoHostCookie: [] };
const guest = { GuestPassCookie: [] };
const anonymous = {};
openApiRegistry.registerComponent("securitySchemes", "PairPollCookie", {
  type: "apiKey",
  in: "cookie",
  name: "hb_pair_poll",
});
const BROWSER = [anonymous, coHost, guest];
const ADMIN = [coHost, bearer];

interface Route {
  method: "get" | "post" | "delete";
  path: string;
  summary: string;
  security: Record<string, string[]>[];
  status?: 200 | 201;
  response: z.ZodType;
  body?: z.ZodType;
  bodyRequired?: boolean;
  query?: z.ZodObject;
  params?: z.ZodObject;
  idempotent?: boolean;
}

const BROWSER_ONLY = " API Tokens are blocked.";

const ROUTES: Route[] = [
  {
    method: "get",
    path: "/api/v1/auth/session",
    summary: "Browser session introspection." + BROWSER_ONLY,
    security: BROWSER,
    response: z.object({
      principalType: z.enum([
        "ANONYMOUS",
        "GUEST_PASS",
        "BAR_GUEST_AUTH_UNLOCKED",
        "BAR_GUEST_AUTH_LOCKED",
        "COHOST_BROWSER",
      ]),
      hasGuestAccess: z.boolean(),
      guestPassExpiresAt: time.nullable(),
      accessEpoch: z.int().nullable(),
      user: z
        .object({ id, displayName: z.string(), avatarUrl: z.string().nullable(), isCoHost: z.boolean() })
        .nullable(),
      serverTime: time,
    }),
  },
  {
    method: "post",
    path: "/api/v1/auth/logout",
    summary: "Revoke the current browser session." + BROWSER_ONLY,
    security: [coHost],
    body: logoutBody,
    response: z.object({ loggedOut: z.boolean(), clearedGuestPass: z.boolean(), serverTime: time }),
  },
  {
    method: "post",
    path: "/api/v1/auth/house-code",
    summary: "Unlock with the House Code." + BROWSER_ONLY,
    security: BROWSER,
    body: unlockBody,
    bodyRequired: true,
    response: z.object({
      unlocked: z.boolean(),
      accessEpoch: z.int(),
      guestPassExpiresAt: time.nullable(),
      preservedCoHostSession: z.boolean(),
      serverTime: time,
    }),
  },
  {
    method: "get",
    path: "/api/v1/access/house-code",
    summary: "View the active House Code. Co-Host or admin scope.",
    security: ADMIN,
    response: rotatedCode,
  },
  {
    method: "post",
    path: "/api/v1/access/house-code",
    summary: "Rotate the House Code. Co-Host or admin scope. houseCode is null on idempotent replay.",
    security: ADMIN,
    body: z.strictObject({
      houseCode: z.string().min(HOUSE_CODE_LENGTH.min).max(HOUSE_CODE_LENGTH.max).nullable().optional(),
      confirmEpochRotation: z.literal(true),
    }),
    bodyRequired: true,
    response: rotatedCode,
    idempotent: true,
  },
  {
    method: "post",
    path: "/api/v1/access/invite-links",
    summary: "Mint an expiring Invite Link. Co-Host or write scope.",
    security: ADMIN,
    status: 201,
    body: z.strictObject({
      ttlSeconds: z.int().min(INVITE_TTL.min).max(INVITE_TTL.max).default(INVITE_TTL.default).optional(),
    }),
    response: z.object({
      inviteUrl: z.string(),
      accessEpoch: z.int(),
      ttlSeconds: z.int(),
      expiresAt: time,
      serverTime: time,
    }),
    idempotent: true,
  },
  {
    method: "post",
    path: "/api/v1/access/printed-codes",
    summary: "Create a printed guest code. Co-Host only." + BROWSER_ONLY,
    security: [coHost],
    status: 201,
    body: z.strictObject({ label: z.string().min(1).max(80) }),
    bodyRequired: true,
    response: printedCodeItem,
    idempotent: true,
  },
  {
    method: "get",
    path: "/api/v1/access/printed-codes",
    summary: "List printed guest codes, newest first. Co-Host only." + BROWSER_ONLY,
    security: [coHost],
    query: z.object({
      limit: z.int().min(1).max(100).default(50).optional(),
      offset: z.int().min(0).default(0).optional(),
      status: printedCodeStatusFilter.default("active").optional(),
    }),
    response: createPaginatedSchema(printedCodeItem),
  },
  {
    method: "delete",
    path: "/api/v1/access/printed-codes/{id}",
    summary: "Revoke one printed guest code. Co-Host only." + BROWSER_ONLY,
    security: [coHost],
    params: z.object({ id }),
    response: z.object({ id, status: z.literal("revoked"), alreadyRevoked: z.boolean(), revokedAt: time }),
  },
  {
    method: "post",
    path: "/api/v1/promotion/pairings",
    summary: "Create a pairing challenge and set hb_pair_poll." + BROWSER_ONLY,
    security: BROWSER,
    status: 201,
    body: emptyBody,
    response: z.object({
      pairingId: id,
      pairingCode: z.string(),
      approvalUrl: z.string(),
      expiresAt: time,
      serverTime: time,
    }),
  },
  {
    method: "post",
    path: "/api/v1/promotion/pairings/claim",
    summary: "Poll with the hb_pair_poll cookie and claim the display session." + BROWSER_ONLY,
    security: [{ PairPollCookie: [] }],
    body: emptyBody,
    response: pairingClaim,
  },
  {
    method: "post",
    path: "/api/v1/promotion/pairings/approve",
    summary: "Approve a Pairing Code. Co-Host only." + BROWSER_ONLY,
    security: [coHost],
    status: 201,
    body: z.strictObject({ pairingCode: z.string(), label: z.string().min(1).max(80).nullable().optional() }),
    bodyRequired: true,
    response: z.object({
      displaySessionId: id,
      label: z.string().nullable(),
      status: z.literal("active"),
      createdAt: time,
      lastCheckInAt: time.nullable(),
    }),
    idempotent: true,
  },
  {
    method: "get",
    path: "/api/v1/promotion/displays",
    summary: "List paired displays, newest first. Co-Host or admin scope.",
    security: ADMIN,
    query: z.object({
      limit: z.int().min(1).max(100).default(50).optional(),
      offset: z.int().min(0).default(0).optional(),
      status: displayStatusFilter.default("active").optional(),
    }),
    response: createPaginatedSchema(displayItem),
  },
  {
    method: "delete",
    path: "/api/v1/promotion/displays",
    summary: "Revoke every paired display. Co-Host or admin scope.",
    security: ADMIN,
    response: z.object({ revokedCount: z.int(), revokedAt: time }),
  },
  {
    method: "delete",
    path: "/api/v1/promotion/displays/{id}",
    summary: "Revoke one paired display. Co-Host or admin scope.",
    security: ADMIN,
    params: z.object({ id }),
    response: z.object({ id, status: z.literal("revoked"), alreadyRevoked: z.boolean(), revokedAt: time }),
  },
  {
    method: "post",
    path: "/api/v1/promotion/displays/local-unpair",
    summary: "Clear this browser's hb_display cookie without revoking the session." + BROWSER_ONLY,
    security: [...BROWSER, { DisplaySessionCookie: [] }],
    body: emptyBody,
    response: z.object({ clearedLocalCookie: z.boolean(), serverTime: time }),
  },
];

const json = (schema: z.ZodType) => ({ "application/json": { schema } });

export function registerAccessRoutes(): void {
  for (const route of ROUTES) {
    const headers = route.idempotent ? z.object({ "Idempotency-Key": z.string().max(128).optional() }) : undefined;
    openApiRegistry.registerPath({
      method: route.method,
      path: route.path,
      summary: route.summary,
      security: route.security,
      request: {
        headers,
        query: route.query,
        params: route.params,
        body: route.body && { required: route.bodyRequired ?? false, content: json(route.body) },
      },
      responses: {
        [route.status ?? 200]: { description: "Success", content: json(route.response) },
        default: { description: "Error", content: json(ApiErrorEnvelopeSchema) },
      },
    });
  }
}
