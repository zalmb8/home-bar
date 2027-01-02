// VER-002 T21-T24 against the real STR-011 route handlers.
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE as revokeOne } from "@/app/api/v1/tokens/[id]/route";
import { DELETE as revokeAll, GET as listTokens, POST as createToken } from "@/app/api/v1/tokens/route";
import { DELETE as purge } from "@/app/api/v1/users/[userId]/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { getUserProfilesForExport } from "@/modules/access/projections";
import * as limits from "@/modules/access/rate-limit";
import { enqueueMediaDeletions, triggerOutboxDrain } from "@/modules/media/outbox";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";
import { createLeakAudit } from "./support/leak-scanner";

// The real drain would remove the outbox row under the assertions.
vi.mock("@/modules/media/outbox", async (original) => {
  const actual = await original<typeof import("@/modules/media/outbox")>();
  return { ...actual, enqueueMediaDeletions: vi.fn(actual.enqueueMediaDeletions), triggerOutboxDrain: vi.fn() };
});

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const SECOND_EMAIL = "second@example.com";
const GUEST_EMAIL = "guest@example.com";
const DAY = 86_400_000;
const hostId = "01930000-0000-7000-8000-000000000001";
const secondId = "01930000-0000-7000-8000-000000000002";
const cocktailId = "01930000-0000-7000-8000-0000000000c1";
const AVATAR = "0123456789abcdef";

let database: EphemeralDb;
const audit = createLeakAudit();
const { logs } = audit;

const ago = (ms: number) => new Date(Date.now() - ms);

interface Options {
  method?: string;
  cookie?: string[];
  headers?: Record<string, string>;
  body?: unknown;
}

async function send(handler: (req: Request) => Promise<Response>, path: string, options: Options = {}) {
  const { method = "GET", cookie = [], headers = {}, body } = options;
  const all = new Headers({ "x-forwarded-for": "10.0.0.1", ...headers });
  if (cookie.length) {
    all.set("cookie", cookie.join("; "));
    if (method !== "GET" && !all.has("origin")) all.set("origin", ORIGIN);
  }
  const request = new Request(`${ORIGIN}${path}`, {
    method,
    headers: all,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await audit.capture(request, await handler(request));
  const text = await response.text();
  const parsed = JSON.parse(text);
  return {
    status: response.status,
    headers: response.headers,
    text,
    body: parsed,
    code: parsed?.error?.code as string | undefined,
  };
}

async function profile(extra: Partial<typeof schema.userProfiles.$inferInsert> = {}) {
  const id = extra.id ?? uuidv7();
  await getDb()
    .insert(schema.userProfiles)
    .values({ googleSub: id, displayName: "Guest", verifiedEmail: GUEST_EMAIL, ...extra, id });
  return id;
}

async function session(userProfileId: string) {
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.userSessions)
    .values({ id: uuidv7(), userProfileId, tokenHash: sha256Bytes(raw), deploymentGen: "1", expiresAt: ago(-DAY) });
  return `hb_identity=${raw}`;
}

async function apiToken(
  scope: "read" | "write" | "admin",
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
      label: `${scope} script`,
      scope,
      deploymentGen: "1",
      createdByDisplayName: "Host",
      expiresAt: ago(-DAY),
      ...extra,
    });
  return { id, rawToken, headers: { authorization: `Bearer ${rawToken}` } };
}

const tokenRow = async (id: string) =>
  (await getDb().select().from(schema.apiTokens).where(eq(schema.apiTokens.id, id)))[0]!;
const create = (cookie: string, body: unknown, headers?: Record<string, string>) =>
  send(createToken, "/api/v1/tokens", { method: "POST", cookie: [cookie], body, headers });
const list = (cookie: string, query = "") => send(listTokens, `/api/v1/tokens${query}`, { cookie: [cookie] });
const revoke = (id: string, options: Options) =>
  send((req) => revokeOne(req, { params: Promise.resolve({ id }) }), `/api/v1/tokens/${id}`, {
    method: "DELETE",
    ...options,
  });
const purgeUser = (userId: string, options: Options, query = "?confirm=true") =>
  send((req) => purge(req, { params: Promise.resolve({ userId }) }), `/api/v1/users/${userId}${query}`, {
    method: "DELETE",
    ...options,
  });
/** A read-scoped call to a route an API Token may use: the discovery document. */
async function callWithToken(headers: Record<string, string>) {
  const { GET } = await import("@/app/api/v1/openapi.json/route");
  return send(GET, "/api/v1/openapi.json", { headers });
}

const setEnv = (name: string, value: string) => {
  vi.stubEnv(name, value);
  resetEnvForTest();
};

beforeAll(async () => {
  database = await createMigratedDb("ver002_tokens");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "33".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  setEnv("COHOST_ALLOWLIST", `${HOST_EMAIL},${SECOND_EMAIL}`);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());
  await profile({ id: hostId, displayName: "Host", verifiedEmail: HOST_EMAIL });
  await profile({ id: secondId, displayName: "Second", verifiedEmail: SECOND_EMAIL });
  await getDb().insert(schema.cocktails).values({ id: cocktailId, name: "Negroni", preparationSteps: ["Stir"] });
});

beforeEach(async () => {
  setEnv("COHOST_ALLOWLIST", `${HOST_EMAIL},${SECOND_EMAIL}`);
  setEnv("API_TOKEN_GENERATION", "1");
  limits.resetRateLimitStateForTest();
  await getDb().delete(schema.rateLimitBuckets);
  await getDb().delete(schema.apiTokens);
  await getDb().delete(schema.mediaDeletionOutbox);
  vi.mocked(triggerOutboxDrain).mockClear();
  audit.captureConsole();
});

afterEach(async () => {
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

describe("T21 API Token management", () => {
  it("hard-bans every API Token, including admin, from all four operations", async () => {
    const admin = await apiToken("admin");
    const headers = admin.headers;
    for (const res of [
      await send(createToken, "/api/v1/tokens", { method: "POST", headers, body: { label: "x", scope: "read" } }),
      await send(listTokens, "/api/v1/tokens", { headers }),
      await send(revokeAll, "/api/v1/tokens", { method: "DELETE", headers }),
      await revoke(admin.id, { headers }),
    ]) {
      expect([res.status, res.code]).toEqual([403, "API_TOKEN_ACTION_FORBIDDEN"]);
      expect(res.body.error.details).toEqual({ reason: "API_TOKEN_MANAGEMENT_REQUIRES_COHOST_BROWSER" });
    }
    expect((await tokenRow(admin.id)).revokedAt).toBeNull();
    expect(await getDb().select().from(schema.apiTokens)).toHaveLength(1);
  });

  it("rejects out-of-range and conflicting lifetimes without clamping", async () => {
    const host = await session(hostId);
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const base = { label: "x", scope: "write" };
    for (const extra of [
      { ttlSeconds: 3599 },
      { ttlSeconds: 31_536_001 },
      { ttlSeconds: 1e13 },
      { ttlSeconds: -1e13 },
      { label: "a\ud800" },
      { ttlSeconds: 3600, expiresAt: at(2 * DAY) },
      { expiresAt: at(30 * 60_000) },
      { expiresAt: at(366 * DAY) },
      { expiresAt: "tomorrow" },
      { ttlSeconds: 3600.5 },
      { scope: "owner" },
      { label: "   " },
      { label: "x".repeat(81) },
    ]) {
      const res = await create(host, { ...base, ...extra });
      expect([res.status, res.code], JSON.stringify(extra)).toEqual([422, "VALIDATION_ERROR"]);
      expect(res.body.error.details.fields.length).toBeGreaterThan(0);
    }
    const short = await create(host, { ...base, ttlSeconds: 3599 });
    expect(short.body.error.details.fields[0].message).toMatch(/3600.*31536000/);
    expect(await getDb().select().from(schema.apiTokens)).toHaveLength(0);

    for (const extra of [{ ttlSeconds: 3600 }, { ttlSeconds: 31_536_000 }, { expiresAt: at(2 * DAY) }]) {
      expect((await create(host, { ...base, ...extra })).status).toBe(201);
    }
  });

  it("rejects a misspelled key instead of defaulting the lifetime", async () => {
    const host = await session(hostId);
    const res = await create(host, { label: "x", scope: "read", ttlSecond: 3600 });
    expect([res.status, res.code]).toEqual([422, "VALIDATION_ERROR"]);
    expect(res.body.error.details.fields).toMatchObject([{ code: "unrecognized_keys" }]);
    expect(await getDb().select().from(schema.apiTokens)).toHaveLength(0);
  });

  it("returns the secret once, defaults to 90 days and caches nothing", async () => {
    const host = await session(hostId);
    const res = await create(host, { label: "  Home sync  ", scope: "write" }, { "idempotency-key": "same-key" });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body).toMatchObject({
      label: "Home sync",
      scope: "write",
      status: "active",
      lastUsedAt: null,
      createdByDisplayName: "Host",
      creatorIsFormerCoHost: false,
    });
    const { token, tokenPrefix, maskedToken, createdAt, expiresAt, id } = res.body;
    expect(token).toMatch(/^hb_tok_[0-9A-Za-z]{8}_[A-Za-z0-9_-]{43}$/);
    expect(maskedToken).toBe(`hb_tok_${tokenPrefix}\u2026`);
    expect(Date.parse(expiresAt) - Date.parse(createdAt)).toBe(90 * DAY);
    expect(await getDb().select().from(schema.idempotencyKeys)).toHaveLength(0);
    expect(await tokenRow(id)).toMatchObject({ createdByUserId: hostId, deploymentGen: "1" });
    expect((await callWithToken({ authorization: `Bearer ${token}` })).status).toBe(200);

    const listed = await list(host);
    expect(listed.body.items[0]).toMatchObject({ id, maskedToken, creatorIsFormerCoHost: false });
    for (const secret of [token, sha256Bytes(token).toString("hex"), "tokenHash", "@"]) {
      expect(listed.text).not.toContain(secret);
    }
    expect(logs.join("\n")).not.toContain(token);
  });

  it("flags a removed or purged creator and exposes no email", async () => {
    const creator = await profile({ displayName: "Leaver", verifiedEmail: "leaver@example.com" });
    setEnv("COHOST_ALLOWLIST", `${HOST_EMAIL},${SECOND_EMAIL},leaver@example.com`);
    const made = await create(await session(creator), { label: "theirs", scope: "read" });
    const second = await session(secondId);
    expect((await list(second)).body.items[0].creatorIsFormerCoHost).toBe(false);

    setEnv("COHOST_ALLOWLIST", SECOND_EMAIL);
    for (const step of ["removed", "purged"]) {
      const res = await list(second);
      expect(res.body.items[0], step).toMatchObject({ creatorIsFormerCoHost: true, createdByDisplayName: "Leaver" });
      expect(res.text).not.toContain("@");
      if (step === "removed") expect((await purgeUser(creator, { cookie: [second] })).status).toBe(200);
    }
    expect((await tokenRow(made.body.id)).createdByUserId).toBeNull();
  });

  it("paginates strictly, filters by derived status and sorts newest first", async () => {
    const host = await session(hostId);
    const older = await apiToken("read", { createdAt: ago(3 * DAY) });
    const newer = await apiToken("read", { createdAt: ago(2 * DAY) });
    const expired = await apiToken("read", { createdAt: ago(4 * DAY), expiresAt: ago(DAY) });
    const revoked = await apiToken("read", { createdAt: ago(DAY), revokedAt: new Date(), revokedReason: "individual" });
    const ids = async (query: string) => (await list(host, query)).body.items.map((item: { id: string }) => item.id);

    expect(await ids("")).toEqual([newer.id, older.id]);
    expect(await ids("?status=expired")).toEqual([expired.id]);
    expect(await ids("?status=revoked")).toEqual([revoked.id]);
    expect(await ids("?status=all")).toEqual([revoked.id, newer.id, older.id, expired.id]);
    expect((await list(host, "?status=all&limit=1&offset=1")).body.pagination).toEqual({
      limit: 1,
      offset: 1,
      total: 4,
      hasMore: true,
    });
    for (const query of ["?limit=0", "?limit=101", "?offset=-1", "?status=gone"]) {
      expect((await list(host, query)).status, query).toBe(422);
    }
  });
});

describe("refused callers", () => {
  it("rejects anonymous, Guest Pass, display and cross-origin callers on every token and purge operation", async () => {
    const guest = await profile();
    const token = await apiToken("read");
    const [access] = await getDb().select().from(schema.guestAccessPolicy);
    const iat = Math.floor(Date.now() / 1000);
    const pass = signGuestPassToken({ v: 1, ep: access!.accessEpoch, iat, exp: iat + 3600, src: "code" });
    const displayToken = generateOpaqueToken();
    await getDb().insert(schema.promotionDisplaySessions).values({
      id: uuidv7(),
      tokenHash: sha256Bytes(displayToken),
      pairedByActorType: "cohost_browser",
      pairedByLabel: "Host",
    });
    const host = await session(hostId);

    const operations: [string, boolean, (options: Options) => ReturnType<typeof send>][] = [
      [
        "create",
        true,
        (options) =>
          send(createToken, "/api/v1/tokens", { method: "POST", body: { label: "x", scope: "read" }, ...options }),
      ],
      ["list", false, (options) => send(listTokens, "/api/v1/tokens", options)],
      ["revoke all", true, (options) => send(revokeAll, "/api/v1/tokens", { method: "DELETE", ...options })],
      ["revoke one", true, (options) => revoke(token.id, options)],
      ["purge", true, (options) => purgeUser(guest, options)],
    ];
    for (const [name, mutates, call] of operations) {
      const callers: [Options, number, string][] = [
        [{}, 401, "AUTH_REQUIRED"],
        [{ cookie: [`hb_guest_pass=${pass}`] }, 403, "FORBIDDEN_COHOST_REQUIRED"],
        [{ cookie: [`hb_display=${displayToken}`] }, 403, "FORBIDDEN_SCOPE"],
      ];
      if (mutates) {
        callers.push([{ cookie: [host], headers: { origin: "https://evil.example" } }, 400, "BAD_REQUEST"]);
      }
      for (const [options, status, code] of callers) {
        const res = await call(options);
        expect([res.status, res.code], name).toEqual([status, code]);
        if (status === 400) expect(res.body.error.details, name).toEqual({ reason: "csrf_origin_mismatch" });
      }
    }
    expect(await getDb().select().from(schema.apiTokens)).toHaveLength(1);
    expect((await tokenRow(token.id)).revokedAt).toBeNull();
    expect((await getUserProfilesForExport()).some((row) => row.id === guest)).toBe(true);
  });
});

describe("T22 revocation", () => {
  it("revokes active and expired tokens at once and is idempotent", async () => {
    const host = await session(hostId);
    const active = await apiToken("read");
    const expired = await apiToken("read", { expiresAt: ago(DAY) });
    expect((await callWithToken(active.headers)).status).toBe(200);

    for (const token of [active, expired]) {
      const first = await revoke(token.id, { cookie: [host] });
      expect([first.status, first.body.status, first.body.alreadyRevoked]).toEqual([200, "revoked", false]);
      const again = await revoke(token.id, { cookie: [host] });
      expect(again.body).toEqual({ ...first.body, alreadyRevoked: true });
      expect((await tokenRow(token.id)).revokedReason).toBe("individual");
      const used = await callWithToken(token.headers);
      expect([used.status, used.code]).toEqual([401, "API_TOKEN_REVOKED"]);
    }
    expect((await revoke(uuidv7(), { cookie: [host] })).status).toBe(404);
    expect((await revoke("nope", { cookie: [host] })).status).toBe(400);
    expect((await revoke("nope", {})).status).toBe(401);

    const rest = [await apiToken("write"), await apiToken("admin"), await apiToken("read", { expiresAt: ago(DAY) })];
    const all = await send(revokeAll, "/api/v1/tokens", { method: "DELETE", cookie: [host] });
    expect([all.status, all.body.revokedCount]).toEqual([200, 3]);
    for (const token of rest) {
      expect((await callWithToken(token.headers)).code).toBe("API_TOKEN_REVOKED");
      expect((await tokenRow(token.id)).revokedReason).toBe("revoke_all");
    }
    const repeat = await send(revokeAll, "/api/v1/tokens", { method: "DELETE", cookie: [host] });
    expect(repeat.body.revokedCount).toBe(0);
  });

  it("treats a stale deployment generation as revoked before reconciliation", async () => {
    const host = await session(hostId);
    const token = await apiToken("read");
    setEnv("API_TOKEN_GENERATION", "2");
    expect((await list(host, "?status=active")).body.pagination.total).toBe(0);
    expect((await list(host, "?status=revoked")).body.items[0]).toMatchObject({ id: token.id, status: "revoked" });
    expect((await callWithToken(token.headers)).code).toBe("API_TOKEN_REVOKED");
  });
});

describe("T23 guest purge", () => {
  const cookie = async () => [await session(hostId)];
  const exists = async (id: string) => (await getUserProfilesForExport()).some((row) => row.id === id);

  it("requires confirmation, a well-formed id, an existing profile and admin scope", async () => {
    const guest = await profile();
    const host = await cookie();
    for (const query of ["", "?confirm=false", "?confirm=TRUE"]) {
      const res = await purgeUser(guest, { cookie: host }, query);
      expect([res.status, res.code]).toEqual([409, "CONFIRMATION_REQUIRED"]);
      expect(res.body.error.details).toEqual({
        requiredField: "confirm",
        impact: "permanently_purges_guest_profile_sessions_and_avatar",
      });
    }
    expect((await purgeUser("nope", { cookie: host })).status).toBe(400);
    expect((await purgeUser(uuidv7(), { cookie: host })).status).toBe(404);
    const write = await purgeUser(guest, { headers: (await apiToken("write")).headers });
    expect([write.status, write.code]).toEqual([403, "API_TOKEN_INSUFFICIENT_SCOPE"]);
    expect(write.body.error.details).toEqual({ requiredScope: "admin", actualScope: "write" });
    expect(await exists(guest)).toBe(true);
    expect((await purgeUser(guest, { headers: (await apiToken("admin")).headers })).status).toBe(200);
  });

  it("refuses a Co-Host and a user with Reviews or retained hides", async () => {
    const reviewer = await profile({ avatarHash16: AVATAR });
    const hidden = await profile();
    await getDb()
      .insert(schema.reviews)
      .values({ id: uuidv7(), cocktailId, authorUserId: reviewer, ratingHalfStars: 8 });
    await getDb()
      .insert(schema.reviewHides)
      .values({ id: uuidv7(), cocktailId, authorUserId: hidden, hiddenByActorType: "cohost" });
    const host = await cookie();
    for (const [id, details] of [
      [secondId, { isActiveCoHost: true, remainingReviews: 0, retainedHides: 0 }],
      [reviewer, { isActiveCoHost: false, remainingReviews: 1, retainedHides: 0 }],
      [hidden, { isActiveCoHost: false, remainingReviews: 0, retainedHides: 1 }],
    ] as const) {
      await session(id);
      const res = await purgeUser(id, { cookie: host });
      expect([res.status, res.code]).toEqual([409, "REFERENCE_CONFLICT"]);
      expect(res.body.error.details).toEqual(details);
      expect(res.text).not.toContain("@");
      expect(await exists(id)).toBe(true);
      expect(
        await getDb().select().from(schema.userSessions).where(eq(schema.userSessions.userProfileId, id)),
      ).not.toHaveLength(0);
    }
    expect(await getDb().select().from(schema.mediaDeletionOutbox)).toHaveLength(0);
    expect(triggerOutboxDrain).not.toHaveBeenCalled();
  });

  it("purges an eligible guest atomically and keeps token history", async () => {
    const guest = await profile({ avatarHash16: AVATAR });
    await session(guest);
    await session(guest);
    const token = await apiToken("read", { createdByUserId: guest, createdByDisplayName: "Former" });
    const host = await cookie();

    const res = await purgeUser(guest, { cookie: host });
    expect([res.status, res.body]).toEqual([
      200,
      { id: guest, purged: true, sessionsRevoked: 2, avatarCleanupEnqueued: true },
    ]);
    expect(await exists(guest)).toBe(false);
    expect(
      await getDb().select().from(schema.userSessions).where(eq(schema.userSessions.userProfileId, guest)),
    ).toHaveLength(0);
    const queued = await getDb().select().from(schema.mediaDeletionOutbox);
    expect(queued.map((row) => row.objectKey)).toEqual([`avatars/${guest}/${AVATAR}.webp`]);
    expect(triggerOutboxDrain).toHaveBeenCalledOnce();
    expect(await tokenRow(token.id)).toMatchObject({ createdByUserId: null, createdByDisplayName: "Former" });
    expect((await list(host[0]!)).body.items[0].creatorIsFormerCoHost).toBe(true);
  });

  it("rolls the whole purge back when the avatar cannot be queued", async () => {
    const guest = await profile({ avatarHash16: AVATAR });
    await session(guest);
    const { enqueueMediaDeletions: enqueue } =
      await vi.importActual<typeof import("@/modules/media/outbox")>("@/modules/media/outbox");
    // Fails after the outbox insert, so that row has to roll back too.
    vi.mocked(enqueueMediaDeletions).mockImplementationOnce(async (tx, keys) => {
      await enqueue(tx, keys);
      throw new Error("enqueue failed");
    });

    const res = await purgeUser(guest, { cookie: await cookie() });
    expect([res.status, res.code]).toEqual([500, "INTERNAL_ERROR"]);
    expect(await exists(guest)).toBe(true);
    expect(
      await getDb().select().from(schema.userSessions).where(eq(schema.userSessions.userProfileId, guest)),
    ).toHaveLength(1);
    expect(await getDb().select().from(schema.mediaDeletionOutbox)).toHaveLength(0);
    expect(triggerOutboxDrain).not.toHaveBeenCalled();
  });

  it("skips avatar cleanup when there is no avatar", async () => {
    const guest = await profile({ verifiedEmail: null });
    const res = await purgeUser(guest, { cookie: await cookie() });
    expect(res.body).toMatchObject({ purged: true, sessionsRevoked: 0, avatarCleanupEnqueued: false });
    expect(await getDb().select().from(schema.mediaDeletionOutbox)).toHaveLength(0);
    expect(triggerOutboxDrain).not.toHaveBeenCalled();
  });

  it("waits for a concurrent Review and then refuses", async () => {
    const guest = await profile();
    const host = await cookie();
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO reviews (id, cocktail_id, author_user_id, rating_half_stars) VALUES ($1, $2, $3, 6)",
        [uuidv7(), cocktailId, guest],
      );
      const pending = purgeUser(guest, { cookie: host });
      await vi.waitFor(async () => {
        const { rows } = await getDb().execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(rows.length).toBeGreaterThan(0);
        // Above the 1s default for slow runners, below the 3s statement timeout.
      }, { timeout: 2000 });
      await client.query("COMMIT");
      const res = await pending;
      expect([res.status, res.body.error.details.remainingReviews]).toEqual([409, 1]);
    } finally {
      await client.end();
    }
  });

  it("reports a statement timeout as 503 without logging anything private", async () => {
    const guest = await profile();
    const host = await cookie();
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    const timeout = process.env.DB_STATEMENT_TIMEOUT_MS;
    try {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM user_profiles WHERE id = $1 FOR UPDATE", [guest]);
      // The shortest value the env schema accepts. The new pool picks it up.
      setEnv("DB_STATEMENT_TIMEOUT_MS", "500");
      await closeDb();
      const res = await purgeUser(guest, { cookie: host });
      expect([res.status, res.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
      expect(logs.join("\n")).toContain("57014");
      expect(logs.join("\n")).not.toContain("@");
    } finally {
      await client.end();
      await limits.flushThrottledWritesForTest();
      vi.stubEnv("DB_STATEMENT_TIMEOUT_MS", timeout);
      resetEnvForTest();
      await closeDb();
    }
    expect(await exists(guest)).toBe(true);
  });
});

describe("T24 gated OpenAPI discovery", () => {
  const EXPECTED = [
    "delete /api/v1/promotion/displays",
    "delete /api/v1/promotion/displays/{id}",
    "delete /api/v1/tokens",
    "delete /api/v1/tokens/{id}",
    "delete /api/v1/users/{userId}",
    "get /api/v1/access/house-code",
    "get /api/v1/auth/session",
    "get /api/v1/openapi.json",
    "get /api/v1/promotion/displays",
    "get /api/v1/tokens",
    "post /api/v1/access/house-code",
    "post /api/v1/access/invite-links",
    "post /api/v1/auth/house-code",
    "post /api/v1/auth/logout",
    "post /api/v1/promotion/displays/local-unpair",
    "post /api/v1/promotion/pairings",
    "post /api/v1/promotion/pairings/approve",
    "post /api/v1/promotion/pairings/claim",
    "post /api/v1/tokens",
  ];
  // Later epics add their own paths to the document; the exact assertion covers EPC-002's.
  const EPC_002_PATHS = new Set(EXPECTED.map((operation) => operation.split(" ")[1]));

  it("serves the full static document to Co-Hosts and API Tokens only", async () => {
    vi.resetModules();
    const { GET } = await import("@/app/api/v1/openapi.json/route");
    const get = (options: Options = {}) => send(GET, "/api/v1/openapi.json", options);

    const [access] = await getDb().select().from(schema.guestAccessPolicy);
    const iat = Math.floor(Date.now() / 1000);
    const pass = signGuestPassToken({ v: 1, ep: access!.accessEpoch, iat, exp: iat + 3600, src: "code" });
    const displayToken = generateOpaqueToken();
    await getDb().insert(schema.promotionDisplaySessions).values({
      id: uuidv7(),
      tokenHash: sha256Bytes(displayToken),
      pairedByActorType: "cohost_browser",
      pairedByLabel: "Host",
    });
    const refused: [Options, number, string][] = [
      [{}, 401, "AUTH_REQUIRED"],
      [{ cookie: [`hb_guest_pass=${pass}`] }, 403, "FORBIDDEN_COHOST_REQUIRED"],
      [{ cookie: [`hb_display=${displayToken}`] }, 403, "FORBIDDEN_SCOPE"],
    ];
    for (const [options, status, code] of refused) {
      const res = await get(options);
      expect([res.status, res.code]).toEqual([status, code]);
    }

    const host = await session(hostId);
    const read = await apiToken("read");
    for (const options of [
      { cookie: [host] },
      { headers: read.headers },
      { headers: (await apiToken("write")).headers },
      { headers: (await apiToken("admin")).headers },
    ]) {
      const res = await get(options);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("private, no-cache");
      expect(res.headers.get("vary")).toBe("Authorization, Cookie");
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(res.headers.get("x-request-id")).toMatch(/^req_/);
      expect(res.headers.has("x-ratelimit-limit")).toBe("headers" in options);

      const doc = res.body;
      expect(doc.openapi).toBe("3.1.0");
      const operations = Object.entries(doc.paths as Record<string, object>).flatMap(([path, item]) =>
        Object.keys(item).map((method) => `${method} ${path}`),
      );
      expect(operations.filter((operation) => EPC_002_PATHS.has(operation.split(" ")[1])).sort()).toEqual(EXPECTED);
      expect(doc.components.securitySchemes.BearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
      expect(doc.components.securitySchemes.PairPollCookie).toMatchObject({ in: "cookie", name: "hb_pair_poll" });
      expect(doc.paths["/api/v1/promotion/pairings/claim"].post.security).toEqual([{ PairPollCookie: [] }]);
      expect(doc.paths["/api/v1/tokens"].post.description).toContain("API_TOKEN_ACTION_FORBIDDEN");
      for (const secret of [HOST_EMAIL, GUEST_EMAIL, "Negroni", read.rawToken, "33".repeat(32), "test-secret"]) {
        expect(res.text).not.toContain(secret);
      }
    }
  });
});
