import { accessRoute, revokeDisplay } from "@/modules/access/access-service";
import { adminPolicy } from "@/modules/access/openapi-access";

const policy = adminPolicy("admin");

export const DELETE = (request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> =>
  accessRoute(request, policy, async () => ({ body: await revokeDisplay((await context.params).id) }));
