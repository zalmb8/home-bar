// Browser-side JSON calls to the /api/v1 routes.

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; retryAfterSeconds: number | null; fields: string[] };

export async function apiFetch<T>(path: string, method = "GET", body?: unknown): Promise<ApiResult<T>> {
  try {
    const response = await fetch(path, {
      method,
      cache: "no-store",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json();
    if (response.ok) return { ok: true, data: json as T };
    const details = json?.error?.details;
    return {
      ok: false,
      status: response.status,
      code: json?.error?.code ?? "INTERNAL_ERROR",
      retryAfterSeconds: details?.retryAfterSeconds ?? null,
      fields: (details?.fields ?? []).map((field: { message: string }) => field.message),
    };
  } catch {
    return { ok: false, status: 0, code: "NETWORK_ERROR", retryAfterSeconds: null, fields: [] };
  }
}

export type ApiFailure = Extract<ApiResult<unknown>, { ok: false }>;

export const isSessionExpired = (failure: ApiFailure) =>
  failure.status === 401 && (failure.code === "COHOST_SESSION_EXPIRED" || failure.code === "AUTH_REQUIRED");

export function describeFailure(failure: ApiFailure): string {
  if (failure.code === "RATE_LIMITED") {
    return `Too many attempts. Try again in ${failure.retryAfterSeconds ?? 60} seconds.`;
  }
  if (failure.fields.length) return failure.fields.join(". ");
  if (failure.status === 0) return "Could not reach the server. Check your connection and try again.";
  return "Something went wrong. Please try again.";
}
