import { readJsonBody } from "@/lib/http/json";
import { accessRoute } from "@/modules/access/access-service";
import { bottlePatchBody, CATALOG_WRITE_POLICY } from "@/modules/catalog/openapi-catalog-write";
import { deleteBottle, parseInput, requireUuid, updateBottle } from "@/modules/catalog/write-service";

type Context = { params: Promise<{ bottleId: string }> };

const bottleIdOf = async (context: Context) => requireUuid((await context.params).bottleId, "bottle");

export const PATCH = (request: Request, context: Context): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async () => {
    const id = await bottleIdOf(context);
    const input = parseInput(bottlePatchBody, await readJsonBody(request));
    return { body: await updateBottle(id, input) };
  });

export const DELETE = (request: Request, context: Context): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async () => ({ body: await deleteBottle(await bottleIdOf(context)) }));
