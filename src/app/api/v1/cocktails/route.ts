import { readJsonBodyWithRaw } from "@/lib/http/json";
import { accessRoute, actorOf } from "@/modules/access/access-service";
import { CATALOG_READ_POLICY } from "@/modules/catalog/openapi-catalog-read";
import { CATALOG_WRITE_POLICY, cocktailBody } from "@/modules/catalog/openapi-catalog-write";
import { parseCocktailListQuery, listCocktails } from "@/modules/catalog/read-service";
import { createCocktail, parseInput } from "@/modules/catalog/write-service";

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, CATALOG_READ_POLICY, async (auth) => {
    const query = parseCocktailListQuery(new URL(request.url).searchParams);
    return { body: await listCocktails(query, undefined, auth.requestId) };
  });

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async (auth) => {
    const { body, rawBytes } = await readJsonBodyWithRaw(request);
    const viewer = {
      includeTotalReviewCount: auth.principalType === "COHOST_BROWSER" || auth.apiTokenScope === "admin",
      requestId: auth.requestId,
    };
    return createCocktail(parseInput(cocktailBody, body), viewer, {
      actorKey: actorOf(auth).key,
      idempotencyKey: request.headers.get("idempotency-key"),
      path: new URL(request.url).pathname,
      rawBytes,
      requestId: auth.requestId,
    });
  });
