import { badRequest, notFound } from "@/lib/http/errors";
import { readJsonBody } from "@/lib/http/json";
import { accessRoute } from "@/modules/access/access-service";
import type { AuthContext } from "@/modules/access/types";
import { isUuid } from "@/modules/catalog/makeable";
import { CATALOG_READ_POLICY } from "@/modules/catalog/openapi-catalog-read";
import {
  CATALOG_WRITE_POLICY,
  COCKTAIL_DELETE_POLICY,
  cocktailBody,
  cocktailPatchBody,
} from "@/modules/catalog/openapi-catalog-write";
import { getCocktailDetail } from "@/modules/catalog/read-service";
import {
  deleteCocktail,
  parseCocktailDeleteQuery,
  parseInput,
  replaceCocktail,
  requireUuid,
  updateCocktail,
} from "@/modules/catalog/write-service";

// Only API Tokens carry a scope, so no browser principal but a Co-Host passes.
const viewerOf = (auth: AuthContext) => ({
  includeTotalReviewCount: auth.principalType === "COHOST_BROWSER" || auth.apiTokenScope === "admin",
  requestId: auth.requestId,
});

type Context = { params: Promise<{ cocktailId: string }> };

const cocktailIdOf = async (context: Context) => requireUuid((await context.params).cocktailId, "cocktail");

export const GET = (request: Request, context: { params: Promise<{ cocktailId: string }> }): Promise<Response> =>
  accessRoute(request, CATALOG_READ_POLICY, async (auth) => {
    const { cocktailId } = await context.params;
    if (!isUuid(cocktailId)) throw badRequest("The cocktail id is not a valid UUID.");
    const cocktail = await getCocktailDetail(cocktailId, viewerOf(auth));
    if (!cocktail) throw notFound();
    return { body: cocktail };
  });

export const PUT = (request: Request, context: Context): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async (auth) => {
    const id = await cocktailIdOf(context);
    const input = parseInput(cocktailBody, await readJsonBody(request));
    return { body: await replaceCocktail(id, input, viewerOf(auth)) };
  });

export const PATCH = (request: Request, context: Context): Promise<Response> =>
  accessRoute(request, CATALOG_WRITE_POLICY, async (auth) => {
    const id = await cocktailIdOf(context);
    const input = parseInput(cocktailPatchBody, await readJsonBody(request));
    return { body: await updateCocktail(id, input, viewerOf(auth)) };
  });

export const DELETE = (request: Request, context: Context): Promise<Response> =>
  accessRoute(request, COCKTAIL_DELETE_POLICY, async (auth) => {
    const id = await cocktailIdOf(context);
    const query = parseCocktailDeleteQuery(new URL(request.url).searchParams);
    return { body: await deleteCocktail(id, query, auth.requestId) };
  });
