import { accessRoute, readAccessEpoch } from "@/modules/access/access-service";
import { BROWSER_AUTH_POLICY } from "@/modules/access/openapi-access";
import { getUserProfilePublic } from "@/modules/access/projections";
import { toIsoUtcSeconds } from "@/lib/http/headers";

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, BROWSER_AUTH_POLICY, async (auth) => {
    let user = null;
    if (auth.userProfileId) {
      // A locked caller gets no avatar URL: it would only point at gated media.
      const avatar = auth.hasGuestAccess ? (await getUserProfilePublic(auth.userProfileId))?.avatarHash16 : null;
      user = {
        id: auth.userProfileId,
        displayName: auth.displayName,
        avatarUrl: avatar ? `/api/v1/media/avatars/${auth.userProfileId}/${avatar}` : null,
        isCoHost: auth.isCoHost,
      };
    }
    return {
      body: {
        principalType: auth.principalType,
        hasGuestAccess: auth.hasGuestAccess,
        guestPassExpiresAt: auth.guestPassExpiresAt,
        accessEpoch: auth.hasGuestAccess ? await readAccessEpoch(undefined, auth.requestId) : null,
        user,
        serverTime: toIsoUtcSeconds(new Date()),
      },
    };
  });
