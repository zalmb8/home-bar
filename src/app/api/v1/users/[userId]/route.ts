import { accessRoute } from "@/modules/access/access-service";
import { PURGE_POLICY } from "@/modules/access/openapi-tokens";
import { purgeGuestUserProfile } from "@/modules/access/token-purge-service";

export const DELETE = (request: Request, context: { params: Promise<{ userId: string }> }): Promise<Response> =>
  accessRoute(request, PURGE_POLICY, async () => ({
    body: await purgeGuestUserProfile(
      (await context.params).userId,
      new URL(request.url).searchParams.get("confirm"),
    ),
  }));
