import { accessRoute, revokePrintedCode } from "@/modules/access/access-service";
import { PRINTED_CODE_POLICY } from "@/modules/access/openapi-access";

export const DELETE = (request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> =>
  accessRoute(request, PRINTED_CODE_POLICY, async () => ({ body: await revokePrintedCode((await context.params).id) }));
