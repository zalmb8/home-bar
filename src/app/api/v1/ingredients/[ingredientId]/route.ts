import { badRequest, notFound } from "@/lib/http/errors";
import { accessRoute } from "@/modules/access/access-service";
import { isUuid } from "@/modules/catalog/makeable";
import { CATALOG_READ_POLICY } from "@/modules/catalog/openapi-catalog-read";
import { getIngredientDetail } from "@/modules/catalog/read-service";

export const GET = (request: Request, context: { params: Promise<{ ingredientId: string }> }): Promise<Response> =>
  accessRoute(request, CATALOG_READ_POLICY, async () => {
    const { ingredientId } = await context.params;
    if (!isUuid(ingredientId)) throw badRequest("The ingredient id is not a valid UUID.");
    const ingredient = await getIngredientDetail(ingredientId);
    if (!ingredient) throw notFound();
    return { body: ingredient };
  });
