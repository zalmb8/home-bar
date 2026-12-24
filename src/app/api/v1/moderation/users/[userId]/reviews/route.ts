import { accessRoute } from "@/modules/access/access-service";
import { assertBulkRemovalConfirmed, bulkRemoveUserReviews, parsePathUuid } from "@/modules/reviews/moderation-service";
import { MODERATION_MUTATION_POLICY } from "@/modules/reviews/openapi-moderation";

export const DELETE = (request: Request, context: { params: Promise<{ userId: string }> }): Promise<Response> =>
  accessRoute(request, MODERATION_MUTATION_POLICY, async () => {
    const userId = parsePathUuid((await context.params).userId, "user id");
    assertBulkRemovalConfirmed(new URL(request.url).searchParams);
    return { body: await bulkRemoveUserReviews({ userId }) };
  });
