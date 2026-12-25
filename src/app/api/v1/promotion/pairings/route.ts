import { getEnv } from "@/env";
import { COOKIE_PAIR_POLL, COOKIE_PAIR_POLL_TTL_SECONDS, serializeSetCookie } from "@/lib/http/cookies";
import {
  accessRoute,
  countPairingCreate,
  createPairing,
  parseBody,
  readBodyText,
} from "@/modules/access/access-service";
import { emptyBody, PAIRING_BROWSER_POLICY } from "@/modules/access/openapi-access";

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, PAIRING_BROWSER_POLICY, async (auth) => {
    Object.assign(auth.rateLimitHeaders, await countPairingCreate(request.headers, auth.requestId));
    parseBody(await readBodyText(request), emptyBody);
    const { pollSecret, body } = await createPairing();
    auth.setCookieHeaders.push(
      serializeSetCookie(COOKIE_PAIR_POLL, pollSecret, COOKIE_PAIR_POLL_TTL_SECONDS, getEnv()),
    );
    return { status: 201, body };
  });
