import { accessRoute } from "@/modules/access/access-service";
import { listModerationGuestProfiles, parseGuestProfilesQuery } from "@/modules/reviews/moderation-service";
import { MODERATION_READ_POLICY } from "@/modules/reviews/openapi-moderation";

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, MODERATION_READ_POLICY, async () => ({
    body: await listModerationGuestProfiles(parseGuestProfilesQuery(new URL(request.url).searchParams)),
  }));
