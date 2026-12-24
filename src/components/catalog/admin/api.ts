// Browser calls to the catalog routes. Unlike the access helper this keeps `error.details`, which
// carries the review counts, blocking Cocktails and field names these screens show.

export interface FieldIssue {
  field: string;
  message: string;
}

export interface ErrorDetails {
  fields?: FieldIssue[];
  reviewCount?: number;
  photoCount?: number;
  referencingCocktails?: { id: string; name: string }[];
  stockedBottleCount?: number;
  retryAfterSeconds?: number;
  reason?: string;
}

export interface Failure {
  ok: false;
  status: number;
  code: string;
  message: string;
  details: ErrorDetails;
  retryAfterSeconds: number | null;
}

export type Result<T> = { ok: true; data: T } | Failure;

export async function request<T>(path: string, method = "GET", body?: unknown): Promise<Result<T>> {
  const form = body instanceof FormData;
  try {
    const response = await fetch(path, {
      method,
      cache: "no-store",
      credentials: "same-origin",
      // A 10 MB upload on a slow phone connection needs far longer than a JSON call.
      signal: AbortSignal.timeout(form ? 120_000 : 15_000),
      headers: body === undefined || form ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
    // A proxy may answer with HTML, which must not hide the status.
    const json = await response.json().catch(() => null);
    if (response.ok && json !== null) return { ok: true, data: json as T };
    const details: ErrorDetails = json?.error?.details ?? {};
    return {
      ok: false,
      status: response.status,
      code: json?.error?.code ?? "INTERNAL_ERROR",
      message: json?.error?.message ?? "",
      details,
      retryAfterSeconds: details.retryAfterSeconds ?? (Number(response.headers.get("retry-after")) || null),
    };
  } catch {
    return { ok: false, status: 0, code: "NETWORK_ERROR", message: "", details: {}, retryAfterSeconds: null };
  }
}

export function describe(failure: Failure): string {
  if (failure.status === 0) return "Could not reach the server. Check your connection and try again.";
  if (failure.code === "RATE_LIMITED") {
    return `Too many requests. Try again in ${failure.retryAfterSeconds ?? 60} seconds.`;
  }
  if (failure.details.fields?.length) return failure.details.fields.map((field) => field.message).join(". ");
  if (failure.status < 500 && failure.message) return failure.message;
  return "Something went wrong. Please try again.";
}
