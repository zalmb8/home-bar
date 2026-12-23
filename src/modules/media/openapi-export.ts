// Handler-free: route policy and OpenAPI registration of the STR-017 backup export.
import { z } from "zod";

import { ApiErrorEnvelopeSchema, openApiRegistry } from "@/lib/openapi/registry";
import type { RoutePolicy } from "@/modules/access/types";

// No rateLimitBucket: the route charges `admin_export` itself, after the concurrency lock check.
export const EXPORT_ROUTE_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER"],
  hardBanReason: "ADMIN_EXPORT_REQUIRES_COHOST_BROWSER",
  isPromotionRoute: false,
  isCoHostOnly: true,
  isCheckIn: false,
  failureMode: "api_json",
} satisfies RoutePolicy;

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
});

export function registerExportRoutes(): void {
  openApiRegistry.registerPath({
    method: "post",
    path: "/api/v1/admin/export",
    summary: "Download a portable household backup as a streamed .tar.gz. Co-Host browser only.",
    description:
      "COHOST_BROWSER only. Hard ban: every API Token, including admin, receives " +
      "403 API_TOKEN_ACTION_FORBIDDEN (ADMIN_EXPORT_REQUIRES_COHOST_BROWSER). The request body is empty. " +
      "The archive holds data.json, media/ and, last, manifest.json (home-bar-export/v1). At most 2 " +
      "exports per 15 minutes per Co-Host, and one at a time per server instance. A failure after the " +
      "200 response truncates the stream.",
    security: [{ CoHostCookie: [] }],
    responses: {
      200: {
        description: "Gzip-compressed tar archive",
        content: { "application/gzip": { schema: z.string().openapi({ format: "binary" }) } },
      },
      400: errorResponse("BAD_REQUEST: the Origin or Referer check failed (csrf_origin_mismatch)."),
      401: errorResponse("No valid Co-Host session, or an invalid display session."),
      403: errorResponse("Not a Co-Host browser session."),
      429: errorResponse("RATE_LIMITED: more than 2 exports in 15 minutes."),
      503: errorResponse("SERVICE_UNAVAILABLE: another export is running, or the database is unavailable."),
    },
  });
}
