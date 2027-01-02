// CMP-001 default-deny authentication and authorization (CTR-002, ADR-002).
import { eq } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "@/db";
import { apiTokens, guestAccessPolicy, promotionDisplaySessions, userProfiles, userSessions } from "@/db/schema/access";
import { getEnv } from "@/env";
import {
  COOKIE_DISPLAY,
  COOKIE_GUEST_PASS,
  COOKIE_IDENTITY,
  COOKIE_PAIR_POLL,
  parseCookies,
  serializeClearCookie,
} from "@/lib/http/cookies";
import {
  AppError,
  csrfOriginMismatchError,
  forbidden,
  getRequestId,
  rateLimited,
  serviceUnavailable,
  toErrorResponse,
  unauthorized,
} from "@/lib/http/errors";
import { buildEntryRedirectHeaders, toIsoUtcSeconds } from "@/lib/http/headers";
import { isValidApiTokenFormat, sha256Bytes, verifyGuestPassToken } from "./crypto";
import { isDisplayExpired } from "./display-lifetime";
import {
  checkDbBucket,
  consumeLruQuota,
  extractClientIp,
  failClosed,
  logDbWarning,
  peekLruQuota,
  rateLimitHeadersFor,
  recordDbBucketFailure,
  touchApiTokenLastUsed,
  touchDisplayLastCheckIn,
  touchUserSessionLastSeen,
  type LruBucket,
  type RateLimitDecision,
} from "./rate-limit";
import type { ApiTokenScope, AuthContext, AuthResult, PrincipalType, RoutePolicy } from "./types";

const DAY_MS = 86_400_000;
const SESSION_MAX_MS = 14 * DAY_MS;
const SESSION_IDLE_MS = 7 * DAY_MS;
const TOK401_LIMIT = 20;
const TOK401_WINDOW_SECONDS = 900;
const SCOPE_RANK: Record<ApiTokenScope, number> = { read: 1, write: 2, admin: 3 };
const scopeSchema = z.enum(["read", "write", "admin"]);
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// "Bearer" alone counts: header trimming must never turn an empty token into a cookie request.
const BEARER = /^bearer(?:\s|$)/i;

interface Attempt {
  request: Request;
  policy: RoutePolicy;
  requestId: string;
  now: Date;
  cookies: Map<string, string>;
  setCookieHeaders: string[];
}

function context(attempt: Attempt, principalType: PrincipalType, extra: Partial<AuthContext> = {}): AuthContext {
  return {
    principalType,
    userProfileId: null,
    userSessionId: null,
    displayName: null,
    isCoHost: false,
    hasGuestAccess: false,
    guestPassEpoch: null,
    guestPassExpiresAt: null,
    displaySessionId: null,
    apiTokenId: null,
    apiTokenScope: null,
    requestId: attempt.requestId,
    setCookieHeaders: attempt.setCookieHeaders,
    rateLimitHeaders: {},
    ...extra,
  };
}

const clearCookie = (attempt: Attempt, name: string) =>
  attempt.setCookieHeaders.push(serializeClearCookie(name, getEnv()));

const limited = (decision: RateLimitDecision) =>
  rateLimited(decision.retryAfterSeconds, decision.bucket, rateLimitHeadersFor(decision));

/** Every key must have quota before any is charged. Reports the tightest decision. */
function enforceQuota(bucket: LruBucket, keys: string[]): Record<string, string> {
  for (const key of keys) {
    const peeked = peekLruQuota(bucket, key);
    if (!peeked.allowed) throw limited(peeked);
  }
  const [tightest] = keys.map((key) => consumeLruQuota(bucket, key)).sort((a, b) => a.remaining - b.remaining);
  return rateLimitHeadersFor(tightest!);
}

/** Applies the route bucket only to the browser principals the quota table assigns it to. */
function browserQuota(attempt: Attempt, auth: AuthContext): AuthContext {
  const bucket = attempt.policy.rateLimitBucket;
  if (bucket === "photo_upload" && auth.principalType === "COHOST_BROWSER") {
    auth.rateLimitHeaders = enforceQuota(bucket, [auth.userProfileId!]);
  } else if (
    bucket === "review_mutation" &&
    // Not GUEST_PASS: the handler refuses it, and it has no user to charge.
    (auth.principalType === "COHOST_BROWSER" || auth.principalType === "BAR_GUEST_AUTH_UNLOCKED") &&
    auth.userProfileId
  ) {
    auth.rateLimitHeaders = enforceQuota(bucket, [auth.userProfileId]);
  } else if (bucket === "promotion_checkin" && auth.principalType === "DISPLAY_SESSION") {
    auth.rateLimitHeaders = enforceQuota(bucket, [auth.displaySessionId!]);
  } else if (bucket === "pairing_claim") {
    const keys = [`ip:${extractClientIp(attempt.request.headers, attempt.requestId)}`];
    const pollSecret = attempt.cookies.get(COOKIE_PAIR_POLL);
    if (pollSecret) keys.push(`poll:${sha256Bytes(pollSecret).toString("hex").slice(0, 16)}`);
    auth.rateLimitHeaders = enforceQuota(bucket, keys);
  } else if (bucket === "gate_preview_media") {
    // Every admitted browser principal: the route is open to anonymous callers.
    const ip = extractClientIp(attempt.request.headers, attempt.requestId);
    auth.rateLimitHeaders = enforceQuota(bucket, [`ip:${ip}`]);
  }
  return auth;
}

async function authenticateApiToken(attempt: Attempt, authorization: string, smuggled: boolean): Promise<AuthContext> {
  const { request, policy, now, requestId } = attempt;
  const bucketKey = `tok401:${extractClientIp(request.headers, requestId)}`;
  const lockout = await checkDbBucket(bucketKey, TOK401_LIMIT, TOK401_WINDOW_SECONDS, now);
  if (!lockout.allowed) throw limited(lockout);

  const reject = async (code: "API_TOKEN_INVALID" | "API_TOKEN_REVOKED" | "API_TOKEN_EXPIRED") => {
    await recordDbBucketFailure(bucketKey, TOK401_LIMIT, TOK401_WINDOW_SECONDS, now);
    return unauthorized(code);
  };

  const rawToken = authorization.slice("bearer".length).trim();
  if (smuggled || !isValidApiTokenFormat(rawToken)) throw await reject("API_TOKEN_INVALID");
  const [token] = await getDb().select().from(apiTokens).where(eq(apiTokens.tokenHash, sha256Bytes(rawToken)));
  if (!token) throw await reject("API_TOKEN_INVALID");
  if (token.revokedAt !== null || token.deploymentGen !== getEnv().API_TOKEN_GENERATION) {
    throw await reject("API_TOKEN_REVOKED");
  }
  if (now >= token.expiresAt) throw await reject("API_TOKEN_EXPIRED");

  if (policy.hardBanReason !== undefined || !(policy.allowedPrincipals as readonly PrincipalType[] | undefined)?.includes("API_TOKEN")) {
    throw forbidden("API_TOKEN_ACTION_FORBIDDEN", "API Tokens cannot perform this action.", {
      reason: policy.hardBanReason ?? "api_token_not_allowed",
    });
  }
  const scope = scopeSchema.safeParse(token.scope);
  if (!scope.success) throw failClosed("API_TOKEN_SCOPE_INVALID", requestId);
  // The type requires it; a policy built around the type must not admit a `read` token by omission.
  const required = policy.requiredApiTokenScope;
  if (!required || !Object.hasOwn(SCOPE_RANK, required)) {
    console.warn(JSON.stringify({ level: "warn", event: "api_token_route_policy_missing_scope", requestId }));
    throw serviceUnavailable();
  }
  if (SCOPE_RANK[scope.data] < SCOPE_RANK[required]) {
    throw forbidden("API_TOKEN_INSUFFICIENT_SCOPE", "The API Token scope is insufficient.", {
      requiredScope: required,
      actualScope: scope.data,
    });
  }

  const named = policy.rateLimitBucket;
  const bucket: LruBucket =
    named === "api_read" || named === "api_mutation" || named === "photo_upload"
      ? named
      : request.method === "GET" || request.method === "HEAD"
        ? "api_read"
        : "api_mutation";
  const rateLimitHeaders = enforceQuota(bucket, [token.id]);
  void touchApiTokenLastUsed(token.id, token.lastUsedAt, now, requestId);

  return context(attempt, "API_TOKEN", {
    apiTokenId: token.id,
    apiTokenScope: scope.data,
    displayName: token.label,
    hasGuestAccess: true,
    rateLimitHeaders,
  });
}

function assertSameOrigin({ request, cookies }: Attempt): void {
  if (!MUTATING.has(request.method)) return;
  const origin = request.headers.get("origin");
  const cookieBearing = [COOKIE_IDENTITY, COOKIE_GUEST_PASS, COOKIE_DISPLAY, COOKIE_PAIR_POLL].some((name) =>
    cookies.has(name),
  );
  if (!cookieBearing && origin === null) return;
  let source = origin;
  if (source === null) {
    const referer = request.headers.get("referer");
    source = referer && URL.canParse(referer) ? new URL(referer).origin : null;
  }
  if (source !== new URL(getEnv().APP_ORIGIN).origin) throw csrfOriginMismatchError();
}

/** Validates `hb_display`; every rejection also clears the cookie. */
async function readDisplaySession(attempt: Attempt, raw: string) {
  const [display] = await getDb()
    .select()
    .from(promotionDisplaySessions)
    .where(eq(promotionDisplaySessions.tokenHash, sha256Bytes(raw)));
  const code = !display
    ? "DISPLAY_SESSION_INVALID"
    : display.revokedAt !== null
      ? "DISPLAY_SESSION_REVOKED"
      : isDisplayExpired(display, attempt.now)
        ? "DISPLAY_SESSION_EXPIRED"
        : null;
  if (code) {
    clearCookie(attempt, COOKIE_DISPLAY);
    throw unauthorized(code);
  }
  return display!;
}

function acceptDisplay(attempt: Attempt, display: Awaited<ReturnType<typeof readDisplaySession>>): AuthContext {
  if (!attempt.policy.allowedPrincipals.includes("DISPLAY_SESSION")) throw forbidden("FORBIDDEN_SCOPE");
  const auth = browserQuota(attempt, context(attempt, "DISPLAY_SESSION", { displaySessionId: display.id }));
  if (attempt.policy.isCheckIn === true) {
    void touchDisplayLastCheckIn(display.id, display.lastCheckInAt, attempt.now, attempt.requestId);
  }
  return auth;
}

/** Whether a stored sign-in session still counts. Writes that re-check a session use this too. */
export function isUserSessionLive(
  session: Pick<typeof userSessions.$inferSelect, "revokedAt" | "expiresAt" | "createdAt" | "lastSeenAt" | "deploymentGen">,
  now: Date,
): boolean {
  const time = now.getTime();
  return (
    session.revokedAt === null &&
    time < session.expiresAt.getTime() &&
    time - session.createdAt.getTime() < SESSION_MAX_MS &&
    time - session.lastSeenAt.getTime() <= SESSION_IDLE_MS &&
    session.deploymentGen === getEnv().COHOST_SESSION_GENERATION
  );
}

async function readIdentity(attempt: Attempt, raw: string) {
  const [row] = await getDb()
    .select({
      sessionId: userSessions.id,
      userProfileId: userSessions.userProfileId,
      deploymentGen: userSessions.deploymentGen,
      createdAt: userSessions.createdAt,
      expiresAt: userSessions.expiresAt,
      lastSeenAt: userSessions.lastSeenAt,
      revokedAt: userSessions.revokedAt,
      displayName: userProfiles.displayName,
      verifiedEmail: userProfiles.verifiedEmail,
    })
    .from(userSessions)
    .innerJoin(userProfiles, eq(userProfiles.id, userSessions.userProfileId))
    .where(eq(userSessions.tokenHash, sha256Bytes(raw)));
  if (row === undefined || !isUserSessionLive(row, attempt.now)) return null;
  void touchUserSessionLastSeen(row.sessionId, row.lastSeenAt, attempt.now, attempt.requestId);
  return {
    sessionId: row.sessionId,
    userProfileId: row.userProfileId,
    displayName: row.displayName,
    isCoHost: row.verifiedEmail !== null && getEnv().COHOST_ALLOWLIST.has(row.verifiedEmail),
  };
}

async function readGuestPass(attempt: Attempt, raw: string) {
  // Read on every request: rotating the House Code must take effect at once.
  const [policy] = await getDb()
    .select({ accessEpoch: guestAccessPolicy.accessEpoch })
    .from(guestAccessPolicy)
    .where(eq(guestAccessPolicy.id, 1));
  if (!policy) throw failClosed("GUEST_ACCESS_POLICY_MISSING", attempt.requestId);
  return verifyGuestPassToken(raw, policy.accessEpoch, Math.floor(attempt.now.getTime() / 1000));
}

/** Validates the Co-Host and Guest cookies, clearing each stale one. */
async function readBrowserCookies(attempt: Attempt) {
  const { cookies } = attempt;
  const rawIdentity = cookies.get(COOKIE_IDENTITY);
  const identity = rawIdentity === undefined ? null : await readIdentity(attempt, rawIdentity);
  const staleIdentity = rawIdentity !== undefined && identity === null;
  if (staleIdentity) clearCookie(attempt, COOKIE_IDENTITY);

  const rawPass = cookies.get(COOKIE_GUEST_PASS);
  const pass = rawPass === undefined ? null : await readGuestPass(attempt, rawPass);
  const guest = pass?.valid ? pass.payload : null;
  let staleGuestCode: "GUEST_PASS_EXPIRED" | "GUEST_PASS_REVOKED" | null = null;
  if (pass && !pass.valid) {
    clearCookie(attempt, COOKIE_GUEST_PASS);
    if (pass.reason === "expired") staleGuestCode = "GUEST_PASS_EXPIRED";
    if (pass.reason === "epoch_mismatch") staleGuestCode = "GUEST_PASS_REVOKED";
  }
  return { identity, staleIdentity, guest, staleGuestCode };
}

async function authenticatePromotion(attempt: Attempt): Promise<AuthContext> {
  const raw = attempt.cookies.get(COOKIE_DISPLAY);
  if (raw !== undefined) return acceptDisplay(attempt, await readDisplaySession(attempt, raw));
  const { identity, guest } = await readBrowserCookies(attempt);
  if (identity || guest) throw forbidden("PROMOTION_DISPLAY_REQUIRED");
  throw unauthorized("DISPLAY_SESSION_INVALID");
}

async function authenticateBrowser(attempt: Attempt): Promise<AuthContext> {
  const { policy, cookies } = attempt;
  const allowed: readonly PrincipalType[] = policy.allowedPrincipals;
  const { identity, staleIdentity, guest, staleGuestCode } = await readBrowserCookies(attempt);

  const user = identity && {
    userProfileId: identity.userProfileId,
    userSessionId: identity.sessionId,
    displayName: identity.displayName,
  };
  const guestFields = guest && {
    hasGuestAccess: true,
    guestPassEpoch: guest.ep,
    guestPassExpiresAt: toIsoUtcSeconds(guest.exp),
  };
  const auth = identity?.isCoHost
    ? context(attempt, "COHOST_BROWSER", { ...user, isCoHost: true, hasGuestAccess: true })
    : guest
      ? context(attempt, identity ? "BAR_GUEST_AUTH_UNLOCKED" : "GUEST_PASS", { ...user, ...guestFields })
      : context(attempt, identity ? "BAR_GUEST_AUTH_LOCKED" : "ANONYMOUS", { ...user });
  const type = auth.principalType;

  const rawDisplay = cookies.get(COOKIE_DISPLAY);
  const fallsThrough =
    type === "ANONYMOUS" || (type === "BAR_GUEST_AUTH_LOCKED" && allowed.includes("DISPLAY_SESSION"));
  if (fallsThrough && rawDisplay !== undefined) {
    // Auth before scope: an unhealthy display is a 401 even on a route that would refuse it.
    return acceptDisplay(attempt, await readDisplaySession(attempt, rawDisplay));
  }

  const coHostOnly = policy.isCoHostOnly === true;
  if (type === "GUEST_PASS" || type === "BAR_GUEST_AUTH_UNLOCKED") {
    if (coHostOnly) {
      throw staleIdentity ? unauthorized("COHOST_SESSION_EXPIRED") : forbidden("FORBIDDEN_COHOST_REQUIRED");
    }
    if (type === "GUEST_PASS" && !allowed.includes("GUEST_PASS") && allowed.includes("BAR_GUEST_AUTH_UNLOCKED")) {
      throw unauthorized("GOOGLE_AUTH_REQUIRED");
    }
  }
  if (type === "BAR_GUEST_AUTH_LOCKED") {
    if (coHostOnly) throw forbidden("FORBIDDEN_COHOST_REQUIRED");
    if (!allowed.includes(type)) throw unauthorized(staleGuestCode ?? "AUTH_REQUIRED");
  }
  if (!allowed.includes(type)) {
    if (type !== "ANONYMOUS") throw forbidden("FORBIDDEN_SCOPE");
    if (coHostOnly && staleIdentity) throw unauthorized("COHOST_SESSION_EXPIRED");
    throw unauthorized(staleGuestCode ?? (staleIdentity ? "COHOST_SESSION_EXPIRED" : "AUTH_REQUIRED"));
  }
  return browserQuota(attempt, auth);
}

async function authenticate(attempt: Attempt): Promise<AuthContext> {
  const { request, policy, cookies } = attempt;
  const smuggled = new URL(request.url).searchParams.has("api_token") || cookies.has("hb_api_token");
  const authorization = request.headers.get("authorization");
  // A Bearer request is evaluated as an API Token only: no cookie fallback and no cookie CSRF check.
  if (authorization !== null && BEARER.test(authorization)) {
    return authenticateApiToken(attempt, authorization, smuggled);
  }
  if (smuggled) throw unauthorized("API_TOKEN_INVALID");
  assertSameOrigin(attempt);
  if (!policy.allowedPrincipals?.length) throw forbidden("FORBIDDEN_SCOPE");
  return policy.isPromotionRoute ? authenticatePromotion(attempt) : authenticateBrowser(attempt);
}

const UNAVAILABLE_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Unavailable</title></head>' +
  "<body><p>The service is temporarily unavailable.</p></body></html>";

function failure(attempt: Attempt, error: AppError): AuthResult {
  const { policy, requestId, setCookieHeaders } = attempt;
  const cookieHeaders = new Headers();
  for (const value of setCookieHeaders) cookieHeaders.append("set-cookie", value);

  let response: Response;
  if (error.status === 401 && policy.failureMode === "html_gate_redirect") {
    const headers = buildEntryRedirectHeaders(requestId);
    headers.set("Location", "/gate");
    for (const value of setCookieHeaders) headers.append("set-cookie", value);
    response = new Response(null, { status: 303, headers });
  } else if (error.status === 503 && policy.failureMode !== "api_json") {
    const headers = buildEntryRedirectHeaders(requestId);
    headers.set("Content-Type", "text/html; charset=utf-8");
    for (const value of setCookieHeaders) headers.append("set-cookie", value);
    response = new Response(UNAVAILABLE_HTML, { status: 503, headers });
  } else {
    response = toErrorResponse(error, requestId, cookieHeaders);
  }
  return { ok: false, code: error.code, response, setCookieHeaders };
}

export async function authenticateRequest(request: Request, routePolicy: RoutePolicy): Promise<AuthResult> {
  const attempt: Attempt = {
    request,
    policy: routePolicy,
    requestId: getRequestId(request),
    now: new Date(),
    cookies: parseCookies(request.headers.get("cookie")),
    setCookieHeaders: [],
  };
  try {
    return { ok: true, auth: await authenticate(attempt) };
  } catch (error) {
    if (error instanceof AppError) return failure(attempt, error);
    // Fail closed: an unreadable credential store is never treated as "no credential".
    logDbWarning("authentication_unavailable", error, attempt.requestId);
    return failure(attempt, serviceUnavailable());
  }
}
