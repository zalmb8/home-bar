// VER-003 T22-T25, memory flatness and the OpenAPI boundary (STR-017) on PostgreSQL 18 and LocalFs.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createGunzip, gunzipSync } from "node:zlib";

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as tar from "tar-stream";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "@/app/api/v1/admin/export/route";
import { GET as openApiRoute } from "@/app/api/v1/openapi.json/route";
import { closeDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { getMediaBlobStore, resetMediaBlobStoreForTest } from "@/lib/media/blob-store";
import { encryptHouseCode, generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { flushThrottledWritesForTest, peekLruQuota, resetRateLimitStateForTest } from "@/modules/access/rate-limit";
import {
  acquireExportLock,
  createPortableBackupExportStream,
  resetExportLockForTest,
} from "@/modules/media/export-service";
import { leaksIn } from "../access/support/leak-patterns";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

/** Runs right after the first projection of a snapshot, while its transaction is still open. */
const hooks = vi.hoisted(() => ({ afterProfiles: undefined as undefined | (() => Promise<void>) }));
vi.mock("@/modules/access/projections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/access/projections")>();
  return {
    ...actual,
    getUserProfilesForExport: async (...args: Parameters<typeof actual.getUserProfilesForExport>) => {
      const rows = await actual.getUserProfilesForExport(...args);
      await hooks.afterProfiles?.();
      return rows;
    },
  };
});

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const GUEST_EMAIL = "guest.person@example.com";
const HOUSE_CODE = "ZEBRA-QUOKKA-7788";
const VARIANTS = ["thumb", "detail", "display"] as const;
const run = promisify(execFile);
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;
let mediaDir: string;
let workDir: string;

beforeAll(async () => {
  database = await createMigratedDb("ver003_export");
  pool = new pg.Pool({ connectionString: database.url, max: 4 });
  db = drizzle(pool, { schema });
  mediaDir = await mkdtemp(path.join(tmpdir(), "homebar-export-media-"));
  workDir = await mkdtemp(path.join(tmpdir(), "homebar-export-work-"));
  Object.assign(process.env, {
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "11".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    COHOST_ALLOWLIST: HOST_EMAIL,
    DATABASE_URL: database.url,
    MEDIA_STORE_MODE: "local",
    LOCAL_MEDIA_DIR: mediaDir,
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
  });
  resetEnvForTest();
  resetMediaBlobStoreForTest();
  await closeDb();
});

beforeEach(async () => {
  // Children first: reviews and hides restrict deleting their authors.
  for (const table of [
    schema.reviewHides,
    schema.reviews,
    schema.promotionCocktailOverrides,
    schema.promotionModeSettings,
    schema.catalogFeatureSettings,
    schema.cocktailPhotos,
    schema.recipeItems,
    schema.cocktails,
    schema.stockedBottles,
    schema.canonicalIngredients,
    schema.apiTokens,
    schema.promotionDisplaySessions,
    schema.displayPairingCodes,
    schema.userSessions,
    schema.userProfiles,
    schema.guestAccessPolicy,
  ]) {
    await db.delete(table);
  }
  await rm(mediaDir, { recursive: true, force: true });
  resetRateLimitStateForTest();
  resetExportLockForTest();
});

afterEach(async () => {
  hooks.afterProfiles = undefined;
  vi.restoreAllMocks();
  await flushThrottledWritesForTest();
});

afterAll(async () => {
  try {
    await closeDb();
    await pool?.end();
  } finally {
    await database?.drop();
    await rm(mediaDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

// Seeding

async function profile(email: string, extra: Partial<typeof schema.userProfiles.$inferInsert> = {}) {
  const id = uuidv7();
  await db
    .insert(schema.userProfiles)
    .values({ id, googleSub: `sub-${id}`, displayName: "Person", verifiedEmail: email, ...extra });
  return id;
}

async function signedIn(email: string) {
  const userId = await profile(email);
  const raw = generateOpaqueToken();
  await db.insert(schema.userSessions).values({
    id: uuidv7(),
    userProfileId: userId,
    tokenHash: sha256Bytes(raw),
    deploymentGen: "1",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return { userId, cookie: `hb_identity=${raw}`, sessionToken: raw };
}

/** A signed-in Co-Host with a quota of their own. */
const coHost = () => signedIn(HOST_EMAIL);

async function putBlob(key: string, bytes: number) {
  const body = randomBytes(bytes);
  await getMediaBlobStore().put({ key, body, contentType: "image/webp" });
  return body;
}

async function cocktail(name: string) {
  const id = uuidv7();
  await db.insert(schema.cocktails).values({ id, name, preparationSteps: ["Stir"] });
  return id;
}

/** Stores a photo's three derivatives and returns its row, for the caller to insert. */
async function storePhoto(cocktailId: string, displayOrder: number, bytes: number) {
  const id = uuidv7();
  const size = (name: string) => bytes + name.length;
  for (const name of VARIANTS) await putBlob(`cocktails/${cocktailId}/${id}/${name}.webp`, size(name));
  return {
    id,
    cocktailId,
    displayOrder,
    isHero: displayOrder === 0,
    thumbWidth: 640,
    thumbHeight: 427,
    thumbByteSize: size("thumb"),
    detailWidth: 1200,
    detailHeight: 800,
    detailByteSize: size("detail"),
    displayWidth: 2048,
    displayHeight: 1365,
    displayByteSize: size("display"),
  };
}

async function photo(cocktailId: string, displayOrder: number, bytes: number) {
  const row = await storePhoto(cocktailId, displayOrder, bytes);
  await db.insert(schema.cocktailPhotos).values(row);
  return row.id;
}

/** Everything CTR-007 exports, next to everything it must not. */
async function seedHousehold() {
  const host = await coHost();
  const guest = await profile(GUEST_EMAIL, { avatarHash16: "0123456789abcdef" });
  await putBlob(`avatars/${guest}/0123456789abcdef.webp`, 900);
  const negroni = await cocktail("Negroni");
  const sour = await cocktail("Whiskey Sour");
  await photo(negroni, 0, 2_000);
  await photo(negroni, 1, 3_000);
  await photo(sour, 0, 4_000);
  const gin = uuidv7();
  await db.insert(schema.canonicalIngredients).values({ id: gin, name: "Gin", category: "spirit" });
  const bottle = uuidv7();
  await db.insert(schema.stockedBottles).values({ id: bottle, ingredientId: gin, brandName: "Monkey 47" });
  await db.insert(schema.recipeItems).values({
    id: uuidv7(),
    cocktailId: negroni,
    ingredientId: gin,
    pinnedBottleId: bottle,
    quantity: "1.000",
    unit: "oz",
    displayOrder: 0,
  });

  const token = generateApiToken();
  const tokenId = uuidv7();
  await db.insert(schema.apiTokens).values({
    id: tokenId,
    tokenPrefix: token.tokenPrefix,
    tokenHash: token.tokenHash,
    label: "Agent",
    scope: "admin",
    deploymentGen: "1",
    createdByDisplayName: "Host",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  await db.insert(schema.reviews).values([
    { id: uuidv7(), cocktailId: negroni, authorUserId: host.userId, ratingHalfStars: 10, comment: "Great" },
    { id: uuidv7(), cocktailId: negroni, authorUserId: guest, ratingHalfStars: 3, visibility: "hidden" },
  ]);
  await db.insert(schema.reviewHides).values([
    {
      id: uuidv7(),
      cocktailId: negroni,
      authorUserId: guest,
      hiddenByActorType: "api_token",
      hiddenByApiTokenId: tokenId,
      reason: "spam",
    },
    // A retained hide whose review was deleted.
    { id: uuidv7(), cocktailId: sour, authorUserId: guest, hiddenByActorType: "cohost", hiddenByUserId: host.userId },
  ]);
  await db
    .insert(schema.promotionCocktailOverrides)
    .values([{ cocktailId: negroni, overrideType: "pinned", pinOrder: 0 }]);

  const settings = { slideDurationSeconds: 42, rotateCommentsWithinSlide: false, commentRotationSeconds: 7 };
  await db
    .insert(schema.promotionModeSettings)
    .values(settings)
    .onConflictDoUpdate({ target: schema.promotionModeSettings.id, set: settings });

  await db.insert(schema.catalogFeatureSettings).values({
    id: 1,
    featuredCocktailId: sour,
    featuredNote: "House pick",
    showFavouritesShelf: false,
    updatedAt: new Date("2026-01-02T03:04:05Z"),
  });

  const sealed = encryptHouseCode(HOUSE_CODE);
  await db.insert(schema.guestAccessPolicy).values({
    id: 1,
    accessEpoch: 7,
    houseCodeHash: "scrypt$house-code-hash-sentinel",
    houseCodeCiphertext: sealed.ciphertext,
    houseCodeNonce: sealed.nonce,
    rotatedByActorType: "bootstrap",
    rotatedByLabel: "boot",
  });
  const displayToken = generateOpaqueToken();
  await db.insert(schema.promotionDisplaySessions).values({
    id: uuidv7(),
    tokenHash: sha256Bytes(displayToken),
    pairedByActorType: "cohost_browser",
    pairedByLabel: "Host",
  });
  await db.insert(schema.displayPairingCodes).values({
    id: uuidv7(),
    codeHash: sha256Bytes("PAIR-4242"),
    pollSecretHash: randomBytes(32),
    status: "pending",
    expiresAt: new Date(Date.now() + 600_000),
  });

  const forbidden = [
    HOST_EMAIL,
    GUEST_EMAIL,
    HOUSE_CODE,
    "house-code-hash-sentinel",
    "PAIR-4242",
    "hb_tok_",
    "hiddenByApiTokenId",
    tokenId,
    token.rawToken,
    token.tokenPrefix,
    token.tokenHash.toString("hex"),
    token.tokenHash.toString("base64"),
    host.sessionToken,
    displayToken,
  ];
  return { host, guest, negroni, sour, apiToken: token.rawToken, displayToken, forbidden };
}

// Requests and archives

function exportRequest(headers: Record<string, string>, signal?: AbortSignal) {
  return new Request(`${ORIGIN}/api/v1/admin/export`, {
    method: "POST",
    headers: { origin: ORIGIN, "x-forwarded-for": "127.0.0.1", ...headers },
    signal,
  });
}

/** Every export response is held to the NFR-001 headers, whatever its status. */
async function send(request: Request) {
  const response = await POST(request);
  expectPublicHeaders(response);
  return response;
}

const exportAs = (cookie: string, signal?: AbortSignal) => send(exportRequest({ cookie }, signal));
const bytesOf = async (response: Response) => Buffer.from(await response.arrayBuffer());

async function untar(archive: Buffer) {
  const extract = tar.extract();
  const entries: { name: string; body: Buffer }[] = [];
  extract.end(gunzipSync(archive));
  for await (const entry of extract) {
    const chunks: Buffer[] = [];
    for await (const chunk of entry) chunks.push(chunk as Buffer);
    entries.push({ name: entry.header.name, body: Buffer.concat(chunks) });
  }
  return entries;
}

async function tarList(archive: Buffer): Promise<string[]> {
  const file = path.join(workDir, `${uuidv7()}.tar.gz`);
  await writeFile(file, archive);
  const { stdout } = await run("tar", ["-tzf", file]);
  return stdout.trim().split("\n");
}

/** Upstream hosts that no response may name. Emails and tokens are `leaksIn`'s job. */
const UPSTREAM_HOSTS = /googleusercontent|r2\.cloudflarestorage/i;

function expectPublicHeaders(response: Response) {
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(response.headers.get("x-request-id")).toMatch(/^req_/);
  const headers = JSON.stringify([...response.headers]);
  expect(leaksIn(headers)).toEqual([]);
  expect(headers).not.toMatch(UPSTREAM_HOSTS);
}

async function expectError(response: Response, status: number, code: string) {
  expectPublicHeaders(response);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(leaksIn(text)).toEqual([]);
  expect(text).not.toMatch(UPSTREAM_HOSTS);
  const { error } = JSON.parse(text);
  expect([response.status, error.code]).toEqual([status, code]);
  return error;
}

const remaining = (userId: string) => peekLruQuota("admin_export", userId).remaining;

/** The store's real streams, recorded so a test can prove they were closed. */
function trackStreams() {
  const store = getMediaBlobStore();
  const real = store.getStream.bind(store);
  const opened: Readable[] = [];
  vi.spyOn(store, "getStream").mockImplementation(async (key, opts) => {
    const object = await real(key, opts);
    if (object) opened.push(object.stream);
    return object;
  });
  return opened;
}

/** Enough media that an unread response cannot have finished producing. */
async function seedLargeCocktail(photos = 8) {
  const id = await cocktail("Big");
  for (let order = 0; order < photos; order += 1) await photo(id, order, 200_000);
  return id;
}

describe("T22 archive contents", () => {
  it("streams an ordered, checksummed archive with no secrets or emails", async () => {
    const seed = await seedHousehold();
    const response = await exportAs(seed.host.cookie);

    expect(response.status).toBe(200);
    expectPublicHeaders(response);
    expect(response.headers.get("content-type")).toBe("application/gzip");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(response.headers.get("x-ratelimit-limit")).toBe("2");
    expect(response.headers.get("x-ratelimit-remaining")).toBe("1");
    expect(Number(response.headers.get("x-ratelimit-reset"))).toBeGreaterThan(Date.now() / 1000);
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="home-bar-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.tar\.gz"$/,
    );

    const archive = await bytesOf(response);
    const entries = await untar(archive);
    const names = entries.map((entry) => entry.name);
    expect(await tarList(archive)).toEqual(names);

    expect(names[0]).toBe("data.json");
    expect(names.at(-1)).toBe("manifest.json");
    const media = names.slice(1, -1);
    expect(media).toHaveLength(10);
    expect(media.slice(0, 9).every((name) => name.startsWith("media/cocktails/"))).toBe(true);
    expect(media[9]).toBe(`media/avatars/${seed.guest}/0123456789abcdef.webp`);

    const manifest = JSON.parse(entries.at(-1)!.body.toString());
    expect(manifest.schemaVersion).toBe("home-bar-export/v1");
    expect(manifest.exportedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(manifest.counts).toEqual({
      userProfiles: 2,
      canonicalIngredients: 1,
      stockedBottles: 1,
      cocktails: 2,
      recipeItems: 1,
      cocktailPhotos: 3,
      reviews: 2,
      reviewHides: 2,
      promotionCocktailOverrides: 1,
      mediaFiles: 10,
    });
    expect(Object.keys(manifest.checksums)).toEqual(names.slice(0, -1));
    for (const { name, body } of entries.slice(0, -1)) {
      expect(manifest.checksums[name]).toBe(sha256(body));
      if (name === "data.json") continue;
      const stored = await getMediaBlobStore().getStream(name.slice("media/".length));
      const original = Buffer.concat(await stored!.stream.toArray());
      expect(body.equals(original)).toBe(true);
    }

    const data = JSON.parse(entries[0]!.body.toString());
    expect(data.userProfiles.every((user: { googleSub: string }) => user.googleSub.startsWith("sub-"))).toBe(true);
    expect(data.reviews).toHaveLength(2);
    expect(data.reviewHides).toHaveLength(2);
    expect(data.promotionModeSettings).toMatchObject({
      slideDurationSeconds: 42,
      rotateCommentsWithinSlide: false,
      commentRotationSeconds: 7,
    });
    expect(data.reviewHides.some((hide: { cocktailId: string }) => hide.cocktailId === seed.sour)).toBe(true);
    expect(data.catalogFeatureSettings).toEqual({
      featuredCocktailId: seed.sour,
      featuredNote: "House pick",
      showFavouritesShelf: false,
      updatedAt: "2026-01-02T03:04:05Z",
    });
    const first = data.cocktailPhotos[0];
    expect(Object.keys(first.variants.thumb)).toEqual(["path", "width", "height", "byteSize"]);
    expect(first.variants.thumb.path).toBe(`media/cocktails/${first.cocktailId}/${first.id}/thumb.webp`);
    expect(names).toContain(first.variants.display.path);

    const text = entries.map(({ name, body }) => `${name}\n${body.toString("latin1")}`).join("\n");
    const json = `${entries[0]!.body}\n${entries.at(-1)!.body}`;
    expect(leaksIn(json)).toEqual([]);
    for (const value of seed.forbidden) expect(text).not.toContain(value);
    expect(json).not.toMatch(/accessEpoch|houseCode|codeHash|pollSecretHash|tokenHash|verifiedEmail|googleusercontent|r2\.cloudflarestorage/);
  });

  it("exports an empty household", async () => {
    const host = await coHost();
    const response = await exportAs(host.cookie);
    expect(response.status).toBe(200);
    const entries = await untar(await bytesOf(response));
    expect(entries.map((entry) => entry.name)).toEqual(["data.json", "manifest.json"]);
    const data = JSON.parse(entries[0]!.body.toString());
    expect(data.cocktails).toEqual([]);
    expect(data.reviews).toEqual([]);
    expect(data.promotionModeSettings).toMatchObject({ slideDurationSeconds: 15 });
    // No singleton row in this database: the read-only export defaults it.
    expect(data.catalogFeatureSettings).toEqual({
      featuredCocktailId: null,
      featuredNote: null,
      showFavouritesShelf: true,
      updatedAt: "1970-01-01T00:00:00Z",
    });
    expect(JSON.parse(entries[1]!.body.toString()).counts.mediaFiles).toBe(0);
  });

  it("reads every projection from one snapshot while writes commit", async () => {
    const seed = await seedHousehold();
    hooks.afterProfiles = async () => {
      // Committed on another connection, between the first projection and the rest.
      const late = await profile("late@example.com", { displayName: "Late" });
      const drink = await cocktail("Latecomer");
      await db
        .insert(schema.reviews)
        .values({ id: uuidv7(), cocktailId: drink, authorUserId: late, ratingHalfStars: 8 });
      await db
        .insert(schema.promotionCocktailOverrides)
        .values({ cocktailId: drink, overrideType: "excluded", pinOrder: null });
    };
    const entries = await untar(await bytesOf(await exportAs(seed.host.cookie)));
    const data = JSON.parse(entries[0]!.body.toString());
    expect([data.userProfiles.length, data.cocktails.length, data.reviews.length]).toEqual([2, 2, 2]);
    expect(data.promotionCocktailOverrides).toHaveLength(1);
    expect((await db.select().from(schema.cocktails)).length).toBe(3);
  });

  it("answers 503 when the snapshot fails, charging quota and freeing the lock", async () => {
    const host = await coHost();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    hooks.afterProfiles = async () => {
      throw new Error("snapshot failure");
    };
    await expectError(await exportAs(host.cookie), 503, "SERVICE_UNAVAILABLE");
    expect(remaining(host.userId)).toBe(1);
    hooks.afterProfiles = undefined;
    const retry = await exportAs(host.cookie);
    expect(retry.status).toBe(200);
    await bytesOf(retry);
  });
});

describe("T23 authorization", () => {
  it("refuses every credential that is not a Co-Host browser session", async () => {
    const seed = await seedHousehold();
    const token = await expectError(
      await send(exportRequest({ authorization: `Bearer ${seed.apiToken}` })),
      403,
      "API_TOKEN_ACTION_FORBIDDEN",
    );
    expect(token.details).toEqual({ reason: "ADMIN_EXPORT_REQUIRES_COHOST_BROWSER" });

    const csrf = await expectError(
      await send(exportRequest({ cookie: seed.host.cookie, origin: "https://evil.example" })),
      400,
      "BAD_REQUEST",
    );
    expect(csrf.details).toEqual({ reason: "csrf_origin_mismatch" });

    const iat = Math.floor(Date.now() / 1000);
    const pass = signGuestPassToken({ v: 1, ep: 7, iat, exp: iat + 3600, src: "code" });
    await expectError(await exportAs(`hb_guest_pass=${pass}`), 403, "FORBIDDEN_COHOST_REQUIRED");

    const display = await exportAs(`hb_display=${seed.displayToken}`);
    expect(display.headers.get("set-cookie")).toBeNull();
    await expectError(display, 403, "FORBIDDEN_SCOPE");
    await expectError(await send(exportRequest({})), 401, "AUTH_REQUIRED");
    // Signed in with Google, not allowlisted, no Guest Pass.
    const locked = await signedIn("locked.guest@example.com");
    await expectError(await exportAs(locked.cookie), 403, "FORBIDDEN_COHOST_REQUIRED");
    expect(remaining(seed.host.userId)).toBe(2);

    const both = await exportAs(`${seed.host.cookie}; hb_display=${seed.displayToken}`);
    expect(both.status).toBe(200);
    await bytesOf(both);
  });
});

describe("T24 concurrency and quota", () => {
  it("runs one export at a time and two per 15 minutes", async () => {
    await seedLargeCocktail();
    const first = await coHost();
    const second = await coHost();
    const opened = trackStreams();

    const active = await exportAs(first.cookie);
    const overlapping = await exportAs(second.cookie);
    expect(overlapping.headers.get("retry-after")).toBe("30");
    const error = await expectError(overlapping, 503, "SERVICE_UNAVAILABLE");
    expect(error).toMatchObject({ retryable: true, details: { reason: "export_already_in_progress" } });
    expect(remaining(second.userId)).toBe(2);

    // An unread response must hold the producer back rather than pile up in memory.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(opened.length).toBeLessThan(24);
    expect((await untar(await bytesOf(active))).at(-1)!.name).toBe("manifest.json");

    const again = await exportAs(first.cookie);
    expect(again.status).toBe(200);
    expect(again.headers.get("x-ratelimit-remaining")).toBe("0");
    await bytesOf(again);

    const limited = await exportAs(first.cookie);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(limited.headers.get("x-ratelimit-limit")).toBe("2");
    expect(limited.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(limited.headers.get("x-ratelimit-reset")).toMatch(/^\d+$/);
    const rate = await expectError(limited, 429, "RATE_LIMITED");
    expect(rate).toMatchObject({ retryable: true, details: { bucket: "admin_export" } });
  });
});

describe("T25 failures mid-stream", () => {
  async function expectCorrupt(response: Response) {
    const chunks: Uint8Array[] = [];
    await expect(
      (async () => {
        for await (const chunk of response.body! as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
      })(),
    ).rejects.toThrow();
    const partial = Buffer.concat(chunks);
    expect(() => gunzipSync(partial)).toThrow();
    await expect(tarList(partial)).rejects.toThrow();
  }

  it.each([
    ["a read error", () => Promise.reject(new Error("r2 down"))],
    ["a missing object", () => Promise.resolve(null)],
    [
      "a stream that breaks part-way",
      () =>
        Promise.resolve({
          stream: Readable.from(
            (async function* () {
              yield randomBytes(1000);
              throw new Error("socket reset");
            })(),
          ),
          contentLength: 5000,
          contentType: "image/webp",
        }),
    ],
    [
      "a short object",
      () => Promise.resolve({ stream: Readable.from([randomBytes(10)]), contentLength: 50, contentType: "image/webp" }),
    ],
  ])("corrupts the download on %s and releases the lock", async (_label, failure) => {
    await seedLargeCocktail(2);
    const host = await coHost();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = getMediaBlobStore();
    const real = store.getStream.bind(store);
    let calls = 0;
    const spy = vi.spyOn(store, "getStream").mockImplementation((key) => (++calls === 2 ? failure() : real(key)));

    const response = await exportAs(host.cookie);
    expect(response.status).toBe(200);
    await expectCorrupt(response);
    expect(remaining(host.userId)).toBe(1);
    const logged = JSON.parse(log.mock.calls[0]![0] as string);
    expect(logged).toMatchObject({ event: "export_stream_failed", requestId: response.headers.get("x-request-id") });
    expect(logged.key).toContain("/detail.webp");

    spy.mockRestore();
    const retry = await exportAs(host.cookie);
    expect(retry.status).toBe(200);
    expect((await untar(await bytesOf(retry))).at(-1)!.name).toBe("manifest.json");
  });

  it("logs a failed read with the cocktail key, or the avatar key without its user ID (#190)", async () => {
    const { host, guest, negroni } = await seedHousehold();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = getMediaBlobStore();
    const real = store.getStream.bind(store);
    for (const prefix of ["cocktails/", "avatars/"]) {
      const spy = vi
        .spyOn(store, "getStream")
        .mockImplementation((key) => (key.startsWith(prefix) ? Promise.resolve(null) : real(key)));
      // The first member can fail before any bytes are sent, so only the failed read is asserted.
      await expect(bytesOf(await exportAs(host.cookie))).rejects.toThrow();
      spy.mockRestore();
    }

    const lines = log.mock.calls.map(([line]) => String(line));
    const events = lines.map((line) => JSON.parse(line) as { event: string; key: string });
    expect(events.map(({ event }) => event)).toEqual(["export_stream_failed", "export_stream_failed"]);
    expect(events[0]!.key).toContain(`cocktails/${negroni}/`);
    expect(events[1]!.key).toBe("avatars/[redacted]/0123456789abcdef.webp");
    expect(lines[1]).not.toContain(guest);
  });

  it.each(["abort", "cancel"])("closes the media stream and releases the lock on client %s", async (how) => {
    await seedLargeCocktail();
    const first = await coHost();
    const second = await coHost();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const opened = trackStreams();
    const controller = new AbortController();

    const response = await exportAs(first.cookie, controller.signal);
    const reader = response.body!.getReader();
    await reader.read();
    // The first chunk can precede any media. Wait until the export is part-way through a stream; with the
    // client no longer reading, backpressure keeps a 200 kB object from finishing.
    await vi.waitFor(() => expect(opened[0]?.readableDidRead).toBe(true));
    expect(opened.some((stream) => !stream.destroyed)).toBe(true);
    if (how === "abort") {
      controller.abort();
      await expect(
        (async () => {
          while (!(await reader.read()).done);
        })(),
      ).rejects.toThrow();
    } else {
      await reader.cancel();
    }

    expect(opened.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(opened.every((stream) => stream.destroyed)).toBe(true));
    const next = await exportAs(second.cookie);
    expect(next.status).toBe(200);
    await bytesOf(next);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("a read still waiting on storage (#67)", () => {
  it.each(["abort", "cancel", "stall"])("is cancelled on %s and not logged as a storage failure", async (how) => {
    await seedLargeCocktail(1);
    let received: AbortSignal | undefined;
    vi.spyOn(getMediaBlobStore(), "getStream").mockImplementation(
      (_key, opts) =>
        new Promise<never>((_resolve, reject) => {
          received = opts?.signal;
          received?.addEventListener("abort", () => reject(received!.reason), { once: true });
        }),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const controller = new AbortController();
    const { stream } = await createPortableBackupExportStream({
      requestId: "req-cancel",
      release: acquireExportLock()!,
      signal: controller.signal,
      stallTimeoutMs: how === "stall" ? 200 : 60_000,
    });
    const reader = stream.getReader();
    const drained = (async () => {
      while (!(await reader.read()).done);
    })().catch(() => {});
    await vi.waitFor(() => expect(received).toBeDefined());

    if (how === "abort") controller.abort();
    if (how === "cancel") await reader.cancel();
    await vi.waitFor(() => expect(received!.aborted).toBe(true));
    await drained;
    const events = log.mock.calls.map(([line]) => (JSON.parse(line as string) as { event: string }).event);
    expect(events).toEqual(how === "stall" ? ["export_stalled"] : []);
  });
});

describe("stall watchdog", () => {
  async function open(stallTimeoutMs: number) {
    const release = acquireExportLock()!;
    const { stream } = await createPortableBackupExportStream({ requestId: "req_stall", release, stallTimeoutMs });
    return stream.getReader();
  }

  it("ends an export whose client stops reading, freeing the lock and the media stream", async () => {
    await seedLargeCocktail();
    const host = await coHost();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const opened = trackStreams();

    const reader = await open(60);
    await reader.read();
    expect(acquireExportLock()).toBeNull();
    // No further reads.
    await expect(reader.closed).rejects.toThrow("export stalled");
    await expect(reader.read()).rejects.toThrow("export stalled");
    expect(opened.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(opened.every((stream) => stream.destroyed)).toBe(true));
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({
      event: "export_stalled",
      requestId: "req_stall",
    });

    const next = await exportAs(host.cookie);
    expect(next.status).toBe(200);
    expect((await untar(await bytesOf(next))).at(-1)!.name).toBe("manifest.json");
  });

  it.each(["cocktails/", "avatars/"])("logs a stall on a %s read without any user ID (#190)", async (prefix) => {
    const { guest, negroni } = await seedHousehold();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = getMediaBlobStore();
    const real = store.getStream.bind(store);
    vi.spyOn(store, "getStream").mockImplementation((key, opts) =>
      key.startsWith(prefix)
        ? new Promise<never>((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => reject(opts.signal!.reason), { once: true });
          })
        : real(key, opts),
    );

    const reader = await open(500);
    await expect(
      (async () => {
        while (!(await reader.read()).done);
      })(),
    ).rejects.toThrow("export stalled");

    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]![0]);
    const { event, key } = JSON.parse(line) as { event: string; key: string };
    expect(event).toBe("export_stalled");
    if (prefix === "avatars/") expect(key).toBe("avatars/[redacted]/0123456789abcdef.webp");
    else expect(key).toContain(`cocktails/${negroni}/`);
    expect(line).not.toContain(guest);
  });

  it("leaves a slow but active download alone", async () => {
    await seedLargeCocktail(2);
    const reader = await open(80);
    const started = Date.now();
    const chunks: Uint8Array[] = [];
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      chunks.push(next.value);
      // Well inside the timeout each time, far beyond it in total.
      if (chunks.length <= 10) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(Date.now() - started).toBeGreaterThan(160);
    expect((await untar(Buffer.concat(chunks))).at(-1)!.name).toBe("manifest.json");
  });
});

/**
 * A full, synchronous garbage collection. Without it, `external` and `arrayBuffers` also count dead
 * stream chunks, which V8 leaves until about 64 MiB of them pile up (more than the limits below).
 * One call can return while ArrayBuffer backing stores are still being swept, so readings use two.
 */
function fullGc(): () => void {
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
}

describe("memory flatness (ADR-001 512 MB)", () => {
  it("streams 150 incompressible derivatives without buffering the archive", async () => {
    const id = await cocktail("Fixture");
    // 50 photos x 3 variants x 400 KiB = 60 MiB.
    // Ten photos at a time, so only a bounded number of blobs is in memory at once.
    const rows: Awaited<ReturnType<typeof storePhoto>>[] = [];
    for (let start = 0; start < 50; start += 10) {
      const batch = Array.from({ length: 10 }, (_, i) => storePhoto(id, start + i, 409_600));
      rows.push(...(await Promise.all(batch)));
    }
    await db.insert(schema.cocktailPhotos).values(rows);
    const host = await coHost();
    const authors = Array.from({ length: 1000 }, () => uuidv7());
    await db
      .insert(schema.userProfiles)
      .values(authors.map((userId) => ({ id: userId, googleSub: `sub-${userId}`, displayName: "Reviewer" })));
    await db.insert(schema.reviews).values(
      authors.map((authorUserId) => ({
        id: uuidv7(),
        cocktailId: id,
        authorUserId,
        ratingHalfStars: 9,
        comment: "Balanced and ice cold. ".repeat(10),
      })),
    );
    await db.insert(schema.reviewHides).values(
      authors.slice(0, 200).map((authorUserId) => ({
        id: uuidv7(),
        cocktailId: id,
        authorUserId,
        hiddenByActorType: "cohost" as const,
        reason: "Off topic",
      })),
    );
    // Only live memory is measured: everything is collected before each reading.
    const gc = fullGc();
    const usage = () => {
      gc();
      // Finishes the ArrayBuffer sweep the first call may have left running.
      gc();
      return process.memoryUsage();
    };
    // Seeding garbage must not count as headroom for, or growth of, the export.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const base = usage();
    const peak = { ...base };
    const sample = () => {
      const now = usage();
      for (const key of ["rss", "heapUsed", "external", "arrayBuffers"] as const) {
        peak[key] = Math.max(peak[key], now[key]);
      }
    };
    let received = 0;
    // At the first chunk, so buffering ahead of the client shows, then every 4 MiB.
    let nextSample = 0;
    // One pass reads the manifest too: every other entry is drained, so no media is held here.
    const extract = tar.extract();
    const manifest: Buffer[] = [];
    let lastEntry = "";
    extract.on("entry", (header, entry, next) => {
      lastEntry = header.name;
      if (header.name === "manifest.json") entry.on("data", (chunk) => manifest.push(chunk as Buffer));
      else entry.resume();
      entry.on("end", next);
    });
    // The timer covers the time before the first chunk, when media could be loaded and dropped again.
    // It keeps running: media loaded after the last photo, ahead of the manifest, shows in no chunk sample.
    const timer = setInterval(sample, 50);
    try {
      const response = await exportAs(host.cookie);
      await pipeline(
        async function* () {
          for await (const chunk of response.body! as unknown as AsyncIterable<Uint8Array>) {
            received += chunk.byteLength;
            if (received >= nextSample) {
              sample();
              nextSample = received + 4 * 1024 * 1024;
            }
            yield chunk;
          }
        },
        createGunzip(),
        extract,
      );
    } finally {
      clearInterval(timer);
    }

    const mb = (key: "rss" | "heapUsed" | "external" | "arrayBuffers") => (peak[key] - base[key]) / 1024 / 1024;
    const deltas = {
      heapUsed: mb("heapUsed"),
      external: mb("external"),
      arrayBuffers: mb("arrayBuffers"),
      rss: mb("rss"),
    };
    process.stdout.write(
      `memory peak deltas MB: ${JSON.stringify(deltas, (_k, v) => (typeof v === "number" ? +v.toFixed(1) : v))}, ` +
        `archive ${(received / 1024 / 1024).toFixed(1)} MB\n`,
    );
    expect(received).toBeGreaterThan(55 * 1024 * 1024);
    expect(deltas.heapUsed).toBeLessThan(20);
    expect(deltas.external).toBeLessThan(20);
    expect(deltas.arrayBuffers).toBeLessThan(20);
    expect(deltas.rss).toBeLessThan(100);

    expect(lastEntry).toBe("manifest.json");
    expect(JSON.parse(Buffer.concat(manifest).toString()).counts).toMatchObject({
      userProfiles: 1001,
      reviews: 1000,
      reviewHides: 200,
      mediaFiles: 150,
    });
  }, 120_000);
});

describe("OpenAPI single-owner boundary", () => {
  it("serves the CTR-007 operations, the gate preview and one registration of the photo management routes", async () => {
    const host = await coHost();
    const response = await openApiRoute(
      new Request(`${ORIGIN}/api/v1/openapi.json`, {
        headers: { cookie: host.cookie, "x-forwarded-for": "127.0.0.1" },
      }),
    );
    expect(response.status).toBe(200);
    const { openapi, paths } = await response.json();
    expect(openapi).toBe("3.1.0");
    expect(paths["/api/v1/media/cocktails/{photoId}/{variant}"]).toHaveProperty("get");
    expect(paths["/api/v1/media/avatars/{userId}/{avatarHash16}"]).toHaveProperty("get");
    expect(paths["/api/v1/media/gate-preview/{photoId}"]).toHaveProperty("get");
    const photoPaths = Object.keys(paths).filter((name) => /\/photos(\/|$)/.test(name) && !name.startsWith("/api/v1/media/"));
    expect(photoPaths.sort()).toEqual([
      "/api/v1/cocktails/{cocktailId}/photos",
      "/api/v1/cocktails/{cocktailId}/photos/order",
      "/api/v1/cocktails/{cocktailId}/photos/{photoId}",
    ]);
    expect(photoPaths.flatMap((name) => Object.keys(paths[name]!)).sort()).toEqual(["delete", "patch", "post", "put"]);

    expect(Object.keys(paths).filter((name) => /^\/api\/v1\/(media|admin)\//.test(name))).toHaveLength(4);

    const operation = paths["/api/v1/admin/export"].post;
    expect(operation.security).toEqual([{ CoHostCookie: [] }]);
    expect(operation.description).toContain("API_TOKEN_ACTION_FORBIDDEN");
    expect(Object.keys(operation.responses)).toEqual(["200", "400", "401", "403", "429", "503"]);
    expect(Object.keys(operation.responses["200"].content)).toEqual(["application/gzip"]);
  });
});
