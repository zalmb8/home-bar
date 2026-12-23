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
}

type ErrorDetails = Record<string, unknown>;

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
  constructor(fields: ValidationFieldIssue[]) {
    super({
      status: 422,
      code: "VALIDATION_ERROR",
      message: "Request validation failed.",
      details: { fields },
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

const retryAfterValue = (seconds: number) => String(Math.max(1, Math.ceil(seconds)));

export class ServiceUnavailableError extends AppError {
  constructor(
    message = "The service is temporarily unavailable.",
    retryAfterSeconds?: number,
    details?: ErrorDetails,
  ) {
    super({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message,
      details,
      headers:
        retryAfterSeconds === undefined
          ? undefined
          : { "Retry-After": retryAfterValue(retryAfterSeconds) },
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
  const merged = new Headers(headers);
  if (!merged.has("Retry-After")) merged.set("Retry-After", retryAfterValue(retryAfterSeconds));
  return new AppError({
    status: 429,
    code: "RATE_LIMITED",
    message: "Too many requests. Please retry later.",
    details: { retryAfterSeconds, bucket },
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
  return new ValidationError(
    zodError.issues.map(({ path, code, message }) => ({
      field: path.map(String).join("."),
      code,
      message,
    })),
  );
}

/**
 * Logs the error type and stack frames only. The message is left out because it can carry SQL,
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
  console.error(`[http] unhandled error requestId=${requestId} ${summary}`);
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
  return new Response(JSON.stringify(body), { status: appError.status, headers });
}

export function getRequestId(req: Request): string {
  const forwarded = req.headers.get("x-request-id");
  return forwarded && /^req_[A-Za-z0-9_-]{1,64}$/.test(forwarded)
    ? forwarded
    : `req_${crypto.randomUUID().replaceAll("-", "")}`;
}
