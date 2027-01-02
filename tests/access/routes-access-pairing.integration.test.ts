// VER-002 T17-T20, T29 (pairing buckets) and T30-T33, against the real STR-010 route handlers.
import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as getHouseCode, POST as rotate } from "@/app/api/v1/access/house-code/route";
import { POST as invite } from "@/app/api/v1/access/invite-links/route";
import { POST as unlock } from "@/app/api/v1/auth/house-code/route";
import { POST as logout } from "@/app/api/v1/auth/logout/route";
import { GET as getSession } from "@/app/api/v1/auth/session/route";
import { DELETE as revokeOne } from "@/app/api/v1/promotion/displays/[id]/route";
import { POST as localUnpair } from "@/app/api/v1/promotion/displays/local-unpair/route";
import { DELETE as revokeAll, GET as listDisplays } from "@/app/api/v1/promotion/displays/route";
import { POST as approve } from "@/app/api/v1/promotion/pairings/approve/route";
import { POST as claim } from "@/app/api/v1/promotion/pairings/claim/route";
import { POST as createPairing } from "@/app/api/v1/promotion/pairings/route";
import { GET as enterInvite } from "@/app/enter/invite/route";
import { GET as enterQr } from "@/app/enter/qr/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import {
  generateApiToken,
  generateOpaqueToken,
  hashHouseCode,
  sha256Bytes,
  signGuestPassToken,
  signInviteLinkToken,
  signRollingQrToken,
  verifyGuestPassToken,
} from "@/modules/access/crypto";
import * as accessCrypto from "@/modules/access/crypto";
import { isTransientDbError } from "@/modules/access/access-service";
import { authenticateRequest } from "@/modules/access/auth-middleware";
import * as limits from "@/modules/access/rate-limit";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";
import { createLeakAudit } from "./support/leak-scanner";
import { policies } from "./support/test-routes";

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;
const hostId = "01930000-0000-7000-8000-000000000001";
const guestId = "01930000-0000-7000-8000-000000000002";
const longHostId = "01930000-0000-7000-8000-000000000003";
const cocktailId = "01930000-0000-7000-8000-0000000000c1";
// 120 code points, each two UTF-16 units.
const LONG_NAME = "\u{1F378}".repeat(120);

let database: EphemeralDb;
const audit = createLeakAudit();
const { logs } = audit;
let ipCounter = 0;
const nextIp = () => `10.1.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

const now = () => Math.floor(Date.now() / 1000);
const ago = (ms: number) => new Date(Date.now() - ms);

interface Options {
  method?: string;
  cookie?: string[];
  headers?: Record<string, string>;
  body?: unknown;
  raw?: string;
  ip?: string;
}

function request(path: string, options: Options = {}) {
  const { method = "GET", cookie = [], headers = {}, body, raw, ip = "10.0.0.1" } = options;
  const all = new Headers({ "x-forwarded-for": ip, ...headers });
  if (cookie.length) {
    all.set("cookie", cookie.join("; "));
    if (method !== "GET") all.set("origin", ORIGIN);
  }
  const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
  return new Request(`${ORIGIN}${path}`, { method, headers: all, body: payload });
}

async function send(handler: (req: Request) => Promise<Response>, path: string, options: Options = {}) {
  const req = request(path, options);
  const response = await audit.capture(req, await handler(req));
  const type = response.headers.get("content-type") ?? "";
  const text = await response.text();
  const body = type.startsWith("application/json") ? JSON.parse(text) : null;
  const cookies = response.headers.getSetCookie();
  return {
    status: response.status,
    headers: response.headers,
    text,
    body,
    code: body?.error?.code as string | undefined,
    cookies,
    /** `name=value` of the last Set-Cookie for a name, ready to send back. */
    cookie: (name: string) => cookies.filter((c) => c.startsWith(`${name}=`)).at(-1)?.split(";")[0],
  };
}

const post = (handler: (req: Request) => Promise<Response>, path: string, options: Options = {}) =>
  send(handler, path, { method: "POST", ...options });

async function session(userProfileId: string) {
  const raw = generateOpaqueToken();
  const id = randomUUID();
  await getDb()
    .insert(schema.userSessions)
    .values({ id, userProfileId, tokenHash: sha256Bytes(raw), deploymentGen: "1", expiresAt: ago(-DAY) });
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

async function apiToken(scope: "read" | "write" | "admin") {
  const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
  const id = uuidv7();
  await getDb().insert(schema.apiTokens).values({
    id,
    tokenPrefix,
    tokenHash,
    label: `${scope} script`,
    scope,
    deploymentGen: "1",
    createdByDisplayName: "Host",
    expiresAt: ago(-DAY),
  });
  return { id, headers: { authorization: `Bearer ${rawToken}` } };
}

async function epoch() {
  const [row] = await getDb().select().from(schema.guestAccessPolicy);
  return row!.accessEpoch;
}

const qr = async (dsid: string, cid: string | null = null, ep?: number) =>
  signRollingQrToken({ v: 1, ep: ep ?? (await epoch()), dsid, iat: now(), exp: now() + 2700, cid });
const inv = async () => signInviteLinkToken({ v: 1, ep: await epoch(), iat: now(), exp: now() + 3600 });
const pass = async (iat = now()) =>
  `hb_guest_pass=${signGuestPassToken({ v: 1, ep: await epoch(), iat, exp: iat + 86_400, src: "code" })}`;

const enter = (kind: "qr" | "invite", token: string, options: Options = {}) =>
  send(kind === "qr" ? enterQr : enterInvite, `/enter/${kind}?t=${token}`, options);

async function newPairing(ip = nextIp()) {
  const res = await post(createPairing, "/api/v1/promotion/pairings", { ip });
  expect(res.status).toBe(201);
  return { ...res.body, poll: res.cookie("hb_pair_poll")! } as { pairingId: string; pairingCode: string; poll: string };
}

const approveWith = (pairingCode: string, options: Options) =>
  post(approve, "/api/v1/promotion/pairings/approve", { body: { pairingCode }, ...options });
const claimWith = (poll: string, ip = nextIp()) =>
  post(claim, "/api/v1/promotion/pairings/claim", { cookie: [poll], ip });
const pairingRow = async (id: string) =>
  (await getDb().select().from(schema.displayPairingCodes).where(eq(schema.displayPairingCodes.id, id)))[0]!;
const displayRow = async (id: string) =>
  (await getDb().select().from(schema.promotionDisplaySessions).where(eq(schema.promotionDisplaySessions.id, id)))[0]!;
const revoke = (id: string, cookie: string[]) =>
  send((req) => revokeOne(req, { params: Promise.resolve({ id }) }), `/api/v1/promotion/displays/${id}`, {
    method: "DELETE",
    cookie,
  });
/** The `request_failed_closed` causes logged while `work` runs. */
async function failClosedCauses(work: () => Promise<unknown>) {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await work();
    return warn.mock.calls
      .map(([line]) => JSON.parse(line as string) as { event: string; code: string; requestId: string })
      .filter((entry) => entry.event === "request_failed_closed")
      .map((entry) => [entry.code, entry.requestId]);
  } finally {
    warn.mockRestore();
  }
}
const REQUEST_ID = "req_failclosed";
const bucketCount = async (key: string) =>
  (await getDb().select().from(schema.rateLimitBuckets).where(eq(schema.rateLimitBuckets.bucketKey, key)))[0]?.count;

beforeAll(async () => {
  database = await createMigratedDb("ver002_routes");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "33".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    COHOST_ALLOWLIST: HOST_EMAIL,
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  // Codes the tests choose themselves; generated ones are read from the database and reveal responses.
  for (const code of ["VESPER-MARTINI-42", "NEGRONI-2026", "OTHER-CODE-99"]) audit.houseCode(code);
  audit.forbid("database password", "hunter2");
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());
  await getDb()
    .insert(schema.userProfiles)
    .values([
      { id: hostId, googleSub: "host", displayName: "Host", verifiedEmail: HOST_EMAIL },
      {
        id: guestId,
        googleSub: "guest",
        displayName: "Guest",
        verifiedEmail: "guest@example.com",
        avatarHash16: "0123456789abcdef",
      },
      { id: longHostId, googleSub: "long", displayName: LONG_NAME, verifiedEmail: HOST_EMAIL },
    ]);
  await getDb().insert(schema.cocktails).values({ id: cocktailId, name: "Negroni", preparationSteps: ["Stir"] });
});

beforeEach(async () => {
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

describe("T17 entry redirects", () => {
  const privacy = (headers: Headers) => {
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("referrer-policy")).toBe("no-referrer");
    expect(headers.get("x-robots-tag")).toBe("noindex, nofollow");
  };

  it("redirects by cocktail existence and issues a fresh 24h pass", async () => {
    const tv = await display();
    for (const [cid, location] of [
      [cocktailId, `/cocktails/${cocktailId}`],
      [uuidv7(), "/?notice=cocktail_unavailable"],
      [null, "/"],
    ] as const) {
      const res = await enter("qr", await qr(tv.id, cid));
      expect([res.status, res.headers.get("location")]).toEqual([303, location]);
      privacy(res.headers);
      expect(res.cookies.find((c) => c.startsWith("hb_guest_pass="))).toContain("Max-Age=86400");
    }
  });

  it("refreshes an older pass and records the source", async () => {
    const old = await pass(now() - 43_200);
    const res = await enter("invite", await inv(), { cookie: [old] });
    expect([res.status, res.headers.get("location")]).toEqual([303, "/"]);
    privacy(res.headers);
    const token = res.cookie("hb_guest_pass")!.split("=")[1]!;
    const verified = verifyGuestPassToken(token, await epoch());
    expect(verified.valid && verified.payload.src).toBe("invite");
    expect(verified.valid && verified.payload.exp).toBeGreaterThan(now() + 86_000);

    const guest = await session(guestId);
    const unlocked = await enter("invite", await inv(), { cookie: [guest.cookie, old] });
    expect(unlocked.status).toBe(303);
    expect(unlocked.cookies.find((c) => c.startsWith("hb_guest_pass="))).toContain("Max-Age=86400");
  });

  it("keeps a Co-Host as a Co-Host", async () => {
    const host = await session(hostId);
    const tv = await display();
    for (const res of [
      await enter("invite", await inv(), { cookie: [host.cookie] }),
      await enter("qr", await qr(tv.id), { cookie: [host.cookie] }),
    ]) {
      expect(res.status).toBe(303);
      expect(res.cookie("hb_guest_pass")).toBeUndefined();
    }
  });

  it("does not let a dead display cookie block a valid token", async () => {
    const res = await enter("invite", await inv(), { cookie: [`hb_display=${generateOpaqueToken()}`] });
    expect([res.status, res.headers.get("location")]).toEqual([303, "/"]);
    expect(res.cookie("hb_guest_pass")).toBeDefined();
  });

  it("rejects stale, revoked and idle tokens without setting a cookie", async () => {
    const revoked = await display({ revokedAt: new Date(), revokedReason: "individual" });
    const idle = await display({ createdAt: ago(31 * DAY) });
    const live = await display({ createdAt: ago(31 * DAY), lastCheckInAt: ago(DAY) });
    for (const token of [await qr(revoked.id), await qr(idle.id), await qr(uuidv7()), await qr(live.id, null, 999), ""]) {
      const res = await enter("qr", token);
      expect([res.status, res.headers.get("location"), res.cookies]).toEqual([303, "/gate?error=entry_invalid", []]);
      privacy(res.headers);
    }
    expect((await enter("qr", await qr(live.id))).headers.get("location")).toBe("/");
  });

  it("serves a zero-data HTML 429 from the 31st attempt", async () => {
    const ip = nextIp();
    for (let i = 0; i < 30; i++) expect((await enter("invite", "junk", { ip })).status).toBe(303);
    for (const token of ["junk", await inv()]) {
      const res = await enter("invite", token, { ip });
      expect(res.status).toBe(429);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(res.text).not.toContain("Negroni");
      expect(res.cookies).toEqual([]);
      privacy(res.headers);
    }
  });

  it("cuts a 120-character paired_by_label to 80 code points", async () => {
    const host = await session(longHostId);
    const pairing = await newPairing();
    const res = await approveWith(pairing.pairingCode, { cookie: [host.cookie] });
    expect(res.status).toBe(201);
    expect((await displayRow(res.body.displaySessionId)).pairedByLabel).toBe("\u{1F378}".repeat(80));
  });
});

describe("T18 House Code", () => {
  const rotateWith = (options: Options) => post(rotate, "/api/v1/access/house-code", options);

  it("requires confirmation and a 12..64 character code", async () => {
    const host = await session(hostId);
    const cookie = [host.cookie];
    for (const body of [{}, { houseCode: "VESPER-MARTINI-42" }, { confirmEpochRotation: "true" }]) {
      const res = await rotateWith({ cookie, body });
      expect([res.status, res.code]).toEqual([409, "CONFIRMATION_REQUIRED"]);
      expect(res.body.error.details.requiredField).toBe("confirmEpochRotation");
      expect(res.body.error.details.impact).toBe(
        "invalidates_guest_passes_invite_links_rolling_qr_tokens_and_printed_guest_codes",
      );
    }
    for (const houseCode of ["   ", "abcde", `  ${"x".repeat(11)}  `, "x".repeat(65)]) {
      const res = await rotateWith({ cookie, body: { houseCode, confirmEpochRotation: true } });
      expect([res.status, res.code]).toEqual([422, "VALIDATION_ERROR"]);
    }
    for (const houseCode of ["x".repeat(12), "x".repeat(64)]) {
      const res = await rotateWith({ cookie, body: { houseCode, confirmEpochRotation: true } });
      expect([res.status, res.body.houseCode]).toEqual([200, houseCode.toUpperCase()]);
    }
  });

  it("rotates, replays without plaintext and revokes every guest credential", async () => {
    const host = await session(hostId);
    const tv = await display();
    const admin = await apiToken("admin");
    const before = await epoch();
    const oldPass = await pass();
    const oldInvite = await inv();
    const oldQr = await qr(tv.id);
    const options = {
      cookie: [host.cookie],
      headers: { "idempotency-key": "rotate-1" },
      body: { houseCode: " vesper-martini-42 ", confirmEpochRotation: true },
    };

    const first = await rotateWith(options);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ houseCode: "VESPER-MARTINI-42", accessEpoch: before + 1 });
    const replay = await rotateWith(options);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ ...first.body, houseCode: null });
    expect(await epoch()).toBe(before + 1);
    const stored = await getDb().select().from(schema.idempotencyKeys);
    expect(JSON.stringify(stored).toUpperCase()).not.toContain("VESPER");
    const conflict = await rotateWith({ ...options, body: { houseCode: "OTHER-CODE-99", confirmEpochRotation: true } });
    expect(conflict.code).toBe("IDEMPOTENCY_KEY_CONFLICT");

    const stale = await send(getSession, "/api/v1/auth/session", { cookie: [oldPass] });
    expect(stale.body).toMatchObject({ principalType: "ANONYMOUS", hasGuestAccess: false });
    for (const res of [await enter("invite", oldInvite), await enter("qr", oldQr)]) {
      expect(res.headers.get("location")).toBe("/gate?error=entry_invalid");
    }
    const view = await send(getHouseCode, "/api/v1/access/house-code", { cookie: [host.cookie] });
    expect(view.body).toMatchObject({ houseCode: "VESPER-MARTINI-42", accessEpoch: before + 1 });
    expect((await send(getHouseCode, "/api/v1/access/house-code", { headers: admin.headers })).status).toBe(200);
    expect((await enter("qr", await qr(tv.id))).headers.get("location")).toBe("/");
    const asDisplay = await authenticateRequest(request("/api/v1/test", { cookie: [tv.cookie] }), policies.media);
    expect(asDisplay).toMatchObject({ ok: true, auth: { principalType: "DISPLAY_SESSION" } });
    const [policy] = await getDb().select().from(schema.guestAccessPolicy);
    expect(policy).toMatchObject({ rotatedByActorType: "cohost_browser", rotatedByActorId: hostId });
  });

  it("generates a code when none is given, and limits viewing to admin scope", async () => {
    const admin = await apiToken("admin");
    const res = await rotateWith({ headers: admin.headers, body: { houseCode: null, confirmEpochRotation: true } });
    expect(res.body.houseCode).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    expect(res.headers.get("x-ratelimit-limit")).toBe("30");
    for (const scope of ["read", "write"] as const) {
      const token = await apiToken(scope);
      const denied = await send(getHouseCode, "/api/v1/access/house-code", { headers: token.headers });
      expect([denied.status, denied.code]).toEqual([403, "API_TOKEN_INSUFFICIENT_SCOPE"]);
    }
  });

  it("names the cause of a fail-closed 503 on view, rotate and replay (#140)", async () => {
    const host = await session(hostId);
    const headers = { "x-request-id": REQUEST_ID };
    const rotateOptions = {
      cookie: [host.cookie],
      headers: { ...headers, "idempotency-key": "bad-envelope" },
      body: { confirmEpochRotation: true },
    };
    expect((await rotateWith(rotateOptions)).status).toBe(200);
    await getDb()
      .update(schema.idempotencyKeys)
      .set({ responseBody: [] })
      .where(eq(schema.idempotencyKeys.idempotencyKey, "bad-envelope"));
    expect(await failClosedCauses(() => rotateWith(rotateOptions))).toEqual([
      ["IDEMPOTENCY_ENVELOPE_INVALID", REQUEST_ID],
    ]);

    const [saved] = await getDb().select().from(schema.guestAccessPolicy);
    await getDb().delete(schema.guestAccessPolicy);
    try {
      for (const run of [
        () => send(getHouseCode, "/api/v1/access/house-code", { cookie: [host.cookie], headers }),
        () => rotateWith({ ...rotateOptions, headers }),
      ]) {
        const causes = await failClosedCauses(async () => expect((await run()).status).toBe(503));
        expect(causes).toEqual([["GUEST_ACCESS_POLICY_MISSING", REQUEST_ID]]);
      }
    } finally {
      await getDb().insert(schema.guestAccessPolicy).values(saved!);
    }
  });

  it("logs a secret-free diagnostic when the ciphertext cannot be opened", async () => {
    const host = await session(hostId);
    const [saved] = await getDb().select().from(schema.guestAccessPolicy);
    await getDb().update(schema.guestAccessPolicy).set({ houseCodeCiphertext: Buffer.alloc(32) });
    const res = await send(getHouseCode, "/api/v1/access/house-code", { cookie: [host.cookie] });
    await getDb().update(schema.guestAccessPolicy).set({ houseCodeCiphertext: saved!.houseCodeCiphertext });
    expect([res.status, res.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
    expect(logs.join("\n")).toContain("crypto_decryption_failed");
  });
});

describe("House Code unlock", () => {
  const unlockWith = (houseCode: unknown, options: Options = {}) =>
    post(unlock, "/api/v1/auth/house-code", { body: { houseCode }, ...options });

  beforeAll(async () => {
    const admin = await apiToken("admin");
    await post(rotate, "/api/v1/access/house-code", {
      headers: admin.headers,
      body: { houseCode: "NEGRONI-2026", confirmEpochRotation: true },
    });
  });

  it("answers 422, not 500, for a lone surrogate (#45)", async () => {
    const res = await unlockWith("NEGRONI-\ud800");
    expect([res.status, res.code]).toEqual([422, "VALIDATION_ERROR"]);
  });

  it("sets a pass for guests and preserves a Co-Host", async () => {
    const res = await unlockWith("  negroni-2026 ");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ unlocked: true, preservedCoHostSession: false, accessEpoch: await epoch() });
    expect(res.cookie("hb_guest_pass")).toBeDefined();
    const host = await session(hostId);
    const kept = await unlockWith("NEGRONI-2026", { cookie: [host.cookie] });
    expect(kept.body).toMatchObject({ preservedCoHostSession: true, guestPassExpiresAt: null });
    expect(kept.cookie("hb_guest_pass")).toBeUndefined();
  });

  it("still unlocks with a code set before the 12 character minimum (#128)", async () => {
    const [saved] = await getDb().select().from(schema.guestAccessPolicy);
    const setHash = (houseCodeHash: string) => getDb().update(schema.guestAccessPolicy).set({ houseCodeHash });
    await setHash(await hashHouseCode("GIMLET"));
    try {
      expect((await unlockWith("gimlet", { ip: nextIp() })).status).toBe(200);
    } finally {
      await setHash(saved!.houseCodeHash);
    }
  });

  it("validates length and blocks after 30 failures, even for parallel guesses", async () => {
    for (const bad of ["", "x".repeat(129), 7]) expect((await unlockWith(bad)).status).toBe(422);
    const ip = nextIp();
    const burst = await Promise.all(Array.from({ length: 35 }, () => unlockWith("WRONG-CODE", { ip })));
    expect(burst.filter((r) => r.code === "HOUSE_CODE_INVALID")).toHaveLength(30);
    // T16(a): a restart drops every in-process map; the lockout is in PostgreSQL.
    limits.resetRateLimitStateForTest();
    const locked = await unlockWith("NEGRONI-2026", { ip });
    expect(locked.status).toBe(429);
    expect(locked.body.error.details.bucket).toBe("hc");
    expect(locked.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("counts guesses from one IPv6 /64 together (#38 SEC-N4)", async () => {
    const guess = (i: number) => unlockWith("WRONG-CODE", { ip: `2001:db8:38:1:${(i + 1).toString(16)}::1` });
    const burst = await Promise.all(Array.from({ length: 35 }, (_, i) => guess(i)));
    expect(burst.filter((r) => r.code === "HOUSE_CODE_INVALID")).toHaveLength(30);
    expect((await unlockWith("NEGRONI-2026", { ip: "2001:db8:38:1:ffff::9" })).status).toBe(429);
    expect((await unlockWith("NEGRONI-2026", { ip: "2001:db8:38:2::1" })).status).toBe(200);
  });

  describe("global scrypt cap (#46 RES-N1)", () => {
    const CAP = 3;
    const real = accessCrypto.verifyHouseCode;

    /** Holds every scrypt call until `release`, then runs the real one. */
    function holdScrypt() {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const spy = vi.spyOn(accessCrypto, "verifyHouseCode").mockImplementation(async (code, hash) => {
        await gate;
        return real(code, hash);
      });
      return { spy, release };
    }

    it("refuses the request past the cap without counting it, then frees the slots", async () => {
      const { spy, release } = holdScrypt();
      const held = ["NEGRONI-2026", "WRONG-CODE", "NEGRONI-2026"].map((code) => unlockWith(code, { ip: nextIp() }));
      const ip = nextIp();
      try {
        await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(CAP), { timeout: 10_000 });
        let refused!: Awaited<ReturnType<typeof unlockWith>>;
        const causes = await failClosedCauses(async () => {
          refused = await unlockWith("WRONG-CODE", { ip, headers: { "x-request-id": REQUEST_ID } });
        });
        expect(causes).toEqual([["SCRYPT_CAPACITY_EXHAUSTED", REQUEST_ID]]);
        expect([refused.status, refused.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
        expect(refused.headers.get("retry-after")).toBe("1");
        expect(spy).toHaveBeenCalledTimes(CAP);
        expect((await bucketCount(`hc:${ip}`)) ?? 0).toBe(0);
        // Invalid input is refused before a slot is asked for.
        expect((await unlockWith("", { ip })).status).toBe(422);
      } finally {
        release();
        spy.mockRestore();
      }
      expect((await Promise.all(held)).map((r) => r.status)).toEqual([200, 401, 200]);
      const next = await Promise.all(Array.from({ length: CAP }, () => unlockWith("NEGRONI-2026", { ip: nextIp() })));
      expect(next.map((r) => r.status)).toEqual([200, 200, 200]);
    });

    it("frees the slots when scrypt fails", async () => {
      const spy = vi.spyOn(accessCrypto, "verifyHouseCode").mockRejectedValue(new Error("scrypt failed"));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      for (let i = 0; i <= CAP; i++) {
        expect((await unlockWith("NEGRONI-2026", { ip: nextIp() })).status).toBe(500);
      }
      expect(spy).toHaveBeenCalledTimes(CAP + 1);
      spy.mockRestore();
      error.mockRestore();
      expect((await unlockWith("NEGRONI-2026", { ip: nextIp() })).status).toBe(200);
    });
  });

  it("rejects API Tokens and a sole display session", async () => {
    const admin = await apiToken("admin");
    expect((await unlockWith("NEGRONI-2026", { headers: admin.headers })).code).toBe("API_TOKEN_ACTION_FORBIDDEN");
    const tv = await display();
    expect((await unlockWith("NEGRONI-2026", { cookie: [tv.cookie] })).code).toBe("FORBIDDEN_SCOPE");
  });
});

describe("T31 and T32 session and logout", () => {
  const view = (cookie: string[] = []) => send(getSession, "/api/v1/auth/session", { cookie });

  it("never exposes the epoch, avatar or email without guest access", async () => {
    expect((await view()).body).toMatchObject({ principalType: "ANONYMOUS", accessEpoch: null, user: null });
    const guest = await session(guestId);
    const locked = await view([guest.cookie]);
    expect(locked.body).toMatchObject({ principalType: "BAR_GUEST_AUTH_LOCKED", accessEpoch: null });
    expect(locked.body.user.avatarUrl).toBeNull();
    const passOnly = await view([await pass()]);
    expect(passOnly.body).toMatchObject({ principalType: "GUEST_PASS", user: null, accessEpoch: await epoch() });
    expect(passOnly.body.guestPassExpiresAt).toMatch(/Z$/);
    const unlocked = await view([guest.cookie, await pass()]);
    expect(unlocked.body.user.avatarUrl).toBe(`/api/v1/media/avatars/${guestId}/0123456789abcdef`);
    for (const res of [locked, passOnly, unlocked]) expect(res.text).not.toContain("@");
  });

  it("refuses an active display without clearing it (T13d)", async () => {
    const tv = await display();
    const res = await view([tv.cookie]);
    expect([res.status, res.code, res.cookies]).toEqual([403, "FORBIDDEN_SCOPE", []]);
  });

  it("revokes the session and clears the pass only on request", async () => {
    for (const clearGuestPass of [false, true]) {
      const guest = await session(guestId);
      const cookie = [guest.cookie, await pass()];
      const res = await post(logout, "/api/v1/auth/logout", { cookie, body: { clearGuestPass } });
      expect(res.body).toMatchObject({ loggedOut: true, clearedGuestPass: clearGuestPass });
      expect(res.cookies.some((c) => c.startsWith("hb_identity=;"))).toBe(true);
      expect(res.cookies.some((c) => c.startsWith("hb_guest_pass=;"))).toBe(clearGuestPass);
      expect((await view([guest.cookie])).body.principalType).toBe("ANONYMOUS");
    }
  });
});

describe("T19 Invite Links", () => {
  const mint = (options: Options) => post(invite, "/api/v1/access/invite-links", options);

  it("defaults to 24h, never clamps and enforces scope", async () => {
    const write = await apiToken("write");
    const res = await mint({ headers: write.headers, body: {} });
    expect(res.status).toBe(201);
    expect(res.body.ttlSeconds).toBe(86_400);
    expect(res.body.inviteUrl).toContain(`${ORIGIN}/enter/invite?t=inv1.`);
    expect((await enter("invite", res.body.inviteUrl.split("?t=")[1])).headers.get("location")).toBe("/");
    for (const ttlSeconds of [3599, 604_801]) {
      const bad = await mint({ headers: write.headers, body: { ttlSeconds } });
      expect(bad.status).toBe(422);
      expect(bad.body.error.details.fields[0]).toMatchObject({ code: "out_of_range", min: 3600, max: 604_800 });
    }
    for (const ttlSeconds of [3600, 604_800]) {
      expect((await mint({ headers: write.headers, body: { ttlSeconds } })).status).toBe(201);
    }
    const read = await apiToken("read");
    expect((await mint({ headers: read.headers, body: {} })).code).toBe("API_TOKEN_INSUFFICIENT_SCOPE");
  });

  it("mints more links in parallel than the pool has connections", async () => {
    const host = await session(hostId);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        mint({ cookie: [host.cookie], headers: i % 2 ? { "idempotency-key": `parallel-${i}` } : {}, body: {} }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
  });

  it("replays under an Idempotency-Key", async () => {
    const host = await session(hostId);
    const options = { cookie: [host.cookie], headers: { "idempotency-key": "invite-1" }, body: {} };
    const first = await mint(options);
    expect((await mint(options)).body).toEqual(first.body);
  });
});

describe("T20 pairing, claim race and revocation", () => {
  it("pairs once, wipes the handoff and revokes everything the display minted", async () => {
    const host = await session(hostId);
    const pairing = await newPairing();
    expect(pairing.pairingCode).toMatch(/^.{4}-.{4}$/);
    const pending = await claimWith(pairing.poll);
    expect(pending.body).toMatchObject({ status: "pending", displaySessionId: null, label: null });
    expect(pending.cookies).toEqual([]);

    const approved = await post(approve, "/api/v1/promotion/pairings/approve", {
      cookie: [host.cookie],
      headers: { "idempotency-key": "approve-1" },
      body: { pairingCode: ` ${pairing.pairingCode.toLowerCase()} `, label: "  Living Room TV " },
    });
    expect(approved.status).toBe(201);
    expect(approved.body).toMatchObject({ label: "Living Room TV", status: "active", lastCheckInAt: null });
    expect((await pairingRow(pairing.pairingId)).handoffCiphertext).not.toBeNull();
    // The response field is a literal; the stored value is what matters.
    expect((await displayRow(approved.body.displaySessionId)).lastCheckInAt).toBeNull();

    const race = await Promise.all([claimWith(pairing.poll), claimWith(pairing.poll)]);
    expect(race.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner = race.find((r) => r.status === 200)!;
    expect(race.find((r) => r.status === 401)!.code).toBe("PAIRING_CODE_INVALID");
    expect(winner.body).toMatchObject({ status: "claimed", label: "Living Room TV" });
    expect(winner.cookies.find((c) => c.startsWith("hb_display="))).toContain("Max-Age=31536000");
    expect(winner.cookies.some((c) => c.startsWith("hb_pair_poll=;"))).toBe(true);
    expect(await pairingRow(pairing.pairingId)).toMatchObject({
      status: "claimed",
      handoffCiphertext: null,
      handoffNonce: null,
    });

    const tvCookie = winner.cookie("hb_display")!;
    const id = approved.body.displaySessionId;
    const minted = await qr(id);
    expect((await enter("qr", minted)).headers.get("location")).toBe("/");

    const revoked = await revoke(id, [host.cookie]);
    expect(revoked.body).toMatchObject({ id, status: "revoked", alreadyRevoked: false });
    const again = await revoke(id, [host.cookie]);
    expect(again.body).toEqual({ ...revoked.body, alreadyRevoked: true });
    expect((await enter("qr", minted)).headers.get("location")).toBe("/gate?error=entry_invalid");
    expect((await send(getSession, "/api/v1/auth/session", { cookie: [tvCookie] })).code).toBe(
      "DISPLAY_SESSION_REVOKED",
    );
    const unpaired = await post(localUnpair, "/api/v1/promotion/displays/local-unpair", { cookie: [tvCookie] });
    expect(unpaired.status).toBe(200);
    expect(unpaired.cookie("hb_display")).toBe("hb_display=");
  });

  it("local-unpair clears the cookie without revoking", async () => {
    const tv = await display();
    const res = await post(localUnpair, "/api/v1/promotion/displays/local-unpair", { cookie: [tv.cookie] });
    expect(res.body.clearedLocalCookie).toBe(true);
    expect((await displayRow(tv.id)).revokedAt).toBeNull();
    const admin = await apiToken("admin");
    const banned = await post(localUnpair, "/api/v1/promotion/displays/local-unpair", { headers: admin.headers });
    expect(banned.code).toBe("API_TOKEN_ACTION_FORBIDDEN");
  });

  it("rejects a missing poll secret, bad ids and unknown displays", async () => {
    expect((await post(claim, "/api/v1/promotion/pairings/claim")).code).toBe("PAIRING_CODE_INVALID");
    const host = await session(hostId);
    expect((await revoke("nope", [host.cookie])).status).toBe(400);
    expect((await revoke(uuidv7(), [host.cookie])).code).toBe("NOT_FOUND");
  });

  it.each(["read", "write", "admin"] as const)("refuses a %s API Token at pairing approval", async (scope) => {
    const token = await apiToken(scope);
    const pairing = await newPairing();
    const res = await approveWith(pairing.pairingCode, { headers: token.headers });
    expect([res.status, res.code]).toEqual([403, "API_TOKEN_ACTION_FORBIDDEN"]);
    expect(res.body.error.details).toEqual({ reason: "PROMOTION_MODE_FORBIDDEN" });
    expect(await pairingRow(pairing.pairingId)).toMatchObject({ status: "pending", displaySessionId: null });

    const host = await session(hostId);
    expect((await approveWith(pairing.pairingCode, { cookie: [host.cookie] })).status).toBe(201);
  });
});

describe("approval re-checks the Co-Host session before writing", () => {
  type SessionChange = Partial<typeof schema.userSessions.$inferInsert>;

  it.each([
    ["revoked", (): SessionChange => ({ revokedAt: new Date() })],
    ["expired", (): SessionChange => ({ expiresAt: ago(1000) })],
    ["from an older deployment generation", (): SessionChange => ({ deploymentGen: "0" })],
  ])("refuses the write when the session is %s after admission", async (_name, change) => {
    const host = await session(hostId);
    const pairing = await newPairing();
    const displays = async () => (await getDb().select().from(schema.promotionDisplaySessions)).length;
    const before = await displays();
    // Pulled only when the handler reads the body, which is after authentication has passed.
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await getDb().update(schema.userSessions).set(change()).where(eq(schema.userSessions.id, host.id));
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ pairingCode: pairing.pairingCode })));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const res = await approve(
      new Request(`${ORIGIN}/api/v1/promotion/pairings/approve`, {
        method: "POST",
        headers: { "x-forwarded-for": nextIp(), cookie: host.cookie, origin: ORIGIN },
        body,
        duplex: "half",
      } as RequestInit),
    );

    expect([res.status, (await res.json()).error.code]).toEqual([401, "COHOST_SESSION_EXPIRED"]);
    expect(await pairingRow(pairing.pairingId)).toMatchObject({ status: "pending", displaySessionId: null });
    expect(await displays()).toBe(before);
  });
});

describe("display session maximum lifetime", () => {
  it.each([
    [364, "active", "/"],
    [366, "idle_expired", "/gate?error=entry_invalid"],
  ])("treats a recently seen display paired %i days ago as %s", async (days, status, location) => {
    const host = await session(hostId);
    const tv = await display({ createdAt: ago(days * DAY), lastCheckInAt: ago(DAY) });
    expect((await enter("qr", await qr(tv.id))).headers.get("location")).toBe(location);
    for (const filter of ["active", "idle_expired"]) {
      const res = await send(listDisplays, `/api/v1/promotion/displays?status=${filter}&limit=100`, {
        cookie: [host.cookie],
      });
      const item = (res.body.items as { id: string; status: string }[]).find((entry) => entry.id === tv.id);
      expect(item?.status).toBe(filter === status ? status : undefined);
    }
  });
});

describe("T30 expiry", () => {
  const expire = (id: string) =>
    getDb()
      .update(schema.displayPairingCodes)
      .set({ expiresAt: ago(1000) })
      .where(eq(schema.displayPairingCodes.id, id));

  async function approvedPairing() {
    const host = await session(hostId);
    const pairing = await newPairing();
    expect((await approveWith(pairing.pairingCode, { cookie: [host.cookie] })).status).toBe(201);
    return pairing;
  }

  it("expires and wipes an approved pairing claimed too late", async () => {
    const pairing = await approvedPairing();
    await expire(pairing.pairingId);
    const res = await claimWith(pairing.poll);
    expect([res.status, res.code]).toEqual([401, "PAIRING_CODE_INVALID"]);
    expect(res.cookie("hb_pair_poll")).toBe("hb_pair_poll=");
    expect(await pairingRow(pairing.pairingId)).toMatchObject({
      status: "expired",
      handoffCiphertext: null,
      handoffNonce: null,
    });
  });

  it("revokes the display of a pairing claimed too late (#61)", async () => {
    const pairing = await approvedPairing();
    const { displaySessionId } = await pairingRow(pairing.pairingId);
    await expire(pairing.pairingId);
    await claimWith(pairing.poll);
    expect((await displayRow(displaySessionId!)).revokedAt).not.toBeNull();
  });

  it("revokes the display of a pairing that is never claimed (#61)", async () => {
    for (const trigger of [
      () => newPairing(),
      async () => approveWith("ABCD-EFGH", { cookie: [(await session(hostId)).cookie] }),
      async () => send(listDisplays, "/api/v1/promotion/displays", { cookie: [(await session(hostId)).cookie] }),
    ]) {
      const pairing = await approvedPairing();
      const { displaySessionId } = await pairingRow(pairing.pairingId);
      await expire(pairing.pairingId);
      await trigger();
      expect((await displayRow(displaySessionId!)).revokedAt).not.toBeNull();
    }
  });

  it("wipes the pending handoff when its display is revoked before the claim (#61)", async () => {
    const host = await session(hostId);
    for (const act of [
      (id: string) => revoke(id, [host.cookie]),
      () => send(revokeAll, "/api/v1/promotion/displays", { method: "DELETE", cookie: [host.cookie] }),
    ]) {
      const pairing = await approvedPairing();
      await act((await pairingRow(pairing.pairingId)).displaySessionId!);
      expect(await pairingRow(pairing.pairingId)).toMatchObject({
        status: "expired",
        handoffCiphertext: null,
        handoffNonce: null,
      });
      const res = await claimWith(pairing.poll);
      expect([res.status, res.code, res.cookie("hb_display")]).toEqual([401, "PAIRING_CODE_INVALID", undefined]);
    }
  });

  it("issues no cookie for a display already revoked at claim time (#61)", async () => {
    const pairing = await approvedPairing();
    const { displaySessionId } = await pairingRow(pairing.pairingId);
    await getDb()
      .update(schema.promotionDisplaySessions)
      .set({ revokedAt: new Date(), revokedReason: "revoke_all" })
      .where(eq(schema.promotionDisplaySessions.id, displaySessionId!));
    const res = await claimWith(pairing.poll);
    expect([res.status, res.code, res.cookie("hb_display")]).toEqual([401, "PAIRING_CODE_INVALID", undefined]);
    expect(await pairingRow(pairing.pairingId)).toMatchObject({ status: "expired", handoffCiphertext: null });
  });

  it("prunes codes more than 24 hours past expiry, revoking unclaimed displays first (#45)", async () => {
    const ended = async (hours: number, status: "approved" | "expired" | "claimed") => {
      const pairing = await approvedPairing();
      const { displaySessionId } = await pairingRow(pairing.pairingId);
      await getDb()
        .update(schema.displayPairingCodes)
        .set({
          status,
          expiresAt: ago(hours * 3_600_000),
          ...(status === "approved"
            ? {}
            : { handoffCiphertext: null, handoffNonce: null, claimedAt: status === "claimed" ? new Date() : null }),
        })
        .where(eq(schema.displayPairingCodes.id, pairing.pairingId));
      return { id: pairing.pairingId, displaySessionId: displaySessionId! };
    };
    // "expired" with a live display is what the code before #61 left behind.
    const legacy = await ended(25, "expired");
    const claimed = await ended(25, "claimed");
    const recent = await ended(23, "claimed");
    const elapsed = await ended(25, "approved");
    await newPairing();

    for (const gone of [legacy, claimed, elapsed]) expect(await pairingRow(gone.id)).toBeUndefined();
    expect(await pairingRow(recent.id)).toBeDefined();
    for (const unclaimed of [legacy, elapsed]) {
      expect((await displayRow(unclaimed.displaySessionId)).revokedAt).not.toBeNull();
    }
    expect((await displayRow(claimed.displaySessionId)).revokedAt).toBeNull();
  });

  it("wipes unclaimed handoffs opportunistically on create and approve", async () => {
    for (const trigger of [
      () => newPairing(),
      async () => approveWith("ABCD-EFGH", { cookie: [(await session(hostId)).cookie] }),
    ]) {
      const pairing = await approvedPairing();
      await expire(pairing.pairingId);
      await trigger();
      expect(await pairingRow(pairing.pairingId)).toMatchObject({ status: "expired", handoffCiphertext: null });
    }
  });
});

describe("T33 and display listing", () => {
  it("revokes an idle-expired display individually", async () => {
    const host = await session(hostId);
    const tv = await display({ createdAt: ago(31 * DAY) });
    expect((await revoke(tv.id, [host.cookie])).body.alreadyRevoked).toBe(false);
    expect((await displayRow(tv.id)).revokedReason).toBe("individual");
    const later = await send(getSession, "/api/v1/auth/session", { cookie: [tv.cookie] });
    expect(later.code).toBe("DISPLAY_SESSION_REVOKED");
  });

  it("filters by derived status, pages strictly and revokes all", async () => {
    await getDb().delete(schema.promotionDisplaySessions);
    const host = await session(hostId);
    const createdAt = ago(40 * DAY);
    const idle = await display({ createdAt });
    const checkedIn = await display({ createdAt, lastCheckInAt: ago(DAY) });
    const fresh = await display();
    const gone = await display({ revokedAt: new Date(), revokedReason: "individual" });
    const list = (query = "") => send(listDisplays, `/api/v1/promotion/displays${query}`, { cookie: [host.cookie] });
    const ids = (res: { body: { items: { id: string }[] } }) => res.body.items.map((item) => item.id);

    expect(ids(await list())).toEqual([fresh.id, checkedIn.id]);
    expect(ids(await list("?status=idle_expired"))).toEqual([idle.id]);
    expect(ids(await list("?status=revoked"))).toEqual([gone.id]);
    const page = await list("?status=all&limit=2&offset=2");
    // Equal createdAt ties break on id, descending.
    expect(ids(page)).toEqual([checkedIn.id, idle.id]);
    expect(page.body.pagination).toEqual({ limit: 2, offset: 2, total: 4, hasMore: false });
    for (const query of ["?limit=500", "?limit=0", "?offset=-1", "?status=nope"]) {
      expect((await list(query)).status).toBe(422);
    }
    const write = await apiToken("write");
    const denied = await send(listDisplays, "/api/v1/promotion/displays", { headers: write.headers });
    expect(denied.body.error.details).toEqual({ requiredScope: "admin", actualScope: "write" });

    const all = await send(revokeAll, "/api/v1/promotion/displays", { method: "DELETE", cookie: [host.cookie] });
    expect(all.body.revokedCount).toBe(3);
    const rows = await getDb()
      .select()
      .from(schema.promotionDisplaySessions)
      .where(and(sql`revoked_at IS NULL`));
    expect(rows).toEqual([]);
  });
});

describe("T29 pairing rate limits", () => {
  const exhausted = (res: Awaited<ReturnType<typeof send>>, bucket: string, limit: string) => {
    expect([res.status, res.code]).toEqual([429, "RATE_LIMITED"]);
    expect(res.body.error.details.bucket).toBe(bucket);
    expect(res.headers.get("x-ratelimit-limit")).toBe(limit);
    expect(res.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(res.headers.get("x-ratelimit-reset")).toMatch(/^\d+$/);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  };

  it("pair_create allows 10 per IP and refuses the 11th", async () => {
    const ip = nextIp();
    for (let i = 0; i < 10; i++) {
      const res = await post(createPairing, "/api/v1/promotion/pairings", { ip });
      expect([res.status, res.headers.get("x-ratelimit-remaining")]).toEqual([201, String(9 - i)]);
    }
    exhausted(await post(createPairing, "/api/v1/promotion/pairings", { ip }), "pair_create", "10");
  });

  it("pair_approve_actor follows the caller across IPs", async () => {
    const host = await session(hostId);
    const attempt = () => approveWith("ABCD-EFGH", { cookie: [host.cookie], ip: nextIp() });
    for (let i = 0; i < 10; i++) expect((await attempt()).code).toBe("PAIRING_CODE_INVALID");
    exhausted(await attempt(), "pair_approve_actor", "10");
    expect(await bucketCount(`pair_approve_actor:cohost:${hostId}`)).toBe(10);
  });

  it("pair_approve_ip follows the IP across callers", async () => {
    const ip = nextIp();
    // Two Co-Hosts, so neither actor bucket fills.
    const hosts = [await session(hostId), await session(longHostId)];
    const attempt = (i: number) => approveWith("ABCD-EFGH", { cookie: [hosts[i % 2]!.cookie], ip });
    for (let i = 0; i < 10; i++) expect((await attempt(i)).code).toBe("PAIRING_CODE_INVALID");
    exhausted(await attempt(0), "pair_approve_ip", "10");
  });

  it("does not let a concurrent burst overshoot the approval limit", async () => {
    const host = await session(hostId);
    const ip = nextIp();
    const burst = await Promise.all(
      Array.from({ length: 15 }, () => approveWith("ABCD-EFGH", { cookie: [host.cookie], ip })),
    );
    expect(burst.filter((r) => r.code === "PAIRING_CODE_INVALID")).toHaveLength(10);
    expect(burst.filter((r) => r.code === "RATE_LIMITED")).toHaveLength(5);
    expect(await bucketCount(`pair_approve_ip:${ip}`)).toBe(10);
  });

  it("returns 422 for a malformed code without spending the budget", async () => {
    const host = await session(hostId);
    const ip = nextIp();
    for (let i = 0; i < 12; i++) {
      const res = await approveWith("O0O0-1111", { cookie: [host.cookie], ip });
      expect([res.status, res.code]).toEqual([422, "VALIDATION_ERROR"]);
    }
    expect(await bucketCount(`pair_approve_ip:${ip}`)).toBeUndefined();
  });

  it("pairing_claim is keyed by IP and by poll secret", async () => {
    const byIp = nextIp();
    const polls = [(await newPairing()).poll, (await newPairing()).poll];
    for (let i = 0; i < 30; i++) expect((await claimWith(polls[0]!, byIp)).status).toBe(200);
    exhausted(await claimWith(polls[1]!, byIp), "pairing_claim", "30");
    // Same secret, fresh IP: the poll-secret key alone refuses it.
    exhausted(await claimWith(polls[0]!), "pairing_claim", "30");
    expect((await claimWith(polls[1]!)).status).toBe(200);
  });
});

describe("label validation", () => {
  it("rejects a NUL byte with 422", async () => {
    const host = await session(hostId);
    const pairing = await newPairing();
    const res = await post(approve, "/api/v1/promotion/pairings/approve", {
      cookie: [host.cookie],
      body: { pairingCode: pairing.pairingCode, label: "TV\u0000" },
    });
    expect([res.status, res.code]).toEqual([422, "VALIDATION_ERROR"]);
  });
});

describe("database outages", () => {
  it("answers 503 when PostgreSQL is unreachable", async () => {
    await closeDb();
    vi.stubEnv("DATABASE_URL", "postgresql://homebar:hunter2@127.0.0.1:1/homebar_test");
    resetEnvForTest();
    try {
      const res = await claimWith(`hb_pair_poll=${generateOpaqueToken()}`);
      expect([res.status, res.code, res.body.error.retryable]).toEqual([503, "SERVICE_UNAVAILABLE", true]);
      expect(logs.join("\n")).toContain("route_database_unavailable");
      expect(logs.join("\n")).not.toContain("hunter2");
    } finally {
      await closeDb();
      vi.stubEnv("DATABASE_URL", database.url);
      resetEnvForTest();
    }
  });

  it("classifies only transient driver errors", () => {
    const coded = (code: string) => Object.assign(new Error("driver"), { code });
    for (const code of ["08006", "57P01", "57P03", "57014", "ECONNRESET", "ENOTFOUND"]) {
      expect(isTransientDbError(new Error("query failed", { cause: coded(code) }))).toBe(true);
    }
    expect(isTransientDbError(new Error("timeout exceeded when trying to connect"))).toBe(true);
    for (const error of [coded("22021"), coded("23505"), new TypeError("boom"), "ECONNREFUSED"]) {
      expect(isTransientDbError(error)).toBe(false);
    }
  });
});

describe("OpenAPI registrations", () => {
  it("documents every STR-010 operation", () => {
    const paths = buildOpenApiDocument().paths!;
    const operations = Object.entries(paths).flatMap(([path, item]) =>
      Object.keys(item!).map((method) => `${method} ${path}`),
    );
    // Later stories add operations, so only STR-010's own are required here.
    const own = [
      "get /api/v1/auth/session",
      "post /api/v1/auth/logout",
      "post /api/v1/auth/house-code",
      "get /api/v1/access/house-code",
      "post /api/v1/access/house-code",
      "post /api/v1/access/invite-links",
      "post /api/v1/promotion/pairings",
      "post /api/v1/promotion/pairings/claim",
      "post /api/v1/promotion/pairings/approve",
      "get /api/v1/promotion/displays",
      "delete /api/v1/promotion/displays",
      "delete /api/v1/promotion/displays/{id}",
      "post /api/v1/promotion/displays/local-unpair",
    ];
    expect(operations).toEqual(expect.arrayContaining(own));
    for (const path of ["auth/house-code", "access/house-code", "promotion/pairings/approve"]) {
      expect(paths[`/api/v1/${path}`]!.post!.requestBody).toMatchObject({ required: true });
    }
  });
});

// Last in the file: it replaces the policy row, as a Layer-2 restore does.
describe("restore bootstrap", () => {
  const view = (cookie: string) => send(getSession, "/api/v1/auth/session", { cookie: [cookie] });
  const rebootstrap = async (at: Date) => {
    await getDb().delete(schema.guestAccessPolicy);
    return bootstrapGuestAccessPolicy(getDb(), at);
  };

  it("rejects Guest Passes and invite links minted before the restore, under the same signing secret", async () => {
    const seededAt = new Date();
    expect(await rebootstrap(seededAt)).toEqual({ bootstrapped: true, accessEpoch: seededAt.getTime() });

    const host = await session(hostId);
    const rotated = await post(rotate, "/api/v1/access/house-code", {
      cookie: [host.cookie],
      headers: { "idempotency-key": "rotate-before-restore" },
      body: { houseCode: null, confirmEpochRotation: true },
    });
    expect(rotated.body.accessEpoch).toBe(seededAt.getTime() + 1);
    const oldPass = await pass();
    const oldInvite = await inv();
    // What a bar still on the old fixed seed would have issued.
    const epochOnePass = `hb_guest_pass=${signGuestPassToken({ v: 1, ep: 1, iat: now(), exp: now() + 3600, src: "code" })}`;
    const epochOneInvite = signInviteLinkToken({ v: 1, ep: 1, iat: now(), exp: now() + 3600 });
    expect((await view(oldPass)).body).toMatchObject({ principalType: "GUEST_PASS" });
    expect((await enter("invite", oldInvite)).headers.get("location")).toBe("/");

    const restored = await rebootstrap(new Date(seededAt.getTime() + 1000));
    expect(restored.accessEpoch).toBeGreaterThan(rotated.body.accessEpoch);

    for (const stale of [oldPass, epochOnePass]) {
      expect((await view(stale)).body).toMatchObject({ principalType: "ANONYMOUS", hasGuestAccess: false });
    }
    for (const stale of [oldInvite, epochOneInvite]) {
      expect((await enter("invite", stale)).headers.get("location")).toBe("/gate?error=entry_invalid");
    }
    expect((await view(await pass())).body).toMatchObject({ principalType: "GUEST_PASS" });
  });
});

describe("unknown request body keys", () => {
  it("answers 422 on every access route that takes a body, changing nothing", async () => {
    const host = await session(hostId);
    const cookie = [host.cookie];
    const before = await epoch();
    const tv = await display();
    const pairing = await newPairing();
    for (const [handler, path, body] of [
      [logout, "/api/v1/auth/logout", { clearGuestpass: true }],
      [unlock, "/api/v1/auth/house-code", { houseCode: "x".repeat(12), remember: true }],
      [rotate, "/api/v1/access/house-code", { confirmEpochRotation: true, housecode: "x".repeat(12) }],
      [invite, "/api/v1/access/invite-links", { ttlSecond: 3600 }],
      [approve, "/api/v1/promotion/pairings/approve", { pairingCode: pairing.pairingCode, name: "TV" }],
      [createPairing, "/api/v1/promotion/pairings", { extra: 1 }],
      [claim, "/api/v1/promotion/pairings/claim", { extra: 1 }],
      [localUnpair, "/api/v1/promotion/displays/local-unpair", { extra: 1 }],
    ] as const) {
      const sent = path.endsWith("/claim") ? [pairing.poll] : path.endsWith("/local-unpair") ? [tv.cookie] : cookie;
      const res = await post(handler, path, { cookie: sent, body, ip: nextIp() });
      expect([res.status, res.code], path).toEqual([422, "VALIDATION_ERROR"]);
    }
    expect(await epoch()).toBe(before);
    expect((await pairingRow(pairing.pairingId)).status).toBe("pending");
    expect((await send(getSession, "/api/v1/auth/session", { cookie })).body.principalType).toBe("COHOST_BROWSER");
  });
});
