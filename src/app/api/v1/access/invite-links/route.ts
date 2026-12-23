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
        { field: "ttlSeconds", code: "out_of_range", message: "ttlSeconds must be between 3600 and 604800" },
      ]);
    }
    const outcome = await withIdempotencyKey({
      actorKey: actorOf(auth).key,
      idempotencyKey: request.headers.get("idempotency-key"),
      method: "POST",
      path: new URL(request.url).pathname,
      requestFingerprint: rawBody,
      execute: async (tx) => ({ statusCode: 201, body: await mintInviteLink(tx, ttlSeconds) }),
    });
    return { status: outcome.statusCode, body: outcome.body };
  });
