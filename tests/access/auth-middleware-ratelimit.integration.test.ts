// VER-002 T11-T16 and the fail-closed outage check, with further T27-T29, T34 and T35 cases.
import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import {
  approvePairing,
  countPairingCreate,
  handleEntry,
  verifyHouseCodeAttempt,
} from "@/modules/access/access-service";
import { guardedTransaction, lookupIdempotencyKey, withIdempotencyKey } from "@/modules/access/idempotency";
import { authenticateRequest } from "@/modules/access/auth-middleware";
import { authenticatePage } from "@/modules/access/page-auth";
import * as limits from "@/modules/access/rate-limit";
import type { AuthContext, RoutePolicy } from "@/modules/access/types";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";
import { createLeakAudit } from "./support/leak-scanner";
import { handle, policies } from "./support/test-routes";

const pageRequest = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({
  headers: async () => pageRequest.headers,
  cookies: async () => ({ getAll: () => [] }),
}));

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;
const hostId = "01930000-0000-7000-8000-000000000001";
const guestId = "01930000-0000-7000-8000-000000000002";

let database: EphemeralDb;
const audit = createLeakAudit();
const { logs } = audit;

function env(name: string, value: string) {
  vi.stubEnv(name, value);
  resetEnvForTest();
}

const ago = (ms: number) => new Date(Date.now() - ms);

async function session(userProfileId: string, extra: Partial<typeof schema.userSessions.$inferInsert> = {}) {
  const raw = generateOpaqueToken();
  const id = randomUUID();
  await getDb()
    .insert(schema.userSessions)
    .values({ id, userProfileId, tokenHash: sha256Bytes(raw), deploymentGen: "1", expiresAt: ago(-DAY), ...extra });
  return { id, cookie: `hb_identity=${raw}` };
}

async function display(extra: Partial<typeof schema.promotionDisplaySessions.$inferInsert> = {}) {
  const raw = generateOpaqueToken();
  const id = randomUUID();
  await getDb()
    .insert(schema.promotionDisplaySessions)
    .values({ id, tokenHash: sha256Bytes(raw), pairedByActorType: "cohost_browser", pairedByLabel: "Host", ...extra });
  return { id, cookie: `hb_display=${raw}` };
}

async function apiToken(
  scope: "read" | "write" | "admin" = "admin",
  extra: Partial<typeof schema.apiTokens.$inferInsert> = {},
) {
  const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
  const id = randomUUID();
  await getDb()
    .insert(schema.apiTokens)
    .values({
      id,
      tokenPrefix,
      tokenHash,
      label: "Script",
      scope,
      deploymentGen: "1",
      createdByDisplayName: "Host",
      expiresAt: ago(-DAY),
      ...extra,
    });
  return { id, raw: rawToken, headers: { authorization: `Bearer ${rawToken}` } };
}

function guestPass({ epoch = 1, expired = false } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const iat = expired ? now - 7200 : now;
  return `hb_guest_pass=${signGuestPassToken({ v: 1, ep: epoch, iat, exp: iat + 3600, src: "code" })}`;
}

interface Options {
  method?: string;
  cookie?: string[];
  headers?: Record<string, string>;
  path?: string;
}

function request({ method = "GET", cookie = [], headers = {}, path = "/api/v1/test" }: Options = {}) {
  const all = new Headers({ "x-forwarded-for": "10.0.0.1", ...headers });
  if (cookie.length) all.set("cookie", cookie.join("; "));
  return new Request(`${ORIGIN}${path}`, { method, headers: all });
}

async function call(policy: keyof typeof policies, options?: Options) {
  const req = request(options);
  const outcome = await handle(policies[policy], req);
  await audit.capture(req, outcome.response, outcome.auth !== null);
  const isJson = outcome.response.headers.get("content-type")?.startsWith("application/json");
  const body = isJson ? await outcome.response.clone().json() : null;
  if (body?.error) {
    const { headers } = outcome.response;
    expect(headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("vary")).toBe("Authorization, Cookie");
    expect(body.error.requestId).toMatch(/^req_/);
    expect(headers.get("x-request-id")).toBe(body.error.requestId);
  }
  return {
    ...outcome,
    status: outcome.response.status,
    code: outcome.result.ok ? null : outcome.result.code,
    details: body?.error?.details,
    retryable: body?.error?.retryable,
    cleared: outcome.response.headers
      .getSetCookie()
      .map((cookie) => cookie.split("=", 1)[0])
      .sort(),
  };
}

const bucketRows = () => getDb().select().from(schema.rateLimitBuckets);

beforeAll(async () => {
  database = await createMigratedDb("ver002_auth");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "33".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    COHOST_ALLOWLIST: HOST_EMAIL,
  };
  for (const [name, value] of Object.entries(values)) env(name, value);
  await closeDb();
  await getDb()
    .insert(schema.userProfiles)
    .values([
      { id: hostId, googleSub: "sub-host", displayName: "Host", verifiedEmail: HOST_EMAIL },
      { id: guestId, googleSub: "sub-guest", displayName: "Guest", verifiedEmail: "guest@example.com" },
    ]);
  await getDb().insert(schema.guestAccessPolicy).values({
    id: 1,
    accessEpoch: 1,
    houseCodeHash: "unused",
    houseCodeCiphertext: Buffer.alloc(32),
    houseCodeNonce: Buffer.alloc(12),
    rotatedByActorType: "bootstrap",
    rotatedByLabel: "System Bootstrap",
  });
});

beforeEach(async () => {
  env("COHOST_ALLOWLIST", HOST_EMAIL);
  env("COHOST_SESSION_GENERATION", "1");
  env("API_TOKEN_GENERATION", "1");
  limits.resetRateLimitStateForTest();
  await getDb().delete(schema.rateLimitBuckets);
  audit.captureConsole();
});

afterEach(async () => {
  vi.useRealTimers();
  await limits.flushThrottledWritesForTest();
  vi.restoreAllMocks();
  await audit.assertClean();
});

afterAll(async () => {
  await closeDb();
  await database?.drop();
  vi.unstubAllEnvs();
  resetEnvForTest();
  expect(audit.captured()).toBeGreaterThan(0);
});

describe("T11 zero credential mixing", () => {
  it("never falls back to cookies when a Bearer header is present", async () => {
    const host = await session(hostId);
    for (const authorization of ["Bearer hb_tok_bad", "bearer   nope", "Bearer"]) {
      const res = await call("houseCodeView", { cookie: [host.cookie], headers: { authorization } });
      expect([res.status, res.code]).toEqual([401, "API_TOKEN_INVALID"]);
    }
  });

  it("counts only Bearer failures toward tok401 and locks on the 21st", async () => {
    for (let i = 0; i < 25; i++) expect((await call("catalogRead")).code).toBe("AUTH_REQUIRED");
    expect(await bucketRows()).toEqual([]);
    const bad = { headers: { authorization: "Bearer hb_tok_bad" } };
    for (let i = 0; i < 20; i++) expect((await call("catalogRead", bad)).status).toBe(401);
    const locked = await call("catalogRead", bad);
    expect(locked.status).toBe(429);
    expect(locked.details.bucket).toBe("tok401");
    expect(Number(locked.response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(locked.response.headers.get("x-ratelimit-limit")).toBe("20");
    expect(locked.response.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(locked.response.headers.get("x-ratelimit-reset")).toMatch(/^\d+$/);
  });
});

describe("T12 route-aware multi-cookie precedence", () => {
  it("keeps a paired Co-Host browser a Co-Host except on the deck", async () => {
    const host = await session(hostId);
    const tv = await display();
    const cookie = [host.cookie, tv.cookie];
    for (const policy of ["houseCodeView", "adminWrite", "media"] as const) {
      expect((await call(policy, { cookie })).auth?.principalType).toBe("COHOST_BROWSER");
    }
    expect((await call("deck", { cookie })).auth).toMatchObject({
      principalType: "DISPLAY_SESSION",
      displaySessionId: tv.id,
    });
  });

  it("serves a paired tablet media after House Code rotation, clearing only the stale pass", async () => {
    const tv = await display();
    const stale = await call("media", { cookie: [guestPass({ epoch: 2 }), tv.cookie] });
    expect(stale.auth?.principalType).toBe("DISPLAY_SESSION");
    expect(stale.cleared).toEqual(["hb_guest_pass"]);

    const guest = await session(guestId);
    const locked = await call("media", { cookie: [guest.cookie, guestPass({ epoch: 2 }), tv.cookie] });
    expect(locked.auth?.principalType).toBe("DISPLAY_SESSION");
    expect(locked.cleared).toEqual(["hb_guest_pass"]);

    const noPass = await call("media", { cookie: [guest.cookie, tv.cookie] });
    expect([noPass.auth?.principalType, noPass.cleared]).toEqual(["DISPLAY_SESSION", []]);
  });

  it("clears an expired identity beside a valid pass", async () => {
    const old = await session(guestId, { expiresAt: ago(1000) });
    const cookie = [old.cookie, guestPass()];
    const read = await call("catalogRead", { cookie });
    expect(read.auth?.principalType).toBe("GUEST_PASS");
    expect(read.cleared).toEqual(["hb_identity"]);
    const mine = await call("reviewsMe", { cookie });
    expect([mine.status, mine.code, mine.cleared]).toEqual([401, "GOOGLE_AUTH_REQUIRED", ["hb_identity"]]);
    const admin = await call("houseCodeView", { cookie });
    expect(admin.code).toBe("COHOST_SESSION_EXPIRED");
  });

  it("resolves guest, unlocked and locked principals", async () => {
    const guest = await session(guestId);
    const unlocked = await call("reviewsMe", { cookie: [guest.cookie, guestPass()] });
    expect(unlocked.auth).toMatchObject({ principalType: "BAR_GUEST_AUTH_UNLOCKED", userProfileId: guestId });
    const locked = await call("catalogRead", { cookie: [guest.cookie] });
    expect([locked.code, locked.cleared]).toEqual(["AUTH_REQUIRED", []]);
    expect((await call("catalogRead", { cookie: [guest.cookie, guestPass({ expired: true })] })).code).toBe(
      "GUEST_PASS_EXPIRED",
    );
    expect((await call("houseCodeUnlock", { cookie: [guest.cookie] })).auth?.principalType).toBe(
      "BAR_GUEST_AUTH_LOCKED",
    );
  });

  it("is default-deny and ignores a planted duplicate cookie", async () => {
    const host = await session(hostId);
    expect((await call("closed", { cookie: [host.cookie] })).code).toBe("FORBIDDEN_SCOPE");
    const planted = await call("houseCodeView", { cookie: ["hb_identity=planted", host.cookie] });
    expect([planted.status, planted.code]).toEqual([401, "COHOST_SESSION_EXPIRED"]);
    const first = await call("houseCodeView", { cookie: [host.cookie, "hb_identity=planted"] });
    expect(first.auth?.principalType).toBe("COHOST_BROWSER");
  });
});

describe("T13 auth before scope for displays", () => {
  it.each([
    ["revoked", { revokedAt: ago(1000) }, "DISPLAY_SESSION_REVOKED"],
    ["never checked in for 31 days", { createdAt: ago(31 * DAY) }, "DISPLAY_SESSION_EXPIRED"],
    ["idle for 31 days", { createdAt: ago(60 * DAY), lastCheckInAt: ago(31 * DAY) }, "DISPLAY_SESSION_EXPIRED"],
    ["paired 366 days ago, seen yesterday", { createdAt: ago(366 * DAY), lastCheckInAt: ago(DAY) }, "DISPLAY_SESSION_EXPIRED"],
  ])("rejects a %s display before any scope decision", async (_name, extra, code) => {
    const tv = await display(extra);
    for (const policy of ["houseCodeView", "deck", "media"] as const) {
      const res = await call(policy, { cookie: [tv.cookie] });
      expect([res.status, res.code, res.cleared]).toEqual([401, code, ["hb_display"]]);
    }
  });

  it("refuses an active display without clearing it", async () => {
    const tv = await display({ createdAt: ago(60 * DAY), lastCheckInAt: ago(29 * DAY) });
    for (const policy of ["houseCodeView", "houseCodeUnlock"] as const) {
      const res = await call(policy, { cookie: [tv.cookie] });
      expect([res.status, res.code, res.cleared]).toEqual([403, "FORBIDDEN_SCOPE", []]);
    }
  });

  it("accepts a recently seen display paired 364 days ago", async () => {
    const tv = await display({ createdAt: ago(364 * DAY), lastCheckInAt: ago(DAY) });
    const res = await call("media", { cookie: [tv.cookie] });
    expect([res.status, res.auth?.principalType]).toEqual([200, "DISPLAY_SESSION"]);
  });

  it("requires a paired display on the deck", async () => {
    const host = await session(hostId);
    for (const cookie of [[host.cookie], [guestPass()]]) {
      expect((await call("deck", { cookie })).code).toBe("PROMOTION_DISPLAY_REQUIRED");
    }
    expect((await call("deck")).code).toBe("DISPLAY_SESSION_INVALID");
    expect((await call("deck", { cookie: ["hb_display=unknown"] })).cleared).toEqual(["hb_display"]);
  });
});

describe("#110 stale browser cookies on the deck", () => {
  const deck = async (cookie: string[]) => {
    const res = await call("deck", { cookie });
    return [res.status, res.code, res.cleared];
  };
  const unpaired = (...cleared: string[]) => [401, "DISPLAY_SESSION_INVALID", cleared];
  const needsDisplay = (...cleared: string[]) => [403, "PROMOTION_DISPLAY_REQUIRED", cleared];

  it("treats a forged, expired or revoked identity as no credential", async () => {
    const expired = await session(guestId, { expiresAt: ago(1000) });
    const revoked = await session(hostId, { revokedAt: ago(1000) });
    for (const cookie of ["hb_identity=forged", expired.cookie, revoked.cookie]) {
      expect(await deck([cookie])).toEqual(unpaired("hb_identity"));
    }
  });

  it("treats a forged, expired or revoked Guest Pass as no credential", async () => {
    for (const cookie of ["hb_guest_pass=forged", guestPass({ expired: true }), guestPass({ epoch: 2 })]) {
      expect(await deck([cookie])).toEqual(unpaired("hb_guest_pass"));
    }
    expect(await deck(["hb_identity=forged", guestPass({ epoch: 2 })])).toEqual(
      unpaired("hb_guest_pass", "hb_identity"),
    );
  });

  it("asks a valid Co-Host or Guest browser to pair, clearing only the stale cookie", async () => {
    const host = await session(hostId);
    const guest = await session(guestId);
    for (const cookie of [host.cookie, guest.cookie, guestPass()]) {
      expect(await deck([cookie])).toEqual(needsDisplay());
    }
    expect(await deck(["hb_identity=forged", guestPass()])).toEqual(needsDisplay("hb_identity"));
    expect(await deck([guest.cookie, guestPass({ expired: true })])).toEqual(needsDisplay("hb_guest_pass"));
  });

  it("reports an unhealthy display even beside a valid browser cookie", async () => {
    const host = await session(hostId);
    for (const cookie of [host.cookie, guestPass()]) {
      expect(await deck(["hb_display=unknown", cookie])).toEqual(unpaired("hb_display"));
    }
  });

  it("answers 503, not 401, when the session store cannot be read", async () => {
    const host = await session(hostId);
    vi.spyOn(getDb(), "select").mockImplementation(() => {
      throw new Error("connection refused");
    });
    for (const cookie of [host.cookie, guestPass()]) {
      expect(await deck([cookie])).toEqual([503, "SERVICE_UNAVAILABLE", []]);
    }
  });

  it("returns DISPLAY_SESSION_INVALID with no cookies at all", async () => {
    expect(await deck([])).toEqual(unpaired());
  });
});

describe("T14 CSRF and hard bans", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("requires the exact origin on %s", async (method) => {
    const host = await session(hostId);
    const rejected: Record<string, string>[] = [{ origin: "https://evil.example" }, { referer: `${ORIGIN}.evil.example/x` }, {}];
    for (const headers of rejected) {
      const res = await call("adminWrite", { method, cookie: [host.cookie], headers });
      expect([res.status, res.code, res.details]).toEqual([400, "BAD_REQUEST", { reason: "csrf_origin_mismatch" }]);
    }
    const accepted: Record<string, string>[] = [{ origin: ORIGIN }, { referer: `${ORIGIN}/admin` }];
    for (const headers of accepted) {
      const res = await call("adminWrite", { method, cookie: [host.cookie], headers });
      expect(res.status).toBe(200);
    }
  });

  it("exempts Bearer requests and applies all three hard bans", async () => {
    const token = await apiToken();
    const headers = { ...token.headers, origin: "https://evil.example" };
    expect((await call("adminWrite", { method: "POST", headers })).status).toBe(200);
    for (const policy of ["tokens", "deck", "reviewsMe", "houseCodeUnlock"] as const) {
      const res = await call(policy, { method: "POST", headers });
      expect([res.status, res.code]).toEqual([403, "API_TOKEN_ACTION_FORBIDDEN"]);
      expect(res.details.reason).toBeTruthy();
    }
  });

  it("enforces the scope hierarchy", async () => {
    const reader = await apiToken("read");
    const res = await call("adminWrite", { method: "POST", headers: reader.headers });
    expect(res.details).toEqual({ requiredScope: "write", actualScope: "read" });
    expect((await call("catalogRead", { headers: reader.headers })).auth).toMatchObject({
      principalType: "API_TOKEN",
      apiTokenId: reader.id,
      displayName: "Script",
      hasGuestAccess: true,
      isCoHost: false,
    });
  });
});

describe("T15 kill switches take effect on the next request", () => {
  it("applies allowlist removal and both generation bumps", async () => {
    const host = await session(hostId);
    const token = await apiToken();
    const browser = { cookie: [host.cookie] };
    expect((await call("houseCodeView", browser)).status).toBe(200);
    expect((await call("houseCodeView", { headers: token.headers })).status).toBe(200);

    env("COHOST_ALLOWLIST", "");
    expect((await call("houseCodeView", browser)).code).toBe("FORBIDDEN_COHOST_REQUIRED");
    env("COHOST_ALLOWLIST", HOST_EMAIL);
    env("COHOST_SESSION_GENERATION", "2");
    const signedOut = await call("houseCodeView", browser);
    expect([signedOut.code, signedOut.cleared]).toEqual(["COHOST_SESSION_EXPIRED", ["hb_identity"]]);
    env("API_TOKEN_GENERATION", "2");
    expect((await call("houseCodeView", { headers: token.headers })).code).toBe("API_TOKEN_REVOKED");
  });
});

describe("T16 persistence, bounds and throttling", () => {
  it("keeps a DB lockout across a restart and resets after the window", async () => {
    const now = new Date();
    for (let i = 0; i < 10; i++) {
      expect((await limits.checkDbBucket("hc:1.1.1.1", 10, 900, now)).allowed).toBe(true);
      await limits.recordDbBucketFailure("hc:1.1.1.1", 10, 900, now);
    }
    limits.resetRateLimitStateForTest();
    expect(await limits.checkDbBucket("hc:1.1.1.1", 10, 900, now)).toMatchObject({
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 900,
      bucket: "hc",
    });
    const later = new Date(now.getTime() + 901_000);
    expect((await limits.checkDbBucket("hc:1.1.1.1", 10, 900, later)).allowed).toBe(true);
    expect(await limits.recordDbBucketFailure("hc:1.1.1.1", 10, 900, later)).toMatchObject({ remaining: 9 });
  });

  it("counts concurrent failures atomically and prunes expired rows", async () => {
    await limits.recordDbBucketFailure("entry:old", 30, 900, ago(2 * 3_600_000));
    await Promise.all(Array.from({ length: 8 }, () => limits.recordDbBucketFailure("entry:x", 30, 900)));
    expect((await bucketRows()).map((row) => [row.bucketKey, row.count])).toEqual([["entry:x", 8]]);
  });

  it("bounds the LRU at 10,000 keys, evicting the least recently used", () => {
    limits.consumeLruQuota("admin_export", "first");
    for (let i = 0; i < 10_500; i++) limits.consumeLruQuota("api_read", `k${i}`);
    expect(limits.lruSizeForTest()).toBe(10_000);
    expect(limits.peekLruQuota("admin_export", "first").remaining).toBe(2);
  });

  it("writes last_used_at on first use and then at most every five minutes", async () => {
    const token = await apiToken("read");
    const stored = async () =>
      (await getDb().select().from(schema.apiTokens).where(eq(schema.apiTokens.id, token.id)))[0]!.lastUsedAt;
    await call("catalogRead", { headers: token.headers });
    await limits.flushThrottledWritesForTest();
    const first = await stored();
    expect(first).not.toBeNull();
    for (let i = 0; i < 4; i++) await call("catalogRead", { headers: token.headers });
    await limits.flushThrottledWritesForTest();
    expect(await stored()).toEqual(first);
    limits.resetRateLimitStateForTest();
    await limits.touchApiTokenLastUsed(token.id, null, new Date(first!.getTime() + 299_000));
    expect(await stored()).toEqual(first);
    await limits.flushThrottledWritesForTest();
    limits.resetRateLimitStateForTest();
    const due = new Date(first!.getTime() + 600_000);
    await limits.touchApiTokenLastUsed(token.id, first, due);
    expect(await stored()).toEqual(due);
  });

  it("writes last_check_in_at only for check-ins, at most every fifteen minutes", async () => {
    const tv = await display();
    const stored = async () =>
      (
        await getDb()
          .select()
          .from(schema.promotionDisplaySessions)
          .where(eq(schema.promotionDisplaySessions.id, tv.id))
      )[0]!.lastCheckInAt;
    for (let i = 0; i < 5; i++) await call("media", { cookie: [tv.cookie] });
    await limits.flushThrottledWritesForTest();
    expect(await stored()).toBeNull();
    await call("deck", { cookie: [tv.cookie] });
    await limits.flushThrottledWritesForTest();
    const first = await stored();
    expect(first).not.toBeNull();
    for (let i = 0; i < 4; i++) await call("deck", { cookie: [tv.cookie] });
    await limits.flushThrottledWritesForTest();
    expect(await stored()).toEqual(first);
  });

  it("does not fail a request when a throttled write fails", async () => {
    await expect(limits.touchApiTokenLastUsed("not-a-uuid", null, new Date(), "req_x")).resolves.toBeUndefined();
    expect(logs.join("\n")).toContain('"requestId":"req_x"');
  });
});

describe("T16 idempotency", () => {
  const base = (key: string, fingerprint = '{"a":1}') => ({
    actorKey: "api_token:t",
    idempotencyKey: key,
    method: "POST",
    path: "/api/v1/things",
    requestFingerprint: fingerprint,
  });
  const run = <T>(
    input: ReturnType<typeof base>,
    body: T,
    extra: { sanitizeForCache?: (b: T) => unknown; statusCode?: number } = {},
  ) => {
    const execute = vi.fn(async () => ({ statusCode: extra.statusCode ?? 201, body }));
    return { execute, done: withIdempotencyKey<T>({ ...input, ...extra, execute }) };
  };

  it.each([
    ["object", { id: 1 }],
    ["JSON-looking string", '{"not":"parsed"}'],
    ["numeric string", "123"],
    ["null", null],
    ["array", [1, "2"]],
  ])("replays a %s body unchanged", async (_name, body) => {
    const key = randomUUID();
    await run(base(key), body).done;
    const second = run(base(key), body);
    expect(await second.done).toEqual({ statusCode: 201, body, replayed: true });
    expect(second.execute).not.toHaveBeenCalled();
    expect(await lookupIdempotencyKey(base(key))).toEqual({ hit: true, statusCode: 201, body });
  });

  it("conflicts on a different fingerprint, method or path", async () => {
    const key = randomUUID();
    await run(base(key), {}).done;
    for (const input of [base(key, "{}"), { ...base(key), method: "PUT" }, { ...base(key), path: "/x" }]) {
      await expect(run(input, {}).done).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_CONFLICT" });
      await expect(lookupIdempotencyKey(input)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
    }
  });

  it("never persists a secret that the serializer strips", async () => {
    audit.houseCode("VESPER-42");
    const key = randomUUID();
    const first = run(base(key), { houseCode: "VESPER-42" as string | null }, {
      sanitizeForCache: () => ({ houseCode: null }),
    });
    expect((await first.done).body).toEqual({ houseCode: "VESPER-42" });
    expect((await run(base(key), {}).done).body).toEqual({ houseCode: null });
    const rows = await getDb().select().from(schema.idempotencyKeys);
    expect(JSON.stringify(rows.map((row) => row.responseBody))).not.toContain("VESPER");
  });

  it("caches neither a non-2xx result nor a throw, and rolls a throw back", async () => {
    const key = randomUUID();
    await run(base(key), {}, { statusCode: 422 }).done;
    const boom = new Error("boom");
    await expect(
      withIdempotencyKey({
        ...base(key),
        execute: async (tx) => {
          await tx.execute(sql`INSERT INTO rate_limit_buckets VALUES ('rolled-back', 1, now(), NULL)`);
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect(await bucketRows()).toEqual([]);
    expect(await lookupIdempotencyKey(base(key))).toEqual({ hit: false });
  });

  it("validates the key and allows a null key", async () => {
    for (const key of ["", "a".repeat(129), "has space", "ctl\u0001"]) {
      const bad = run(base(key), {});
      await expect(bad.done).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
      expect(bad.execute).not.toHaveBeenCalled();
    }
    const none = run({ ...base("x"), idempotencyKey: null as unknown as string }, {});
    expect((await none.done).replayed).toBe(false);
  });

  it("executes once for concurrent duplicates and again after expiry", async () => {
    const key = randomUUID();
    const execute = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { statusCode: 201, body: { ok: true } };
    });
    const both = await Promise.all([0, 1].map(() => withIdempotencyKey({ ...base(key), execute })));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(both.map((r) => r.replayed).sort()).toEqual([false, true]);
    await getDb()
      .update(schema.idempotencyKeys)
      .set({ expiresAt: ago(1000) })
      .where(eq(schema.idempotencyKeys.idempotencyKey, key));
    expect((await withIdempotencyKey({ ...base(key), execute })).replayed).toBe(false);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("returns 503 when the advisory lock wait times out", async () => {
    const key = randomUUID();
    const holder = new pg.Client({ connectionString: database.url });
    await holder.connect();
    const timeout = process.env.DB_STATEMENT_TIMEOUT_MS;
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`api_token:t:${key}`]);
      // The shortest value the env schema accepts. The new pool picks it up.
      env("DB_STATEMENT_TIMEOUT_MS", "500");
      await closeDb();
      await expect(run(base(key), {}).done).rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
      // PostgreSQL cancelled the wait, not the client's query_timeout.
      expect(logs.join("\n")).toContain("57014");
      expect(logs.join("\n")).not.toContain("@");
    } finally {
      await holder.end();
      vi.stubEnv("DB_STATEMENT_TIMEOUT_MS", timeout);
      resetEnvForTest();
      await closeDb();
    }
  });

  it("does not leak pool clients when BEGIN fails", async () => {
    const pool = (getDb() as unknown as { $client: pg.Pool }).$client;
    const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
    const spy = vi.spyOn(pool, "connect").mockImplementation((async () => {
      const client = await connect();
      const query = client.query;
      client.query = ((config: { text?: string }) => {
        client.query = query;
        return config.text?.startsWith("begin")
          ? Promise.reject(new Error("begin failed"))
          : Reflect.apply(query, client, [config]);
      }) as typeof client.query;
      return client;
    }) as never);
    for (let i = 0; i < 12; i++) await expect(guardedTransaction(async () => 1)).rejects.toThrow();
    spy.mockRestore();
    expect(pool.idleCount).toBe(pool.totalCount);
    expect(await guardedTransaction(async () => 1)).toBe(1);
  });
});

describe("T27 and T28 lifetimes", () => {
  it.each([
    ["past its absolute expiry", { expiresAt: ago(1000) }],
    ["older than 14 days", { createdAt: ago(14 * DAY + 1000) }],
    ["idle for more than 7 days", { lastSeenAt: ago(7 * DAY + 1000) }],
    ["revoked", { revokedAt: ago(1000) }],
  ])("rejects a session %s", async (_name, extra) => {
    const host = await session(hostId, extra);
    const res = await call("houseCodeView", { cookie: [host.cookie] });
    expect([res.code, res.cleared]).toEqual(["COHOST_SESSION_EXPIRED", ["hb_identity"]]);
  });

  it("accepts a 6-day idle session and refreshes last_seen_at once", async () => {
    const host = await session(hostId, { lastSeenAt: ago(6 * DAY) });
    expect((await call("houseCodeView", { cookie: [host.cookie] })).status).toBe(200);
    await limits.flushThrottledWritesForTest();
    const [row] = await getDb().select().from(schema.userSessions).where(eq(schema.userSessions.id, host.id));
    expect(Date.now() - row!.lastSeenAt.getTime()).toBeLessThan(60_000);
  });

  it("writes last_seen_at at most once every fifteen minutes", async () => {
    const stale = ago(6 * DAY);
    const host = await session(hostId, { lastSeenAt: stale });
    const stored = async () =>
      (await getDb().select().from(schema.userSessions).where(eq(schema.userSessions.id, host.id)))[0]!.lastSeenAt;
    await call("houseCodeView", { cookie: [host.cookie] });
    await limits.flushThrottledWritesForTest();
    const first = await stored();
    expect(first.getTime()).toBeGreaterThan(stale.getTime());

    await call("houseCodeView", { cookie: [host.cookie] });
    await limits.flushThrottledWritesForTest();
    expect(await stored()).toEqual(first);

    const early = new Date(first.getTime() + 899_000);
    // The in-process memory skips it even when the caller holds a stale timestamp.
    await limits.touchUserSessionLastSeen(host.id, stale, early);
    expect(await stored()).toEqual(first);
    // After a restart the SQL guard still skips it.
    limits.resetRateLimitStateForTest();
    await limits.touchUserSessionLastSeen(host.id, stale, early);
    expect(await stored()).toEqual(first);

    limits.resetRateLimitStateForTest();
    const due = new Date(first.getTime() + 901_000);
    await limits.touchUserSessionLastSeen(host.id, first, due);
    expect(await stored()).toEqual(due);
  });

  it("reports expired credentials", async () => {
    const pass = await call("catalogRead", { cookie: [guestPass({ expired: true })] });
    expect([pass.code, pass.cleared]).toEqual(["GUEST_PASS_EXPIRED", ["hb_guest_pass"]]);
    const token = await apiToken("read", { expiresAt: ago(1000) });
    expect((await call("catalogRead", { headers: token.headers })).code).toBe("API_TOKEN_EXPIRED");
    expect((await bucketRows())[0]).toMatchObject({ bucketKey: "tok401:10.0.0.1", count: 1 });
  });
});

describe("T29 quotas and client IP", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  async function exhaust(quota: number, send: () => ReturnType<typeof call>, bucket: string) {
    for (let i = 0; i < quota; i++) {
      const ok = await send();
      expect(ok.status).toBe(200);
      expect(ok.response.headers.get("x-ratelimit-remaining")).toBe(String(quota - i - 1));
    }
    const res = await send();
    expect([res.status, res.details.bucket]).toEqual([429, bucket]);
    expect(Number(res.response.headers.get("retry-after"))).toBeGreaterThan(0);
    for (const name of ["limit", "reset"]) expect(res.response.headers.get(`x-ratelimit-${name}`)).toMatch(/^\d+$/);
    expect(res.response.headers.get("x-ratelimit-remaining")).toBe("0");
  }

  it("limits token reads, mutations and uploads", async () => {
    const token = await apiToken();
    const { headers } = token;
    await exhaust(30, () => call("catalogRead", { headers }), "api_read");
    await exhaust(10, () => call("adminWrite", { method: "POST", headers }), "api_mutation");
    await exhaust(10, () => call("upload", { method: "POST", headers }), "photo_upload");
  });

  it("limits Co-Host uploads and pairing polls, and never charges browsers API quotas", async () => {
    const host = await session(hostId);
    const send = () => call("upload", { method: "POST", cookie: [host.cookie], headers: { origin: ORIGIN } });
    await exhaust(10, send, "photo_upload");
    expect((await call("catalogRead", { cookie: [host.cookie] })).auth?.rateLimitHeaders).toEqual({});
    await exhaust(30, () => call("pairingClaim", { cookie: ["hb_pair_poll=secret"] }), "pairing_claim");
  });

  it("limits display check-ins to ten a minute", async () => {
    const tv = await display();
    await exhaust(10, () => call("deck", { cookie: [tv.cookie] }), "promotion_checkin");
  });

  it("does not charge a browser api_read even when the route names that bucket", async () => {
    const host = await session(hostId);
    const policy = { ...policies.catalogRead, rateLimitBucket: "api_read" as const };
    for (const cookie of [host.cookie, guestPass()]) {
      for (let i = 0; i < 31; i++) {
        const req = request({ cookie: [cookie] });
        const { response, auth } = await handle(policy, req);
        await audit.capture(req, response, auth !== null);
        expect(response.status).toBe(200);
        expect(auth?.rateLimitHeaders).toEqual({});
      }
    }
    expect(limits.lruSizeForTest()).toBe(0);
  });

  it("peeks without consuming", () => {
    for (let i = 0; i < 5; i++) expect(limits.peekLruQuota("admin_export", "u").remaining).toBe(2);
    expect([0, 1, 2].map(() => limits.consumeLruQuota("admin_export", "u").allowed)).toEqual([true, true, false]);
  });

  it("trusts only the rightmost forwarded entry and fails closed in production", async () => {
    const spoofed = new Headers({ "x-forwarded-for": "1.1.1.1, 2.2.2.2, " });
    expect(limits.extractClientIp(spoofed)).toBe("2.2.2.2");
    expect(limits.extractClientIp(new Headers())).toBe("unknown-peer");
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(() => limits.extractClientIp(new Headers())).toThrow(expect.objectContaining({ status: 503 }));
      const req = new Request(`${ORIGIN}/api/v1/test`, { headers: { authorization: "Bearer hb_tok_bad" } });
      const res = await handle(policies.catalogRead, req);
      await audit.capture(req, res.response);
      expect(res.response.status).toBe(503);
    } finally {
      vi.stubEnv("NODE_ENV", "test");
    }
  });
});

describe("T34 token smuggling", () => {
  it("rejects a valid token in the query or a cookie without logging it", async () => {
    const token = await apiToken();
    const host = await session(hostId);
    for (const options of [
      { path: `/api/v1/test?api_token=${token.raw}` },
      { cookie: [`hb_api_token=${token.raw}`] },
      { cookie: [host.cookie, `hb_api_token=${token.raw}`] },
    ]) {
      const res = await call("catalogRead", options);
      expect([res.status, res.code]).toEqual([401, "API_TOKEN_INVALID"]);
    }
    expect(await bucketRows()).toEqual([]);
    expect(logs.join("\n")).not.toContain(token.raw);
  });
});

describe("T35 locked guests and page adapter", () => {
  it("forbids a locked guest on a Co-Host route and lets their display serve media", async () => {
    const guest = await session(guestId);
    const tv = await display();
    expect((await call("houseCodeView", { cookie: [guest.cookie] })).code).toBe("FORBIDDEN_COHOST_REQUIRED");
    expect((await call("media", { cookie: [guest.cookie, tv.cookie] })).auth?.principalType).toBe("DISPLAY_SESSION");
  });

  it("converts a 401 to a 303 that still clears the cookie", async () => {
    const res = await call("catalogPage", { cookie: [guestPass({ expired: true })] });
    expect([res.status, res.response.headers.get("location"), res.cleared]).toEqual([303, "/gate", ["hb_guest_pass"]]);
  });

  it("redirects from a page and never returns Set-Cookie", async () => {
    pageRequest.headers = new Headers({ cookie: guestPass({ expired: true }) });
    await expect(authenticatePage(policies.catalogPage)).rejects.toMatchObject({
      digest: expect.stringContaining("/gate"),
    });

    const old = await session(guestId, { expiresAt: ago(1000) });
    pageRequest.headers = new Headers({ cookie: `${old.cookie}; ${guestPass()}` });
    const allowed = await authenticatePage(policies.catalogPage);
    expect(allowed).toMatchObject({ ok: true, auth: { principalType: "GUEST_PASS", setCookieHeaders: [] } });

    pageRequest.headers = new Headers({ cookie: old.cookie });
    const refused = await authenticatePage(policies.catalogRead);
    expect(refused).toMatchObject({ ok: false, setCookieHeaders: [] });
    expect(!refused.ok && refused.response.headers.getSetCookie()).toEqual([]);
    if (!refused.ok) await audit.capture(request(), refused.response);
  });
});

describe("PostgreSQL outage", () => {
  beforeEach(async () => {
    await closeDb();
    env("DATABASE_URL", "postgresql://homebar:homebar@127.0.0.1:1/homebar_test");
  });
  afterEach(async () => {
    await closeDb();
    env("DATABASE_URL", database.url);
  });

  it("fails closed with a retryable 503 on every credential path", async () => {
    const { rawToken } = generateApiToken();
    for (const options of [
      { headers: { authorization: `Bearer ${rawToken}` } },
      { cookie: ["hb_identity=x"] },
      { cookie: [guestPass()] },
      { cookie: ["hb_display=x"] },
    ]) {
      const res = await call("media", options);
      expect([res.status, res.code, res.retryable, res.auth]).toEqual([503, "SERVICE_UNAVAILABLE", true, null]);
    }
    const page = await call("catalogPage", { cookie: [guestPass()] });
    expect(page.response.status).toBe(503);
  });

  it("fails closed in the bucket and idempotency services", async () => {
    const unavailable = { status: 503, code: "SERVICE_UNAVAILABLE", retryable: true };
    await expect(limits.checkDbBucket("hc:x", 10, 900)).rejects.toMatchObject(unavailable);
    await expect(limits.recordDbBucketFailure("hc:x", 10, 900)).rejects.toMatchObject(unavailable);
    await expect(
      withIdempotencyKey({
        actorKey: "cohost:x",
        idempotencyKey: "k",
        method: "POST",
        path: "/x",
        requestFingerprint: "",
        execute: async () => ({ statusCode: 200, body: {} }),
      }),
    ).rejects.toMatchObject(unavailable);
  });
});

describe("#38 SEC-N2 runtime guard", () => {
  it.each([undefined, "owner", "toString"])("refuses a token with 503 when the policy scope is %s", async (scope) => {
    const unscoped = {
      requiredApiTokenScope: scope,
      allowedPrincipals: ["API_TOKEN"],
      isPromotionRoute: false,
      failureMode: "api_json",
    } as unknown as RoutePolicy;
    const token = await apiToken("read");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await authenticateRequest(request({ headers: token.headers }), unscoped);
      expect(result).toMatchObject({ ok: false, code: "SERVICE_UNAVAILABLE" });
      const logged = warn.mock.calls.flat().join("\n");
      expect(logged).toContain('"event":"api_token_route_policy_missing_scope"');
      expect(logged).not.toContain(token.raw);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("#39 RES-N5 fail-closed cause codes", () => {
  const REQUEST_ID = "req_failclosed";

  /** The 503 body is unchanged and exactly one fixed cause code is logged. */
  async function expectCause(code: string, options: Options) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const req = request({ ...options, headers: { "x-request-id": REQUEST_ID, ...options.headers } });
      if (code === "TRUSTED_PROXY_IP_MISSING") req.headers.delete("x-forwarded-for");
      const res = await handle(policies.catalogRead, req);
      await audit.capture(req, res.response);
      expect(res.response.status).toBe(503);
      expect(await res.response.json()).toEqual({
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "The service is temporarily unavailable.",
          retryable: true,
          requestId: REQUEST_ID,
          details: null,
        },
      });
      expect(warn.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
        { level: "warn", event: "request_failed_closed", requestId: REQUEST_ID, error: "FailClosed", code },
      ]);
    } finally {
      warn.mockRestore();
    }
  }

  it("names a missing guest_access_policy row", async () => {
    const [row] = await getDb().select().from(schema.guestAccessPolicy);
    await getDb().delete(schema.guestAccessPolicy);
    try {
      await expectCause("GUEST_ACCESS_POLICY_MISSING", { cookie: [guestPass()] });
    } finally {
      await getDb().insert(schema.guestAccessPolicy).values(row!);
    }
  });

  it("names an invalid stored API Token scope", async () => {
    const [{ definition, name }] = (
      await getDb().execute<{ name: string; definition: string }>(
        sql`SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint
            WHERE conrelid = 'api_tokens'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%scope%'`,
      )
    ).rows as [{ name: string; definition: string }];
    await getDb().execute(sql.raw(`ALTER TABLE api_tokens DROP CONSTRAINT "${name}"`));
    try {
      const token = await apiToken("root" as "read");
      await expectCause("API_TOKEN_SCOPE_INVALID", { headers: token.headers });
    } finally {
      await getDb().delete(schema.apiTokens);
      await getDb().execute(sql.raw(`ALTER TABLE api_tokens ADD CONSTRAINT "${name}" ${definition}`));
    }
  });

  it("names a missing production proxy IP header", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      await expectCause("TRUSTED_PROXY_IP_MISSING", { headers: { authorization: "Bearer hb_tok_bad" } });

      // The callers outside the middleware correlate the log with their request too.
      const headers = new Headers({ "x-request-id": REQUEST_ID });
      const auth = { principalType: "COHOST_BROWSER", userProfileId: hostId, requestId: REQUEST_ID } as AuthContext;
      const callers = {
        entry: () => handleEntry(new Request(`${ORIGIN}/enter/qr?t=x`, { headers }), "qr"),
        approve: () =>
          approvePairing({ auth, headers, idempotencyKey: null, path: "/approve", readInput: vi.fn() }),
        houseCode: () => verifyHouseCodeAttempt(headers, vi.fn(), REQUEST_ID),
        pairingCreate: () => countPairingCreate(headers, REQUEST_ID),
      };
      for (const [caller, run] of Object.entries(callers)) {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await run().catch(() => {});
        const causes = warn.mock.calls
          .map(([line]) => JSON.parse(line as string))
          .filter((entry) => entry.event === "request_failed_closed");
        warn.mockRestore();
        expect([caller, causes.map((entry) => [entry.code, entry.requestId])]).toEqual([
          caller,
          [["TRUSTED_PROXY_IP_MISSING", REQUEST_ID]],
        ]);
      }
    } finally {
      vi.stubEnv("NODE_ENV", "test");
    }
  });
});
