import { z } from "zod";
import { buildApiJsonHeaders } from "./headers";

const BAD_REQUEST_CODES = ["BAD_REQUEST"] as const;
const UNAUTHORIZED_CODES = [
  "AUTH_REQUIRED",
  "GUEST_PASS_EXPIRED",
  "GUEST_PASS_REVOKED",
  "COHOST_SESSION_EXPIRED",
  "GOOGLE_AUTH_REQUIRED",
  "DISPLAY_SESSION_INVALID",
  "DISPLAY_SESSION_REVOKED",
  "DISPLAY_SESSION_EXPIRED",
  "API_TOKEN_INVALID",
  "API_TOKEN_EXPIRED",
  "API_TOKEN_REVOKED",
  "HOUSE_CODE_INVALID",
  "ENTRY_TOKEN_INVALID",
  "PAIRING_CODE_INVALID",
] as const;
const FORBIDDEN_CODES = [
  "FORBIDDEN_COHOST_REQUIRED",
  "FORBIDDEN_NOT_OWNER",
  "FORBIDDEN_SCOPE",
  "PROMOTION_DISPLAY_REQUIRED",
  "API_TOKEN_INSUFFICIENT_SCOPE",
  "API_TOKEN_ACTION_FORBIDDEN",
] as const;
const CONFLICT_CODES = [
  "REFERENCE_CONFLICT",
  "DUPLICATE_RESOURCE",
  "IDEMPOTENCY_KEY_CONFLICT",
  "CONFIRMATION_REQUIRED",
  "CONFLICT",
] as const;

export const API_ERROR_CODES = [
  ...BAD_REQUEST_CODES, // 400
  ...UNAUTHORIZED_CODES, // 401
  ...FORBIDDEN_CODES, // 403
  "NOT_FOUND", // 404
  ...CONFLICT_CODES, // 409
  "PAYLOAD_TOO_LARGE", // 413
  "UNSUPPORTED_MEDIA_TYPE", // 415
  "VALIDATION_ERROR", // 422
  "RATE_LIMITED", // 429
  "INTERNAL_ERROR", // 500
  "SERVICE_UNAVAILABLE", // 503
  "GATEWAY_TIMEOUT", // 504
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiErrorEnvelope {
  error: {
    code: ApiErrorCode;
    message: string;
    retryable: boolean;
    requestId: string;
    details: Record<string, unknown> | null;
  };
}

export interface ValidationFieldIssue {
  field: string;
  code: string;
  message: string;
  /** The bounds of an `out_of_range` number (ADR-004 §1.6). */
  min?: number;
  max?: number;
}

type ErrorDetails = Record<string, unknown>;

/** The most field issues a Zod failure puts in a response. */
export const MAX_VALIDATION_ISSUES = 50;

/** The most characters one issue message holds: Zod echoes every unrecognized key into it. */
export const MAX_VALIDATION_MESSAGE_LENGTH = 512;

const boundedMessage = (message: string): string =>
  message.length > MAX_VALIDATION_MESSAGE_LENGTH
    ? // A cut between the halves of a surrogate pair drops the pair.
      `${message.slice(0, MAX_VALIDATION_MESSAGE_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
    : message;

export interface AppErrorOptions {
  status: number;
  code: ApiErrorCode;
  message: string;
  retryable?: boolean;
  details?: ErrorDetails | null;
  headers?: HeadersInit;
}

export class AppError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly retryable: boolean;
  readonly details: ErrorDetails | null;
  readonly headers?: HeadersInit;

  constructor(options: AppErrorOptions) {
    super(options.message);
    this.name = new.target.name;
    this.status = options.status;
    this.code = options.code;
    // A 4xx other than 429 is never retryable, whatever the caller asks for.
    const clientFault = options.status >= 400 && options.status < 500 && options.status !== 429;
    this.retryable =
      !clientFault && (options.retryable ?? (options.status === 429 || options.status >= 500));
    this.details = options.details ?? null;
    this.headers = options.headers;
  }
}

export class ValidationError extends AppError {
  constructor(
    fields: ValidationFieldIssue[],
    truncation?: { truncated: true; totalIssues: number },
  ) {
    super({
      status: 422,
      code: "VALIDATION_ERROR",
      message: "Request validation failed.",
      details: { fields, ...truncation },
    });
  }
}

export class NotFoundError extends AppError {
  constructor(message = "The requested resource was not found.") {
    super({ status: 404, code: "NOT_FOUND", message });
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message = "The request payload is too large.", details?: ErrorDetails) {
    super({ status: 413, code: "PAYLOAD_TOO_LARGE", message, details });
  }
}

export class UnsupportedMediaTypeError extends AppError {
  constructor(message = "The media type is not supported.", details?: ErrorDetails) {
    super({ status: 415, code: "UNSUPPORTED_MEDIA_TYPE", message, details });
  }
}

/** A whole number of seconds, at least 1, or undefined for NaN and the infinities. */
const retryAfterInteger = (seconds: number | undefined): number | undefined =>
  Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds as number)) : undefined;

export class ServiceUnavailableError extends AppError {
  constructor(
    message = "The service is temporarily unavailable.",
    retryAfterSeconds?: number,
    details?: ErrorDetails,
  ) {
    const retryAfter = retryAfterInteger(retryAfterSeconds);
    super({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message,
      details,
      headers: retryAfter === undefined ? undefined : { "Retry-After": String(retryAfter) },
    });
  }
}

export function badRequest(message: string, details?: ErrorDetails): AppError {
  return new AppError({ status: 400, code: "BAD_REQUEST", message, details });
}

export function csrfOriginMismatchError(): AppError {
  return badRequest("The request origin could not be verified.", {
    reason: "csrf_origin_mismatch",
  });
}

export function validationError(fields: ValidationFieldIssue[]): ValidationError {
  return new ValidationError(fields);
}

export function unauthorized(
  code: (typeof UNAUTHORIZED_CODES)[number],
  message = "Authentication is required.",
): AppError {
  return new AppError({ status: 401, code, message });
}

export function forbidden(
  code: (typeof FORBIDDEN_CODES)[number],
  message = "You do not have permission to perform this action.",
  details?: ErrorDetails,
): AppError {
  return new AppError({ status: 403, code, message, details });
}

export function notFound(message?: string): NotFoundError {
  return new NotFoundError(message);
}

export function conflict(
  code: (typeof CONFLICT_CODES)[number],
  message: string,
  details?: ErrorDetails,
): AppError {
  return new AppError({ status: 409, code, message, details });
}

export function payloadTooLarge(message?: string, details?: ErrorDetails): PayloadTooLargeError {
  return new PayloadTooLargeError(message, details);
}

export function unsupportedMediaType(
  message?: string,
  details?: ErrorDetails,
): UnsupportedMediaTypeError {
  return new UnsupportedMediaTypeError(message, details);
}

export function rateLimited(
  retryAfterSeconds: number,
  bucket: string,
  headers?: HeadersInit,
): AppError {
  // One value for both the header and the body, so clients cannot see them disagree.
  const retryAfter = retryAfterInteger(retryAfterSeconds) ?? 1;
  const merged = new Headers(headers);
  merged.set("Retry-After", String(retryAfter));
  return new AppError({
    status: 429,
    code: "RATE_LIMITED",
    message: "Too many requests. Please retry later.",
    details: { retryAfterSeconds: retryAfter, bucket },
    headers: merged,
  });
}

export function serviceUnavailable(
  retryAfterSeconds?: number,
  details?: ErrorDetails,
): ServiceUnavailableError {
  return new ServiceUnavailableError(undefined, retryAfterSeconds, details);
}

export function internalError(): AppError {
  return new AppError({
    status: 500,
    code: "INTERNAL_ERROR",
    message: "An unexpected server error occurred.",
  });
}

export function fromZodError(zodError: z.core.$ZodError): ValidationError {
  const totalIssues = zodError.issues.length;
  return new ValidationError(
    zodError.issues.slice(0, MAX_VALIDATION_ISSUES).map(({ path, code, message }) => ({
      field: boundedMessage(path.map(String).join(".")),
      code,
      message: boundedMessage(message),
    })),
    totalIssues > MAX_VALIDATION_ISSUES ? { truncated: true, totalIssues } : undefined,
  );
}

/** For hand-written body parsers: the `z.strictObject` rule, bounded like `fromZodError`. */
export function rejectUnknownKeys(body: object, allowed: readonly string[]): void {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length === 0) return;
  throw new ValidationError(
    unknown.slice(0, MAX_VALIDATION_ISSUES).map((key) => ({
      field: boundedMessage(key),
      code: "unrecognized_keys",
      message: "Unrecognized field",
    })),
    unknown.length > MAX_VALIDATION_ISSUES ? { truncated: true, totalIssues: unknown.length } : undefined,
  );
}

/** SQLSTATE or errno-style codes only, so free text can never reach the log through `code`. */
const LOGGABLE_ERROR_CODE = /^[0-9A-Z_]{2,32}$/;

/** pg and pg-pool raise these client-side with no `code`. Exact matches only; the label is logged. */
const UNCODED_PG_LABELS = new Map([
  ["Query read timeout", "PG_QUERY_READ_TIMEOUT"],
  ["timeout exceeded when trying to connect", "PG_POOL_CONNECT_TIMEOUT"],
  ["Connection terminated due to connection timeout", "PG_CONNECT_TIMEOUT"],
  ["Connection terminated unexpectedly", "PG_CONNECTION_TERMINATED"],
  ["Connection terminated", "PG_CONNECTION_TERMINATED"],
  ["Client has encountered a connection error and is not queryable", "PG_NOT_QUERYABLE"],
]);

/** The only thing about an error that may be logged besides its type: a validated code or a fixed label. */
export function loggableErrorCode(err: unknown): string | undefined {
  try {
    const error = err as { code?: unknown; message?: unknown; cause?: { code?: unknown; message?: unknown } | null };
    const chain = [error, error?.cause];
    const code = chain
      .map((link) => link?.code)
      .find((value): value is string => typeof value === "string" && LOGGABLE_ERROR_CODE.test(value));
    return code ?? chain.map((link) => UNCODED_PG_LABELS.get(link?.message as string)).find(Boolean);
  } catch {
    // A throwing getter must not stop the sanitized 500.
    return undefined;
  }
}

/**
 * Logs the error type, a validated error code and stack frames only. The message is left out because it can carry SQL,
 * emails or tokens, and server logs are held to the same no-secrets rule as responses.
 */
function logUnexpected(err: unknown, requestId: string): void {
  let summary: string = typeof err;
  if (err instanceof Error) {
    const stack = err.stack ?? "";
    const at = stack.indexOf(err.message);
    const frames = (at < 0 ? "" : stack.slice(at + err.message.length))
      .split("\n")
      .filter((line) => /^\s+at /.test(line));
    summary = [err.name, ...frames].join("\n");
  }
  const code = loggableErrorCode(err);
  const codeField = code === undefined ? "" : ` code=${code}`;
  console.error(`[http] unhandled error requestId=${requestId}${codeField} ${summary}`);
}

export function toErrorResponse(
  err: unknown,
  requestId: string,
  extraHeaders?: HeadersInit,
): Response {
  let appError: AppError;
  if (err instanceof AppError) {
    appError = err;
  } else if (err instanceof z.core.$ZodError) {
    appError = fromZodError(err);
  } else {
    logUnexpected(err, requestId);
    appError = internalError();
  }

  const headers = buildApiJsonHeaders(requestId);
  const mandatory = new Set(headers.keys());
  for (const source of [appError.headers, extraHeaders]) {
    for (const [name, value] of new Headers(source)) {
      if (name === "set-cookie") headers.append(name, value);
      else if (!mandatory.has(name)) headers.set(name, value);
    }
  }

  const body: ApiErrorEnvelope = {
    error: {
      code: appError.code,
      message: appError.message,
      retryable: appError.retryable,
      requestId,
      details: appError.details,
    },
  };
  let json: string;
  try {
    json = JSON.stringify(body);
  } catch (serializationError) {
    // Unserializable details (BigInt, cycle). internalError() has none, so this cannot recurse.
    logUnexpected(serializationError, requestId);
    return toErrorResponse(internalError(), requestId, extraHeaders);
  }
  return new Response(json, { status: appError.status, headers });
}

export function getRequestId(req: Request): string {
  const forwarded = req.headers.get("x-request-id");
  return forwarded && /^req_[A-Za-z0-9_-]{1,64}$/.test(forwarded)
    ? forwarded
    : `req_${crypto.randomUUID().replaceAll("-", "")}`;
}
