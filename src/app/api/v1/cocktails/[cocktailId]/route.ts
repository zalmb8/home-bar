import { badRequest, notFound } from "@/lib/http/errors";
import { accessRoute } from "@/modules/access/access-service";
import { isUuid } from "@/modules/catalog/makeable";
import { CATALOG_READ_POLICY } from "@/modules/catalog/openapi-catalog-read";
import { getCocktailDetail } from "@/modules/catalog/read-service";

export const GET = (request: Request, context: { params: Promise<{ cocktailId: string }> }): Promise<Response> =>
  accessRoute(request, CATALOG_READ_POLICY, async (auth) => {
    const { cocktailId } = await context.params;
    if (!isUuid(cocktailId)) throw badRequest("The cocktail id is not a valid UUID.");
    const includeTotalReviewCount =
      auth.principalType === "COHOST_BROWSER" ||
      (auth.principalType === "API_TOKEN" && auth.apiTokenScope === "admin");
    const cocktail = await getCocktailDetail(cocktailId, { includeTotalReviewCount });
    if (!cocktail) throw notFound();
    return { body: cocktail };
  });
