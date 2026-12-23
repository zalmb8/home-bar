import { getEnv } from "@/env";
import { COOKIE_PAIR_POLL, parseCookies, serializeClearCookie } from "@/lib/http/cookies";
import { unauthorized } from "@/lib/http/errors";
import { toIsoUtcSeconds } from "@/lib/http/headers";
import {
  accessRoute,
  claimPairing,
  displayCookie,
  parseBody,
  readBodyText,
} from "@/modules/access/access-service";
import { emptyBody, PAIRING_BROWSER_POLICY } from "@/modules/access/openapi-access";
import type { RoutePolicy } from "@/modules/access/types";

// The bucket charges both the client IP and the poll secret's hash prefix.
const policy = { ...PAIRING_BROWSER_POLICY, rateLimitBucket: "pairing_claim" } satisfies RoutePolicy;

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, policy, async (auth) => {
    parseBody(await readBodyText(request), emptyBody);
    const pollSecret = parseCookies(request.headers.get("cookie")).get(COOKIE_PAIR_POLL);
    const claim = pollSecret ? await claimPairing(pollSecret, auth.requestId) : { status: "invalid" as const };
    if (claim.status !== "pending") {
      auth.setCookieHeaders.push(serializeClearCookie(COOKIE_PAIR_POLL, getEnv()));
    }
    if (claim.status === "invalid") {
      throw unauthorized("PAIRING_CODE_INVALID", "The pairing code is not valid.");
    }
    if (claim.status === "claimed") auth.setCookieHeaders.push(displayCookie(claim.displayToken));
    return {
      body: {
        status: claim.status,
        displaySessionId: claim.status === "claimed" ? claim.displaySessionId : null,
        label: claim.status === "claimed" ? claim.label : null,
        expiresAt: toIsoUtcSeconds(claim.expiresAt),
        serverTime: toIsoUtcSeconds(new Date()),
      },
    };
  });
