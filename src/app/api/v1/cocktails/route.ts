import { accessRoute } from "@/modules/access/access-service";
import { CATALOG_READ_POLICY } from "@/modules/catalog/openapi-catalog-read";
import { parseCocktailListQuery, listCocktails } from "@/modules/catalog/read-service";

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, CATALOG_READ_POLICY, async () => ({
    body: await listCocktails(parseCocktailListQuery(new URL(request.url).searchParams)),
  }));
