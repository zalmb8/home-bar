import { toIsoUtcSeconds } from "@/lib/http/headers";
import {
  accessRoute,
  issueGuestPass,
  parseBody,
  readBodyText,
  verifyHouseCodeAttempt,
} from "@/modules/access/access-service";
import { BROWSER_AUTH_POLICY, unlockBody } from "@/modules/access/openapi-access";

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, BROWSER_AUTH_POLICY, async (auth) => {
    const { accessEpoch } = await verifyHouseCodeAttempt(
      request.headers,
      async () => parseBody(await readBodyText(request), unlockBody).houseCode,
      auth.requestId,
    );
    const preservedCoHostSession = auth.principalType === "COHOST_BROWSER";
    let guestPassExpiresAt: string | null = null;
    if (!preservedCoHostSession) {
      const pass = issueGuestPass(accessEpoch, "code");
      auth.setCookieHeaders.push(pass.cookie);
      guestPassExpiresAt = pass.expiresAt;
    }
    return {
      body: {
        unlocked: true,
        accessEpoch,
        guestPassExpiresAt,
        preservedCoHostSession,
        serverTime: toIsoUtcSeconds(new Date()),
      },
    };
  });
