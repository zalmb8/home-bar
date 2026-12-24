import { accessRoute } from "@/modules/access/access-service";
import { clearRetainedHide, parsePathUuid } from "@/modules/reviews/moderation-service";
import { MODERATION_MUTATION_POLICY } from "@/modules/reviews/openapi-moderation";

export const DELETE = (request: Request, context: { params: Promise<{ hideId: string }> }): Promise<Response> =>
  accessRoute(request, MODERATION_MUTATION_POLICY, async () => {
    const hideId = parsePathUuid((await context.params).hideId, "hide id");
    return { body: await clearRetainedHide({ hideId }) };
  });
