import { accessRoute } from "@/modules/access/access-service";
import { getDeckPreview } from "@/modules/promotion/deck-service";
import { PREVIEW_ROUTE_POLICY } from "@/modules/promotion/openapi-promotion";

// Authenticated per request, so never prerendered.
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const response = await accessRoute(request, PREVIEW_ROUTE_POLICY, async (auth) => ({
    body: await getDeckPreview(auth.requestId),
  }));
  // Errors keep the API default.
  if (response.ok) response.headers.set("Vary", "Cookie");
  return response;
}
