import { accessRoute, approvePairing, parseBody, readBodyText } from "@/modules/access/access-service";
import { adminPolicy, approveBody } from "@/modules/access/openapi-access";

const policy = adminPolicy("admin");

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, policy, async (auth) => {
    const outcome = await approvePairing({
      auth,
      headers: request.headers,
      idempotencyKey: request.headers.get("idempotency-key"),
      path: new URL(request.url).pathname,
      readInput: async () => {
        const rawBody = await readBodyText(request);
        const { pairingCode, label = null } = parseBody(rawBody, approveBody);
        return { rawBody, pairingCode, label };
      },
    });
    return { status: outcome.statusCode, body: outcome.body };
  });
