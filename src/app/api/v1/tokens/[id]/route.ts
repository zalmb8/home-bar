import { accessRoute } from "@/modules/access/access-service";
import { TOKEN_MANAGEMENT_POLICY } from "@/modules/access/openapi-tokens";
import { revokeApiToken } from "@/modules/access/token-purge-service";

export const DELETE = (request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> =>
  accessRoute(request, TOKEN_MANAGEMENT_POLICY, async () => ({
    body: await revokeApiToken((await context.params).id),
  }));
