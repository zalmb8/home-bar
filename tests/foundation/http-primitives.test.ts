// VER-001 T7, T8, T9 and T10.
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  appendSetCookie,
  parseCookies,
  serializeClearCookie,
  serializeSetCookie,
  shouldUseSecureCookies,
} from "@/lib/http/cookies";
import {
  API_ERROR_CODES,
  AppError,
  badRequest,
  conflict,
  csrfOriginMismatchError,
  forbidden,
  fromZodError,
  MAX_VALIDATION_ISSUES,
  MAX_VALIDATION_MESSAGE_LENGTH,
  NotFoundError,
  PayloadTooLargeError,
  rateLimited,
  ServiceUnavailableError,
  toErrorResponse,
  unauthorized,
  UnsupportedMediaTypeError,
  ValidationError,
  type ApiErrorCode,
  type ApiErrorEnvelope,
} from "@/lib/http/errors";
import {
  applyRateLimitHeaders,
  buildApiJsonHeaders,
  buildConditionalJsonHeaders,
  buildEntryRedirectHeaders,
  buildGatedMediaHeaders,
} from "@/lib/http/headers";
import { DEFAULT_MAX_JSON_BODY_BYTES, readJsonBody } from "@/lib/http/json";
import {
  buildPaginatedResponse,
  parsePaginationParams,
  parseSearchQuery,
  parseSortParam,
} from "@/lib/http/pagination";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";

const REQUEST_ID = "req_0123456789abcdef0123456789abcdef";

async function render(error: unknown) {
  const response = toErrorResponse(error, REQUEST_ID);
  const text = await response.text();
  return { response, text, body: (JSON.parse(text) as ApiErrorEnvelope).error };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  BAD_REQUEST: 400,
  AUTH_REQUIRED: 401,
  GUEST_PASS_EXPIRED: 401,
  GUEST_PASS_REVOKED: 401,
  COHOST_SESSION_EXPIRED: 401,
  GOOGLE_AUTH_REQUIRED: 401,
  DISPLAY_SESSION_INVALID: 401,
  DISPLAY_SESSION_REVOKED: 401,
  DISPLAY_SESSION_EXPIRED: 401,
  API_TOKEN_INVALID: 401,
  API_TOKEN_EXPIRED: 401,
  API_TOKEN_REVOKED: 401,
  HOUSE_CODE_INVALID: 401,
  ENTRY_TOKEN_INVALID: 401,
  PAIRING_CODE_INVALID: 401,
  FORBIDDEN_COHOST_REQUIRED: 403,
  FORBIDDEN_NOT_OWNER: 403,
  FORBIDDEN_SCOPE: 403,
  PROMOTION_DISPLAY_REQUIRED: 403,
  API_TOKEN_INSUFFICIENT_SCOPE: 403,
  API_TOKEN_ACTION_FORBIDDEN: 403,
  NOT_FOUND: 404,
  REFERENCE_CONFLICT: 409,
  DUPLICATE_RESOURCE: 409,
  IDEMPOTENCY_KEY_CONFLICT: 409,
  CONFIRMATION_REQUIRED: 409,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  VALIDATION_ERROR: 422,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
};

describe("T7: ADR-004 error envelope", () => {
  it("defines exactly the 34 error codes", () => {
    expect(API_ERROR_CODES).toHaveLength(34);
    expect(new Set(API_ERROR_CODES)).toEqual(new Set(Object.keys(STATUS_BY_CODE)));
  });

  it.each(Object.entries(STATUS_BY_CODE))("renders %s as %i", async (code, status) => {
    const { response, body } = await render(
      new AppError({ status, code: code as ApiErrorCode, message: "m" }),
    );
    expect(response.status).toBe(status);
    expect(body).toEqual({
      code,
      message: "m",
      retryable: [429, 500, 503, 504].includes(status),
      requestId: REQUEST_ID,
      details: null,
    });
    expect(response.headers.get("vary")).toBe("Authorization, Cookie");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toBe(REQUEST_ID);
  });

  it("never lets a non-429 client error claim to be retryable", () => {
    expect(new AppError({ status: 409, code: "CONFLICT", message: "m", retryable: true }).retryable).toBe(false);
  });

  it("maps CSRF origin mismatch to 400, not 403 FORBIDDEN_SCOPE", async () => {
    const { response, body } = await render(csrfOriginMismatchError());
    expect(response.status).toBe(400);
    expect(body.code).toBe("BAD_REQUEST");
    expect(body.details).toEqual({ reason: "csrf_origin_mismatch" });
    expect(badRequest("m").code).toBe("BAD_REQUEST");
  });

  it.each([
    [unauthorized("DISPLAY_SESSION_REVOKED"), 401, "DISPLAY_SESSION_REVOKED"],
    [unauthorized("DISPLAY_SESSION_INVALID"), 401, "DISPLAY_SESSION_INVALID"],
    [unauthorized("DISPLAY_SESSION_EXPIRED"), 401, "DISPLAY_SESSION_EXPIRED"],
    [forbidden("FORBIDDEN_SCOPE"), 403, "FORBIDDEN_SCOPE"],
    [forbidden("PROMOTION_DISPLAY_REQUIRED"), 403, "PROMOTION_DISPLAY_REQUIRED"],
    [forbidden("API_TOKEN_ACTION_FORBIDDEN", "m", { reason: "r" }), 403, "API_TOKEN_ACTION_FORBIDDEN"],
    [conflict("CONFIRMATION_REQUIRED", "m", { totalReviewCount: 2 }), 409, "CONFIRMATION_REQUIRED"],
    [conflict("CONFLICT", "m"), 409, "CONFLICT"],
  ])("factory %#: %s", async (error, status, code) => {
    const { response, body } = await render(error);
    expect([response.status, body.code, body.retryable]).toEqual([status, code, false]);
  });

  it.each([
    [new ValidationError([{ field: "f", code: "c", message: "m" }]), 422, "VALIDATION_ERROR", false],
    [new NotFoundError(), 404, "NOT_FOUND", false],
    [new PayloadTooLargeError(), 413, "PAYLOAD_TOO_LARGE", false],
    [new UnsupportedMediaTypeError(), 415, "UNSUPPORTED_MEDIA_TYPE", false],
    [new ServiceUnavailableError(), 503, "SERVICE_UNAVAILABLE", true],
  ])("named subclass %#", async (error, status, code, retryable) => {
    expect(error).toBeInstanceOf(AppError);
    const { response, body } = await render(error);
    expect([response.status, body.code, body.retryable]).toEqual([status, code, retryable]);
  });

  it("carries ServiceUnavailableError's message, Retry-After and details", async () => {
    const { response, body } = await render(new ServiceUnavailableError("busy", 2.2, { queue: "photos" }));
    expect(response.headers.get("retry-after")).toBe("3");
    expect(body.message).toBe("busy");
    expect(body.details).toEqual({ queue: "photos" });
  });

  it("emits matching Retry-After and details on 429", async () => {
    const { response, body } = await render(rateLimited(30, "entry"));
    expect([response.status, body.code]).toEqual([429, "RATE_LIMITED"]);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(body.retryable).toBe(true);
    expect(body.details).toEqual({ retryAfterSeconds: 30, bucket: "entry" });
  });

  it("sanitizes unknown errors in both the response and the log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, text, body } = await render(
      new Error("SELECT * FROM user_profiles WHERE verified_email='a@b.com'"),
    );
    expect(response.status).toBe(500);
    expect(body).toEqual({
      code: "INTERNAL_ERROR",
      message: "An unexpected server error occurred.",
      retryable: true,
      requestId: REQUEST_ID,
      details: null,
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(response.headers.get("vary")).toBe("Authorization, Cookie");
    const logged = log.mock.calls.flat().join("\n");
    for (const fragment of ["SELECT", "user_profiles", "verified_email", "a@b.com"]) {
      expect(text).not.toContain(fragment);
      expect(logged).not.toContain(fragment);
    }
    expect(text).not.toMatch(/\bat \S+:\d+/);
  });

  it.each([
    ["57014", Object.assign(new Error("m"), { code: "57014" })],
    ["ECONNREFUSED", new Error("m", { cause: { code: "ECONNREFUSED" } })],
  ])("logs the validated error code %s without returning it", async (code, error) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, text } = await render(error);
    expect(response.status).toBe(500);
    expect(log.mock.calls.flat().join("\n")).toContain(` code=${code} `);
    expect(text).not.toContain(code);
  });

  it.each([
    "SELECT secret",
    "postgres://user:password@host",
    "a@b.com",
    "57014\n",
    "X",
    "A".repeat(33),
    57014,
  ])("does not log the unsafe error code %j", async (code) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await render(Object.assign(new Error("m"), { code, cause: { code } }));
    // Stack frames carry the checkout path, which could contain any of these strings.
    const logged = log.mock.calls
      .flat()
      .join("\n")
      .split("\n")
      .filter((line) => !/^\s+at /.test(line))
      .join("\n");
    expect(logged).not.toContain("code=");
    expect(logged).not.toContain(String(code));
  });

  it.each(["code", "cause"])("still returns a sanitized 500 when the %s getter throws", async (property) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = Object.defineProperty(new Error("m"), property, {
      get() {
        throw new Error("getter");
      },
    });
    const { response, body } = await render(error);
    expect([response.status, body.code]).toEqual([500, "INTERNAL_ERROR"]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.flat().join("\n")).not.toContain("code=");
  });

  const zodErrorWith = (count: number) =>
    new z.ZodError(
      Array.from({ length: count }, (_, index) => ({
        code: "custom" as const,
        path: ["items", index],
        message: "bad",
      })),
    );
  const fieldIssues = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ field: `items.${index}`, code: "custom", message: "bad" }));

  it.each([1, MAX_VALIDATION_ISSUES])("keeps the exact details shape for %i Zod issues", (count) => {
    expect(fromZodError(zodErrorWith(count)).details).toStrictEqual({ fields: fieldIssues(count) });
  });

  it("caps Zod issues and reports the truncation", async () => {
    expect(MAX_VALIDATION_ISSUES).toBe(50);
    const { response, body } = await render(zodErrorWith(51));
    expect(response.status).toBe(422);
    expect(body.details).toStrictEqual({ fields: fieldIssues(50), truncated: true, totalIssues: 51 });
  });
});

const params = (query: string) => new URLSearchParams(query);

function thrown(work: () => unknown): AppError {
  try {
    work();
  } catch (error) {
    return error as AppError;
  }
  throw new Error("expected a validation error");
}

describe("T8: strict pagination", () => {
  it("applies defaults and accepts valid input and bounds", () => {
    expect(parsePaginationParams(params(""))).toEqual({ limit: 50, offset: 0 });
    expect(parsePaginationParams(params("limit=25&offset=50"))).toEqual({ limit: 25, offset: 50 });
    expect(parsePaginationParams(params("limit=1")).limit).toBe(1);
    expect(parsePaginationParams(params("limit=100")).limit).toBe(100);
  });

  it.each(["limit=0", "limit=101", "limit=-5", "limit=10.5", "limit=abc", "offset=-1", "offset=2.2"])(
    "rejects %s with 422 and never clamps",
    (query) => {
      const error = thrown(() => parsePaginationParams(params(query)));
      expect(error.status).toBe(422);
      expect(error.code).toBe("VALIDATION_ERROR");
      const field = query.split("=")[0];
      expect(error.details?.fields).toEqual([
        expect.objectContaining({ field, message: expect.stringContaining(field === "limit" ? "between 1 and 100" : "at least 0") }),
      ]);
    },
  );

  it("builds paginated responses", () => {
    expect(buildPaginatedResponse([1, 2], 5, { limit: 2, offset: 0 })).toEqual({
      items: [1, 2],
      pagination: { limit: 2, offset: 0, total: 5, hasMore: true },
    });
    expect(buildPaginatedResponse([5], 5, { limit: 2, offset: 4 }).pagination.hasMore).toBe(false);
  });

  it("parses search queries", () => {
    expect(parseSearchQuery(params(""))).toBeNull();
    expect(parseSearchQuery(params("q=%20%20"))).toBeNull();
    expect(parseSearchQuery(params("q=%20gin%20"))).toBe("gin");
    expect(parseSearchQuery(params(`q=${"a".repeat(200)}`))).toHaveLength(200);
    expect(thrown(() => parseSearchQuery(params(`q=${"a".repeat(201)}`))).status).toBe(422);
  });

  it("parses sort parameters against an allowlist", () => {
    const allowed = ["name", "rating"] as const;
    expect(parseSortParam(params(""), allowed, "name")).toBe("name");
    expect(parseSortParam(params("sort=rating"), allowed, "name")).toBe("rating");
    expect(thrown(() => parseSortParam(params("sort=id"), allowed, "name")).status).toBe(422);
  });
});

describe("T9: headers and cookies", () => {
  const rate = { "X-RateLimit-Limit": "10", "X-RateLimit-Remaining": "9" };

  it("builds API JSON headers", () => {
    expect(Object.fromEntries(buildApiJsonHeaders(REQUEST_ID, rate))).toEqual({
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      vary: "Authorization, Cookie",
      "x-ratelimit-limit": "10",
      "x-ratelimit-remaining": "9",
      "x-request-id": REQUEST_ID,
      "x-robots-tag": "noindex, nofollow",
    });
  });

  it("builds conditional JSON headers", () => {
    const headers = buildConditionalJsonHeaders(REQUEST_ID, '"v1"', rate);
    expect(Object.fromEntries(headers)).toEqual({
      "cache-control": "private, no-cache",
      "content-type": "application/json; charset=utf-8",
      etag: '"v1"',
      vary: "Authorization, Cookie",
      "x-ratelimit-limit": "10",
      "x-ratelimit-remaining": "9",
      "x-request-id": REQUEST_ID,
      "x-robots-tag": "noindex, nofollow",
    });
  });

  it("builds gated media headers for 200 and 304", () => {
    const ok = buildGatedMediaHeaders(REQUEST_ID, '"v1"', { byteSize: 12, rateLimitHeaders: rate });
    expect(Object.fromEntries(ok)).toEqual({
      "cache-control": "private, max-age=900, must-revalidate",
      "content-disposition": "inline",
      "content-length": "12",
      "content-type": "image/webp",
      etag: '"v1"',
      vary: "Cookie, Authorization",
      "x-content-type-options": "nosniff",
      "x-ratelimit-limit": "10",
      "x-ratelimit-remaining": "9",
      "x-request-id": REQUEST_ID,
      "x-robots-tag": "noindex, nofollow",
    });
    const notModified = buildGatedMediaHeaders(REQUEST_ID, '"v1"', { is304: true, byteSize: 12 });
    expect(Object.fromEntries(notModified)).toEqual({
      "cache-control": "private, max-age=900, must-revalidate",
      etag: '"v1"',
      vary: "Cookie, Authorization",
      "x-content-type-options": "nosniff",
      "x-request-id": REQUEST_ID,
      "x-robots-tag": "noindex, nofollow",
    });
  });

  it("builds entry redirect headers", () => {
    const headers = buildEntryRedirectHeaders(REQUEST_ID);
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("referrer-policy")).toBe("no-referrer");
    expect(headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("applies rate limit headers from resetUnixSeconds", () => {
    const headers = new Headers();
    applyRateLimitHeaders(headers, { limit: 60, remaining: -1, resetUnixSeconds: 1000.2, retryAfterSeconds: 0.4 });
    expect(Object.fromEntries(headers)).toEqual({
      "retry-after": "1",
      "x-ratelimit-limit": "60",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1001",
    });
  });

  const production = { APP_ENV: "production", APP_ORIGIN: "https://bar.example.test" };
  const development = { APP_ENV: "development", APP_ORIGIN: "http://localhost:3000" };

  it("serializes secure cookies, omitting Secure only for non-production localhost", () => {
    const set = serializeSetCookie("hb_identity", "abc", 60, production);
    expect(set).toBe("hb_identity=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure");
    expect(serializeSetCookie("hb_identity", "abc", 60, development)).toBe(
      "hb_identity=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=60",
    );
    expect(serializeClearCookie("hb_identity", production)).toMatch(
      /^hb_identity=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure$/,
    );
    expect(serializeClearCookie("hb_identity", development)).not.toContain("Secure");
    expect(shouldUseSecureCookies({ APP_ENV: "production", APP_ORIGIN: "http://localhost:3000" })).toBe(true);
    expect(shouldUseSecureCookies({ APP_ENV: "development", APP_ORIGIN: "http://localhost.evil.test" })).toBe(true);
  });

  it("rejects header-injecting cookie values", () => {
    expect(() => serializeSetCookie("hb_identity", "a;b", 60, production)).toThrow(TypeError);
  });

  it("preserves multiple Set-Cookie headers and parses cookies", () => {
    const headers = new Headers();
    appendSetCookie(headers, "a=1");
    appendSetCookie(headers, "b=2");
    expect(headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect([...parseCookies("a=1; b=2; a=3; junk")]).toEqual([["a", "1"], ["b", "2"]]);
    expect(parseCookies(null).size).toBe(0);
  });
});

describe("T10: static OpenAPI document", () => {
  it("is an OpenAPI 3.1.0 document with the shared components and no secrets", () => {
    vi.stubEnv("APP_SIGNING_SECRET", "openapi-secret-sentinel");
    vi.stubEnv("DATABASE_URL", "postgresql://u:openapi-db-sentinel@h/db");
    const document = buildOpenApiDocument();
    const json = JSON.stringify(document);
    expect(JSON.parse(json)).toEqual(document);
    expect(document.openapi).toBe("3.1.0");
    expect(document.info).toEqual({ title: "Home Bar API", version: "1.0.0" });
    const schemes = document.components?.securitySchemes as Record<string, unknown>;
    expect(schemes.BearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
    for (const [scheme, cookie] of [
      ["CoHostCookie", "hb_identity"],
      ["GuestPassCookie", "hb_guest_pass"],
      ["DisplaySessionCookie", "hb_display"],
    ] as const) {
      expect(schemes[scheme]).toEqual({ type: "apiKey", in: "cookie", name: cookie });
    }
    expect(Object.keys(document.components?.schemas ?? {})).toEqual(
      expect.arrayContaining(["ApiErrorEnvelope", "PaginationMeta"]),
    );
    expect(json).not.toContain("sentinel");
    expect(json).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
  });
});

describe("bounded validation messages and JSON bodies", () => {
  const post = (body: BodyInit, headers: Record<string, string> = { "content-type": "application/json" }) =>
    new Request("http://127.0.0.1/api", { method: "POST", headers, body, duplex: "half" } as RequestInit);

  it("truncates a message that echoes thousands of unrecognized keys", () => {
    const input = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`key${i}`, 1]));
    const result = z.strictObject({}).safeParse(input);
    const { fields } = fromZodError(result.error!).details as { fields: { message: string }[] };
    expect(fields).toHaveLength(1);
    expect(fields[0]!.message).toHaveLength(MAX_VALIDATION_MESSAGE_LENGTH);
    expect(fields[0]!.message.endsWith("…")).toBe(true);
  });

  const issueFields = (path: string[], message: string) => {
    const error = new z.ZodError([{ code: "custom", path, message }]);
    return (fromZodError(error).details as { fields: { field: string; message: string }[] }).fields;
  };

  it("never splits a surrogate pair when truncating", () => {
    const head = "x".repeat(MAX_VALIDATION_MESSAGE_LENGTH - 2);
    const [issue] = issueFields([], `${head}😀 tail`);
    expect(issue!.message).toBe(`${head}…`);
  });

  it("bounds the field path", () => {
    const [issue] = issueFields(["k".repeat(5000)], "bad");
    expect(issue!.field).toHaveLength(MAX_VALIDATION_MESSAGE_LENGTH);
  });

  it("rejects invalid UTF-8 with 400 and strips a BOM", async () => {
    await expect(readJsonBody(post(new Uint8Array([0x22, 0xff, 0x22])))).rejects.toMatchObject({ status: 400 });
    expect(await readJsonBody(post(new Uint8Array([0xef, 0xbb, 0xbf, 0x31])))).toBe(1);
  });

  it("parses JSON media types up to the limit", async () => {
    expect(await readJsonBody(post('{"a":1}'))).toEqual({ a: 1 });
    expect(await readJsonBody(post("[1]", { "content-type": "Application/Problem+JSON; charset=utf-8" }))).toEqual([1]);
    expect(await readJsonBody(post('"ab"'), { maxBytes: 4 })).toBe("ab");
  });

  it("rejects an oversized body with 413, with or without a truthful Content-Length", async () => {
    const tooLarge = { status: 413, code: "PAYLOAD_TOO_LARGE" };
    const big = JSON.stringify("x".repeat(DEFAULT_MAX_JSON_BODY_BYTES));
    await expect(readJsonBody(post(big))).rejects.toMatchObject(tooLarge);
    await expect(
      readJsonBody(post("{}", { "content-type": "application/json", "content-length": "999999999" })),
    ).rejects.toMatchObject(tooLarge);

    const cancel = vi.fn();
    const endless = new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1024)), cancel });
    await expect(readJsonBody(post(endless), { maxBytes: 4096 })).rejects.toMatchObject(tooLarge);
    expect(cancel).toHaveBeenCalled();
  });

  it("rejects other media types with 415 and malformed or empty JSON with 400", async () => {
    for (const headers of [{ "content-type": "text/plain" }, { "content-type": "application/jsonp" }]) {
      await expect(readJsonBody(post("{}", headers))).rejects.toMatchObject({ status: 415 });
    }
    for (const body of ["{", ""]) {
      await expect(readJsonBody(post(body))).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
    }
  });
});
