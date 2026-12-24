import { accessRoute } from "@/modules/access/access-service";
import {
  moderateHideReview,
  moderatorOf,
  parseHideRequestBody,
  parsePathUuid,
} from "@/modules/reviews/moderation-service";
import { MODERATION_MUTATION_POLICY } from "@/modules/reviews/openapi-moderation";

export const POST = (request: Request, context: { params: Promise<{ reviewId: string }> }): Promise<Response> =>
  accessRoute(request, MODERATION_MUTATION_POLICY, async (auth) => {
    const reviewId = parsePathUuid((await context.params).reviewId, "review id");
    const reason = await parseHideRequestBody(request);
    return { body: await moderateHideReview({ reviewId, moderator: moderatorOf(auth), reason }) };
  });
