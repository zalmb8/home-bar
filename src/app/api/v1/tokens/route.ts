import { validationError } from "@/lib/http/errors";
import { parsePaginationParams } from "@/lib/http/pagination";
import { accessRoute, parseBody, readBodyText } from "@/modules/access/access-service";
import { createTokenBody, TOKEN_MANAGEMENT_POLICY, tokenStatusFilter } from "@/modules/access/openapi-tokens";
import { createApiToken, listApiTokens, revokeAllApiTokens } from "@/modules/access/token-purge-service";

// No Idempotency-Key handling: replaying a create would mean storing the raw secret.
export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, TOKEN_MANAGEMENT_POLICY, async (auth) => ({
    status: 201,
    body: await createApiToken(auth, parseBody(await readBodyText(request), createTokenBody)),
  }));

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, TOKEN_MANAGEMENT_POLICY, async () => {
    const { searchParams } = new URL(request.url);
    const page = parsePaginationParams(searchParams);
    const status = tokenStatusFilter.safeParse(searchParams.get("status") ?? "active");
    if (!status.success) {
      throw validationError([
        { field: "status", code: "invalid_value", message: "status must be active, expired, revoked or all" },
      ]);
    }
    return { body: await listApiTokens({ ...page, status: status.data }) };
  });

export const DELETE = (request: Request): Promise<Response> =>
  accessRoute(request, TOKEN_MANAGEMENT_POLICY, async () => ({ body: await revokeAllApiTokens() }));
