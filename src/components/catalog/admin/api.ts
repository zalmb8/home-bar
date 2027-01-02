// Browser calls to the catalog routes. Unlike the access helper this keeps `error.details`, which
// carries the review counts, blocking Cocktails and field names these screens show.

export interface FieldIssue {
  field: string;
  message: string;
}

/** The server's validation text for an empty host form field, in plain words. */
export function plainIssue(issue: FieldIssue): FieldIssue {
  const { field, message } = issue;
  if (message.startsWith("must be at least 1 character")) {
    if (field === "name" || field === "brandName") return { field, message: "Enter a name" };
    if (/^recipeItems\[\d+\]\.unit$/.test(field)) return { field, message: "Enter a unit" };
  }
  if (field === "preparationSteps" && message.startsWith("Too small")) return { field, message: "Add at least one step" };
  return issue;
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

/** The request's timeout joined with the caller's cancel. `done` releases the listeners. */
function withTimeout(milliseconds: number, signal?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const timeout = AbortSignal.timeout(milliseconds);
  const done = () => {};
  if (!signal) return { signal: timeout, done };
  if (typeof AbortSignal.any === "function") return { signal: AbortSignal.any([signal, timeout]), done };

  const controller = new AbortController();
  const sources = [signal, timeout];
  const forward = () => controller.abort(sources.find((source) => source.aborted)?.reason);
  sources.forEach((source) => source.addEventListener("abort", forward));
  if (signal.aborted) forward();
  return {
    signal: controller.signal,
    done: () => sources.forEach((source) => source.removeEventListener("abort", forward)),
  };
}

export async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<Result<T>> {
  const form = body instanceof FormData;
  // A 10 MB upload on a slow phone connection needs far longer than a JSON call.
  const abort = withTimeout(form ? 120_000 : 15_000, signal);
  try {
    const response = await fetch(path, {
      method,
      cache: "no-store",
      credentials: "same-origin",
      signal: abort.signal,
      // FormData sets its own Content-Type, with the multipart boundary.
      headers: body === undefined || form ? headers : { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
    // A proxy may answer with HTML, which must not hide the status.
    const json = await response.json().catch(() => null);
    if (response.ok && json !== null) return { ok: true, data: json as T };
    const details: ErrorDetails = json?.error?.details ?? {};
    if (details.fields) details.fields = details.fields.map(plainIssue);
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
  } finally {
    abort.done();
  }
}

export function describe(failure: Failure): string {
  if (failure.status === 0) return "Could not reach the server. Check your connection and try again.";
  if (failure.code === "RATE_LIMITED") {
    const seconds = failure.retryAfterSeconds ?? 60;
    return `Too many requests. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
  }
  if (failure.details.fields?.length) return failure.details.fields.map((field) => field.message).join(". ");
  if (failure.status < 500 && failure.message) return failure.message;
  return "Something went wrong. Please try again.";
}
