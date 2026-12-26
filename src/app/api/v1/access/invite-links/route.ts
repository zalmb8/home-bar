import { validationError } from "@/lib/http/errors";
import { accessRoute, actorOf, mintInviteLink, parseBody, readBodyText } from "@/modules/access/access-service";
import { withIdempotencyKey } from "@/modules/access/idempotency";
import { adminPolicy, inviteBody, INVITE_TTL } from "@/modules/access/openapi-access";

const policy = adminPolicy("write");

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, policy, async (auth) => {
    const rawBody = await readBodyText(request);
    const { ttlSeconds = INVITE_TTL.default } = parseBody(rawBody, inviteBody);
    if (ttlSeconds < INVITE_TTL.min || ttlSeconds > INVITE_TTL.max) {
      throw validationError([
        {
          field: "ttlSeconds",
          code: "out_of_range",
          message: `ttlSeconds must be between ${INVITE_TTL.min} and ${INVITE_TTL.max}`,
          min: INVITE_TTL.min,
          max: INVITE_TTL.max,
        },
      ]);
    }
    const outcome = await withIdempotencyKey({
      actorKey: actorOf(auth).key,
      idempotencyKey: request.headers.get("idempotency-key"),
      method: "POST",
      path: new URL(request.url).pathname,
      requestFingerprint: rawBody,
      requestId: auth.requestId,
      execute: async (tx) => ({ statusCode: 201, body: await mintInviteLink(tx, ttlSeconds, auth.requestId) }),
    });
    return { status: outcome.statusCode, body: outcome.body };
  });
