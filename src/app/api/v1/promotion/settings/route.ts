import { readJsonBody } from "@/lib/http/json";
import { accessRoute } from "@/modules/access/access-service";
import { getPromotionSettings, updatePromotionSettings } from "@/modules/promotion/deck-service";
import { GET_SETTINGS_ROUTE_POLICY, PUT_SETTINGS_ROUTE_POLICY } from "@/modules/promotion/openapi-promotion";

// Authenticated per request, so never prerendered.
export const dynamic = "force-dynamic";

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, GET_SETTINGS_ROUTE_POLICY, async (auth) => ({
    body: await getPromotionSettings(auth.requestId),
  }));

export const PUT = (request: Request): Promise<Response> =>
  accessRoute(request, PUT_SETTINGS_ROUTE_POLICY, async (auth) => {
    // Read in full before any transaction or lock, so a slow client holds neither.
    const body = await readJsonBody(request);
    return { body: await updatePromotionSettings(auth.requestId, body, request.headers.get("if-match")) };
  });
