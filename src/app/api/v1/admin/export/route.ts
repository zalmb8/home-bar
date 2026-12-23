import { getRequestId, rateLimited, ServiceUnavailableError, toErrorResponse } from "@/lib/http/errors";
import { authenticateRequest } from "@/modules/access/auth-middleware";
import { consumeLruQuota, logDbWarning, peekLruQuota, rateLimitHeadersFor } from "@/modules/access/rate-limit";
import { acquireExportLock, createPortableBackupExportStream } from "@/modules/media/export-service";
import { EXPORT_ROUTE_POLICY } from "@/modules/media/openapi-export";

export async function POST(request: Request): Promise<Response> {
  const result = await authenticateRequest(request, EXPORT_ROUTE_POLICY);
  if (!result.ok) return result.response;
  const { auth } = result;
  const requestId = auth.requestId || getRequestId(request);
  const cookies = new Headers();
  for (const value of auth.setCookieHeaders) cookies.append("set-cookie", value);
  const fail = (error: unknown) => toErrorResponse(error, requestId, cookies);

  // No await from here to the consume: two requests cannot both pass the quota or lock checks.
  const userId = auth.userProfileId!;
  const peeked = peekLruQuota("admin_export", userId);
  if (!peeked.allowed) {
    return fail(rateLimited(peeked.retryAfterSeconds, peeked.bucket, rateLimitHeadersFor(peeked)));
  }
  const release = acquireExportLock();
  if (!release) {
    // Refused before the consume, so the caller keeps their quota.
    return fail(new ServiceUnavailableError(undefined, 30, { reason: "export_already_in_progress" }));
  }
  const quota = consumeLruQuota("admin_export", userId);

  try {
    const { filename, stream } = await createPortableBackupExportStream({
      requestId,
      release,
      signal: request.signal,
    });
    const headers = new Headers(cookies);
    for (const [name, value] of Object.entries({
      "Content-Type": "application/gzip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      Vary: "Cookie",
      ...rateLimitHeadersFor(quota),
      "X-Robots-Tag": "noindex, nofollow",
      "X-Request-Id": requestId,
    })) {
      headers.set(name, value);
    }
    return new Response(stream, { status: 200, headers });
  } catch (error) {
    release();
    // The consumed quota is deliberately not refunded.
    logDbWarning("export_snapshot_failed", error, requestId);
    return fail(new ServiceUnavailableError());
  }
}
