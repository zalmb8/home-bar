import { badRequest, notFound } from "@/lib/http/errors";
import { readJsonBody } from "@/lib/http/json";
import { accessRoute } from "@/modules/access/access-service";
import { isUuid } from "@/modules/catalog/makeable";
import { CATALOG_READ_POLICY } from "@/modules/catalog/openapi-catalog-read";
import { CATALOG_WRITE_POLICY, ingredientPatchBody } from "@/modules/catalog/openapi-catalog-write";
import { getIngredientDetail } from "@/modules/catalog/read-service";
import { deleteIngredient, parseInput, requireUuid, updateIngredient } from "@/modules/catalog/write-service";

type Context = { params: Promise<{ ingredientId: string }> };

const ingredientIdOf = async (context: Context) => requireUuid((await context.params).ingredientId, "ingredient");

export const GET = (request: Request, context: { params: Promise<{ ingredientId: string }> }): Promise<Response> =>
  accessRoute(request, CATALOG_READ_POLICY, async () => {
    const { ingredientId } = await context.params;
    if (!isUuid(ingredientId)) throw badRequest("The ingredient id is not a valid UUID.");
    const ingredient = await getIngredientDetail(ingredientId);
    if (!ingredient) throw notFound();
    return { body: ingredient };
  });

export const PATCH = (request: Request, context: Context): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async () => {
    const id = await ingredientIdOf(context);
    const input = parseInput(ingredientPatchBody, await readJsonBody(request));
    return { body: await updateIngredient(id, input) };
  });

export const DELETE = (request: Request, context: Context): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async () => ({
    body: await deleteIngredient(await ingredientIdOf(context)),
  }));
