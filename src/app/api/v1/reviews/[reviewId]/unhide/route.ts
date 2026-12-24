import { accessRoute } from "@/modules/access/access-service";
import { moderateUnhideReview, parsePathUuid } from "@/modules/reviews/moderation-service";
import { MODERATION_MUTATION_POLICY } from "@/modules/reviews/openapi-moderation";

export const POST = (request: Request, context: { params: Promise<{ reviewId: string }> }): Promise<Response> =>
  accessRoute(request, MODERATION_MUTATION_POLICY, async () => {
    const reviewId = parsePathUuid((await context.params).reviewId, "review id");
    return { body: await moderateUnhideReview({ reviewId }) };
  });
