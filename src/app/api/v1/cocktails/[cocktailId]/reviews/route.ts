import { badRequest, notFound } from "@/lib/http/errors";
import { parsePaginationParams, parseSortParam } from "@/lib/http/pagination";
import { accessRoute } from "@/modules/access/access-service";
import { isUuid } from "@/modules/catalog/makeable";
import { getCocktailSummary } from "@/modules/catalog/projections";
import { LIST_REVIEWS_POLICY, REVIEW_SORTS } from "@/modules/reviews/openapi-reviews";
import { listVisibleReviews } from "@/modules/reviews/projections";

export const GET = (request: Request, context: { params: Promise<{ cocktailId: string }> }): Promise<Response> =>
  accessRoute(request, LIST_REVIEWS_POLICY, async (auth) => {
    const raw = (await context.params).cocktailId;
    if (!isUuid(raw)) throw badRequest("The cocktail id is not a valid UUID.");
    const cocktailId = raw.toLowerCase();
    const { searchParams } = new URL(request.url);
    const { limit, offset } = parsePaginationParams(searchParams);
    const sort = parseSortParam(searchParams, REVIEW_SORTS, "-updatedAt");
    if (!(await getCocktailSummary(cocktailId))) throw notFound();
    const viewerUserId =
      auth.principalType === "COHOST_BROWSER" || auth.principalType === "BAR_GUEST_AUTH_UNLOCKED"
        ? auth.userProfileId
        : null;
    return { body: await listVisibleReviews(cocktailId, { limit, offset, sort, viewerUserId }) };
  });
