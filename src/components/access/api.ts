// Browser-side JSON calls to the /api/v1 routes.

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; retryAfterSeconds: number | null; fields: string[] };

const TIMEOUT_MS = 15_000;

export async function apiFetch<T>(path: string, method = "GET", body?: unknown): Promise<ApiResult<T>> {
  try {
    const response = await fetch(path, {
      method,
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // A proxy may answer with HTML, which must not hide the status.
    const json = await response.json().catch(() => null);
    if (response.ok && json !== null) return { ok: true, data: json as T };
    const details = json?.error?.details;
    return {
      ok: false,
      status: response.status,
      code: json?.error?.code ?? (response.status === 429 ? "RATE_LIMITED" : "INTERNAL_ERROR"),
      retryAfterSeconds: details?.retryAfterSeconds ?? (Number(response.headers.get("retry-after")) || null),
      fields: (details?.fields ?? []).map((field: { message: string }) => field.message),
    };
  } catch {
    return { ok: false, status: 0, code: "NETWORK_ERROR", retryAfterSeconds: null, fields: [] };
  }
}

export type ApiFailure = Extract<ApiResult<unknown>, { ok: false }>;

/** The server may have applied the request: no response, a server error or an unreadable success. */
export const mayHaveApplied = ({ status }: ApiFailure) => status === 0 || status >= 500 || (status >= 200 && status < 300);

/**
 * For admin calls only. A dead session is a 401, except where another credential in the browser is
 * judged instead: a paired display is refused by scope, a Guest Pass as not being a Co-Host.
 * A CSRF rejection is a 400 and leaves the session alive.
 */
export const isSessionExpired = ({ status, code }: ApiFailure) =>
  (status === 401 &&
    (code === "COHOST_SESSION_EXPIRED" || code === "AUTH_REQUIRED" || code.startsWith("DISPLAY_SESSION_"))) ||
  (status === 403 && (code === "FORBIDDEN_SCOPE" || code === "FORBIDDEN_COHOST_REQUIRED"));

/** Sign-out refused because this browser holds no session to end. */
export const isAlreadySignedOut = ({ status, code }: ApiFailure) =>
  status === 401 || (status === 403 && code === "FORBIDDEN_SCOPE");

export function describeFailure(failure: ApiFailure): string {
  if (failure.code === "RATE_LIMITED") {
    return `Too many attempts. Try again in ${failure.retryAfterSeconds ?? 60} seconds.`;
  }
  if (failure.fields.length) return failure.fields.join(". ");
  if (failure.status === 0) return "Could not reach the server. Check your connection and try again.";
  return "Something went wrong. Please try again.";
}
