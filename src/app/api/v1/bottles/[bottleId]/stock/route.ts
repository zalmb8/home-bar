import { readJsonBody } from "@/lib/http/json";
import { accessRoute } from "@/modules/access/access-service";
import { CATALOG_WRITE_POLICY, stockBody } from "@/modules/catalog/openapi-catalog-write";
import { parseInput, requireUuid, updateBottle } from "@/modules/catalog/write-service";

export const PUT = (request: Request, context: { params: Promise<{ bottleId: string }> }): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async () => {
    const id = requireUuid((await context.params).bottleId, "bottle");
    const input = parseInput(stockBody, await readJsonBody(request));
    return { body: await updateBottle(id, input) };
  });
