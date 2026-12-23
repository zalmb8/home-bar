import { validationError, type ValidationFieldIssue } from "./errors";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_SEARCH_LENGTH = 200;

function parseInteger(
  searchParams: URLSearchParams,
  field: "limit" | "offset",
  fallback: number,
  min: number,
  max: number,
  issues: ValidationFieldIssue[],
): number {
  const raw = searchParams.get(field);
  if (raw === null) return fallback;

  const bounds =
    max === Number.MAX_SAFE_INTEGER
      ? `${field} must be an integer of at least ${min}`
      : `${field} must be an integer between ${min} and ${max}`;
  const value = /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    issues.push({ field, code: "invalid_integer", message: bounds });
  } else if (value < min) {
    issues.push({ field, code: "too_small", message: bounds });
  } else if (value > max) {
    issues.push({ field, code: "too_big", message: bounds });
  }
  // Adding 0 turns "-0" into 0. An invalid value is never used: the caller throws.
  return value + 0;
}

/** Out-of-range input is rejected, never clamped. */
export function parsePaginationParams(
  searchParams: URLSearchParams,
  opts: { defaultLimit?: number; maxLimit?: number } = {},
): { limit: number; offset: number } {
  const { defaultLimit = DEFAULT_LIMIT, maxLimit = MAX_LIMIT } = opts;
  const issues: ValidationFieldIssue[] = [];
  const limit = parseInteger(searchParams, "limit", defaultLimit, 1, maxLimit, issues);
  const offset = parseInteger(searchParams, "offset", 0, 0, Number.MAX_SAFE_INTEGER, issues);
  if (issues.length > 0) throw validationError(issues);
  return { limit, offset };
}

export function buildPaginatedResponse<T>(
  items: T[],
  total: number,
  params: { limit: number; offset: number },
) {
  const { limit, offset } = params;
  return {
    items,
    pagination: { limit, offset, total, hasMore: offset + items.length < total },
  };
}

export function parseSearchQuery(searchParams: URLSearchParams): string | null {
  const query = searchParams.get("q")?.trim();
  if (!query) return null;
  // Counted in code points, as OpenAPI's maxLength does.
  if ([...query].length > MAX_SEARCH_LENGTH) {
    throw validationError([
      { field: "q", code: "too_big", message: `q must be at most ${MAX_SEARCH_LENGTH} characters` },
    ]);
  }
  return query;
}

export function parseSortParam<T extends string>(
  searchParams: URLSearchParams,
  allowlist: readonly T[],
  defaultSort: T,
): T {
  const raw = searchParams.get("sort");
  if (raw === null) return defaultSort;
  const match = allowlist.find((allowed) => allowed === raw);
  if (match === undefined) {
    throw validationError([
      { field: "sort", code: "invalid_value", message: `sort must be one of: ${allowlist.join(", ")}` },
    ]);
  }
  return match;
}
