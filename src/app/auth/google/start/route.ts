import { getEnv } from "@/env";
import { COOKIE_OIDC_TX, COOKIE_OIDC_TX_TTL_SECONDS, serializeSetCookie } from "@/lib/http/cookies";
import { getRequestId } from "@/lib/http/errors";
import { buildEntryRedirectHeaders } from "@/lib/http/headers";
import { signOidcTxToken } from "@/modules/access/crypto";
import {
  buildAuthorizationUrl,
  createTransactionSecrets,
  failureLocation,
  getDiscovery,
  OidcError,
  sanitizeReturnTo,
} from "@/modules/access/oidc";
import { refuseOidcRequest } from "@/modules/access/rate-limit";

export async function GET(request: Request): Promise<Response> {
  const requestId = getRequestId(request);
  const refusal = refuseOidcRequest("oidc_start", request, requestId);
  if (refusal) return refusal;
  const headers = buildEntryRedirectHeaders(requestId);
  const returnTo = sanitizeReturnTo(new URL(request.url).searchParams.get("returnTo"));
  try {
    const secrets = createTransactionSecrets();
    const location = buildAuthorizationUrl(await getDiscovery(), secrets);
    const iat = Math.floor(Date.now() / 1000);
    const transaction = signOidcTxToken({ v: 1, ...secrets, returnTo, iat, exp: iat + COOKIE_OIDC_TX_TTL_SECONDS });
    headers.set("Location", location);
    headers.append("Set-Cookie", serializeSetCookie(COOKIE_OIDC_TX, transaction, COOKIE_OIDC_TX_TTL_SECONDS, getEnv()));
    return new Response(null, { status: 302, headers });
  } catch (error) {
    const reason = error instanceof OidcError ? error.reason : "unexpected";
    console.warn(JSON.stringify({ event: "oidc_start_failed", reason, requestId }));
    headers.set("Location", await failureLocation(request, returnTo, "unavailable"));
    return new Response(null, { status: 303, headers });
  }
}
