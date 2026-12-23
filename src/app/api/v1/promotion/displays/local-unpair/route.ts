import { getEnv } from "@/env";
import { COOKIE_DISPLAY, serializeClearCookie } from "@/lib/http/cookies";
import { toErrorResponse } from "@/lib/http/errors";
import { buildApiJsonHeaders, toIsoUtcSeconds } from "@/lib/http/headers";
import { parseBody, readBodyText } from "@/modules/access/access-service";
import { authenticateRequest } from "@/modules/access/auth-middleware";
import { emptyBody } from "@/modules/access/openapi-access";
import type { RoutePolicy } from "@/modules/access/types";

const policy = {
  allowedPrincipals: [
    "ANONYMOUS",
    "GUEST_PASS",
    "BAR_GUEST_AUTH_UNLOCKED",
    "BAR_GUEST_AUTH_LOCKED",
    "COHOST_BROWSER",
    "DISPLAY_SESSION",
  ],
  hardBanReason: "browser_pairing_only",
  isPromotionRoute: false,
  failureMode: "api_json",
} satisfies RoutePolicy;

export async function POST(request: Request): Promise<Response> {
  const result = await authenticateRequest(request, policy);
  // A revoked or idle display cookie is exactly what this route exists to discard.
  if (!result.ok && !result.code.startsWith("DISPLAY_SESSION_")) return result.response;

  const requestId = result.ok ? result.auth.requestId : (await result.response.clone().json()).error.requestId;
  const cookies = result.ok ? result.auth.setCookieHeaders : result.setCookieHeaders;
  try {
    parseBody(await readBodyText(request), emptyBody);
  } catch (error) {
    return toErrorResponse(error, requestId);
  }
  const headers = buildApiJsonHeaders(requestId, result.ok ? result.auth.rateLimitHeaders : undefined);
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  headers.append("set-cookie", serializeClearCookie(COOKIE_DISPLAY, getEnv()));
  return new Response(JSON.stringify({ clearedLocalCookie: true, serverTime: toIsoUtcSeconds(new Date()) }), {
    status: 200,
    headers,
  });
}
