import { readJsonBodyWithRaw } from "@/lib/http/json";
import { accessRoute, actorOf } from "@/modules/access/access-service";
import { bottleBody, CATALOG_WRITE_POLICY } from "@/modules/catalog/openapi-catalog-write";
import { createBottle, parseInput, requireUuid } from "@/modules/catalog/write-service";

export const POST = (request: Request, context: { params: Promise<{ ingredientId: string }> }): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async (auth) => {
    const ingredientId = requireUuid((await context.params).ingredientId, "ingredient");
    const { body, rawBytes } = await readJsonBodyWithRaw(request);
    return createBottle(ingredientId, parseInput(bottleBody, body), {
      actorKey: actorOf(auth).key,
      idempotencyKey: request.headers.get("idempotency-key"),
      path: new URL(request.url).pathname,
      rawBytes,
      requestId: auth.requestId,
    });
  });
