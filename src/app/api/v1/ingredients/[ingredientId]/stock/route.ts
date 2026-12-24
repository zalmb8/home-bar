import { readJsonBody } from "@/lib/http/json";
import { accessRoute } from "@/modules/access/access-service";
import { CATALOG_WRITE_POLICY, stockBody } from "@/modules/catalog/openapi-catalog-write";
import { parseInput, requireUuid, updateIngredient } from "@/modules/catalog/write-service";

export const PUT = (request: Request, context: { params: Promise<{ ingredientId: string }> }): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async () => {
    const id = requireUuid((await context.params).ingredientId, "ingredient");
    const input = parseInput(stockBody, await readJsonBody(request));
    return { body: await updateIngredient(id, input) };
  });
