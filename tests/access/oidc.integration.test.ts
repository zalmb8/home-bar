// VER-002 T8-T10 against the real STR-008 route handlers and a local OIDC provider.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as callback } from "@/app/auth/google/callback/route";
import { GET as start } from "@/app/auth/google/start/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { getMediaBlobStore, resetMediaBlobStoreForTest, type MediaBlobStore } from "@/lib/media/blob-store";
import { authenticateRequest } from "@/modules/access/auth-middleware";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { sha256Bytes, signGuestPassToken, signOidcTxToken, verifyOidcTxToken } from "@/modules/access/crypto";
import {
  resetOidcCachesForTest,
  sanitizeReturnTo,
  setOidcDiscoveryUrlForTest,
  setOidcTokenTimeoutForTest,
} from "@/modules/access/oidc";
import { resetRateLimitStateForTest } from "@/modules/access/rate-limit";
import { ingestGoogleAvatar } from "@/modules/media/avatar-ingest";
import {
  drainMediaDeletionOutbox,
  enqueueMediaDeletions,
  reconcileOrphanMediaBlobs,
  triggerOutboxDrain,
} from "@/modules/media/outbox";
import { createMigratedDb, type EphemeralDb, withClient } from "../foundation/helpers/pg-fixtures";
import { createLeakAudit } from "./support/leak-scanner";
import { policies } from "./support/test-routes";

vi.mock("@/modules/media/avatar-ingest", () => ({ ingestGoogleAvatar: vi.fn() }));
vi.mock("@/modules/media/outbox", async (original) => ({
  ...(await original<typeof import("@/modules/media/outbox")>()),
  triggerOutboxDrain: vi.fn(),
}));

const ORIGIN = "http://127.0.0.1:3000";
const CLIENT_ID = "test-client";
const CLIENT_SECRET = "test-client-secret-value";
const HOST_EMAIL = "cohost@example.com";
const ACCESS_TOKEN = "ya29.test-access-token-value";
const REFRESH_TOKEN = "1//test-refresh-token-value";
const PICTURE = "https://lh3.googleusercontent.com/a/test=s96-c";
const HASH_A = "a".repeat(16);
const HASH_B = "b".repeat(16);
const HASH_C = "c".repeat(16);

const ingest = vi.mocked(ingestGoogleAvatar);
const drain = vi.mocked(triggerOutboxDrain);

// The provider.

type Alg = "RS256" | "ES256";
interface Key {
  kid: string;
  alg: Alg;
  privateKey: CryptoKey;
  jwk: JWK;
}

async function newKey(alg: Alg): Promise<Key> {
  const { privateKey, publicKey } = await generateKeyPair(alg);
  const kid = randomUUID();
  return { kid, alg, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg, use: "sig" } };
}

const provider = {
  base: "",
  keys: [] as Key[],
  hits: { discovery: 0, jwks: 0, token: 0 },
  discoveryStatus: [] as number[],
  jwksStatus: [] as number[],
  tokenReply: null as null | { status: number; body: unknown } | "reset" | "switch" | "stall",
  tokenEndpoint: undefined as string | undefined,
  idToken: "",
  tokensByCode: new Map<string, string>(),
  forms: [] as URLSearchParams[],
};
let server: Server;
let rsa: Key;
let ec: Key;

function startProvider(): Promise<void> {
  server = createServer((req, res) => {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const cache = { "cache-control": "public, max-age=3600" };
    if (req.url === "/.well-known/openid-configuration") {
      provider.hits.discovery += 1;
      const failure = provider.discoveryStatus.shift();
      if (failure) return send(failure, {});
      return send(
        200,
        {
          authorization_endpoint: `${provider.base}/authorize`,
          token_endpoint: provider.tokenEndpoint ?? `${provider.base}/token`,
          jwks_uri: `${provider.base}/certs`,
        },
        cache,
      );
    }
    if (req.url === "/certs") {
      provider.hits.jwks += 1;
      const failure = provider.jwksStatus.shift();
      if (failure) return send(failure, {});
      return send(200, { keys: provider.keys.map((key) => key.jwk) }, cache);
    }
    let form = "";
    req.on("data", (chunk) => (form += chunk));
    req.on("end", () => {
      provider.hits.token += 1;
      provider.forms.push(new URLSearchParams(form));
      if (provider.tokenReply === "reset") return req.socket.destroy();
      if (provider.tokenReply === "stall") return;
      if (provider.tokenReply === "switch") {
        return req.socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n");
      }
      if (provider.tokenReply) return send(provider.tokenReply.status, provider.tokenReply.body);
      send(200, {
        id_token: provider.tokensByCode.get(provider.forms.at(-1)!.get("code")!) ?? provider.idToken,
        access_token: ACCESS_TOKEN,
        refresh_token: REFRESH_TOKEN,
        token_type: "Bearer",
        expires_in: 3599,
      });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      provider.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

const now = () => Math.floor(Date.now() / 1000);

type Claims = Record<string, unknown>;
const person = (extra: Claims = {}): Claims => ({
  sub: `sub-${randomUUID()}`,
  email: "guest@example.com",
  email_verified: true,
  name: "Alex Rivera",
  ...extra,
});

const claimsFor = (nonce: string, claims: Claims): Claims => ({
  iss: "https://accounts.google.com",
  aud: CLIENT_ID,
  iat: now(),
  exp: now() + 3600,
  nonce,
  ...claims,
});

const sign = (claims: Claims, key: Key = rsa) =>
  new SignJWT(claims).setProtectedHeader({ alg: key.alg, kid: key.kid }).sign(key.privateKey);

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

// The browser.

const request = (path: string, cookie: string[] = []) =>
  new Request(`${ORIGIN}${path}`, { headers: cookie.length ? { cookie: cookie.join("; ") } : {} });

const cookieFrom = (response: Response, name: string) =>
  response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
const pairOf = (setCookie: string) => setCookie.split(";")[0]!;

const audit = createLeakAudit();
const { logs } = audit;

/** Runs a real route handler and hands its response to the shared audit. */
async function run(handler: (req: Request) => Promise<Response>, req: Request) {
  return audit.capture(req, await handler(req));
}

async function begin(returnTo?: string) {
  const query = returnTo === undefined ? "" : `?returnTo=${encodeURIComponent(returnTo)}`;
  const response = await run(start, request(`/auth/google/start${query}`));
  const location = new URL(response.headers.get("location")!);
  const setCookie = cookieFrom(response, "hb_oidc_tx")!;
  return {
    response,
    location,
    setCookie,
    tx: pairOf(setCookie),
    state: location.searchParams.get("state")!,
    nonce: location.searchParams.get("nonce")!,
  };
}

async function finish(query: string, cookie: string[]) {
  const response = await run(callback, request(`/auth/google/callback?${query}`, cookie));
  const identity = cookieFrom(response, "hb_identity");
  return {
    status: response.status,
    location: response.headers.get("location")!,
    headers: response.headers,
    identity,
    cleared: cookieFrom(response, "hb_oidc_tx"),
    cookies: response.headers.getSetCookie(),
  };
}

async function signIn(
  claims: Claims,
  options: { returnTo?: string; cookie?: string[]; key?: Key; token?: (nonce: string) => Promise<string> } = {},
) {
  const flow = await begin(options.returnTo);
  provider.idToken = options.token
    ? await options.token(flow.nonce)
    : await sign(claimsFor(flow.nonce, claims), options.key);
  return finish(`code=test-auth-code&state=${flow.state}`, [flow.tx, ...(options.cookie ?? [])]);
}

function expectPrivacyHeaders(headers: Headers) {
  expect(headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(headers.get("cache-control")).toBe("no-store");
  expect(headers.get("referrer-policy")).toBe("no-referrer");
}

function expectSessionCookie(setCookie: string | undefined) {
  for (const attribute of ["Max-Age=1209600", "HttpOnly", "SameSite=Lax", "Path=/"]) {
    expect(setCookie).toContain(attribute);
  }
}

// The database.

let database: EphemeralDb;
let mediaDir: string;

const profile = async (sub: unknown) =>
  (await getDb().select().from(schema.userProfiles).where(eq(schema.userProfiles.googleSub, sub as string)))[0];
const sessions = () => getDb().select().from(schema.userSessions);
const outbox = () => getDb().select().from(schema.mediaDeletionOutbox);
const setAvatar = (sub: unknown, avatarHash16: string) =>
  getDb().update(schema.userProfiles).set({ avatarHash16 }).where(eq(schema.userProfiles.googleSub, sub as string));

const avatarKey = (userId: string, hash: string) => `avatars/${userId}/${hash}.webp`;
const putAvatar = (userId: string, hash: string) =>
  getMediaBlobStore().put({ key: avatarKey(userId, hash), body: Buffer.from("webp"), contentType: "image/webp" });

async function avatarStored(userId: string, hash: string): Promise<boolean> {
  const found = await getMediaBlobStore().getStream(avatarKey(userId, hash));
  found?.stream.destroy();
  return found !== null;
}

/** Ingestion as the real one behaves: the blob is written, then its hash is returned. */
const uploads = (hash: string) =>
  ingest.mockImplementation(async (userId) => {
    await putAvatar(userId, hash);
    return { avatarHash16: hash };
  });

async function guestPass(epochOffset = 0): Promise<string> {
  const [policy] = await getDb().select().from(schema.guestAccessPolicy);
  const token = signGuestPassToken({
    v: 1,
    ep: policy!.accessEpoch + epochOffset,
    iat: now(),
    exp: now() + 3600,
    src: "code",
  });
  return `hb_guest_pass=${token}`;
}

/** Makes every insert into (or update of) `table` fail until the returned function runs. */
async function failInserts(table: "user_profiles" | "user_sessions", event: "INSERT" | "UPDATE" = "INSERT") {
  await withClient(database.url, (client) =>
    client.query(`
      CREATE OR REPLACE FUNCTION fail_insert() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$;
      CREATE TRIGGER fail_insert BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION fail_insert();
    `),
  );
  return () => withClient(database.url, (client) => client.query(`DROP TRIGGER fail_insert ON ${table}`));
}

/** Resolves once `count` separate statements have been seen waiting on a lock. */
async function lockWaits(count: number) {
  await withClient(database.url, async (client) => {
    const seen = new Set<string>();
    const deadline = Date.now() + 10_000;
    while (seen.size < count) {
      if (Date.now() > deadline) throw new Error(`saw ${seen.size} lock waits`);
      const { rows } = await client.query(
        "SELECT query_start::text AS at FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      for (const row of rows) seen.add(row.at as string);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
}

/** Holds the lock an avatar delete takes on the profile row. */
async function shareLock(sub: unknown) {
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  await client.query("BEGIN");
  await client.query("SELECT 1 FROM user_profiles WHERE google_sub = $1 FOR SHARE", [sub]);
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await client.query("ROLLBACK");
    await client.end();
  };
}

beforeAll(async () => {
  [rsa, ec] = await Promise.all([newKey("RS256"), newKey("ES256")]);
  await startProvider();
  database = await createMigratedDb("ver002_oidc");
  mediaDir = await mkdtemp(path.join(tmpdir(), "homebar-oidc-"));
  const values = {
    MEDIA_STORE_MODE: "local",
    LOCAL_MEDIA_DIR: mediaDir,
    DATABASE_URL: database.url,
    DB_STATEMENT_TIMEOUT_MS: "700",
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "44".repeat(32),
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    COHOST_ALLOWLIST: HOST_EMAIL,
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  resetMediaBlobStoreForTest();
  audit.forbid("Google access token", ACCESS_TOKEN);
  audit.forbid("Google refresh token", REFRESH_TOKEN);
  audit.forbid("Google client secret", CLIENT_SECRET);
  audit.forbid("Google picture URL", PICTURE);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());
});

beforeEach(async () => {
  audit.captureConsole();
  // Every request here comes from one peer, so each test starts with full sign-in quotas.
  resetRateLimitStateForTest();
  provider.keys = [rsa, ec];
  provider.hits = { discovery: 0, jwks: 0, token: 0 };
  provider.discoveryStatus = [];
  provider.jwksStatus = [];
  provider.tokenReply = null;
  provider.tokenEndpoint = undefined;
  provider.forms = [];
  setOidcDiscoveryUrlForTest(`${provider.base}/.well-known/openid-configuration`);
  ingest.mockReset().mockResolvedValue({ avatarHash16: null });
  drain.mockReset();
  await getDb().delete(schema.userSessions);
  await getDb().delete(schema.userProfiles);
  await getDb().delete(schema.mediaDeletionOutbox);
});

afterEach(async () => {
  vi.useRealTimers();
  await audit.assertClean();
});

afterAll(async () => {
  await closeDb();
  await database?.drop();
  server?.closeAllConnections();
  server?.close();
  vi.unstubAllEnvs();
  resetEnvForTest();
  resetOidcCachesForTest();
  resetMediaBlobStoreForTest();
  if (mediaDir) await rm(mediaDir, { recursive: true, force: true });
  expect(audit.captured()).toBeGreaterThan(0);
});

describe("T8: returnTo, PKCE and the failure matrix", () => {
  it("sanitizes returnTo", () => {
    for (const unsafe of [
      null,
      "",
      "https://evil.com",
      "//evil.com",
      "/\\evil.com",
      "/\t/evil.com",
      "/a\r\nSet-Cookie: x=1",
      "/a\0",
      "/..//evil.com",
      "/.//evil.com",
      "/%2e%2e//evil.com",
      "/auth/google/start",
      "/auth//google/start",
      "/auth/%2Fgoogle/start",
      "/auth/google/callback?code=1",
      "/x/../auth/google/start",
      "/auth/%67oogle/start",
      `/${"a".repeat(512)}`,
    ]) {
      expect(sanitizeReturnTo(unsafe), String(unsafe)).toBe("/");
    }
    expect(sanitizeReturnTo("/cocktails/abc?x=1#top")).toBe("/cocktails/abc?x=1#top");
    expect(sanitizeReturnTo("/caf\u00e9")).toBe("/caf%C3%A9");
  });

  it("starts the flow with PKCE S256 and a signed ten-minute transaction cookie", async () => {
    const flow = await begin("//evil.com");
    expect(flow.response.status).toBe(302);
    expectPrivacyHeaders(flow.response.headers);
    for (const attribute of ["Max-Age=600", "HttpOnly", "SameSite=Lax", "Path=/"]) {
      expect(flow.setCookie).toContain(attribute);
    }
    const transaction = verifyOidcTxToken(flow.tx.slice("hb_oidc_tx=".length));
    expect(transaction.valid).toBe(true);
    const payload = transaction.payload!;
    expect(payload.returnTo).toBe("/");
    expect(payload.state).toMatch(/^[\w-]{22}$/);
    expect(payload.nonce).toMatch(/^[\w-]{22}$/);
    expect(payload.codeVerifier).toMatch(/^[\w-]{43}$/);
    expect(flow.location.origin + flow.location.pathname).toBe(`${provider.base}/authorize`);
    expect(Object.fromEntries(flow.location.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: `${ORIGIN}/auth/google/callback`,
      response_type: "code",
      scope: "openid profile email",
      state: payload.state,
      nonce: payload.nonce,
      code_challenge: createHash("sha256").update(payload.codeVerifier).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "select_account",
    });

    provider.idToken = await sign(claimsFor(payload.nonce, person()));
    await finish(`code=abc&state=${payload.state}`, [flow.tx]);
    expect(Object.fromEntries(provider.forms[0]!)).toEqual({
      grant_type: "authorization_code",
      code: "abc",
      redirect_uri: `${ORIGIN}/auth/google/callback`,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code_verifier: payload.codeVerifier,
    });
  });

  it.each(["RS256", "ES256"] as const)("accepts %s and issues a 14-day session", async (alg) => {
    const claims = person({ email: "  CoHost@Example.com " });
    const result = await signIn(claims, { returnTo: "/cocktails/1", key: alg === "RS256" ? rsa : ec });
    expect(result).toMatchObject({ status: 303, location: "/cocktails/1" });
    expect(result.cleared).toContain("Max-Age=0");
    expectSessionCookie(result.identity);
    expectPrivacyHeaders(result.headers);
    expect((await profile(claims.sub))!.verifiedEmail).toBe(HOST_EMAIL);
    const [session] = await sessions();
    expect(session!.tokenHash.equals(sha256Bytes(pairOf(result.identity!).slice("hb_identity=".length)))).toBe(true);
    expect(session!.expiresAt.getTime() - session!.createdAt.getTime()).toBe(14 * 86_400_000);
    expect(session!.deploymentGen).toBe("1");
  });

  async function expectRejected(result: Awaited<ReturnType<typeof finish>>, notice: string) {
    expect(result.status).toBe(303);
    expect(result.location).toBe(`/gate?authError=${notice}`);
    expect(result.cleared).toContain("Max-Age=0");
    expect(result.identity).toBeUndefined();
    expect(result.cookies).toHaveLength(1);
    expectPrivacyHeaders(result.headers);
    expect(await sessions()).toHaveLength(0);
    expect(await getDb().select().from(schema.userProfiles)).toHaveLength(0);
  }

  it("rejects cancellation and every bad transaction before calling the token endpoint", async () => {
    const flow = await begin("/cocktails/1");
    const good = `code=abc&state=${flow.state}`;
    await expectRejected(await finish(`error=access_denied&state=${flow.state}`, [flow.tx]), "cancelled");
    await expectRejected(await finish(good, []), "expired");
    await expectRejected(await finish(good, [`${flow.tx.slice(0, -2)}xx`]), "expired");
    const expired = signOidcTxToken({
      v: 1,
      state: flow.state,
      nonce: flow.nonce,
      codeVerifier: "v".repeat(43),
      returnTo: "/",
      iat: now() - 700,
      exp: now() - 100,
    });
    await expectRejected(await finish(good, [`hb_oidc_tx=${expired}`]), "expired");
    await expectRejected(await finish("code=abc&state=wrong", [flow.tx]), "expired");
    await expectRejected(await finish(`state=${flow.state}`, [flow.tx]), "expired");
    await expectRejected(await finish(`error=server_error&state=${flow.state}`, [flow.tx]), "failed");
    expect(provider.hits.token).toBe(0);
  });

  const forged: Array<[string, (nonce: string) => Promise<string>]> = [
    ["alg none", async (nonce) => `${segment({ alg: "none" })}.${segment(claimsFor(nonce, person()))}.`],
    [
      "HS256",
      async (nonce) => {
        const input = `${segment({ alg: "HS256", kid: rsa.kid })}.${segment(claimsFor(nonce, person()))}`;
        return `${input}.${createHmac("sha256", CLIENT_SECRET).update(input).digest("base64url")}`;
      },
    ],
    [
      "a signature from another key",
      async (nonce) => sign(claimsFor(nonce, person()), { ...(await newKey("RS256")), kid: rsa.kid }),
    ],
    ["a wrong iss", (nonce) => sign(claimsFor(nonce, person({ iss: "https://evil.example" })))],
    ["a wrong aud", (nonce) => sign(claimsFor(nonce, person({ aud: "other" })))],
    ["an extra audience", (nonce) => sign(claimsFor(nonce, person({ aud: [CLIENT_ID, "other"] })))],
    ["a wrong azp", (nonce) => sign(claimsFor(nonce, person({ azp: "other" })))],
    ["an exp past the leeway", (nonce) => sign(claimsFor(nonce, person({ exp: now() - 90 })))],
    ["no exp", (nonce) => sign(claimsFor(nonce, person({ exp: undefined })))],
    ["an iat past the leeway", (nonce) => sign(claimsFor(nonce, person({ iat: now() + 90 })))],
    ["a wrong nonce", () => sign(claimsFor("not-the-nonce", person()))],
    ["an empty sub", (nonce) => sign(claimsFor(nonce, person({ sub: "" })))],
    ["an oversized sub", (nonce) => sign(claimsFor(nonce, person({ sub: "s".repeat(256) })))],
  ];

  it.each(forged)("rejects an ID token with %s", async (_label, token) => {
    await expectRejected(await signIn({}, { token }), "failed");
  });

  it("allows 60s of clock skew and the bare issuer", async () => {
    const result = await signIn(person({ iss: "accounts.google.com", exp: now() - 30, iat: now() + 30 }));
    expect(result.identity).toBeDefined();
  });

  it("refreshes the JWKS for an unknown kid at most once a minute", async () => {
    await signIn(person());
    expect(provider.hits).toMatchObject({ discovery: 1, jwks: 1 });

    const rotated = await newKey("RS256");
    provider.keys = [rotated];
    expect((await signIn(person(), { key: rotated })).identity).toBeDefined();
    expect(provider.hits.jwks).toBe(2);

    const next = await newKey("RS256");
    provider.keys = [next];
    expect((await signIn(person(), { key: next })).location).toBe("/gate?authError=failed");
    expect(provider.hits.jwks).toBe(2);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    expect((await signIn(person(), { key: next })).identity).toBeDefined();
    expect(provider.hits.jwks).toBe(3);
  });

  it("retries discovery and JWKS once on a 5xx, then reports unavailability", async () => {
    provider.discoveryStatus = [503];
    provider.jwksStatus = [502];
    expect((await signIn(person())).identity).toBeDefined();
    expect(provider.hits).toMatchObject({ discovery: 2, jwks: 2 });

    resetOidcCachesForTest();
    provider.discoveryStatus = [503, 503];
    const response = await run(start, request("/auth/google/start", [await guestPass()]));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/?authError=unavailable");
    expect(response.headers.getSetCookie()).toEqual([]);
    expectPrivacyHeaders(response.headers);
  });

  it.each([
    [400, { error: "invalid_grant" }, "expired"],
    [401, { error: "invalid_client" }, "failed"],
    [503, {}, "unavailable"],
  ])("never retries a %i token reply", async (status, body, notice) => {
    provider.tokenReply = { status, body };
    await expectRejected(await signIn(person()), notice);
    expect(provider.hits.token).toBe(1);
    expect(logs.join("\n")).not.toContain("test-auth-code");
    expect(logs.join("\n")).not.toContain(CLIENT_SECRET);
  });

  it("does not resend a code after the request reached the provider", async () => {
    provider.tokenReply = "reset";
    await expectRejected(await signIn(person()), "unavailable");
    expect(provider.hits.token).toBe(1);
  });

  it.each(["switch", "stall"] as const)("gives up on a token reply that is a %s", async (reply) => {
    provider.tokenReply = reply;
    // The 101 case must settle well inside the real limit, the stalled one only by it.
    if (reply === "stall") setOidcTokenTimeoutForTest(300);
    await expectRejected(await signIn(person()), "unavailable");
    expect(provider.hits.token).toBe(1);
  }, 5_000);

  it("accepts a 255-character sub and a matching azp", async () => {
    const claims = person({ sub: "s".repeat(255), azp: CLIENT_ID });
    expect((await signIn(claims)).identity).toBeDefined();
    expect(await profile(claims.sub)).toBeDefined();
  });

  it("retries once when the connection resets before the request is sent", async () => {
    let connections = 0;
    const resetting = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => resetting.listen(0, "127.0.0.1", resolve));
    provider.tokenEndpoint = `https://127.0.0.1:${(resetting.address() as AddressInfo).port}/token`;
    try {
      await expectRejected(await signIn(person()), "unavailable");
      expect(connections).toBe(2);
    } finally {
      resetting.close();
    }
  });

  it("keeps the guest pass and returns a guest to returnTo on failure", async () => {
    const pass = await guestPass();
    const flow = await begin("/cocktails/1?tab=reviews");
    const result = await finish(`error=access_denied&state=${flow.state}`, [flow.tx, pass]);
    expect(result.location).toBe("/cocktails/1?tab=reviews&authError=cancelled");
    expectPrivacyHeaders(result.headers);
    expect(result.cookies).toHaveLength(1);
  });

  it("stores no email that is unverified, so it can never make a co-host", async () => {
    for (const email_verified of [false, undefined, "true"]) {
      const claims = person({ email: HOST_EMAIL, email_verified });
      const result = await signIn(claims, { returnTo: "/cocktails/1" });
      expect(result.location).toBe("/gate?signedIn=1");
      expect((await profile(claims.sub))!.verifiedEmail).toBeNull();
      const admin = await authenticateRequest(
        request("/api/v1/access/house-code", [pairOf(result.identity!)]),
        policies.houseCodeView,
      );
      expect(admin).toMatchObject({ ok: false, code: "FORBIDDEN_COHOST_REQUIRED" });
    }
  });

  it("overwrites a previously verified email with null", async () => {
    const claims = person({ email: HOST_EMAIL });
    await signIn(claims);
    expect((await profile(claims.sub))!.verifiedEmail).toBe(HOST_EMAIL);
    await signIn({ ...claims, email_verified: false });
    expect((await profile(claims.sub))!.verifiedEmail).toBeNull();
  });

  it("bounds the display name and never falls back to the email", async () => {
    for (const name of ["   ", undefined]) {
      const claims = person({ name });
      await signIn(claims);
      expect((await profile(claims.sub))!.displayName).toBe("Bar Guest");
    }
    const claims = person({ name: `  ${"\u{1F378}".repeat(130)}  ` });
    await signIn(claims);
    expect((await profile(claims.sub))!.displayName).toBe("\u{1F378}".repeat(120));
  });

  it("handles two first sign-ins of one account at once", async () => {
    const claims = person();
    const flows = [await begin(), await begin()];
    // Each code maps to its own ID token, so both callbacks can be in flight together.
    provider.tokensByCode.set("a", await sign(claimsFor(flows[0]!.nonce, claims)));
    provider.tokensByCode.set("b", await sign(claimsFor(flows[1]!.nonce, claims)));
    const results = await Promise.all(
      ["a", "b"].map((code, i) => finish(`code=${code}&state=${flows[i]!.state}`, [flows[i]!.tx])),
    );
    for (const result of results) expect(result.identity).toBeDefined();
    expect(await getDb().select().from(schema.userProfiles)).toHaveLength(1);
    expect(await sessions()).toHaveLength(2);
  });
});

describe("T9: out-of-transaction avatar handoff and the single-writer commit", () => {
  async function returning(hash = HASH_A) {
    const claims = person({ picture: PICTURE });
    await signIn(claims);
    await setAvatar(claims.sub, hash);
    ingest.mockClear();
    return claims;
  }

  it("holds no transaction during ingestion, then swaps the hash and queues the old key", async () => {
    const claims = await returning();
    const userId = (await profile(claims.sub))!.id;
    let openTransactions = -1;
    let checkedOut = -1;
    ingest.mockImplementation(async (id) => {
      await putAvatar(id, HASH_B);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const pool = (getDb() as unknown as { $client: pg.Pool }).$client;
      checkedOut = pool.totalCount - pool.idleCount;
      openTransactions = await withClient(database.url, async (client) => {
        const { rows } = await client.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend' AND xact_start IS NOT NULL",
        );
        return rows[0].n as number;
      });
      return { avatarHash16: HASH_B };
    });

    expect((await signIn(claims)).identity).toBeDefined();
    expect(openTransactions).toBe(0);
    expect(checkedOut).toBe(0);
    expect(ingest).toHaveBeenCalledWith(userId, PICTURE, expect.objectContaining({ existingAvatarHash16: HASH_A }));
    expect((await profile(claims.sub))!.avatarHash16).toBe(HASH_B);
    expect((await outbox()).map((row) => row.objectKey)).toEqual([`avatars/${userId}/${HASH_A}.webp`]);
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it("drains only after the session has committed", async () => {
    const claims = await returning();
    uploads(HASH_B);
    const before = (await sessions()).length;
    let checkedOut = -1;
    let visible: Promise<number> | undefined;
    drain.mockImplementation(() => {
      const pool = (getDb() as unknown as { $client: pg.Pool }).$client;
      checkedOut = pool.totalCount - pool.idleCount;
      visible = withClient(database.url, async (client) => {
        const { rows } = await client.query("SELECT count(*)::int AS n FROM user_sessions");
        return rows[0].n as number;
      });
    });
    await signIn(claims);
    expect(checkedOut).toBe(0);
    expect(await visible).toBe(before + 1);
  });

  it("rolls the avatar swap and outbox row back when the session insert fails", async () => {
    const claims = await returning();
    uploads(HASH_B);
    const restore = await failInserts("user_sessions");
    try {
      const result = await signIn(claims);
      expect(result.location).toBe("/gate?authError=unavailable");
      expect(result.identity).toBeUndefined();
    } finally {
      await restore();
    }
    expect((await profile(claims.sub))!.avatarHash16).toBe(HASH_A);
    expect(await outbox()).toHaveLength(0);
    expect(drain).not.toHaveBeenCalled();
  });

  it("issues no session when the profile is purged during ingestion", async () => {
    const claims = await returning();
    ingest.mockImplementation(async () => {
      await getDb().delete(schema.userProfiles).where(eq(schema.userProfiles.googleSub, claims.sub as string));
      return { avatarHash16: HASH_B };
    });
    const result = await signIn(claims);
    expect(result.location).toBe("/gate?authError=unavailable");
    expect(result.identity).toBeUndefined();
    expect(await sessions()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);
  });

  it("stores a first avatar without queueing anything", async () => {
    uploads(HASH_A);
    const claims = person({ picture: PICTURE });
    await signIn(claims);
    expect((await profile(claims.sub))!.avatarHash16).toBe(HASH_A);
    expect(await outbox()).toHaveLength(0);
    expect(drain).not.toHaveBeenCalled();
  });

  it.each([
    ["returns null", () => ingest.mockResolvedValue({ avatarHash16: null })],
    ["throws", () => ingest.mockRejectedValue(new Error("boom"))],
    ["returns the same hash", () => ingest.mockResolvedValue({ avatarHash16: HASH_A })],
  ])("keeps the stored avatar when ingestion %s", async (_label, arrange) => {
    const claims = await returning();
    arrange();
    const result = await signIn(claims);
    expect(result.status).toBe(303);
    expect(result.identity).toBeDefined();
    expect((await profile(claims.sub))!.avatarHash16).toBe(HASH_A);
    expect(await outbox()).toHaveLength(0);
    expect(drain).not.toHaveBeenCalled();
  });

  it("skips ingestion without a picture", async () => {
    await signIn(person());
    expect(ingest).not.toHaveBeenCalled();
  });

  it("does not write a skipped-upload hash over a concurrent change", async () => {
    const claims = await returning();
    ingest.mockImplementation(async () => {
      await setAvatar(claims.sub, HASH_C);
      return { avatarHash16: HASH_A };
    });
    expect((await signIn(claims)).identity).toBeDefined();
    expect((await profile(claims.sub))!.avatarHash16).toBe(HASH_C);
    expect(await outbox()).toHaveLength(0);
  });

  it("queues the hash found under the lock, not the one read earlier", async () => {
    const claims = await returning();
    ingest.mockImplementation(async (id) => {
      await putAvatar(id, HASH_B);
      await setAvatar(claims.sub, HASH_C);
      return { avatarHash16: HASH_B };
    });
    await signIn(claims);
    const { id, avatarHash16 } = (await profile(claims.sub))!;
    expect(avatarHash16).toBe(HASH_B);
    expect((await outbox()).map((row) => row.objectKey)).toEqual([`avatars/${id}/${HASH_C}.webp`]);
  });

  const gatedStore = (beforeDelete: () => Promise<void>): MediaBlobStore => {
    const store = getMediaBlobStore();
    return {
      put: (input) => store.put(input),
      getStream: (key) => store.getStream(key),
      listPrefix: (prefix) => store.listPrefix(prefix),
      delete: async (key, opts) => {
        await beforeDelete();
        await store.delete(key, opts);
      },
    };
  };

  it.each([
    [
      "outbox drain",
      async (userId: string, blobStore: MediaBlobStore) => {
        await getDb().transaction((tx) => enqueueMediaDeletions(tx, [avatarKey(userId, HASH_A)]));
        return drainMediaDeletionOutbox({ blobStore });
      },
    ],
    ["orphan sweep", (_userId: string, blobStore: MediaBlobStore) => reconcileOrphanMediaBlobs({ blobStore })],
  ])("never commits an avatar that the %s deletes during sign-in (#48)", async (_label, remove) => {
    const claims = await returning(HASH_B);
    const userId = (await profile(claims.sub))!.id;
    await putAvatar(userId, HASH_B);
    await putAvatar(userId, HASH_A);
    const old = new Date(Date.now() - 48 * 60 * 60_000);
    await utimes(path.join(mediaDir, avatarKey(userId, HASH_A)), old, old);

    let deletion: Promise<unknown> = Promise.resolve();
    ingest.mockImplementation(async () => {
      let reached = () => {};
      const atDelete = new Promise<void>((resolve) => (reached = resolve));
      // The delete holds the profile lock and has read the old blob's age. It runs once the
      // sign-in's commit is waiting on that lock, which is after the upload below.
      deletion = remove(
        userId,
        gatedStore(async () => {
          reached();
          await lockWaits(1);
        }),
      );
      await atDelete;
      await putAvatar(userId, HASH_A);
      return { avatarHash16: HASH_A };
    });

    expect((await signIn(claims)).identity).toBeDefined();
    await deletion;
    expect(await avatarStored(userId, HASH_A)).toBe(false);
    const committed = (await profile(claims.sub))!.avatarHash16!;
    expect({ committed, stored: await avatarStored(userId, committed) }).toEqual({ committed: HASH_B, stored: true });
    expect(logs.join("\n")).toContain("upload_not_found");

    // The next sign-in uploads again, because the stored hash still differs.
    uploads(HASH_A);
    await signIn(claims);
    expect((await profile(claims.sub))!.avatarHash16).toBe(HASH_A);
    expect(await avatarStored(userId, HASH_A)).toBe(true);
  });

  it.each([
    [
      "fails",
      async function* (): AsyncGenerator<never> {
        throw new Error("503");
      },
    ],
    [
      "hangs",
      async function* (): AsyncGenerator<never> {
        await new Promise(() => {});
      },
    ],
  ])("still signs in and keeps the avatar when checking the upload %s (#48)", async (_label, listPrefix) => {
    const claims = await returning();
    uploads(HASH_B);
    const list = vi.spyOn(getMediaBlobStore(), "listPrefix").mockImplementation(listPrefix);
    const startedAt = Date.now();
    try {
      expect((await signIn(claims)).identity).toBeDefined();
    } finally {
      list.mockRestore();
    }
    expect(Date.now() - startedAt).toBeLessThan(4_000);
    expect((await profile(claims.sub))!.avatarHash16).toBe(HASH_A);
    expect(await outbox()).toHaveLength(0);
    expect(logs.join("\n")).toContain("oidc_avatar_swap_skipped");
    // A check that could not be made is not reported as a missing upload (#134).
    expect(logs.join("\n")).toContain('"reason":"upload_check_failed"');
  });

  it("still signs in when the row lock times out, leaving the avatar alone", async () => {
    const claims = await returning();
    const before = (await sessions()).length;
    let release = async () => {};
    ingest.mockImplementation(async (id) => {
      await putAvatar(id, HASH_B);
      release = await shareLock(claims.sub);
      return { avatarHash16: HASH_B };
    });
    try {
      expect((await signIn(claims)).identity).toBeDefined();
    } finally {
      await release();
    }
    expect((await profile(claims.sub))!.avatarHash16).toBe(HASH_A);
    expect(await sessions()).toHaveLength(before + 1);
    expect(await outbox()).toHaveLength(0);
    expect(drain).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("oidc_avatar_swap_skipped");
  });

  it("retries the first upsert while an avatar delete holds the row", async () => {
    const claims = await returning();
    const release = await shareLock(claims.sub);
    try {
      const pending = signIn(claims);
      // The second wait is the retry: releasing on sight of it cannot let the first attempt through.
      await lockWaits(2);
      await release();
      expect((await pending).identity).toBeDefined();
    } finally {
      await release();
    }
  });

  it("gives up when the row stays locked through both attempts", async () => {
    const claims = await returning();
    const before = (await sessions()).length;
    const release = await shareLock(claims.sub);
    try {
      const result = await signIn(claims);
      expect(result.location).toBe("/gate?authError=unavailable");
      expect(result.identity).toBeUndefined();
    } finally {
      await release();
    }
    expect(await sessions()).toHaveLength(before);
  });
});

describe("T10: locked Bar Guests and zero raw token persistence", () => {
  it("keeps a non-allowlisted user without a guest pass locked", async () => {
    const result = await signIn(person(), { returnTo: "/cocktails/1" });
    expect(result).toMatchObject({ status: 303, location: "/gate?signedIn=1" });
    expectPrivacyHeaders(result.headers);
    expectSessionCookie(result.identity);
    const gated = await authenticateRequest(request("/api/v1/cocktails", [pairOf(result.identity!)]), {
      allowedPrincipals: ["GUEST_PASS", "BAR_GUEST_AUTH_UNLOCKED", "COHOST_BROWSER"],
      isPromotionRoute: false,
      failureMode: "api_json",
    });
    expect(gated).toMatchObject({ ok: false, code: "AUTH_REQUIRED" });
  });

  it("honors only a guest pass of the current access epoch", async () => {
    const options = async (offset: number) => ({ returnTo: "/cocktails/1", cookie: [await guestPass(offset)] });
    expect((await signIn(person(), await options(0))).location).toBe("/cocktails/1");
    expect((await signIn(person(), await options(1))).location).toBe("/gate?signedIn=1");
  });

  it("logs a failed guest pass lookup and treats it as no access", async () => {
    const cookie = [await guestPass()];
    const rename = (from: string, to: string) =>
      withClient(database.url, (client) => client.query(`ALTER TABLE ${from} RENAME TO ${to}`));
    await rename("guest_access_policy", "guest_access_policy_away");
    try {
      const result = await signIn(person(), { returnTo: "/cocktails/1", cookie });
      expect(result.location).toBe("/gate?signedIn=1");
      expect(result.identity).toBeDefined();
    } finally {
      await rename("guest_access_policy_away", "guest_access_policy");
    }
    expect(logs.join("\n")).toContain("oidc_guest_pass_check_failed");
  });

  it("keeps the email out of the response and logs when the profile write fails", async () => {
    const flow = await begin();
    provider.idToken = await sign(claimsFor(flow.nonce, person()));
    const restore = await failInserts("user_profiles");
    let response: Response;
    try {
      response = await run(callback, request(`/auth/google/callback?code=abc&state=${flow.state}`, [flow.tx]));
    } finally {
      await restore();
    }
    expect(response.headers.get("location")).toBe("/gate?authError=unavailable");
    const exposed = [JSON.stringify([...response.headers]), await response.text(), logs.join("\n")].join("\n");
    expect(exposed).toContain("oidc_sign_in_unavailable");
    expect(exposed).not.toContain("guest@example.com");
  });

  it("never persists, returns or logs a raw OAuth token or the client secret", async () => {
    uploads(HASH_A);
    const flow = await begin();
    provider.idToken = await sign(claimsFor(flow.nonce, person({ picture: PICTURE })));
    const response = await run(
      callback,
      request(`/auth/google/callback?code=test-auth-code&state=${flow.state}`, [flow.tx]),
    );
    expect(response.status).toBe(303);

    const stored = await withClient(database.url, async (client) => {
      const { rows: tables } = await client.query(
        "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')",
      );
      const dumps = [];
      for (const { name } of tables) dumps.push((await client.query(`SELECT t::text FROM ${name} t`)).rows);
      return JSON.stringify(dumps);
    });
    expect(stored).toContain("Alex Rivera");
    const outward = [JSON.stringify([...response.headers]), await response.text(), logs.join("\n")].join("\n");
    // The database holds the verified email by design; nothing that leaves the server may.
    expect(outward).not.toContain("guest@example.com");
    const exposed = [stored, outward].join("\n");
    for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, provider.idToken, CLIENT_SECRET, "test-auth-code", PICTURE]) {
      expect(exposed).not.toContain(secret);
    }
  });
});

describe("#49: sign-in rate limits", () => {
  function expectThrottled(response: Response) {
    expect(response.status).toBe(429);
    expectPrivacyHeaders(response.headers);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    // The clock is frozen on an empty bucket, which refills one token every two seconds.
    expect(response.headers.get("retry-after")).toBe("2");
    expect(response.headers.get("x-ratelimit-limit")).toBe("30");
    expect(response.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
  }

  // A frozen clock, so a slow run cannot refill a token mid-burst.
  const freezeClock = () => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });

  it("throttles a burst of starts before any discovery request, then recovers", async () => {
    freezeClock();
    resetOidcCachesForTest();
    provider.discoveryStatus = Array<number>(60).fill(503);
    for (let i = 0; i < 30; i++) expect((await run(start, request("/auth/google/start"))).status).toBe(303);
    const before = provider.hits.discovery;
    expectThrottled(await run(start, request("/auth/google/start")));
    expect(provider.hits.discovery).toBe(before);

    vi.advanceTimersByTime(60_000);
    provider.discoveryStatus = [];
    expect((await run(start, request("/auth/google/start"))).status).toBe(302);
  });

  it("throttles a burst of callbacks before any token exchange", async () => {
    freezeClock();
    const flow = await begin();
    provider.tokenReply = { status: 400, body: { error: "invalid_grant" } };
    const junk = () => run(callback, request(`/auth/google/callback?code=junk&state=${flow.state}`, [flow.tx]));
    for (let i = 0; i < 30; i++) expect((await junk()).status).toBe(303);
    expect(provider.hits.token).toBe(30);
    expectThrottled(await junk());
    expect(provider.hits.token).toBe(30);
  });

  it("keys each client address separately", async () => {
    freezeClock();
    vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-forwarded-for");
    resetEnvForTest();
    try {
      const from = (ip: string) =>
        run(start, new Request(`${ORIGIN}/auth/google/start`, { headers: { "x-forwarded-for": ip } }));
      for (let i = 0; i < 30; i++) expect((await from("203.0.113.1")).status).toBe(302);
      expectThrottled(await from("203.0.113.1"));
      expect((await from("203.0.113.2")).status).toBe(302);
    } finally {
      vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "");
      resetEnvForTest();
    }
  });

  it("fails closed in production when the proxy sends no client address", async () => {
    const flow = await begin();
    resetOidcCachesForTest();
    const before = { ...provider.hits };
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-forwarded-for");
    resetEnvForTest();
    try {
      const responses = [
        await run(start, request("/auth/google/start")),
        await run(callback, request(`/auth/google/callback?code=abc&state=${flow.state}`, [flow.tx])),
      ];
      for (const response of responses) {
        expect(response.status).toBe(503);
        expectPrivacyHeaders(response.headers);
        expect(response.headers.get("location")).toBeNull();
        expect(response.headers.getSetCookie()).toEqual([]);
      }
      expect(provider.hits.discovery).toBe(before.discovery);
      expect(provider.hits.token).toBe(before.token);
    } finally {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "");
      resetEnvForTest();
    }
  });
});

describe("#49: re-sign-in revokes the session it replaces", () => {
  const authenticate = (cookie: string) =>
    authenticateRequest(request("/api/v1/access/house-code", [cookie]), policies.houseCodeView);
  const sessionFor = async (cookie: string) => {
    const hash = sha256Bytes(cookie.slice("hb_identity=".length));
    return (await sessions()).find((row) => row.tokenHash.equals(hash))!;
  };

  it("revokes only the presented session, leaving the account's other device signed in", async () => {
    const claims = person({ email: HOST_EMAIL });
    const phone = pairOf((await signIn(claims)).identity!);
    const laptop = pairOf((await signIn(claims)).identity!);
    expect(await authenticate(phone)).toMatchObject({ ok: true });

    const renewed = pairOf((await signIn(claims, { cookie: [phone] })).identity!);

    expect((await sessionFor(phone)).revokedAt).not.toBeNull();
    expect(await authenticate(phone)).toMatchObject({ ok: false });
    expect(await authenticate(laptop)).toMatchObject({ ok: true });
    expect(await authenticate(renewed)).toMatchObject({ ok: true });
  });

  it("revokes the previous account's session when another account signs in on that browser", async () => {
    const first = pairOf((await signIn(person())).identity!);
    await signIn(person(), { cookie: [first] });
    expect((await sessionFor(first)).revokedAt).not.toBeNull();
  });

  it("keeps the old session when the new one cannot be committed", async () => {
    const claims = person();
    const old = pairOf((await signIn(claims)).identity!);
    const restore = await failInserts("user_sessions");
    try {
      expect((await signIn(claims, { cookie: [old] })).identity).toBeUndefined();
    } finally {
      await restore();
    }
    expect((await sessionFor(old)).revokedAt).toBeNull();
  });

  it("issues no new session when the old one cannot be revoked", async () => {
    const claims = person();
    const old = pairOf((await signIn(claims)).identity!);
    const restore = await failInserts("user_sessions", "UPDATE");
    try {
      const result = await signIn(claims, { cookie: [old] });
      expect(result.location).toBe("/gate?authError=unavailable");
      expect(result.identity).toBeUndefined();
    } finally {
      await restore();
    }
    expect(await sessions()).toHaveLength(1);
    expect((await sessionFor(old)).revokedAt).toBeNull();
  });

  it.each(["", "junk", "%E0%A4%A", "a".repeat(4096)])("signs in over an unusable identity cookie (%#)", async (value) => {
    const claims = person();
    const other = pairOf((await signIn(claims)).identity!);
    const result = await signIn(claims, { cookie: [`hb_identity=${value}`] });
    expect(result.identity).toBeDefined();
    expect((await sessionFor(other)).revokedAt).toBeNull();
    expect(await sessions()).toHaveLength(2);
  });
});
