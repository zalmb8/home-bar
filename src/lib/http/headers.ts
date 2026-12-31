export interface RateLimitHeaderMeta {
  limit: number;
  remaining: number;
  resetUnixSeconds: number;
  retryAfterSeconds?: number;
}

export function applyRateLimitHeaders(headers: Headers, meta: RateLimitHeaderMeta): void {
  headers.set("X-RateLimit-Limit", String(meta.limit));
  headers.set("X-RateLimit-Remaining", String(Math.max(0, meta.remaining)));
  // Rounded up so a client never retries before the window has reset.
  headers.set("X-RateLimit-Reset", String(Math.ceil(meta.resetUnixSeconds)));
  if (meta.retryAfterSeconds !== undefined && Number.isFinite(meta.retryAfterSeconds)) {
    headers.set("Retry-After", String(Math.max(1, Math.ceil(meta.retryAfterSeconds))));
  }
}

function copyInto(headers: Headers, entries: Readonly<Record<string, string>> = {}): Headers {
  for (const [name, value] of Object.entries(entries)) headers.set(name, value);
  return headers;
}

function baseHeaders(requestId: string): Headers {
  return new Headers({ "X-Robots-Tag": "noindex, nofollow", "X-Request-Id": requestId });
}

export function buildApiJsonHeaders(
  requestId: string,
  rateLimitHeaders?: Readonly<Record<string, string>>,
): Headers {
  const headers = baseHeaders(requestId);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Vary", "Authorization, Cookie");
  return copyInto(headers, rateLimitHeaders);
}

export function buildConditionalJsonHeaders(
  requestId: string,
  etag: string,
  rateLimitHeaders?: Readonly<Record<string, string>>,
): Headers {
  const headers = buildApiJsonHeaders(requestId);
  headers.set("Cache-Control", "private, no-cache");
  headers.set("ETag", etag);
  return copyInto(headers, rateLimitHeaders);
}

export function buildGatedMediaHeaders(
  requestId: string,
  etag: string,
  opts: {
    byteSize?: number;
    is304?: boolean;
    rateLimitHeaders?: Readonly<Record<string, string>>;
    maxAgeSeconds?: number;
  } = {},
): Headers {
  const headers = baseHeaders(requestId);
  headers.set("Cache-Control", `private, max-age=${opts.maxAgeSeconds ?? 900}, must-revalidate`);
  headers.set("ETag", etag);
  headers.set("Vary", "Cookie, Authorization");
  headers.set("X-Content-Type-Options", "nosniff");
  if (!opts.is304) {
    headers.set("Content-Type", "image/webp");
    headers.set("Content-Disposition", "inline");
    if (opts.byteSize !== undefined) headers.set("Content-Length", String(opts.byteSize));
  }
  return copyInto(headers, opts.rateLimitHeaders);
}

export function buildEntryRedirectHeaders(requestId: string): Headers {
  const headers = baseHeaders(requestId);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return headers;
}

/** `YYYY-MM-DDTHH:MM:SSZ`. A number is Unix seconds. */
export function toIsoUtcSeconds(input: Date | number): string {
  const date = typeof input === "number" ? new Date(input * 1000) : input;
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function formatUtcIso(date: Date = new Date()): string {
  return toIsoUtcSeconds(date);
}
