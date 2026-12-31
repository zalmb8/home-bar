import { readJsonBody } from "@/lib/http/json";
import { accessRoute } from "@/modules/access/access-service";
import { getCatalogFeatureSettings, updateCatalogFeatureSettings } from "@/modules/catalog/feature-service";
import { GET_CATALOG_FEATURE_POLICY, PUT_CATALOG_FEATURE_POLICY } from "@/modules/catalog/openapi-catalog-feature";

// Authenticated per request, so never prerendered.
export const dynamic = "force-dynamic";

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, GET_CATALOG_FEATURE_POLICY, async (auth) => ({
    body: await getCatalogFeatureSettings(auth.requestId),
  }));

export const PUT = (request: Request): Promise<Response> =>
  accessRoute(request, PUT_CATALOG_FEATURE_POLICY, async (auth) => {
    // Read in full before any transaction or lock, so a slow client holds neither.
    const body = await readJsonBody(request);
    return { body: await updateCatalogFeatureSettings(auth.requestId, body) };
  });
