// CTR-001 Google OpenID Connect integration (CMP-001): discovery, PKCE, code exchange and ID token
// verification. Raw OAuth tokens never leave this module, and no log or error carries a code,
// a token or the client secret.
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";

import { eq } from "drizzle-orm";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";
import { z } from "zod";

import { getDb } from "@/db";
import { guestAccessPolicy } from "@/db/schema/access";
import { getEnv } from "@/env";
import { COOKIE_GUEST_PASS, parseCookies } from "@/lib/http/cookies";
import { authenticateRequest } from "./auth-middleware";
import { timingSafeEqualString, verifyGuestPassToken } from "./crypto";
import { logDbWarning } from "./rate-limit";

const GOOGLE_DISCOVERY_URL = "https://accounts.google.com/.well-known/openid-configuration";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const ALGORITHMS = ["RS256", "ES256"];
const METADATA_TIMEOUT_MS = 5_000;
const MAX_METADATA_BODY_BYTES = 1_048_576;
const TOKEN_CONNECT_TIMEOUT_MS = 3_000;
const TOKEN_TOTAL_TIMEOUT_MS = 8_000;
const MAX_TOKEN_BODY_BYTES = 65_536;
const MIN_CACHE_SECONDS = 60;
const MAX_CACHE_SECONDS = 86_400;
const DEFAULT_CACHE_SECONDS = 3_600;
const FORCED_REFRESH_INTERVAL_MS = 60_000;
/** How long past its expiry cached metadata may stand in when it cannot be refetched. */
const MAX_STALE_MS = 86_400_000;
const LEEWAY_SECONDS = 60;
const MAX_RETURN_TO = 512;

/** The `?authError=` values that `/gate` and the catalog pages render. */
export type AuthErrorNotice = "cancelled" | "expired" | "failed" | "unavailable";

/** Carries only a fixed reason code, so it is always safe to log. */
export class OidcError extends Error {
  constructor(
    readonly notice: AuthErrorNotice,
    readonly reason: string,
  ) {
    super(reason);
    this.name = "OidcError";
  }
}

// returnTo and redirect targets.

const PROBE_ORIGIN = "http://return.invalid";

/** A same-origin relative path in normalized, header-safe form. Anything else becomes "/". */
export function sanitizeReturnTo(raw: string | null | undefined): string {
  // Control characters are refused outright: browsers strip tabs and newlines, turning "/\t/x" into "//x".
  if (!raw || raw.length > MAX_RETURN_TO || !/^\/(?!\/|\\)/.test(raw) || /[\x00-\x1f\x7f]/.test(raw)) return "/";
  let url: URL;
  let path: string;
  try {
    url = new URL(raw, PROBE_ORIGIN);
    // Next redirects repeated slashes to single ones, so the loop check reads the path that way.
    path = decodeURIComponent(url.pathname).replace(/\/{2,}/g, "/").toLowerCase();
  } catch {
    return "/";
  }
  const normalized = `${url.pathname}${url.search}${url.hash}`;
  // Dot segments can normalize to a protocol-relative path, so the result is checked again.
  if (url.origin !== PROBE_ORIGIN || !/^\/(?!\/|\\)/.test(normalized) || normalized.length > MAX_RETURN_TO) return "/";
  return path === "/auth/google" || path.startsWith("/auth/google/") ? "/" : normalized;
}

/** True for a valid `hb_guest_pass` of the current access epoch. Unreadable state counts as no access. */
export async function hasActiveGuestPass(cookieHeader: string | null, requestId: string): Promise<boolean> {
  const raw = parseCookies(cookieHeader).get(COOKIE_GUEST_PASS);
  if (raw === undefined) return false;
  try {
    const [policy] = await getDb()
      .select({ accessEpoch: guestAccessPolicy.accessEpoch })
      .from(guestAccessPolicy)
      .where(eq(guestAccessPolicy.id, 1));
    return policy !== undefined && verifyGuestPassToken(raw, policy.accessEpoch).valid;
  } catch (error) {
    logDbWarning("oidc_guest_pass_check_failed", error, requestId);
    return false;
  }
}

/**
 * Where a failed sign-in lands: back at `returnTo` for a caller who already has access, otherwise
 * the gate. The authentication result's cookie changes are dropped, so nothing is cleared here.
 */
export async function failureLocation(request: Request, returnTo: string, notice: AuthErrorNotice): Promise<string> {
  const result = await authenticateRequest(request, {
    allowedPrincipals: ["ANONYMOUS", "GUEST_PASS", "BAR_GUEST_AUTH_UNLOCKED", "BAR_GUEST_AUTH_LOCKED", "COHOST_BROWSER"],
    isPromotionRoute: false,
    failureMode: "api_json",
  });
  const target = result.ok && result.auth.hasGuestAccess ? returnTo : "/gate";
  const url = new URL(target, PROBE_ORIGIN);
  url.searchParams.set("authError", notice);
  return `${url.pathname}${url.search}${url.hash}`;
}

// Discovery and JWKS.

let discoveryOverride: string | undefined;
let tokenTotalTimeoutMs = TOKEN_TOTAL_TIMEOUT_MS;

const discoverySchema = z.object({
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  jwks_uri: z.url(),
});
const jwksSchema = z.object({ keys: z.array(z.looseObject({ kty: z.string(), kid: z.string().optional() })) });

export type OidcDiscovery = z.infer<typeof discoverySchema>;

interface Cached<T> {
  url: string;
  value: T;
  expiresAt: number;
}

/** Callers that arrive while a URL is being fetched share that one request. */
function singleflight<T>(fetcher: (url: string) => Promise<T>) {
  const inFlight = new Map<string, Promise<T>>();
  return {
    has: (url: string) => inFlight.has(url),
    clear: () => inFlight.clear(),
    run(url: string): Promise<T> {
      let flight = inFlight.get(url);
      if (!flight) {
        const started: Promise<T> = fetcher(url).finally(() => {
          // A reset may have let a newer request take this slot.
          if (inFlight.get(url) === started) inFlight.delete(url);
        });
        inFlight.set(url, (flight = started));
      }
      return flight;
    },
  };
}

let discoveryCache: Cached<OidcDiscovery> | undefined;
let jwksCache: Cached<JSONWebKeySet> | undefined;
let lastForcedRefreshAt = Number.NEGATIVE_INFINITY;
const discoveryFlight = singleflight(refreshDiscovery);
const jwksFlight = singleflight(refreshJwks);

export function resetOidcCachesForTest(): void {
  discoveryCache = undefined;
  jwksCache = undefined;
  discoveryFlight.clear();
  jwksFlight.clear();
  lastForcedRefreshAt = Number.NEGATIVE_INFINITY;
  tokenTotalTimeoutMs = TOKEN_TOTAL_TIMEOUT_MS;
}

/** Test servers only. */
export function setOidcTokenTimeoutForTest(milliseconds: number): void {
  if (getEnv().APP_ENV !== "test") throw new Error("The token timeout can only be overridden in tests");
  tokenTotalTimeoutMs = milliseconds;
}

/** Test servers only. Also lets the discovered endpoints use plain HTTP. */
export function setOidcDiscoveryUrlForTest(url: string | undefined): void {
  if (getEnv().APP_ENV !== "test") throw new Error("The discovery URL can only be overridden in tests");
  discoveryOverride = url;
  resetOidcCachesForTest();
}

function cacheSeconds(cacheControl: string | null): number {
  const match = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(cacheControl ?? "");
  const seconds = match ? Number(match[1]) : DEFAULT_CACHE_SECONDS;
  return Math.min(MAX_CACHE_SECONDS, Math.max(MIN_CACHE_SECONDS, seconds));
}

/**
 * Reads a body, cancelling the reader when `signal` aborts. A signal that only fetch holds can be
 * garbage collected while the body stalls, so this keeps it referenced and enforces it here.
 */
async function readMetadataBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, label: string): Promise<string> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel);
  try {
    // An abort that came before the listener fires no event.
    signal.throwIfAborted();
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > MAX_METADATA_BODY_BYTES) throw new OidcError("unavailable", `${label}_too_large`);
      text += decoder.decode(chunk.value, { stream: true });
    }
    // A cancelled reader reports done, which must not pass for a complete body.
    signal.throwIfAborted();
    return text + decoder.decode();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

/** One retry on a network failure, timeout or 5xx. */
async function fetchMetadata<T>(url: string, schema: z.ZodType<T>, label: string): Promise<Cached<T>> {
  for (let attempt = 0; ; attempt += 1) {
    let retryable = true;
    try {
      const signal = AbortSignal.timeout(METADATA_TIMEOUT_MS);
      const response = await fetch(url, {
        signal,
        redirect: "error",
        cache: "no-store",
      });
      if (!response.ok) {
        retryable = response.status >= 500;
        await response.body?.cancel();
        throw new OidcError("unavailable", `${label}_http_${response.status}`);
      }
      const text = response.body ? await readMetadataBody(response.body, signal, label) : await response.text();
      retryable = false;
      const value = schema.parse(JSON.parse(text));
      return { url, value, expiresAt: Date.now() + cacheSeconds(response.headers.get("cache-control")) * 1000 };
    } catch (error) {
      // An oversized body would be just as large the second time.
      if (error instanceof OidcError && error.reason === `${label}_too_large`) retryable = false;
      if (retryable && attempt === 0) continue;
      throw error instanceof OidcError ? error : new OidcError("unavailable", `${label}_unavailable`);
    }
  }
}

async function refreshDiscovery(url: string): Promise<OidcDiscovery> {
  const fetched = await fetchMetadata(url, discoverySchema, "discovery");
  if (!discoveryOverride && !Object.values(fetched.value).every((endpoint) => endpoint.startsWith("https://"))) {
    throw new OidcError("unavailable", "discovery_insecure_endpoint");
  }
  discoveryCache = fetched;
  return fetched.value;
}

async function refreshJwks(url: string): Promise<JSONWebKeySet> {
  jwksCache = await fetchMetadata<JSONWebKeySet>(url, jwksSchema, "jwks");
  return jwksCache.value;
}

/** After a failed refresh: the expired entry if it is still inside the stale window, else the failure. */
function staleOrThrow<T>(cached: Cached<T> | undefined, url: string, error: unknown): T {
  if (cached?.url !== url || Date.now() >= cached.expiresAt + MAX_STALE_MS) throw error;
  const reason = error instanceof OidcError ? error.reason : "unknown";
  console.warn(JSON.stringify({ level: "warn", event: "oidc_stale_metadata_used", reason }));
  return cached.value;
}

export async function getDiscovery(): Promise<OidcDiscovery> {
  const url = discoveryOverride ?? GOOGLE_DISCOVERY_URL;
  if (discoveryCache?.url === url && Date.now() < discoveryCache.expiresAt) return discoveryCache.value;
  try {
    return await discoveryFlight.run(url);
  } catch (error) {
    return staleOrThrow(discoveryCache, url, error);
  }
}

/** The cached key set, refetched once it expires. */
async function loadJwks(url: string): Promise<JSONWebKeySet> {
  if (jwksCache?.url === url && Date.now() < jwksCache.expiresAt) return jwksCache.value;
  try {
    return await jwksFlight.run(url);
  } catch (error) {
    return staleOrThrow(jwksCache, url, error);
  }
}

/**
 * The key set for `kid`, forcing at most one extra refresh per minute when the key is unknown.
 * An unknown key has no stale fallback: neither an expired set nor a failed forced refresh answers it.
 */
export async function keySetFor(url: string, kid: string | undefined): Promise<JSONWebKeySet> {
  const keys = await loadJwks(url);
  if (kid === undefined || keys.keys.some((key) => key.kid === kid)) return keys;
  // Still expired here means the refresh just failed, so another one is not attempted.
  if (Date.now() >= jwksCache!.expiresAt) throw new OidcError("unavailable", "jwks_stale_unknown_kid");
  if (!jwksFlight.has(url)) {
    if (Date.now() - lastForcedRefreshAt < FORCED_REFRESH_INTERVAL_MS) return keys;
    lastForcedRefreshAt = Date.now();
  }
  return jwksFlight.run(url);
}

// PKCE and the authorization request.

export const callbackUri = () => `${getEnv().APP_ORIGIN}/auth/google/callback`;

export function createTransactionSecrets() {
  return {
    state: randomBytes(16).toString("base64url"),
    nonce: randomBytes(16).toString("base64url"),
    codeVerifier: randomBytes(32).toString("base64url"),
  };
}

export const pkceChallenge = (codeVerifier: string) => createHash("sha256").update(codeVerifier).digest("base64url");

export function buildAuthorizationUrl(
  discovery: OidcDiscovery,
  secrets: ReturnType<typeof createTransactionSecrets>,
): string {
  const url = new URL(discovery.authorization_endpoint);
  const params = {
    client_id: getEnv().GOOGLE_CLIENT_ID,
    redirect_uri: callbackUri(),
    response_type: "code",
    scope: "openid profile email",
    state: secrets.state,
    nonce: secrets.nonce,
    code_challenge: pkceChallenge(secrets.codeVerifier),
    code_challenge_method: "S256",
    prompt: "select_account",
  };
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.toString();
}

// Token exchange.

interface TokenReply {
  status: number;
  body: string;
}

/** `connected` is false when the failure happened before the request could reach the provider. */
class TransportError extends Error {
  constructor(readonly connected: boolean) {
    super("token_transport");
  }
}

// node:http rather than fetch, which offers no connect timeout and hides whether the request was sent.
function postOnce(url: URL, form: string, signal: AbortSignal): Promise<TokenReply> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === "https:";
    let connected = false;
    const request = (secure ? https : http).request(url, {
      method: "POST",
      agent: false,
      signal,
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "content-length": Buffer.byteLength(form),
      },
    });
    const connectTimer = setTimeout(() => request.destroy(new Error("connect_timeout")), TOKEN_CONNECT_TIMEOUT_MS);
    const fail = () => {
      clearTimeout(connectTimer);
      reject(new TransportError(connected));
    };
    request.once("socket", (socket) =>
      socket.once(secure ? "secureConnect" : "connect", () => {
        connected = true;
        clearTimeout(connectTimer);
      }),
    );
    request.on("error", fail);
    let answered = false;
    // A 101 reply destroys the socket with neither "response" nor "error".
    request.once("close", () => {
      if (!answered) fail();
    });
    request.once("response", (response) => {
      answered = true;
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_TOKEN_BODY_BYTES) request.destroy(new Error("body_too_large"));
        else chunks.push(chunk);
      });
      response.on("error", fail);
      response.on("aborted", fail);
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    request.end(form);
  });
}

const tokenSchema = z.object({ id_token: z.string().min(1) });
const tokenErrorSchema = z.object({ error: z.string() });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Returns the ID token. Any access or refresh token in the reply is dropped here. */
async function exchangeCode(tokenEndpoint: string, code: string, codeVerifier: string): Promise<string> {
  const env = getEnv();
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: callbackUri(),
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    code_verifier: codeVerifier,
  }).toString();
  const signal = AbortSignal.timeout(tokenTotalTimeoutMs);

  let reply: TokenReply;
  for (let attempt = 0; ; attempt += 1) {
    try {
      reply = await postOnce(new URL(tokenEndpoint), form, signal);
      break;
    } catch (error) {
      // Once connected, the provider may have consumed the code, so it is never sent again.
      if (attempt === 0 && !signal.aborted && error instanceof TransportError && !error.connected) continue;
      throw new OidcError("unavailable", "token_endpoint_unreachable");
    }
  }

  const json = parseJson(reply.body);
  if (reply.status === 200) {
    const parsed = tokenSchema.safeParse(json);
    if (parsed.success) return parsed.data.id_token;
    throw new OidcError("failed", "token_response_invalid");
  }
  if (reply.status >= 500) throw new OidcError("unavailable", `token_http_${reply.status}`);
  const failure = tokenErrorSchema.safeParse(json);
  const error = failure.success ? failure.data.error : undefined;
  if (error === "invalid_grant") throw new OidcError("expired", "invalid_grant");
  if (error === "invalid_client") throw new OidcError("failed", "invalid_client");
  throw new OidcError("failed", `token_http_${reply.status}`);
}

// ID token verification.

export interface VerifiedIdentity {
  googleSub: string;
  displayName: string;
  verifiedEmail: string | null;
  pictureUrl: string | null;
}

// PostgreSQL text cannot hold NUL.
const clean = (value: unknown) => (typeof value === "string" ? value.replaceAll("\0", "").trim() : "");

// An address must never become a public display name (NFR-001).
const EMAIL_LIKE = /[^\s@]@[^\s@]+\.[^\s@]/;

export function toIdentity(claims: JWTPayload): VerifiedIdentity {
  const { sub } = claims;
  if (typeof sub !== "string" || sub.length < 1 || sub.length > 255 || sub.includes("\0")) {
    throw new OidcError("failed", "id_token_sub");
  }
  const email = clean(claims.email).toLowerCase();
  // Code points, which is what varchar(120) counts.
  const fullName = clean(claims.name);
  // Checked before truncation, which could cut an address short enough to slip through.
  const isAddress = EMAIL_LIKE.test(fullName) || fullName.toLowerCase() === email;
  const name = isAddress ? "" : Array.from(fullName).slice(0, 120).join("").trim();
  return {
    googleSub: sub,
    displayName: name || "Bar Guest",
    verifiedEmail: claims.email_verified === true && email && email.length <= 320 ? email : null,
    pictureUrl: typeof claims.picture === "string" && claims.picture ? claims.picture : null,
  };
}

async function verifyIdToken(idToken: string, jwksUri: string, nonce: string): Promise<VerifiedIdentity> {
  const clientId = getEnv().GOOGLE_CLIENT_ID;
  let claims: JWTPayload;
  try {
    const header = decodeProtectedHeader(idToken);
    // Checked before any key work, so a forbidden algorithm cannot force a JWKS refresh.
    if (!ALGORITHMS.includes(header.alg ?? "")) throw new OidcError("failed", "id_token_alg");
    const keys = await keySetFor(jwksUri, header.kid);
    ({ payload: claims } = await jwtVerify(idToken, createLocalJWKSet(keys), {
      algorithms: ALGORITHMS,
      issuer: GOOGLE_ISSUERS,
      audience: clientId,
      clockTolerance: LEEWAY_SECONDS,
      requiredClaims: ["exp", "iat", "sub"],
    }));
  } catch (error) {
    if (error instanceof OidcError) throw error;
    // jose codes are fixed identifiers; its messages are not logged.
    const code = (error as { code?: unknown }).code;
    throw new OidcError("failed", typeof code === "string" ? code : "id_token_invalid");
  }

  // Stricter than jose, which accepts any audience list that merely contains the client.
  if (claims.aud !== clientId) throw new OidcError("failed", "id_token_aud");
  if (claims.azp !== undefined && claims.azp !== clientId) throw new OidcError("failed", "id_token_azp");
  if (typeof claims.iat !== "number" || claims.iat > Math.floor(Date.now() / 1000) + LEEWAY_SECONDS) {
    throw new OidcError("failed", "id_token_iat");
  }
  if (typeof claims.nonce !== "string" || !timingSafeEqualString(claims.nonce, nonce)) {
    throw new OidcError("failed", "id_token_nonce");
  }
  return toIdentity(claims);
}

export async function redeemAuthorizationCode(input: {
  code: string;
  codeVerifier: string;
  nonce: string;
}): Promise<VerifiedIdentity> {
  const discovery = await getDiscovery();
  const idToken = await exchangeCode(discovery.token_endpoint, input.code, input.codeVerifier);
  return verifyIdToken(idToken, discovery.jwks_uri, input.nonce);
}
