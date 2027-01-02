// VER-003 T17-T21 (STR-016) against the real route handlers, PostgreSQL 18 and the LocalFs store.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { GET as avatarRoute } from "@/app/api/v1/media/avatars/[userId]/[avatarHash16]/route";
import { GET as photoRoute } from "@/app/api/v1/media/cocktails/[photoId]/[variant]/route";
import { GET as gatePreviewRoute } from "@/app/api/v1/media/gate-preview/[photoId]/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { getMediaBlobStore, resetMediaBlobStoreForTest, type MediaBlobStore } from "@/lib/media/blob-store";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import * as limits from "@/modules/access/rate-limit";
import {
  handleAvatarMediaRequest,
  handleCocktailPhotoMediaRequest,
  handleGatePreviewMediaRequest,
  matchesIfNoneMatch,
  type MediaStreamingDeps,
} from "@/modules/media/media-streaming";
import { createLeakAudit } from "../access/support/leak-scanner";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;
const HASH = "0123456789abcdef";
const OLD_HASH = "fedcba9876543210";
const CACHE = "private, max-age=900, must-revalidate";

let database: EphemeralDb;
let mediaDir: string;
const audit = createLeakAudit();
let getStream: MockInstance<MediaBlobStore["getStream"]>;

const ago = (ms: number) => new Date(Date.now() - ms);

// Users: a High-Rater, one whose only Review is hidden, one with none, a High-Rater of an excluded cocktail.
const ids = { host: uuidv7(), rater: uuidv7(), hidden: uuidv7(), silent: uuidv7(), shunned: uuidv7() };
const gin = uuidv7();
const rum = uuidv7();

interface Photo {
  cocktailId: string;
  photoId: string;
}
let eligible: Photo;
let nonHero: Photo;
let unmakeable: Photo;
let excluded: Photo;

const bytesOf = (key: string) => `webp:${key}`;
const photoKey = (photo: Photo, variant: string) => `cocktails/${photo.cocktailId}/${photo.photoId}/${variant}.webp`;
const avatarKey = (userId: string) => `avatars/${userId}/${HASH}.webp`;

const store = (key: string) =>
  getMediaBlobStore().put({ key, body: Buffer.from(bytesOf(key)), contentType: "image/webp" });

async function addPhoto(cocktailId: string, isHero: boolean, displayOrder: number): Promise<Photo> {
  const photo = { cocktailId, photoId: uuidv7() };
  const size = (variant: string) => bytesOf(photoKey(photo, variant)).length;
  await getDb().insert(schema.cocktailPhotos).values({
    id: photo.photoId,
    cocktailId,
    isHero,
    displayOrder,
    thumbWidth: 640,
    thumbHeight: 480,
    thumbByteSize: size("thumb"),
    detailWidth: 1200,
    detailHeight: 900,
    detailByteSize: size("detail"),
    displayWidth: 2048,
    displayHeight: 1536,
    displayByteSize: size("display"),
  });
  for (const variant of ["thumb", "detail", "display"]) await store(photoKey(photo, variant));
  return photo;
}

async function addCocktail(name: string, ingredientId: string): Promise<string> {
  const id = uuidv7();
  await getDb().insert(schema.cocktails).values({ id, name, preparationSteps: ["Stir"] });
  await getDb().insert(schema.recipeItems).values({
    id: uuidv7(),
    cocktailId: id,
    ingredientId,
    quantity: "1",
    unit: "oz",
    displayOrder: 0,
  });
  return id;
}

async function addReview(authorUserId: string, cocktailId: string, visibility: "visible" | "hidden" = "visible") {
  await getDb()
    .insert(schema.reviews)
    .values({ id: uuidv7(), cocktailId, authorUserId, ratingHalfStars: 9, comment: "Superb", visibility });
}

async function session(userProfileId: string) {
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.userSessions)
    .values({ id: uuidv7(), userProfileId, tokenHash: sha256Bytes(raw), deploymentGen: "1", expiresAt: ago(-DAY) });
  return `hb_identity=${raw}`;
}

async function guestPass(epochOffset = 0) {
  const [policy] = await getDb().select().from(schema.guestAccessPolicy);
  const iat = Math.floor(Date.now() / 1000);
  const epoch = policy!.accessEpoch + epochOffset;
  return `hb_guest_pass=${signGuestPassToken({ v: 1, ep: epoch, iat, exp: iat + 3600, src: "code" })}`;
}

async function displayCookie(extra: Partial<typeof schema.promotionDisplaySessions.$inferInsert> = {}) {
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.promotionDisplaySessions)
    .values({
      id: uuidv7(),
      tokenHash: sha256Bytes(raw),
      pairedByActorType: "cohost_browser",
      pairedByLabel: "Host",
      ...extra,
    });
  return `hb_display=${raw}`;
}

async function bearer(scope: "read" | "write" | "admin", extra: Partial<typeof schema.apiTokens.$inferInsert> = {}) {
  const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
  await getDb()
    .insert(schema.apiTokens)
    .values({
      id: uuidv7(),
      tokenPrefix,
      tokenHash,
      label: `${scope} script`,
      scope,
      deploymentGen: "1",
      createdByDisplayName: "Host",
      expiresAt: ago(-DAY),
      ...extra,
    });
  return `Bearer ${rawToken}`;
}

interface Options {
  method?: string;
  cookie?: string[];
  authorization?: string;
  ifNoneMatch?: string;
  signal?: AbortSignal;
  deps?: Partial<MediaStreamingDeps>;
}

function requestFor(url: string, options: Options) {
  const headers = new Headers({ "x-forwarded-for": "10.0.0.1" });
  if (options.cookie?.length) headers.set("cookie", options.cookie.join("; "));
  if (options.authorization) headers.set("authorization", options.authorization);
  if (options.ifNoneMatch) headers.set("if-none-match", options.ifNoneMatch);
  return new Request(`${ORIGIN}${url}`, { method: options.method, headers, signal: options.signal });
}

async function read(request: Request, raw: Response) {
  const response = await audit.capture(request, raw);
  const text = await response.text();
  // The shared audit covers emails, tokens and headers, but not upstream hostnames (NFR-001).
  expect(`${JSON.stringify([...response.headers])}\n${text}`).not.toMatch(/googleusercontent|r2\.cloudflarestorage/i);
  const json = response.headers.get("content-type")?.startsWith("application/json") ? JSON.parse(text) : undefined;
  return {
    status: response.status,
    headers: response.headers,
    text,
    code: json?.error?.code as string | undefined,
    retryable: json?.error?.retryable as boolean | undefined,
    cookies: response.headers.getSetCookie(),
  };
}

async function photo(photoId: string, variant: string, options: Options = {}) {
  const request = requestFor(`/api/v1/media/cocktails/${photoId}/${variant}`, options);
  const params = { photoId, variant };
  const response = options.deps
    ? await handleCocktailPhotoMediaRequest(request, params, options.deps)
    : await photoRoute(request, { params: Promise.resolve(params) });
  return read(request, response);
}

async function avatar(userId: string, options: Options = {}, avatarHash16 = HASH) {
  const request = requestFor(`/api/v1/media/avatars/${userId}/${avatarHash16}`, options);
  const params = { userId, avatarHash16 };
  const response = options.deps
    ? await handleAvatarMediaRequest(request, params, options.deps)
    : await avatarRoute(request, { params: Promise.resolve(params) });
  return read(request, response);
}

const expectNoStorageReads = () => expect(getStream).not.toHaveBeenCalled();
const cleared = (cookies: string[], name: string) =>
  cookies.some((value) => value.startsWith(`${name}=;`) && value.includes("Max-Age=0"));

beforeAll(async () => {
  database = await createMigratedDb("ver003_media");
  mediaDir = await mkdtemp(path.join(tmpdir(), "hb-media-"));
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "33".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    COHOST_ALLOWLIST: HOST_EMAIL,
    COHOST_SESSION_GENERATION: "1",
    API_TOKEN_GENERATION: "1",
    MEDIA_STORE_MODE: "local",
    LOCAL_MEDIA_DIR: mediaDir,
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  resetMediaBlobStoreForTest();
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());

  for (const [name, id] of Object.entries(ids)) {
    await getDb()
      .insert(schema.userProfiles)
      .values({
        id,
        googleSub: id,
        displayName: name,
        verifiedEmail: name === "host" ? HOST_EMAIL : `${name}@example.com`,
        avatarHash16: HASH,
      });
    await store(avatarKey(id));
  }
  await getDb()
    .insert(schema.canonicalIngredients)
    .values([
      { id: gin, name: "Gin", category: "spirit", directInStock: true },
      { id: rum, name: "Rum", category: "spirit", directInStock: false },
    ]);
  const negroni = await addCocktail("Negroni", gin);
  const daiquiri = await addCocktail("Daiquiri", rum);
  const martini = await addCocktail("Martini", gin);
  eligible = await addPhoto(negroni, true, 0);
  nonHero = await addPhoto(negroni, false, 1);
  unmakeable = await addPhoto(daiquiri, true, 0);
  excluded = await addPhoto(martini, true, 0);
  await getDb().insert(schema.promotionCocktailOverrides).values({ cocktailId: martini, overrideType: "excluded" });
  await addReview(ids.rater, negroni);
  await addReview(ids.hidden, negroni, "hidden");
  await addReview(ids.shunned, martini);
  await addReview(ids.shunned, daiquiri);
});

beforeEach(() => {
  limits.resetRateLimitStateForTest();
  audit.captureConsole();
  getStream = vi.spyOn(getMediaBlobStore(), "getStream");
});

afterEach(async () => {
  await limits.flushThrottledWritesForTest();
  vi.restoreAllMocks();
  await audit.assertClean();
});

afterAll(async () => {
  await closeDb();
  await database?.drop();
  await rm(mediaDir, { recursive: true, force: true });
  resetMediaBlobStoreForTest();
  vi.unstubAllEnvs();
  resetEnvForTest();
  expect(audit.captured()).toBeGreaterThan(0);
});

describe("matchesIfNoneMatch", () => {
  it.each([
    ['"a-1"', true],
    ['W/"a-1"', true],
    ['"x", W/"a-1"', true],
    ["*", true],
    ['"a-2"', false],
    ["a-1", false],
    ["", false],
    [null, false],
  ])("%s -> %s", (header, expected) => {
    expect(matchesIfNoneMatch(header, '"a-1"')).toBe(expected);
  });
});

describe("T17 auth before ETag", () => {
  it("answers 401, never 304, to every rejected credential", async () => {
    const callers: [Options, string][] = [
      [{}, "AUTH_REQUIRED"],
      [{ cookie: [await guestPass(1)] }, "GUEST_PASS_REVOKED"],
      [{ authorization: await bearer("read", { revokedAt: ago(1000) }) }, "API_TOKEN_REVOKED"],
      [{ authorization: await bearer("read", { expiresAt: ago(1000) }) }, "API_TOKEN_EXPIRED"],
      [{ cookie: [`hb_identity=${generateOpaqueToken()}`] }, "COHOST_SESSION_EXPIRED"],
      [{ cookie: [await displayCookie({ revokedAt: ago(1000) })] }, "DISPLAY_SESSION_REVOKED"],
    ];
    for (const [options, code] of callers) {
      for (const res of [
        await photo(eligible.photoId, "display", {
          ...options,
          ifNoneMatch: `"c-${eligible.photoId}-display"`,
        }),
        await avatar(ids.rater, { ...options, ifNoneMatch: `"a-${HASH}"` }),
      ]) {
        expect([res.status, res.code]).toEqual([401, code]);
        expect(res.headers.get("cache-control")).toBe("no-store");
        if (code === "DISPLAY_SESSION_REVOKED") expect(cleared(res.cookies, "hb_display")).toBe(true);
      }
    }
    expectNoStorageReads();
  });

  it("never mixes an invalid Bearer token with a valid cookie", async () => {
    const res = await photo(eligible.photoId, "thumb", {
      authorization: "Bearer invalid",
      cookie: [await guestPass()],
    });
    expect([res.status, res.code]).toEqual([401, "API_TOKEN_INVALID"]);
    expectNoStorageReads();
  });
});

describe("T18 display scope before 404", () => {
  it("refuses everything outside the deck with 403 and keeps the cookie", async () => {
    const cookie = [await displayCookie()];
    const refused = [
      await photo(eligible.photoId, "thumb", { cookie }),
      await photo(eligible.photoId, "detail", { cookie }),
      await photo(nonHero.photoId, "display", { cookie }),
      await photo(unmakeable.photoId, "display", { cookie }),
      await photo(excluded.photoId, "display", { cookie }),
      await photo(uuidv7(), "display", { cookie, ifNoneMatch: "*" }),
      await avatar(ids.silent, { cookie }),
      await avatar(ids.shunned, { cookie }),
      await avatar(ids.hidden, { cookie }),
      // Malformed and superseded requests are refused the same way.
      await photo(eligible.photoId, "original", { cookie }),
      await photo("not-a-uuid", "display", { cookie }),
      await photo("01930000-0000-4000-8000-000000000001", "display", { cookie }),
      await avatar("not-a-uuid", { cookie }),
      await avatar(ids.rater, { cookie }, "NOTHEX1234567890"),
      await avatar(ids.rater, { cookie }, OLD_HASH),
      await avatar(uuidv7(), { cookie }),
    ];
    for (const res of refused) {
      expect([res.status, res.code]).toEqual([403, "FORBIDDEN_SCOPE"]);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.cookies).toEqual([]);
    }
    expectNoStorageReads();
  });

  it("streams the eligible Hero Photo and High-Rater avatar", async () => {
    const cookie = [await displayCookie()];
    const hero = await photo(eligible.photoId, "display", { cookie });
    expect([hero.status, hero.text]).toEqual([200, bytesOf(photoKey(eligible, "display"))]);
    expect(hero.headers.get("content-type")).toBe("image/webp");
    const face = await avatar(ids.rater, { cookie });
    expect([face.status, face.text]).toEqual([200, bytesOf(avatarKey(ids.rater))]);
    expect(face.headers.get("content-type")).toBe("image/webp");
  });
});

describe("T19 display auth before scope", () => {
  it("reports a revoked or idle display before any scope refusal", async () => {
    const sessions = [
      [{ revokedAt: ago(1000) }, "DISPLAY_SESSION_REVOKED"],
      [{ createdAt: ago(31 * DAY) }, "DISPLAY_SESSION_EXPIRED"],
      [{ createdAt: ago(60 * DAY), lastCheckInAt: ago(31 * DAY) }, "DISPLAY_SESSION_EXPIRED"],
    ] as const;
    for (const [extra, code] of sessions) {
      const cookie = [await displayCookie(extra)];
      for (const res of [
        await photo(eligible.photoId, "thumb", { cookie }),
        await photo(uuidv7(), "thumb", { cookie, ifNoneMatch: "*" }),
        await photo(uuidv7(), "display", { cookie }),
        await photo("junk", "junk", { cookie }),
        await avatar("junk", { cookie }, "junk"),
      ]) {
        expect([res.status, res.code]).toEqual([401, code]);
        expect(cleared(res.cookies, "hb_display")).toBe(true);
      }
    }
    expectNoStorageReads();
  });
});

describe("T20 multi-cookie precedence", () => {
  it("(A) prefers a valid Co-Host over a paired display", async () => {
    const cookie = [await session(ids.host), await displayCookie()];
    expect((await photo(eligible.photoId, "thumb", { cookie })).status).toBe(200);
    expect((await avatar(ids.hidden, { cookie })).status).toBe(200);
    // A valid Guest Pass outranks the display too: a display alone is refused `thumb`.
    const guest = [await guestPass(), await displayCookie()];
    expect((await photo(eligible.photoId, "thumb", { cookie: guest })).status).toBe(200);
  });

  it("(B) clears a stale guest pass or identity and falls through to the display", async () => {
    const stale = [
      [await guestPass(1), "hb_guest_pass"],
      [`hb_identity=${generateOpaqueToken()}`, "hb_identity"],
    ] as const;
    const display = await displayCookie();
    for (const [value, name] of stale) {
      const options = { cookie: [value, display] };
      const ok = await photo(eligible.photoId, "display", options);
      expect(ok.status).toBe(200);
      expect(cleared(ok.cookies, name)).toBe(true);
      const revalidated = await photo(eligible.photoId, "display", {
        ...options,
        ifNoneMatch: ok.headers.get("etag")!,
      });
      expect(revalidated.status).toBe(304);
      expect(cleared(revalidated.cookies, name)).toBe(true);
      const refused = await photo(eligible.photoId, "thumb", options);
      expect(refused.status).toBe(403);
      expect(cleared(refused.cookies, name)).toBe(true);
    }
  });

  it("(C) falls through from a locked signed-in guest", async () => {
    const cookie = [await session(ids.rater), await displayCookie()];
    expect((await photo(eligible.photoId, "display", { cookie })).status).toBe(200);
    expect((await avatar(ids.rater, { cookie })).status).toBe(200);
  });
});

describe("T21 visibility, headers and revalidation", () => {
  it("(A) hides avatars of authors with no visible Review from guests and read/write tokens", async () => {
    const pass = await guestPass();
    for (const userId of [ids.hidden, ids.silent]) {
      for (const options of [
        { cookie: [pass] },
        { authorization: await bearer("read") },
        { authorization: await bearer("write") },
      ]) {
        const res = await avatar(userId, { ...options, ifNoneMatch: `"a-${HASH}"` });
        expect([res.status, res.code]).toEqual([404, "NOT_FOUND"]);
      }
      for (const options of [{ cookie: [await session(ids.host)] }, { authorization: await bearer("admin") }]) {
        expect((await avatar(userId, options)).status).toBe(200);
      }
    }
    expect((await avatar(ids.rater, { cookie: [pass] })).status).toBe(200);
  });

  it("lets a signed-in guest see their own avatar, but not another reviewless one", async () => {
    const cookie = [await session(ids.silent), await guestPass()];
    expect((await avatar(ids.silent, { cookie })).status).toBe(200);
    expect((await avatar(ids.silent.toUpperCase(), { cookie })).status).toBe(200);
    expect((await avatar(ids.hidden, { cookie })).code).toBe("NOT_FOUND");
    expect((await avatar(ids.rater, { cookie })).status).toBe(200);
  });

  it("(B) sends the exact headers, then 304 without reading storage", async () => {
    const cookie = [await guestPass()];
    for (const variant of ["thumb", "detail", "display"]) {
      const res = await photo(eligible.photoId, variant, { cookie });
      const body = bytesOf(photoKey(eligible, variant));
      expect([res.status, res.text]).toEqual([200, body]);
      expect(Object.fromEntries(res.headers)).toEqual({
        "cache-control": CACHE,
        "content-disposition": "inline",
        "content-length": String(body.length),
        "content-type": "image/webp",
        etag: `"c-${eligible.photoId}-${variant}"`,
        vary: "Cookie, Authorization",
        "x-content-type-options": "nosniff",
        "x-request-id": expect.stringMatching(/^req_/),
        "x-robots-tag": "noindex, nofollow",
      });
    }
    getStream.mockClear();
    const etag = `"c-${eligible.photoId}-thumb"`;
    for (const ifNoneMatch of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const res = await photo(eligible.photoId, "thumb", { cookie, ifNoneMatch });
      expect([res.status, res.text]).toEqual([304, ""]);
      expect(res.headers.get("cache-control")).toBe(CACHE);
      expect(res.headers.get("etag")).toBe(etag);
      expect(res.headers.has("content-type")).toBe(false);
    }
    expect((await avatar(ids.rater, { cookie, ifNoneMatch: `"a-${HASH}"` })).status).toBe(304);
    const head = await photo(eligible.photoId, "thumb", { cookie, method: "HEAD" });
    expect(head.status).toBe(200);
    expectNoStorageReads();
  });

  it("sends rate limit headers to API Tokens on 200, 304 and 404, then 429", async () => {
    const authorization = await bearer("read");
    const responses = [
      await photo(eligible.photoId, "thumb", { authorization }),
      await photo(eligible.photoId, "thumb", { authorization, ifNoneMatch: "*" }),
      await photo(uuidv7(), "thumb", { authorization }),
    ];
    expect(responses.map((res) => res.status)).toEqual([200, 304, 404]);
    for (const res of responses) {
      expect(res.headers.has("x-ratelimit-limit")).toBe(true);
      expect(res.headers.has("x-ratelimit-remaining")).toBe(true);
      expect(res.headers.has("x-ratelimit-reset")).toBe(true);
    }
    let last = await photo(eligible.photoId, "thumb", { authorization, ifNoneMatch: "*" });
    for (let i = 0; i < 40 && last.status !== 429; i += 1) {
      last = await photo(eligible.photoId, "thumb", { authorization, ifNoneMatch: "*" });
    }
    expect([last.status, last.code]).toEqual([429, "RATE_LIMITED"]);
  });
});

describe("path validation and existence for non-display callers", () => {
  it("returns 400 for malformed parameters and 404 for unknown or superseded media", async () => {
    const cookie = [await guestPass()];
    for (const res of [
      await photo(eligible.photoId, "original", { cookie }),
      await photo(eligible.photoId, "toString", { cookie }),
      await photo("not-a-uuid", "thumb", { cookie }),
      await photo("01930000-0000-4000-8000-000000000001", "thumb", { cookie }),
      await avatar("not-a-uuid", { cookie }),
      await avatar(ids.rater, { cookie }, "NOTHEX1234567890"),
      await avatar(ids.rater, { cookie }, HASH.toUpperCase()),
    ]) {
      expect([res.status, res.code]).toEqual([400, "BAD_REQUEST"]);
    }
    for (const res of [
      await photo(uuidv7(), "thumb", { cookie }),
      await avatar(uuidv7(), { cookie }),
      await avatar(ids.rater, { cookie, ifNoneMatch: `"a-${OLD_HASH}"` }, OLD_HASH),
    ]) {
      expect([res.status, res.code]).toEqual([404, "NOT_FOUND"]);
    }
    expectNoStorageReads();
  });
});

describe("storage failures", () => {
  it("maps a missing object to 503 for a display and 404 for everyone else", async () => {
    const deps = { blobStore: { ...getMediaBlobStore(), getStream: async () => null } };
    const tv = await photo(eligible.photoId, "display", { cookie: [await displayCookie()], deps });
    expect([tv.status, tv.code, tv.retryable]).toEqual([503, "SERVICE_UNAVAILABLE", true]);
    const guest = await photo(eligible.photoId, "display", { cookie: [await guestPass()], deps });
    expect([guest.status, guest.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("maps a thrown storage error to a retryable 503 without leaking its message", async () => {
    getStream.mockRejectedValue(new Error("timeout at https://acct.r2.cloudflarestorage.com"));
    const cookie = [await guestPass()];
    for (const res of [await photo(eligible.photoId, "thumb", { cookie }), await avatar(ids.rater, { cookie })]) {
      expect([res.status, res.code, res.retryable]).toEqual([503, "SERVICE_UNAVAILABLE", true]);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.text).not.toContain("r2.cloudflarestorage.com");
    }
    expect(audit.logs.join("\n")).not.toContain("r2.cloudflarestorage.com");
  });

  it.each([
    ["object_missing", async () => null],
    ["storage_read_failed", async () => Promise.reject(new Error("store down"))],
  ])("logs %s without the avatar owner's user ID, keeping cocktail photo keys (#190)", async (event, getStream) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = { blobStore: { ...getMediaBlobStore(), getStream } };
    const cookie = [await guestPass()];
    await avatar(ids.rater, { cookie, deps });
    await photo(eligible.photoId, "thumb", { cookie, deps });
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual([
      expect.stringContaining(`[media] ${event} `),
      expect.stringContaining(`[media] ${event} `),
    ]);
    expect(lines[0]).toContain(`key=avatars/[redacted]/${HASH}.webp`);
    expect(lines[0]).not.toContain(ids.rater);
    expect(lines[1]).toContain(`key=${photoKey(eligible, "thumb")}`);
  });

  it("maps a failing projection to a retryable 503", async () => {
    const res = await photo(eligible.photoId, "thumb", {
      cookie: [await guestPass()],
      deps: {
        getMediaEligibility: async () => {
          throw new Error("connection lost");
        },
      },
    });
    expect([res.status, res.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
    expectNoStorageReads();
  });
});

describe("client abort", () => {
  async function open(source: PassThrough, signal: AbortSignal) {
    const request = requestFor(`/api/v1/media/cocktails/${eligible.photoId}/display`, {
      cookie: [await guestPass()],
      signal,
    });
    return handleCocktailPhotoMediaRequest(
      request,
      { photoId: eligible.photoId, variant: "display" },
      {
        blobStore: {
          ...getMediaBlobStore(),
          getStream: async () => ({ stream: source, contentLength: null, contentType: "image/webp" }),
        },
      },
    );
  }

  it("streams chunks as they arrive and destroys the source on abort", async () => {
    const source = new PassThrough();
    const controller = new AbortController();
    const response = await open(source, controller.signal);
    const reader = response.body!.getReader();
    source.write("first");
    // Readable before the source ends: nothing waits for the whole object.
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("first");
    controller.abort();
    expect(source.destroyed).toBe(true);
    await expect(reader.read()).rejects.toThrow();
  });

  it("destroys the source when the client left before storage answered", async () => {
    const source = new PassThrough();
    const controller = new AbortController();
    controller.abort();
    const response = await open(source, controller.signal);
    expect(source.destroyed).toBe(true);
    await expect(response.text()).rejects.toThrow();
  });

  it("raises no uncaught exception when the client cancels with chunks still buffered", async () => {
    const source = new PassThrough();
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      const reader = (await open(source, new AbortController().signal)).body!.getReader();
      for (let i = 0; i < 8; i += 1) source.write(Buffer.alloc(65_536));
      await new Promise((resolve) => setTimeout(resolve, 10));
      const pending = reader.read();
      await reader.cancel();
      await pending;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(uncaught).not.toHaveBeenCalled();
      expect(source.destroyed).toBe(true);
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });

  it("cancels a read still waiting on storage, without logging a storage failure (#67)", async () => {
    const controller = new AbortController();
    const request = requestFor(`/api/v1/media/cocktails/${eligible.photoId}/display`, {
      cookie: [await guestPass()],
      signal: controller.signal,
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let received: AbortSignal | undefined;
    const pending = handleCocktailPhotoMediaRequest(
      request,
      { photoId: eligible.photoId, variant: "display" },
      {
        blobStore: {
          ...getMediaBlobStore(),
          getStream: (_key, opts) =>
            new Promise<never>((_resolve, reject) => {
              received = opts?.signal;
              received?.addEventListener("abort", () => reject(received!.reason), { once: true });
            }),
        },
      },
    );
    await vi.waitFor(() => expect(received).toBeDefined());
    controller.abort();
    await pending;
    expect(received!.aborted).toBe(true);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("removes its abort listener once the object is delivered", async () => {
    const source = new PassThrough();
    const controller = new AbortController();
    const added = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const removed = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    const response = await open(source, controller.signal);
    source.end("done");
    expect(await response.text()).toBe("done");
    // The Request follows the signal too; the handler's listener is the last one added.
    const listener = added.mock.calls.filter(([type]) => type === "abort").at(-1)![1];
    await vi.waitFor(() => expect(removed).toHaveBeenCalledWith("abort", listener));
  });
});

// Last of the route suites: it adds reviews and features a drink.
describe("gate preview (#385)", () => {
  let third: Photo;
  let fourth: Photo;

  async function preview(photoId: string, options: Options = {}) {
    const request = requestFor(`/api/v1/media/gate-preview/${photoId}`, options);
    const params = { photoId };
    const response = options.deps
      ? await handleGatePreviewMediaRequest(request, params, options.deps)
      : await gatePreviewRoute(request, { params: Promise.resolve(params) });
    return read(request, response);
  }

  const feature = (featuredCocktailId: string, showFavouritesShelf: boolean) =>
    getDb()
      .insert(schema.catalogFeatureSettings)
      .values({ id: 1, featuredCocktailId, showFavouritesShelf })
      .onConflictDoUpdate({
        target: schema.catalogFeatureSettings.id,
        set: { featuredCocktailId, showFavouritesShelf },
      });

  async function rated(name: string, ratingHalfStars: number): Promise<Photo> {
    const cocktailId = await addCocktail(name, gin);
    await getDb()
      .insert(schema.reviews)
      .values({ id: uuidv7(), cocktailId, authorUserId: ids.rater, ratingHalfStars });
    return addPhoto(cocktailId, true, 0);
  }

  beforeAll(async () => {
    // Shelf order: Negroni (featured), Martini and Third (4.5), then Fourth (4.0), outside the teaser.
    third = await rated("Third", 9);
    fourth = await rated("Fourth", 8);
    await feature(eligible.cocktailId, true);
  });

  it("serves a teaser hero thumb to every browser principal, then 304 and HEAD without storage", async () => {
    const etag = `"gp-${eligible.photoId}-thumb"`;
    const body = bytesOf(photoKey(eligible, "thumb"));
    const callers: string[][] = [[], [await session(ids.rater)], [await guestPass()], [await session(ids.host)]];
    callers.push([await session(ids.rater), await guestPass()], [await guestPass(1)]);
    for (const cookie of callers) {
      const res = await preview(eligible.photoId, { cookie });
      expect([res.status, res.text]).toEqual([200, body]);
      expect(Object.fromEntries(res.headers)).toMatchObject({
        "cache-control": "private, max-age=60, must-revalidate",
        "content-type": "image/webp",
        "content-length": String(body.length),
        etag,
        vary: "Cookie, Authorization",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow",
        "x-ratelimit-limit": "60",
      });
    }
    expect((await preview(third.photoId)).status).toBe(200);
    expect((await preview(eligible.photoId.toUpperCase())).headers.get("etag")).toBe(etag);
    getStream.mockClear();
    const cached = await preview(eligible.photoId, { ifNoneMatch: etag });
    expect([cached.status, cached.text, cached.headers.get("cache-control")]).toEqual([
      304,
      "",
      "private, max-age=60, must-revalidate",
    ]);
    expect((await preview(eligible.photoId, { method: "HEAD" })).status).toBe(200);
    expectNoStorageReads();
  });

  it("answers the same 404, before 304 and storage, to everything outside the teaser", async () => {
    for (const photoId of [
      nonHero.photoId,
      fourth.photoId,
      unmakeable.photoId,
      uuidv7(),
      "not-a-uuid",
      "01930000-0000-4000-8000-000000000001",
    ]) {
      const res = await preview(photoId, { ifNoneMatch: "*" });
      expect([res.status, res.code]).toEqual([404, "NOT_FOUND"]);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.has("x-ratelimit-limit")).toBe(true);
    }
    expectNoStorageReads();
  });

  it("serves only the featured drink in spotlight mode, and nothing for an unmakeable one", async () => {
    await feature(third.cocktailId, false);
    expect((await preview(third.photoId)).status).toBe(200);
    for (const photoId of [eligible.photoId, fourth.photoId]) {
      expect((await preview(photoId)).status).toBe(404);
    }
    await feature(unmakeable.cocktailId, false);
    getStream.mockClear();
    expect((await preview(unmakeable.photoId, { ifNoneMatch: "*" })).status).toBe(404);
    expectNoStorageReads();
    await feature(eligible.cocktailId, true);
  });

  it("leaves the cocktail photo route closed to callers without access", async () => {
    for (const cookie of [[], [await session(ids.rater)]]) {
      const res = await photo(eligible.photoId, "thumb", { cookie, ifNoneMatch: "*" });
      expect([res.status, res.code]).toEqual([401, "AUTH_REQUIRED"]);
    }
    expectNoStorageReads();
  });

  it("refuses displays and API Tokens without cookie fallback", async () => {
    const callers: [Options, number, string][] = [
      [{ cookie: [await displayCookie()] }, 403, "FORBIDDEN_SCOPE"],
      [{ cookie: [await displayCookie({ revokedAt: ago(1000) })] }, 401, "DISPLAY_SESSION_REVOKED"],
      [{ authorization: await bearer("admin") }, 403, "API_TOKEN_ACTION_FORBIDDEN"],
      [{ authorization: "Bearer invalid", cookie: [await guestPass()] }, 401, "API_TOKEN_INVALID"],
    ];
    for (const [options, status, code] of callers) {
      const res = await preview(eligible.photoId, { ...options, ifNoneMatch: "*" });
      expect([res.status, res.code]).toEqual([status, code]);
    }
    expectNoStorageReads();
  });

  it("fails closed with 503 on unreadable data, a storage error or a missing object", async () => {
    const failures: Partial<MediaStreamingDeps>[] = [
      {
        getGatePreviewMediaEligibility: async () => {
          throw new Error("connection lost");
        },
      },
      {
        blobStore: {
          ...getMediaBlobStore(),
          getStream: async () => Promise.reject(new Error("https://acct.r2.cloudflarestorage.com")),
        },
      },
      { blobStore: { ...getMediaBlobStore(), getStream: async () => null } },
    ];
    for (const deps of failures) {
      const res = await preview(eligible.photoId, { deps });
      expect([res.status, res.code, res.retryable]).toEqual([503, "SERVICE_UNAVAILABLE", true]);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(audit.logs.join("\n")).not.toContain("r2.cloudflarestorage.com");
  });

  it("limits each address to a burst of 30", async () => {
    // Frozen so the 1 token/s refill cannot tick mid-loop on a loaded runner.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 31; i += 1) statuses.push((await preview(eligible.photoId, { ifNoneMatch: "*" })).status);
      expect(statuses.slice(0, 30)).toEqual(Array(30).fill(304));
      expect(statuses[30]).toBe(429);
      expect((await preview(uuidv7())).code).toBe("RATE_LIMITED");
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("OpenAPI single-owner boundary", () => {
  it("registers the media routes and one set of cocktail photo management routes", () => {
    const gate = buildOpenApiDocument().paths!["/api/v1/media/gate-preview/{photoId}"]!.get!;
    expect(Object.keys(gate.responses!).sort()).toEqual(["200", "304", "401", "403", "404", "429", "503"]);
    expect(gate.responses!["200"]).toHaveProperty(["content", "image/webp"]);
    expect(gate.security).toEqual([{}, { GuestPassCookie: [] }, { CoHostCookie: [] }]);
    const paths = buildOpenApiDocument().paths!;
    for (const route of [
      "/api/v1/media/cocktails/{photoId}/{variant}",
      "/api/v1/media/avatars/{userId}/{avatarHash16}",
    ]) {
      const operation = paths[route]!.get!;
      expect(Object.keys(operation.responses!).sort()).toEqual(["200", "304", "400", "401", "403", "404", "429", "503"]);
      expect(operation.responses!["200"]).toHaveProperty(["content", "image/webp"]);
      expect(operation.security).toHaveLength(4);
    }
    const photoPaths = Object.keys(paths).filter((p) => /\/photos(\/|$)/.test(p) && !p.startsWith("/api/v1/media/"));
    expect(photoPaths.sort()).toEqual([
      "/api/v1/cocktails/{cocktailId}/photos",
      "/api/v1/cocktails/{cocktailId}/photos/order",
      "/api/v1/cocktails/{cocktailId}/photos/{photoId}",
    ]);
    expect(photoPaths.flatMap((p) => Object.keys(paths[p]!)).sort()).toEqual(["delete", "patch", "post", "put"]);
  });
});
