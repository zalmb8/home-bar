import { readJsonBodyWithRaw } from "@/lib/http/json";
import { accessRoute, actorOf } from "@/modules/access/access-service";
import { CATALOG_READ_POLICY } from "@/modules/catalog/openapi-catalog-read";
import { CATALOG_WRITE_POLICY, ingredientBody } from "@/modules/catalog/openapi-catalog-write";
import { parseIngredientListQuery, listIngredients } from "@/modules/catalog/read-service";
import { createIngredient, parseInput } from "@/modules/catalog/write-service";

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, CATALOG_READ_POLICY, async () => ({
    body: await listIngredients(parseIngredientListQuery(new URL(request.url).searchParams)),
  }));

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async (auth) => {
    const { body, rawBytes } = await readJsonBodyWithRaw(request);
    return createIngredient(parseInput(ingredientBody, body), {
      actorKey: actorOf(auth).key,
      idempotencyKey: request.headers.get("idempotency-key"),
      path: new URL(request.url).pathname,
      rawBytes,
      requestId: auth.requestId,
    });
  });
