import { getEnv } from "@/env";
import { COOKIE_GUEST_PASS, COOKIE_IDENTITY, serializeClearCookie } from "@/lib/http/cookies";
import { toIsoUtcSeconds } from "@/lib/http/headers";
import { accessRoute, parseBody, readBodyText, revokeUserSession } from "@/modules/access/access-service";
import { logoutBody } from "@/modules/access/openapi-access";
import type { RoutePolicy } from "@/modules/access/types";

const policy = {
  allowedPrincipals: ["BAR_GUEST_AUTH_UNLOCKED", "BAR_GUEST_AUTH_LOCKED", "COHOST_BROWSER"],
  hardBanReason: "browser_auth_only",
  isPromotionRoute: false,
  failureMode: "api_json",
} satisfies RoutePolicy;

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, policy, async (auth) => {
    const { clearGuestPass = false } = parseBody(await readBodyText(request), logoutBody);
    await revokeUserSession(auth.userSessionId!);
    auth.setCookieHeaders.push(serializeClearCookie(COOKIE_IDENTITY, getEnv()));
    if (clearGuestPass) auth.setCookieHeaders.push(serializeClearCookie(COOKIE_GUEST_PASS, getEnv()));
    return { body: { loggedOut: true, clearedGuestPass: clearGuestPass, serverTime: toIsoUtcSeconds(new Date()) } };
  });
