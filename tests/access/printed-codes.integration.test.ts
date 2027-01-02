// #396: printed guest codes, against the real route handlers.
import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE as revokeRoute } from "@/app/api/v1/access/printed-codes/[id]/route";
import { GET as listRoute, POST as createRoute } from "@/app/api/v1/access/printed-codes/route";
import { GET as enterPrint } from "@/app/enter/print/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { redeemPrintedCode } from "@/modules/access/access-service";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import {
  generateApiToken,
  generateOpaqueToken,
  sha256Bytes,
  signGuestPassToken,
  signPrintedCodeToken,
  verifyGuestPassToken,
} from "@/modules/access/crypto";
import * as limits from "@/modules/access/rate-limit";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";
import { createLeakAudit } from "./support/leak-scanner";

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;
const hostId = "01930000-0000-7000-8000-000000000001";
const guestId = "01930000-0000-7000-8000-000000000002";

let database: EphemeralDb;
const audit = createLeakAudit();
const { logs } = audit;

interface Options {
  method?: string;
  cookie?: string[];
  headers?: Record<string, string>;
  body?: unknown;
  ip?: string;
  /** `false` leaves out the Origin header a browser sends with a mutation. */
  origin?: boolean;
}

async function send(handler: (req: Request) => Promise<Response>, path: string, options: Options = {}) {
  const { method = "GET", cookie = [], headers = {}, body, ip = "10.0.0.1", origin = true } = options;
  const all = new Headers({ "x-forwarded-for": ip, ...headers });
  if (cookie.length) {
    all.set("cookie", cookie.join("; "));
    if (method !== "GET" && origin) all.set("origin", ORIGIN);
  }
  const req = new Request(`${ORIGIN}${path}`, {
    method,
    headers: all,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await audit.capture(req, await handler(req));
  const text = await response.text();
  const json = response.headers.get("content-type")?.startsWith("application/json") ? JSON.parse(text) : null;
  return {
    status: response.status,
    headers: response.headers,
    body: json,
    code: json?.error?.code as string | undefined,
    cookies: response.headers.getSetCookie(),
  };
}

const PATH = "/api/v1/access/printed-codes";
const create = (label: string, cookie: string, options: Options = {}) =>
  send(createRoute, PATH, { method: "POST", cookie: [cookie], body: { label }, ...options });
const list = (cookie: string, query = "") => send(listRoute, `${PATH}${query}`, { cookie: [cookie] });
const revoke = (id: string, options: Options) =>
  send((req) => revokeRoute(req, { params: Promise.resolve({ id }) }), `${PATH}/${id}`, {
    method: "DELETE",
    ...options,
  });
const scanToken = (token: string, options: Options = {}) => send(enterPrint, `/enter/print?t=${token}`, options);
const tokenOf = (entryUrl: string) => new URL(entryUrl).searchParams.get("t")!;

async function session(userProfileId = hostId) {
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.userSessions)
    .values({
      id: randomUUID(),
      userProfileId,
      tokenHash: sha256Bytes(raw),
      deploymentGen: "1",
      expiresAt: new Date(Date.now() + DAY),
    });
  return `hb_identity=${raw}`;
}

async function made(label = "Bar sign") {
  const res = await create(label, await session());
  expect(res.status).toBe(201);
  return { ...(res.body as { id: string; entryUrl: string }), token: tokenOf(res.body.entryUrl) };
}

async function epoch() {
  const [row] = await getDb().select().from(schema.guestAccessPolicy);
  return row!.accessEpoch;
}
const rotate = () =>
  getDb()
    .update(schema.guestAccessPolicy)
    .set({ accessEpoch: sql`${schema.guestAccessPolicy.accessEpoch} + 1` });
const row = async (id: string) =>
  (await getDb().select().from(schema.printedGuestCodes).where(eq(schema.printedGuestCodes.id, id)))[0]!;
const bucketCount = async (ip = "10.0.0.1") =>
  (
    await getDb()
      .select()
      .from(schema.rateLimitBuckets)
      .where(eq(schema.rateLimitBuckets.bucketKey, `entry:${ip}`))
  )[0]?.count;

beforeAll(async () => {
  database = await createMigratedDb("printed_codes");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "55".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    COHOST_ALLOWLIST: HOST_EMAIL,
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());
  await getDb()
    .insert(schema.userProfiles)
    .values([
      { id: hostId, googleSub: "host", displayName: "Host", verifiedEmail: HOST_EMAIL },
      { id: guestId, googleSub: "guest", displayName: "Guest", verifiedEmail: "guest@example.com" },
    ]);
});

beforeEach(async () => {
  limits.resetRateLimitStateForTest();
  await getDb().delete(schema.rateLimitBuckets);
  await getDb().delete(schema.idempotencyKeys);
  await getDb().delete(schema.printedGuestCodes);
  audit.captureConsole();
});

afterEach(async () => {
  vi.useRealTimers();
  await limits.flushThrottledWritesForTest();
  // No token or entry URL may reach a log line or the idempotency cache.
  const stored = JSON.stringify(await getDb().select().from(schema.idempotencyKeys));
  for (const text of [logs.join("\n"), stored]) {
    expect(text).not.toContain("pq1.");
    expect(text).not.toContain("/enter/print");
  }
  vi.restoreAllMocks();
  await audit.assertClean();
});

afterAll(async () => {
  await closeDb();
  await database?.drop();
  vi.unstubAllEnvs();
  resetEnvForTest();
});

describe("entry", () => {
  it("gives each scan a 24-hour Guest Pass and drops the token from the URL", async () => {
    const code = await made();
    for (const options of [{ ip: "10.0.1.1" }, { ip: "10.0.1.2" }, { ip: "10.0.1.1" }]) {
      const res = await scanToken(code.token, options);
      expect([res.status, res.headers.get("location")]).toEqual([303, "/"]);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      const cookie = res.cookies.find((value) => value.startsWith("hb_guest_pass="))!;
      expect(cookie).toContain("Max-Age=86400");
      const pass = cookie.split(";")[0]!.slice("hb_guest_pass=".length);
      expect(verifyGuestPassToken(pass, await epoch())).toMatchObject({ valid: true, payload: { src: "print" } });
    }
  });

  it("still works with a clock more than a year ahead", async () => {
    const code = await made();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 400 * DAY);
    const res = await scanToken(code.token);
    expect([res.status, res.headers.get("location")]).toEqual([303, "/"]);
    expect(res.cookies.some((value) => value.startsWith("hb_guest_pass="))).toBe(true);
  });

  it("keeps a Co-Host's session and issues them no Guest Pass", async () => {
    const code = await made();
    const res = await scanToken(code.token, { cookie: [await session()] });
    expect([res.status, res.headers.get("location")]).toEqual([303, "/"]);
    expect(res.cookies).toEqual([]);
  });

  const genuine: [string, () => Promise<string>][] = [
    [
      "revoked",
      async () => {
        const code = await made();
        expect((await revoke(code.id, { cookie: [await session()] })).status).toBe(200);
        return code.token;
      },
    ],
    [
      "from before a rotation",
      async () => {
        const code = await made();
        await rotate();
        return code.token;
      },
    ],
    ["without a row", async () => signPrintedCodeToken({ id: uuidv7(), ep: await epoch() })],
    [
      "naming another epoch than its row",
      async () => {
        const code = await made();
        await rotate();
        return signPrintedCodeToken({ id: code.id, ep: await epoch() });
      },
    ],
  ];

  it.each(genuine)("sends a code %s to the gate without counting a failure", async (_, token) => {
    const res = await scanToken(await token());
    expect([res.status, res.headers.get("location"), res.cookies]).toEqual([303, "/gate?error=entry_invalid", []]);
    expect(await bucketCount()).toBeUndefined();
  });

  it("sends forged and malformed tokens to the gate and counts each one", async () => {
    const { token } = await made();
    const tampered = `${token.slice(0, -2)}${token.endsWith("AA") ? "BB" : "AA"}`;
    const bad = [tampered, "", "not-a-token", token.replace("pq1.", "inv1.")];
    for (const [index, candidate] of bad.entries()) {
      const res = await scanToken(candidate);
      expect([res.status, res.headers.get("location")]).toEqual([303, "/gate?error=entry_invalid"]);
      expect(await bucketCount()).toBe(index + 1);
    }
  });

  it("answers 429 to an address over the limit, even with a good code", async () => {
    const { token } = await made();
    for (let i = 0; i < 30; i++) await limits.recordDbBucketFailure("entry:10.0.0.1", 30, 900);
    const res = await scanToken(token);
    expect([res.status, res.cookies]).toEqual([429, []]);
    expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
  });

  it("records the last scan at most once a minute", async () => {
    const code = await made();
    expect((await row(code.id)).lastScannedAt).toBeNull();
    await scanToken(code.token);
    const first = (await row(code.id)).lastScannedAt!;
    expect(first).not.toBeNull();
    await scanToken(code.token);
    expect((await row(code.id)).lastScannedAt).toEqual(first);

    const old = new Date(Date.now() - 61_000);
    await getDb().update(schema.printedGuestCodes).set({ lastScannedAt: old });
    await scanToken(code.token);
    expect((await row(code.id)).lastScannedAt!.getTime()).toBeGreaterThan(old.getTime());
  });

  it("never records a scan on a code revoked in the meantime", async () => {
    const code = await made();
    const redemption = await redeemPrintedCode(code.token);
    await getDb().update(schema.printedGuestCodes).set({ revokedAt: new Date() });
    if (!redemption.ok) throw new Error("expected a redemption");
    await redemption.admitted!();
    expect((await row(code.id)).lastScannedAt).toBeNull();
  });

  it("admits the guest when the last scan cannot be written", async () => {
    const code = await made();
    await getDb().execute(sql`
      CREATE FUNCTION refuse_scan() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'refused'; END $$`);
    await getDb().execute(sql`
      CREATE TRIGGER refuse_scan BEFORE UPDATE ON printed_guest_codes FOR EACH ROW EXECUTE FUNCTION refuse_scan()`);
    try {
      const res = await scanToken(code.token);
      expect([res.status, res.headers.get("location")]).toEqual([303, "/"]);
      expect(res.cookies.some((value) => value.startsWith("hb_guest_pass="))).toBe(true);
      expect(logs.join("\n")).toContain("printed_code_scan_write_failed");
    } finally {
      await getDb().execute(sql`DROP FUNCTION refuse_scan() CASCADE`);
    }
  });

  it("answers 503 when the codes cannot be read", async () => {
    const code = await made();
    await getDb().execute(sql`ALTER TABLE printed_guest_codes RENAME TO printed_guest_codes_away`);
    try {
      const res = await scanToken(code.token);
      expect([res.status, res.cookies]).toEqual([503, []]);
    } finally {
      await getDb().execute(sql`ALTER TABLE printed_guest_codes_away RENAME TO printed_guest_codes`);
    }
    expect(await bucketCount()).toBeUndefined();
  });
});

describe("management", () => {
  it("creates a code and returns the same URL every time it is viewed", async () => {
    const host = await session();
    const res = await create("  Bar sign  ", host);
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body).toEqual({
      id: expect.any(String),
      label: "Bar sign",
      status: "active",
      entryUrl: `${ORIGIN}/enter/print?t=${signPrintedCodeToken({ id: res.body.id, ep: await epoch() })}`,
      createdAt: expect.any(String),
      createdByLabel: "Host",
      lastScannedAt: null,
      revokedAt: null,
    });
    for (let i = 0; i < 2; i++) {
      const listed = await list(host);
      expect(listed.headers.get("cache-control")).toBe("no-store");
      expect(listed.body.items).toEqual([res.body]);
    }
  });

  it("refuses a label that is missing, blank, too long or holds NUL", async () => {
    const host = await session();
    for (const body of [{}, { label: "   " }, { label: "a".repeat(81) }, { label: "a\u0000b" }, { label: null }]) {
      const res = await send(createRoute, PATH, { method: "POST", cookie: [host], body });
      expect([res.status, res.code]).toEqual([422, "VALIDATION_ERROR"]);
    }
    expect((await create("\u{1F378}".repeat(80), host)).status).toBe(201);
  });

  it("filters by status, pages newest first and counts", async () => {
    const host = await session();
    const ended = await made("ended");
    await rotate();
    const revoked = await made("revoked");
    const first = await made("first");
    const second = await made("second");
    await revoke(revoked.id, { cookie: [host] });
    const ids = async (query: string) => {
      const res = await list(host, query);
      expect(res.status).toBe(200);
      return [res.body.items.map((item: { id: string }) => item.id), res.body.pagination.total];
    };
    expect(await ids("")).toEqual([[second.id, first.id], 2]);
    expect(await ids("?status=revoked")).toEqual([[revoked.id], 1]);
    expect(await ids("?status=ended")).toEqual([[ended.id], 1]);
    expect(await ids("?status=all")).toEqual([[second.id, first.id, revoked.id, ended.id], 4]);
    expect(await ids("?status=all&limit=2&offset=1")).toEqual([[first.id, revoked.id], 4]);
    const other = (await list(host, "?status=all")).body.items.slice(2);
    expect(other).toMatchObject([
      { status: "revoked", entryUrl: null, revokedAt: expect.any(String) },
      { status: "ended", entryUrl: null, revokedAt: null },
    ]);
    for (const query of ["?status=expired", "?limit=0", "?limit=101", "?offset=-1"]) {
      expect((await list(host, query)).status).toBe(422);
    }
  });

  it("revokes once, then repeats the answer", async () => {
    const host = await session();
    const code = await made();
    const first = await revoke(code.id, { cookie: [host] });
    expect(first.body).toEqual({
      id: code.id,
      status: "revoked",
      alreadyRevoked: false,
      revokedAt: expect.any(String),
    });
    const again = await revoke(code.id, { cookie: [host] });
    expect(again.body).toEqual({ ...first.body, alreadyRevoked: true });
    expect((await revoke("nonsense", { cookie: [host] })).status).toBe(400);
    expect((await revoke(uuidv7(), { cookie: [host] })).status).toBe(404);
  });

  it("creates once per Idempotency-Key and rebuilds the URL on replay", async () => {
    const host = await session();
    const headers = { "idempotency-key": "sign-1" };
    const first = await create("Bar sign", host, { headers });
    const replayed = await create("Bar sign", host, { headers });
    expect([replayed.status, replayed.body]).toEqual([201, first.body]);
    expect(await getDb().select().from(schema.printedGuestCodes)).toHaveLength(1);
    const [stored] = await getDb().select().from(schema.idempotencyKeys);
    expect(stored!.responseBody).toMatchObject({ body: { id: first.body.id, entryUrl: null } });
    expect((await create("Another", host, { headers })).code).toBe("IDEMPOTENCY_KEY_CONFLICT");

    await revoke(first.body.id, { cookie: [host] });
    const after = await create("Bar sign", host, { headers });
    expect(after.body).toMatchObject({ id: first.body.id, status: "revoked", entryUrl: null });
  });

  it("waits for a House Code rotation in flight and takes the new epoch", async () => {
    const host = await session();
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE guest_access_policy SET access_epoch = access_epoch + 1 WHERE id = 1");
      const pending = create("Bar sign", host);
      await vi.waitFor(async () => {
        const { rows } = await getDb().execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(rows).toHaveLength(1);
      });
      await client.query("COMMIT");
      const res = await pending;
      expect([res.status, res.body.status]).toEqual([201, "active"]);
      expect((await row(res.body.id)).accessEpoch).toBe(await epoch());
    } finally {
      await client.end();
    }
  });

  it("is closed to everyone but a Co-Host browser", async () => {
    const code = await made();
    const now = Math.floor(Date.now() / 1000);
    const pass = `hb_guest_pass=${signGuestPassToken({ v: 1, ep: await epoch(), iat: now, exp: now + 3600, src: "code" })}`;
    const display = generateOpaqueToken();
    await getDb()
      .insert(schema.promotionDisplaySessions)
      .values({ id: uuidv7(), tokenHash: sha256Bytes(display), pairedByActorType: "cohost_browser", pairedByLabel: "Host" });
    const refused: [Options, number, string][] = [
      [{}, 401, "AUTH_REQUIRED"],
      [{ cookie: [pass] }, 403, "FORBIDDEN_COHOST_REQUIRED"],
      [{ cookie: [await session(guestId)] }, 403, "FORBIDDEN_COHOST_REQUIRED"],
      [{ cookie: [`hb_display=${display}`] }, 403, "FORBIDDEN_SCOPE"],
    ];
    for (const scope of ["read", "write", "admin"] as const) {
      const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
      await getDb().insert(schema.apiTokens).values({
        id: uuidv7(),
        tokenPrefix,
        tokenHash,
        label: scope,
        scope,
        deploymentGen: "1",
        createdByDisplayName: "Host",
        expiresAt: new Date(Date.now() + DAY),
      });
      refused.push([{ headers: { authorization: `Bearer ${rawToken}` } }, 403, "API_TOKEN_ACTION_FORBIDDEN"]);
    }
    for (const [options, status, expected] of refused) {
      for (const res of [
        await send(createRoute, PATH, { method: "POST", body: { label: "Mine" }, ...options }),
        await send(listRoute, PATH, options),
        await revoke(code.id, options),
      ]) {
        expect([res.status, res.code]).toEqual([status, expected]);
        if (expected === "API_TOKEN_ACTION_FORBIDDEN") {
          expect(res.body.error.details).toEqual({ reason: "printed_codes_require_cohost_browser" });
        }
      }
    }
    expect(await getDb().select().from(schema.printedGuestCodes)).toMatchObject([{ id: code.id, revokedAt: null }]);
  });

  it("refuses a create or revoke without an Origin", async () => {
    const host = await session();
    const code = await made();
    for (const res of [
      await create("Mine", host, { origin: false }),
      await revoke(code.id, { cookie: [host], origin: false }),
    ]) {
      expect([res.status, res.body.error.details]).toEqual([400, { reason: "csrf_origin_mismatch" }]);
    }
    expect((await row(code.id)).revokedAt).toBeNull();
  });

  it("documents all three operations as closed to API Tokens", () => {
    const paths = buildOpenApiDocument().paths!;
    const operations = [
      paths["/api/v1/access/printed-codes"]!.post!,
      paths["/api/v1/access/printed-codes"]!.get!,
      paths["/api/v1/access/printed-codes/{id}"]!.delete!,
    ];
    for (const operation of operations) {
      expect(operation.summary).toContain("API Tokens are blocked.");
      expect(operation.security).toEqual([{ CoHostCookie: [] }]);
    }
  });
});

describe("unknown request body keys", () => {
  it("answers 422 and creates no code", async () => {
    const before = await getDb().select().from(schema.printedGuestCodes);
    const res = await create("Bar sign", await session(), { body: { label: "Bar sign", expiresAt: "never" } });
    expect([res.status, res.body.error.code]).toEqual([422, "VALIDATION_ERROR"]);
    expect(await getDb().select().from(schema.printedGuestCodes)).toHaveLength(before.length);
  });
});
