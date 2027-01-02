// CMP-001 hybrid rate limiting and write throttling (ADR-004 §3, CTR-002). Security-critical
// brute-force buckets live in PostgreSQL and fail closed; steady-state quotas live in a bounded
// in-process map; timestamp writes are throttled and best-effort.
import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";

import { getDb } from "@/db";
import { apiTokens, promotionDisplaySessions, rateLimitBuckets, userSessions } from "@/db/schema/access";
import { getEnv } from "@/env";
import { type AppError, loggableErrorCode, serviceUnavailable } from "@/lib/http/errors";
import { applyRateLimitHeaders, buildEntryRedirectHeaders } from "@/lib/http/headers";

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetUnixSeconds: number;
  retryAfterSeconds: number;
  bucket: string;
}

/** Error type and SQLSTATE/errno only: driver messages can carry SQL and parameters. */
export function logDbWarning(event: string, err: unknown, requestId?: string): void {
  const error = err as { name?: string } | null;
  console.warn(
    JSON.stringify({
      level: "warn",
      event,
      requestId: requestId ?? null,
      error: error?.name ?? typeof err,
      code: loggableErrorCode(err) ?? null,
    }),
  );
}

/** Names the cause of a deliberate 503, which the response body does not. */
export function failClosed(code: string, requestId?: string, retryAfterSeconds?: number): AppError {
  logDbWarning("request_failed_closed", { name: "FailClosed", code }, requestId);
  return serviceUnavailable(retryAfterSeconds);
}

// Trusted client IP.

/**
 * One client can hold a whole IPv6 /64, so its addresses share one key. An IPv4-mapped address keys as
 * its IPv4 address: those all sit in the same /64, and unrelated clients must not share a lockout.
 */
function rateLimitAddress(ip: string): string {
  if (!isIPv6(ip)) return ip;
  // The URL parser canonicalizes case, zeros and dotted tails, but rejects a zone ID.
  const address = new URL(`http://[${ip.split("%", 1)[0]}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(address);
  if (mapped) {
    return mapped
      .slice(1)
      .map((group) => parseInt(group, 16))
      .flatMap((group) => [group >> 8, group & 255])
      .join(".");
  }
  const [head = [], tail = []] = address.split("::").map((half) => (half ? half.split(":") : []));
  const zeros = Array<string>(8 - head.length - tail.length).fill("0");
  return `${[...head, ...zeros, ...tail].slice(0, 4).join(":")}::/64`;
}

/**
 * The client address for rate-limit keys, with IPv6 reduced to its /64. The rightmost entry is the one
 * our single trusted proxy appended; earlier ones are client input.
 */
export function extractClientIp(headers: Headers, requestId?: string): string {
  const name = getEnv().TRUSTED_PROXY_IP_HEADER;
  const ip = name
    ? headers
        .get(name)
        ?.split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
        .at(-1)
    : undefined;
  if (!ip) {
    if (process.env.NODE_ENV === "production") throw failClosed("TRUSTED_PROXY_IP_MISSING", requestId);
    return "unknown-peer";
  }
  // bucket_key is varchar(160): an oversized value is digested so it can neither overflow nor collide.
  return ip.length <= 64 ? rateLimitAddress(ip) : createHash("sha256").update(ip).digest("hex");
}

// PostgreSQL brute-force buckets.

const PRUNE_AFTER_MS = 3_600_000;

interface BucketRow {
  count: number;
  windowStart: Date;
  blockedUntil: Date | null;
}

function dbDecision(bucketKey: string, limit: number, windowSeconds: number, row: BucketRow | undefined, now: Date) {
  const windowEndMs = row ? row.windowStart.getTime() + windowSeconds * 1000 : 0;
  const live = row !== undefined && windowEndMs > now.getTime();
  const resetMs = live ? windowEndMs : now.getTime() + windowSeconds * 1000;
  const blocked = row?.blockedUntil != null && row.blockedUntil.getTime() > now.getTime();
  return {
    allowed: !blocked,
    limit,
    remaining: blocked ? 0 : Math.max(0, limit - (live ? row.count : 0)),
    resetUnixSeconds: Math.ceil((blocked ? row.blockedUntil!.getTime() : resetMs) / 1000),
    retryAfterSeconds: blocked ? Math.max(1, Math.ceil((row.blockedUntil!.getTime() - now.getTime()) / 1000)) : 0,
    bucket: bucketKey.split(":", 1)[0]!,
  } satisfies RateLimitDecision;
}

/** Read-only. `allowed: false` means the caller answers 429 before evaluating the request. */
export async function checkDbBucket(
  bucketKey: string,
  limit: number,
  windowSeconds: number,
  now = new Date(),
): Promise<RateLimitDecision> {
  try {
    const [row] = await getDb().select().from(rateLimitBuckets).where(eq(rateLimitBuckets.bucketKey, bucketKey));
    return dbDecision(bucketKey, limit, windowSeconds, row, now);
  } catch (err) {
    logDbWarning("rate_limit_check_failed", err);
    throw serviceUnavailable();
  }
}

/** Atomically counts one failure (or one counted request) in the current window. */
export async function recordDbBucketFailure(
  bucketKey: string,
  limit: number,
  windowSeconds: number,
  now = new Date(),
): Promise<RateLimitDecision> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const window = sql`make_interval(secs => ${windowSeconds}::double precision)`;
  const expired = sql`${rateLimitBuckets.windowStart} + ${window} <= ${at}`;
  const nextCount = sql`CASE WHEN ${expired} THEN 1 ELSE ${rateLimitBuckets.count} + 1 END`;
  const nextStart = sql`CASE WHEN ${expired} THEN ${at} ELSE ${rateLimitBuckets.windowStart} END`;
  let row: BucketRow | undefined;
  try {
    [row] = await getDb()
      .insert(rateLimitBuckets)
      .values({
        bucketKey,
        count: 1,
        windowStart: now,
        blockedUntil: limit <= 1 ? new Date(now.getTime() + windowSeconds * 1000) : null,
      })
      .onConflictDoUpdate({
        target: rateLimitBuckets.bucketKey,
        set: {
          count: nextCount,
          windowStart: nextStart,
          blockedUntil: sql`CASE WHEN (${nextCount}) >= ${limit}::int THEN (${nextStart}) + ${window} END`,
        },
      })
      .returning();
  } catch (err) {
    logDbWarning("rate_limit_record_failed", err);
    throw serviceUnavailable();
  }
  try {
    await getDb()
      .delete(rateLimitBuckets)
      .where(
        and(
          lt(rateLimitBuckets.windowStart, new Date(now.getTime() - PRUNE_AFTER_MS)),
          or(isNull(rateLimitBuckets.blockedUntil), lt(rateLimitBuckets.blockedUntil, now)),
        ),
      );
  } catch (err) {
    logDbWarning("rate_limit_prune_failed", err);
  }
  return dbDecision(bucketKey, limit, windowSeconds, row, now);
}

// In-process token buckets.

export const LRU_MAX_KEYS = 10_000;

const QUOTAS = {
  api_read: { limit: 120, windowSeconds: 60, burst: 30 },
  api_mutation: { limit: 30, windowSeconds: 60, burst: 10 },
  // Browser Review writes, per signed-in user.
  review_mutation: { limit: 30, windowSeconds: 60, burst: 10 },
  photo_upload: { limit: 10, windowSeconds: 60, burst: 10 },
  promotion_checkin: { limit: 10, windowSeconds: 60, burst: 10 },
  pairing_claim: { limit: 30, windowSeconds: 60, burst: 30 },
  // Unauthenticated House Code gate images, per address.
  gate_preview_media: { limit: 60, windowSeconds: 60, burst: 30 },
  admin_export: { limit: 2, windowSeconds: 900, burst: 2 },
  // Each sign-in takes one of each. The allowance covers a household signing in from one address.
  oidc_start: { limit: 30, windowSeconds: 60, burst: 30 },
  oidc_callback: { limit: 30, windowSeconds: 60, burst: 30 },
} as const;

export type LruBucket = keyof typeof QUOTAS;

const buckets = new Map<string, { tokens: number; updatedMs: number }>();

/** Map insertion order is the recency order, so the first key is the least recently used. */
function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > LRU_MAX_KEYS) map.delete(map.keys().next().value!);
}

function lruQuota(bucket: LruBucket, key: string, consume: boolean): RateLimitDecision {
  const { limit, windowSeconds, burst } = QUOTAS[bucket];
  const perMs = limit / (windowSeconds * 1000);
  const now = Date.now();
  const id = `${bucket}:${key}`;
  const state = buckets.get(id);
  let tokens = state ? Math.min(burst, state.tokens + Math.max(0, now - state.updatedMs) * perMs) : burst;
  const allowed = tokens >= 1;
  if (consume) {
    if (allowed) tokens -= 1;
    setBounded(buckets, id, { tokens, updatedMs: now });
  }
  return {
    allowed,
    limit,
    remaining: Math.floor(tokens),
    resetUnixSeconds: Math.ceil((now + (burst - tokens) / perMs) / 1000),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)),
    bucket,
  };
}

export const peekLruQuota = (bucket: LruBucket, key: string): RateLimitDecision => lruQuota(bucket, key, false);
export const consumeLruQuota = (bucket: LruBucket, key: string): RateLimitDecision => lruQuota(bucket, key, true);
export const lruSizeForTest = (): number => buckets.size;

export function rateLimitHeadersFor(decision: RateLimitDecision): Record<string, string> {
  const headers = new Headers();
  applyRateLimitHeaders(headers, {
    limit: decision.limit,
    remaining: decision.allowed ? decision.remaining : 0,
    resetUnixSeconds: decision.resetUnixSeconds,
  });
  return Object.fromEntries(
    ["X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset"].map((name) => [name, headers.get(name)!]),
  );
}

/**
 * The per-address quota of an unauthenticated sign-in route, taken before any outbound provider call.
 * Returns the refusal to send, or null to proceed. A plain response, because a redirect back into the
 * sign-in routes could loop.
 */
export function refuseOidcRequest(
  bucket: "oidc_start" | "oidc_callback",
  request: Request,
  requestId: string,
): Response | null {
  const headers = buildEntryRedirectHeaders(requestId);
  let ip: string;
  try {
    ip = extractClientIp(request.headers, requestId);
  } catch {
    return new Response("Sign-in is unavailable. Please try again later.", { status: 503, headers });
  }
  const decision = consumeLruQuota(bucket, ip);
  if (decision.allowed) return null;
  applyRateLimitHeaders(headers, decision);
  return new Response("Too many sign-in attempts. Please wait a moment and try again.", { status: 429, headers });
}

// Throttled timestamp writes. The SQL guard holds across restarts; the map only saves round-trips.

const lastPersistedMs = new Map<string, number>();
const pending = new Set<Promise<void>>();

function throttledWrite(
  key: string,
  currentAt: Date | null,
  now: Date,
  intervalMs: number,
  requestId: string | undefined,
  write: (threshold: Date) => Promise<unknown>,
): Promise<void> {
  const known = Math.max(currentAt?.getTime() ?? -Infinity, lastPersistedMs.get(key) ?? -Infinity);
  if (now.getTime() - known < intervalMs) return Promise.resolve();
  setBounded(lastPersistedMs, key, now.getTime());
  const task = (async () => {
    try {
      await write(new Date(now.getTime() - intervalMs));
    } catch (err) {
      lastPersistedMs.delete(key);
      logDbWarning("throttled_timestamp_write_failed", err, requestId);
    }
  })();
  pending.add(task);
  void task.finally(() => pending.delete(task));
  return task;
}

/** Never rejects; callers need not await it. */
export function touchApiTokenLastUsed(id: string, currentLastUsedAt: Date | null, now: Date, requestId?: string) {
  return throttledWrite(`token:${id}`, currentLastUsedAt, now, 300_000, requestId, (threshold) =>
    getDb()
      .update(apiTokens)
      .set({ lastUsedAt: now })
      .where(and(eq(apiTokens.id, id), or(isNull(apiTokens.lastUsedAt), lt(apiTokens.lastUsedAt, threshold)))),
  );
}

export function touchUserSessionLastSeen(id: string, currentLastSeenAt: Date, now: Date, requestId?: string) {
  return throttledWrite(`session:${id}`, currentLastSeenAt, now, 900_000, requestId, (threshold) =>
    getDb()
      .update(userSessions)
      .set({ lastSeenAt: now })
      .where(and(eq(userSessions.id, id), lt(userSessions.lastSeenAt, threshold))),
  );
}

export function touchDisplayLastCheckIn(id: string, currentLastCheckInAt: Date | null, now: Date, requestId?: string) {
  return throttledWrite(`display:${id}`, currentLastCheckInAt, now, 900_000, requestId, (threshold) =>
    getDb()
      .update(promotionDisplaySessions)
      .set({ lastCheckInAt: now })
      .where(
        and(
          eq(promotionDisplaySessions.id, id),
          or(isNull(promotionDisplaySessions.lastCheckInAt), lt(promotionDisplaySessions.lastCheckInAt, threshold)),
        ),
      ),
  );
}

export async function flushThrottledWritesForTest(): Promise<void> {
  await Promise.all(pending);
}

/** Simulates a process restart: every in-process quota and throttle memory is dropped. */
export function resetRateLimitStateForTest(): void {
  buckets.clear();
  lastPersistedMs.clear();
}
