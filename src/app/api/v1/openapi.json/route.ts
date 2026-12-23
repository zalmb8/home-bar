import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { accessRoute } from "@/modules/access/access-service";
import { DISCOVERY_POLICY } from "@/modules/access/openapi-tokens";

// Authenticated per request, so never prerendered.
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const response = await accessRoute(request, DISCOVERY_POLICY, async () => ({ body: buildOpenApiDocument() }));
  // Errors keep `no-store`.
  if (response.ok) response.headers.set("Cache-Control", "private, no-cache");
  return response;
}
