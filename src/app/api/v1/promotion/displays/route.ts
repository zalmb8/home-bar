import { parsePaginationParams } from "@/lib/http/pagination";
import { validationError } from "@/lib/http/errors";
import { accessRoute, listDisplays, revokeAllDisplays } from "@/modules/access/access-service";
import { adminPolicy, displayStatusFilter } from "@/modules/access/openapi-access";

const policy = adminPolicy("admin");

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, policy, async () => {
    const { searchParams } = new URL(request.url);
    const page = parsePaginationParams(searchParams);
    const status = displayStatusFilter.safeParse(searchParams.get("status") ?? "active");
    if (!status.success) {
      throw validationError([
        { field: "status", code: "invalid_value", message: "status must be active, revoked, idle_expired or all" },
      ]);
    }
    return { body: await listDisplays({ ...page, status: status.data }) };
  });

export const DELETE = (request: Request): Promise<Response> =>
  accessRoute(request, policy, async () => ({ body: await revokeAllDisplays() }));
