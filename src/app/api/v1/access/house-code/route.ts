import { conflict } from "@/lib/http/errors";
import {
  accessRoute,
  parseBody,
  readBodyText,
  rotateHouseCodeIdempotent,
  validateNewHouseCode,
  viewHouseCode,
} from "@/modules/access/access-service";
import { adminPolicy, rotateBody } from "@/modules/access/openapi-access";

const policy = adminPolicy("admin");

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, policy, async (auth) => ({ body: await viewHouseCode(auth.requestId) }));

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, policy, async (auth) => {
    const rawBody = await readBodyText(request);
    const input = parseBody(rawBody, rotateBody);
    if (input.confirmEpochRotation !== true) {
      throw conflict("CONFIRMATION_REQUIRED", "Rotating the House Code must be confirmed.", {
        requiredField: "confirmEpochRotation",
        impact: "invalidates_guest_passes_invite_links_rolling_qr_tokens_and_printed_guest_codes",
      });
    }
    const outcome = await rotateHouseCodeIdempotent({
      auth,
      idempotencyKey: request.headers.get("idempotency-key"),
      path: new URL(request.url).pathname,
      rawBody,
      requested: validateNewHouseCode(input.houseCode),
    });
    return { status: outcome.statusCode, body: outcome.body };
  });
