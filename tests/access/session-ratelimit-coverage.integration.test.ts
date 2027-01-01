// VER-002 T27-T35: session lifetimes, quotas, pairing expiry, session and logout, smuggled tokens and
// locked guests, against the real route handlers where CTR-002 has one.
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as getHouseCode } from "@/app/api/v1/access/house-code/route";
import { POST as logout } from "@/app/api/v1/auth/logout/route";
import { GET as getSession } from "@/app/api/v1/auth/session/route";
import { DELETE as revokeOne } from "@/app/api/v1/promotion/displays/[id]/route";
import { POST as approve } from "@/app/api/v1/promotion/pairings/approve/route";
import { POST as claim } from "@/app/api/v1/promotion/pairings/claim/route";
import { POST as createPairing } from "@/app/api/v1/promotion/pairings/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { authenticatePage } from "@/modules/access/page-auth";
import * as limits from "@/modules/access/rate-limit";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";
import { createLeakAudit } from "./support/leak-scanner";
import { handle, policies } from "./support/test-routes";

const pageRequest = vi.hoisted(() => ({ headers: new Headers(), setCookie: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => pageRequest.headers,
  cookies: async () => ({ getAll: () => [], set: pageRequest.setCookie }),
}));

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const GUEST_EMAIL = "guest@example.com";
const DAY = 86_400_000;
const hostId = "01930000-0000-7000-8000-000000000001";
const guestId = "01930000-0000-7000-8000-000000000002";
const secondHostId = "01930000-0000-7000-8000-000000000003";

let database: EphemeralDb;
let logs: string[];
let ipCounter = 0;
const audit = createLeakAudit();
const nextIp = () => `10.9.0.${++ipCounter}`;
const ago = (ms: number) => new Date(Date.now() - ms);

function env(name: string, value: string) {
  vi.stubEnv(name, value);
  resetEnvForTest();
}

interface Options {
  method?: string;
  cookie?: string[];
  headers?: Record<string, string>;
  body?: unknown;
  ip?: string;
}

function request(path: string, { method = "GET", cookie = [], headers = {}, body, ip = "10.0.0.1" }: Options = {}) {
  const all = new Headers({ "x-forwarded-for": ip, ...headers });
  if (cookie.length) {
    all.set("cookie", cookie.join("; "));
    if (method !== "GET") all.set("origin", ORIGIN);
  }
  return new Request(`${ORIGIN}${path}`, { method, headers: all, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function describeResponse(response: Response) {
  const json = response.headers.get("content-type")?.startsWith("application/json");
  const body = json ? await response.clone().json() : null;
  const cookies = response.headers.getSetCookie();
  return {
    status: response.status,
    headers: response.headers,
    body,
    code: body?.error?.code as string | undefined,
    cookies,
    /** Names of the cookies this response tells the browser to drop. */
    cleared: cookies.filter((c) => c.includes("Max-Age=0")).map((c) => c.split("=", 1)[0]).sort(),
  };
}

/** A real route handler. */
async function send(handler: (req: Request) => Promise<Response>, path: string, options: Options = {}) {
  const req = request(path, options);
  return describeResponse(await audit.capture(req, await handler(req)));
}

/** A test-only policy from `support/test-routes`. */
async function call(policy: keyof typeof policies, options: Options = {}, path = "/api/v1/test") {
  const req = request(path, options);
  const { response, auth } = await handle(policies[policy], req);
  await audit.capture(req, response, auth !== null);
  return { ...(await describeResponse(response)), auth };
}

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
  const id = uuidv7();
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
  const id = uuidv7();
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

async function guestPass({ expired = false } = {}) {
  const [policy] = await getDb().select().from(schema.guestAccessPolicy);
  const now = Math.floor(Date.now() / 1000);
  const iat = expired ? now - 7200 : now;
  return `hb_guest_pass=${signGuestPassToken({ v: 1, ep: policy!.accessEpoch, iat, exp: iat + 3600, src: "code" })}`;
}

const bucketCount = async (key: string) =>
  (await getDb().select().from(schema.rateLimitBuckets).where(eq(schema.rateLimitBuckets.bucketKey, key)))[0]?.count;
const sessionRow = async (id: string) =>
  (await getDb().select().from(schema.userSessions).where(eq(schema.userSessions.id, id)))[0]!;

beforeAll(async () => {
  database = await createMigratedDb("ver002_coverage");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "33".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-client-secret-value",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    COHOST_ALLOWLIST: HOST_EMAIL,
  };
  for (const [name, value] of Object.entries(values)) env(name, value);
  audit.forbid("Google client secret", values.GOOGLE_CLIENT_SECRET);
  await closeDb();
  audit.captureConsole();
  await bootstrapGuestAccessPolicy(getDb());
  await getDb()
    .insert(schema.userProfiles)
    .values([
      { id: hostId, googleSub: "sub-host", displayName: "Host", verifiedEmail: HOST_EMAIL },
      {
        id: guestId,
        googleSub: "sub-guest",
        displayName: "Guest",
        verifiedEmail: GUEST_EMAIL,
        avatarHash16: "0123456789abcdef",
      },
    ]);
});

beforeEach(async () => {
  env("COHOST_ALLOWLIST", HOST_EMAIL);
  limits.resetRateLimitStateForTest();
  await getDb().delete(schema.rateLimitBuckets);
  pageRequest.headers = new Headers();
  pageRequest.setCookie.mockClear();
  logs = audit.captureConsole();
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

describe("shared leak and privacy audit", () => {
  const api = { method: "GET", url: `${ORIGIN}/api/v1/test` };
  const clean = () =>
    new Headers({
      "x-robots-tag": "noindex, nofollow",
      "x-request-id": "req_1",
      "cache-control": "no-store",
      vary: "Authorization, Cookie",
    });

  it("catches each kind of planted leak and every missing privacy header", async () => {
    const own = createLeakAudit();
    const token = generateApiToken().rawToken;
    own.houseCode("VESPER-42");
    own.forbid("Google client secret", "planted-client-secret");
    for (const body of [GUEST_EMAIL, token, "ya29.planted-token", "vesper-42", "planted-client-secret"]) {
      await own.capture(api, new Response(body, { headers: clean() }));
      expect(await own.violations()).toHaveLength(1);
    }
    own.captureConsole();
    console.info("signed in %s", HOST_EMAIL);
    expect(await own.violations()).toEqual(["log line: email address"]);

    await own.capture(api, new Response("{}"));
    expect((await own.violations()).map((problem) => problem.split(": ")[1]!.split(" ")[0])).toEqual([
      "x-robots-tag",
      "x-request-id",
      "cache-control",
      "vary",
    ]);
  });

  it("reports a leak in a header, a JWT, a stored replay and the export", async () => {
    const own = createLeakAudit();
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig";
    await own.capture(api, new Response(jwt, { headers: clean() }));
    expect(await own.violations()).toEqual(["GET /api/v1/test 200: JWT"]);

    const headers = clean();
    headers.set("x-debug", GUEST_EMAIL);
    await own.capture(api, new Response("{}", { headers }));
    expect(await own.violations()).toEqual(["GET /api/v1/test 200: email address"]);

    const key = eq(schema.idempotencyKeys.actorKey, "planted");
    const guest = eq(schema.userProfiles.id, guestId);
    try {
      await getDb()
        .insert(schema.idempotencyKeys)
        .values({
          actorKey: "planted",
          idempotencyKey: "planted",
          method: "POST",
          path: "/api/v1/test",
          requestSha256: Buffer.alloc(32),
          statusCode: 201,
          responseBody: { body: GUEST_EMAIL },
          expiresAt: ago(-DAY),
        });
      expect(await own.violations()).toEqual(["idempotency_keys: email address"]);
      await getDb().delete(schema.idempotencyKeys).where(key);

      await getDb().update(schema.userProfiles).set({ displayName: GUEST_EMAIL }).where(guest);
      expect(await own.violations()).toEqual(["user export: email address"]);
    } finally {
      await getDb().delete(schema.idempotencyKeys).where(key);
      await getDb().update(schema.userProfiles).set({ displayName: "Guest" }).where(guest);
    }
  });

  it("names the route of an unreadable error body and does not carry it forward", async () => {
    const own = createLeakAudit();
    await own.capture(api, new Response("not json", { status: 500, headers: clean() }));
    expect(await own.violations()).toEqual(["GET /api/v1/test 500: the error body is not a JSON error envelope"]);
    expect(await own.violations()).toEqual([]);
    const consumed = new Response("x");
    await consumed.text();
    await expect(own.capture(api, consumed)).rejects.toThrow("before reading its body");
  });

  it("allows a secret only in its one deliberate response", async () => {
    const own = createLeakAudit();
    const token = generateApiToken().rawToken;
    const created = { method: "POST", url: `${ORIGIN}/api/v1/tokens` };
    await own.capture(created, new Response(token, { status: 201, headers: clean() }));
    const reveal = { method: "GET", url: `${ORIGIN}/api/v1/access/house-code` };
    await own.capture(reveal, new Response('{"houseCode":"VESPER-42"}', { headers: clean() }));
    expect(await own.violations()).toEqual([]);
    // Once revealed, the same code anywhere else is a leak.
    await own.capture(api, new Response("VESPER-42", { headers: clean() }));
    expect(await own.violations()).toEqual(["GET /api/v1/test 200: plaintext House Code"]);
  });
});

describe("T27 Co-Host session lifetimes", () => {
  it.each([
    ["past its 14-day expiry despite recent use", () => ({ createdAt: ago(14 * DAY + 1000), expiresAt: ago(1000) })],
    ["last seen 7 days and 1 second ago", () => ({ lastSeenAt: ago(7 * DAY + 1000) })],
  ])("rejects a session %s and clears the cookie", async (_name, extra) => {
    const host = await session(hostId, extra());
    for (const res of [
      await call("houseCodeView", { cookie: [host.cookie] }),
      await send(getHouseCode, "/api/v1/access/house-code", { cookie: [host.cookie] }),
    ]) {
      expect([res.status, res.code, res.cleared]).toEqual([401, "COHOST_SESSION_EXPIRED", ["hb_identity"]]);
    }
  });

  it("accepts a session last seen 6 days ago", async () => {
    const host = await session(hostId, { lastSeenAt: ago(6 * DAY) });
    const res = await send(getHouseCode, "/api/v1/access/house-code", { cookie: [host.cookie] });
    expect([res.status, res.cleared]).toEqual([200, []]);
  });
});

describe("T28 expired credentials", () => {
  it("clears an expired Guest Pass", async () => {
    const res = await call("catalogRead", { cookie: [await guestPass({ expired: true })] });
    expect([res.status, res.code, res.cleared]).toEqual([401, "GUEST_PASS_EXPIRED", ["hb_guest_pass"]]);
  });

  it("counts an expired API Token toward tok401", async () => {
    const token = await apiToken("admin", { expiresAt: ago(1000) });
    const res = await send(getHouseCode, "/api/v1/access/house-code", { headers: token.headers });
    expect([res.status, res.code]).toEqual([401, "API_TOKEN_EXPIRED"]);
    expect(await bucketCount("tok401:10.0.0.1")).toBe(1);
  });
});

describe("T29 quotas and client IP", () => {
  // Frozen, so no bucket refills between two requests.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));

  type Reply = Awaited<ReturnType<typeof send>>;

  function expectRefused(res: Reply, bucket: string, limit: number) {
    expect([res.status, res.code, res.body.error.details.bucket]).toEqual([429, "RATE_LIMITED", bucket]);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(res.headers.get("x-ratelimit-limit")).toBe(String(limit));
    expect(res.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(res.headers.get("x-ratelimit-reset")).toMatch(/^\d+$/);
  }

  it("pair_create refuses the 11th request from one IP", async () => {
    const ip = nextIp();
    for (let i = 0; i < 10; i++) {
      expect((await send(createPairing, "/api/v1/promotion/pairings", { method: "POST", ip })).status).toBe(201);
    }
    expectRefused(await send(createPairing, "/api/v1/promotion/pairings", { method: "POST", ip }), "pair_create", 10);
  });

  const approveUnknown = (options: Options) =>
    send(approve, "/api/v1/promotion/pairings/approve", {
      method: "POST",
      body: { pairingCode: "ABCD-EFGH" },
      ...options,
    });

  it("pair_approve_actor refuses the 11th failure of one actor across IPs", async () => {
    const host = await session(hostId);
    const attempt = () => approveUnknown({ cookie: [host.cookie], ip: nextIp() });
    for (let i = 0; i < 10; i++) expect((await attempt()).code).toBe("PAIRING_CODE_INVALID");
    expectRefused(await attempt(), "pair_approve_actor", 10);
  });

  it("pair_approve_ip refuses the 11th failure from one IP across actors", async () => {
    const ip = nextIp();
    // Two Co-Hosts, so neither actor bucket fills.
    await getDb()
      .insert(schema.userProfiles)
      .values({ id: secondHostId, googleSub: "sub-host-2", displayName: "Host 2", verifiedEmail: HOST_EMAIL });
    const hosts = [await session(hostId), await session(secondHostId)];
    let turn = 0;
    const attempt = () => approveUnknown({ cookie: [hosts[turn++ % 2]!.cookie], ip });
    for (let i = 0; i < 10; i++) {
      const res = await attempt();
      expect(res.code).toBe("PAIRING_CODE_INVALID");
    }
    expectRefused(await attempt(), "pair_approve_ip", 10);
  });

  it("pairing_claim refuses the 31st poll", async () => {
    const created = await send(createPairing, "/api/v1/promotion/pairings", { method: "POST", ip: nextIp() });
    const poll = created.cookies.find((c) => c.startsWith("hb_pair_poll="))!.split(";")[0]!;
    const ip = nextIp();
    const attempt = () => send(claim, "/api/v1/promotion/pairings/claim", { method: "POST", cookie: [poll], ip });
    for (let i = 0; i < 30; i++) expect((await attempt()).status).toBe(200);
    expectRefused(await attempt(), "pairing_claim", 30);
  });

  async function exhaust(allowed: number, attempt: () => Promise<Reply>, bucket: string, limit: number) {
    for (let i = 0; i < allowed; i++) {
      const res = await attempt();
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ratelimit-limit")).toBe(String(limit));
      expect(res.headers.get("x-ratelimit-remaining")).toBe(String(allowed - i - 1));
      expect(res.headers.get("x-ratelimit-reset")).toMatch(/^\d+$/);
    }
    expectRefused(await attempt(), bucket, limit);
  }

  it("api_read refuses the 31st rapid token read", async () => {
    const { headers } = await apiToken("read");
    await exhaust(30, () => call("catalogRead", { headers }), "api_read", 120);
  });

  it("api_mutation refuses the 11th rapid token write", async () => {
    const { headers } = await apiToken("write");
    await exhaust(10, () => call("adminWrite", { method: "POST", headers }), "api_mutation", 30);
  });

  it("photo_upload refuses the 11th upload by an API Token", async () => {
    const { headers } = await apiToken("write");
    await exhaust(10, () => call("upload", { method: "POST", headers }), "photo_upload", 10);
  });

  it("photo_upload refuses the 11th upload by a Co-Host browser", async () => {
    const host = await session(hostId);
    await exhaust(10, () => call("upload", { method: "POST", cookie: [host.cookie] }), "photo_upload", 10);
  });

  it("admin_export peeks without consuming and refuses the third consume", () => {
    for (let i = 0; i < 5; i++) expect(limits.peekLruQuota("admin_export", "host").remaining).toBe(2);
    const taken = [0, 1, 2].map(() => limits.consumeLruQuota("admin_export", "host"));
    expect(taken.map((decision) => decision.allowed)).toEqual([true, true, false]);
    expect(taken[2]!.retryAfterSeconds).toBeGreaterThan(0);
    expect(limits.rateLimitHeadersFor(taken[2]!)).toMatchObject({
      "X-RateLimit-Limit": "2",
      "X-RateLimit-Remaining": "0",
    });
  });

  it("keys a bucket on the rightmost forwarded address", async () => {
    await send(createPairing, "/api/v1/promotion/pairings", { method: "POST", ip: "1.1.1.1, 2.2.2.2" });
    const rows = await getDb().select().from(schema.rateLimitBuckets);
    expect(rows.map((row) => row.bucketKey)).toEqual(["pair_create:2.2.2.2"]);
  });

  it("fails closed with 503 in production when the proxy header is missing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      const req = new Request(`${ORIGIN}/api/v1/promotion/pairings`, { method: "POST" });
      const res = await describeResponse(await audit.capture(req, await createPairing(req)));
      expect([res.status, res.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
      expect(await getDb().select().from(schema.rateLimitBuckets)).toEqual([]);
    } finally {
      vi.stubEnv("NODE_ENV", "test");
    }
  });
});

describe("T30 late claim", () => {
  it("expires the approved pairing, wipes the handoff and clears the poll cookie", async () => {
    const host = await session(hostId);
    const created = await send(createPairing, "/api/v1/promotion/pairings", { method: "POST", ip: nextIp() });
    const poll = created.cookies.find((c) => c.startsWith("hb_pair_poll="))!.split(";")[0]!;
    const approved = await send(approve, "/api/v1/promotion/pairings/approve", {
      method: "POST",
      cookie: [host.cookie],
      body: { pairingCode: created.body.pairingCode },
    });
    expect(approved.status).toBe(201);
    const row = async () =>
      (
        await getDb()
          .select()
          .from(schema.displayPairingCodes)
          .where(eq(schema.displayPairingCodes.id, created.body.pairingId))
      )[0]!;
    const sealed = await row();
    expect(sealed.handoffCiphertext).not.toBeNull();
    expect(sealed.handoffNonce).not.toBeNull();

    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(created.body.expiresAt) + 1000 });
    const res = await send(claim, "/api/v1/promotion/pairings/claim", { method: "POST", cookie: [poll] });
    expect([res.status, res.code, res.cleared]).toEqual([401, "PAIRING_CODE_INVALID", ["hb_pair_poll"]]);
    expect(await row()).toMatchObject({ status: "expired", handoffCiphertext: null, handoffNonce: null });
  });
});

describe("T31 session view", () => {
  const view = (cookie: string[] = []) => send(getSession, "/api/v1/auth/session", { cookie });

  it("gives an anonymous caller neither epoch nor user", async () => {
    const res = await view();
    expect(res.body).toMatchObject({
      principalType: "ANONYMOUS",
      accessEpoch: null,
      user: null,
      guestPassExpiresAt: null,
    });
  });

  it("gives a locked Google guest no epoch and no avatar", async () => {
    const res = await view([(await session(guestId)).cookie]);
    expect(res.body).toMatchObject({
      principalType: "BAR_GUEST_AUTH_LOCKED",
      accessEpoch: null,
      user: { id: guestId, avatarUrl: null },
    });
  });

  it("gives a Guest Pass holder an expiry and no user", async () => {
    const res = await view([await guestPass()]);
    const [policy] = await getDb().select().from(schema.guestAccessPolicy);
    expect(res.body).toMatchObject({ principalType: "GUEST_PASS", user: null, accessEpoch: policy!.accessEpoch });
    expect(res.body.guestPassExpiresAt).toMatch(/Z$/);
  });
});

describe("T32 logout", () => {
  it.each([false, true])("revokes the session with clearGuestPass=%s and refuses the old cookie", async (clear) => {
    const host = await session(hostId);
    const res = await send(logout, "/api/v1/auth/logout", {
      method: "POST",
      cookie: [host.cookie, await guestPass()],
      body: { clearGuestPass: clear },
    });
    expect(res.status).toBe(200);
    expect(res.cleared).toEqual(clear ? ["hb_guest_pass", "hb_identity"] : ["hb_identity"]);
    expect((await sessionRow(host.id)).revokedAt).not.toBeNull();

    const reused = await send(getHouseCode, "/api/v1/access/house-code", { cookie: [host.cookie] });
    expect([reused.status, reused.code, reused.cleared]).toEqual([401, "COHOST_SESSION_EXPIRED", ["hb_identity"]]);
  });
});

describe("T33 revoking an idle-expired display", () => {
  it("records an individual revocation that later use reports", async () => {
    const host = await session(hostId);
    const tv = await display({ createdAt: ago(31 * DAY) });
    const res = await send(
      (req) => revokeOne(req, { params: Promise.resolve({ id: tv.id }) }),
      `/api/v1/promotion/displays/${tv.id}`,
      { method: "DELETE", cookie: [host.cookie] },
    );
    expect([res.status, res.body.alreadyRevoked]).toEqual([200, false]);
    const [row] = await getDb()
      .select()
      .from(schema.promotionDisplaySessions)
      .where(eq(schema.promotionDisplaySessions.id, tv.id));
    expect(row!.revokedReason).toBe("individual");

    const later = await send(getSession, "/api/v1/auth/session", { cookie: [tv.cookie] });
    expect([later.status, later.code]).toEqual([401, "DISPLAY_SESSION_REVOKED"]);
  });
});

describe("T34 API Token outside the Authorization header", () => {
  it.each(["query", "cookie"])("is refused in the %s and never logged", async (place) => {
    const token = await apiToken();
    const query = place === "query" ? `?api_token=${token.raw}` : "";
    const options = place === "cookie" ? { cookie: [`hb_api_token=${token.raw}`] } : {};
    for (const res of [
      await call("catalogRead", options, `/api/v1/test${query}`),
      await send(getHouseCode, `/api/v1/access/house-code${query}`, options),
    ]) {
      expect([res.status, res.code]).toEqual([401, "API_TOKEN_INVALID"]);
    }
    await limits.flushThrottledWritesForTest();
    const [row] = await getDb().select().from(schema.apiTokens).where(eq(schema.apiTokens.id, token.id));
    expect(row!.lastUsedAt).toBeNull();
    expect(logs.join("\n")).not.toContain(token.raw);
  });
});

describe("T35 locked guests and the page adapter", () => {
  it("forbids a locked guest on a Co-Host-only route", async () => {
    const res = await call("houseCodeView", { cookie: [(await session(guestId)).cookie] });
    expect([res.status, res.code]).toEqual([403, "FORBIDDEN_COHOST_REQUIRED"]);
  });

  it("authorizes a locked guest's paired browser as its display", async () => {
    const tv = await display();
    const res = await call("media", { cookie: [(await session(guestId)).cookie, tv.cookie] });
    expect(res.auth).toMatchObject({ principalType: "DISPLAY_SESSION", displaySessionId: tv.id });
  });

  it.each([
    ["Guest Pass", () => guestPass({ expired: true })],
    ["identity", async () => (await session(guestId, { expiresAt: ago(1000) })).cookie],
  ])("redirects a page with a stale %s cookie to /gate without setting any", async (_name, cookie) => {
    pageRequest.headers = new Headers({ cookie: await cookie() });
    await expect(authenticatePage(policies.catalogPage)).rejects.toMatchObject({
      digest: expect.stringMatching(/^NEXT_REDIRECT;replace;\/gate;/),
    });
    expect(pageRequest.setCookie).not.toHaveBeenCalled();
  });
});
