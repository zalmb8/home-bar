// VER-004 T22-T26 and the photo route OpenAPI boundary (STR-022) against the real route handlers,
// PostgreSQL 18 and the LocalFs store.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { asc, eq, sql } from "drizzle-orm";
import pg from "pg";
import sharp from "sharp";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PATCH as patchRoute, DELETE as deleteRoute } from "@/app/api/v1/cocktails/[cocktailId]/photos/[photoId]/route";
import { PUT as orderRoute } from "@/app/api/v1/cocktails/[cocktailId]/photos/order/route";
import { POST as uploadRoute } from "@/app/api/v1/cocktails/[cocktailId]/photos/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { getMediaBlobStore, resetMediaBlobStoreForTest } from "@/lib/media/blob-store";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { resetRateLimitStateForTest } from "@/modules/access/rate-limit";
import {
  getInFlightUploadCount,
  handleUploadPhoto,
  getInFlightUploadActorCount,
  MAX_IN_FLIGHT_UPLOADS,
  MAX_IN_FLIGHT_UPLOADS_PER_ACTOR,
  MAX_UPLOAD_BODY_BYTES,
  type PhotoServiceDeps,
  UPLOAD_IDLE_TIMEOUT_MS,
} from "@/modules/catalog/photo-service";
import { drainMediaDeletionOutbox } from "@/modules/media/outbox";
import { processAndUploadCocktailPhoto } from "@/modules/media/photo-pipeline";
import { QUEUE_TIMEOUT_MS, withSharpSlot } from "@/modules/media/semaphore";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;

let database: EphemeralDb;
let mediaDir: string;
let image: Buffer;
let hostCookie: string;
const hostId = uuidv7();
/** Set by the semaphore test, so a timeout that skips its `finally` still undoes its setTimeout wrapper. */
let restoreQueueTest = () => {};

beforeAll(async () => {
  database = await createMigratedDb("ver004_gallery");
  mediaDir = await mkdtemp(path.join(tmpdir(), "hb-gallery-"));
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
  await bootstrapGuestAccessPolicy(getDb());
  await getDb()
    .insert(schema.userProfiles)
    .values({ id: hostId, googleSub: hostId, displayName: "Host", verifiedEmail: HOST_EMAIL });
  const raw = generateOpaqueToken();
  await getDb().insert(schema.userSessions).values({
    id: uuidv7(),
    userProfileId: hostId,
    tokenHash: sha256Bytes(raw),
    deploymentGen: "1",
    expiresAt: new Date(Date.now() + DAY),
  });
  hostCookie = `hb_identity=${raw}`;
  image = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 180, g: 40, b: 60 } } })
    .png()
    .toBuffer();
}, 60_000);

beforeEach(() => {
  resetRateLimitStateForTest();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Before useRealTimers, which deletes a setTimeout it does not recognize.
  restoreQueueTest();
  restoreQueueTest = () => {};
  vi.useRealTimers();
  await getDb().execute(sql`TRUNCATE cocktails, media_deletion_outbox, idempotency_keys CASCADE`);
  await rm(path.join(mediaDir, "cocktails"), { recursive: true, force: true });
});

afterAll(async () => {
  await closeDb();
  await database?.drop();
  await rm(mediaDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  resetEnvForTest();
});

// --- helpers ---------------------------------------------------------------

async function addCocktail(): Promise<string> {
  const id = uuidv7();
  await getDb().insert(schema.cocktails).values({ id, name: `Drink ${id}`, preparationSteps: ["Stir"] });
  return id;
}

async function seedPhoto(cocktailId: string, isHero: boolean, displayOrder: number): Promise<string> {
  const id = uuidv7();
  await getDb().insert(schema.cocktailPhotos).values({
    id,
    cocktailId,
    isHero,
    displayOrder,
    thumbWidth: 64,
    thumbHeight: 48,
    thumbByteSize: 1,
    detailWidth: 64,
    detailHeight: 48,
    detailByteSize: 1,
    displayWidth: 64,
    displayHeight: 48,
    displayByteSize: 1,
  });
  for (const variant of ["thumb", "detail", "display"]) {
    await getMediaBlobStore().put({
      key: `cocktails/${cocktailId}/${id}/${variant}.webp`,
      body: Buffer.from("x"),
      contentType: "image/webp",
    });
  }
  return id;
}

const rows = (cocktailId: string) =>
  getDb()
    .select()
    .from(schema.cocktailPhotos)
    .where(eq(schema.cocktailPhotos.cocktailId, cocktailId))
    .orderBy(asc(schema.cocktailPhotos.displayOrder));

async function blobKeys(): Promise<string[]> {
  const keys: string[] = [];
  for await (const item of getMediaBlobStore().listPrefix("cocktails/")) keys.push(item.key);
  return keys.sort();
}

const outboxKeys = async () =>
  (await getDb().select().from(schema.mediaDeletionOutbox)).map((row) => row.objectKey).sort();

const updatedAt = async (cocktailId: string) =>
  (await getDb().select().from(schema.cocktails).where(eq(schema.cocktails.id, cocktailId)))[0]!.updatedAt.getTime();

interface Caller {
  cookie?: string;
  authorization?: string;
  headers?: Record<string, string>;
}

function headersFor(caller: Caller): Headers {
  const headers = new Headers({ "x-forwarded-for": "10.0.0.1", ...caller.headers });
  if (caller.authorization) headers.set("authorization", caller.authorization);
  else {
    headers.set("cookie", caller.cookie ?? hostCookie);
    if (!headers.has("origin")) headers.set("origin", ORIGIN);
  }
  return headers;
}

async function reply(response: Response) {
  const body = await response.json();
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(response.headers.get("x-request-id")).toBeTruthy();
  return { status: response.status, headers: response.headers, body, code: body?.error?.code as string | undefined };
}

function uploadForm(fields: Record<string, string> = {}, file: Buffer | null = image): FormData {
  const form = new FormData();
  if (file) form.set("file", new File([new Uint8Array(file)], "photo.png", { type: "image/png" }));
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
}

const photosUrl = (cocktailId: string, suffix = "") => `${ORIGIN}/api/v1/cocktails/${cocktailId}/photos${suffix}`;

async function upload(
  cocktailId: string,
  fields: Record<string, string> = {},
  options: Caller & { file?: Buffer | null; deps?: Partial<PhotoServiceDeps> } = {},
) {
  const request = new Request(photosUrl(cocktailId), {
    method: "POST",
    headers: headersFor(options),
    body: uploadForm(fields, options.file === undefined ? image : options.file),
  });
  return reply(
    options.deps
      ? await handleUploadPhoto(request, { cocktailId }, options.deps)
      : await uploadRoute(request, { params: Promise.resolve({ cocktailId }) }),
  );
}

const jsonRequest = (url: string, method: string, body: unknown, caller: Caller) => {
  const headers = headersFor(caller);
  if (body !== undefined) headers.set("content-type", "application/json");
  return new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
};

const patch = async (cocktailId: string, photoId: string, body: unknown, caller: Caller = {}) =>
  reply(
    await patchRoute(jsonRequest(photosUrl(cocktailId, `/${photoId}`), "PATCH", body, caller), {
      params: Promise.resolve({ cocktailId, photoId }),
    }),
  );

const reorder = async (cocktailId: string, body: unknown, caller: Caller = {}) =>
  reply(
    await orderRoute(jsonRequest(photosUrl(cocktailId, "/order"), "PUT", body, caller), {
      params: Promise.resolve({ cocktailId }),
    }),
  );

const remove = async (cocktailId: string, photoId: string, caller: Caller = {}) =>
  reply(
    await deleteRoute(jsonRequest(photosUrl(cocktailId, `/${photoId}`), "DELETE", undefined, caller), {
      params: Promise.resolve({ cocktailId, photoId }),
    }),
  );

async function bearer(scope: "read" | "write") {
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
      expiresAt: new Date(Date.now() + DAY),
    });
  return `Bearer ${rawToken}`;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** A real pipeline that stops before doing any work until `release` is called. */
function pausedPipeline() {
  const entered = gate();
  const release = gate();
  const process: PhotoServiceDeps["processAndUploadCocktailPhoto"] = async (...args) => {
    entered.open();
    await release.opened;
    return processAndUploadCocktailPhoto(...args);
  };
  return { entered: entered.opened, release: release.open, process };
}

// --- T22 -------------------------------------------------------------------

describe("T22 upload", () => {
  it("forces the first photo to Hero and shifts a colliding displayOrder", async () => {
    const id = await addCocktail();
    const before = await updatedAt(id);
    const first = await upload(id, { isHero: "false", altText: "  Coupe  " });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ isHero: true, displayOrder: 0, altText: "Coupe" });
    expect(first.body.variants.thumb).toMatchObject({
      url: `/api/v1/media/cocktails/${first.body.id}/thumb`,
      width: 64,
      height: 48,
      mimeType: "image/webp",
    });
    expect(first.body.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(await updatedAt(id)).toBeGreaterThan(before);

    const second = await upload(id, { displayOrder: "0", altText: "   " });
    expect(second.status).toBe(201);
    expect(second.body).toMatchObject({ isHero: false, displayOrder: 0, altText: null });
    const third = await upload(id, { isHero: "true" });
    expect(third.body).toMatchObject({ isHero: true, displayOrder: 2 });
    expect((await rows(id)).map((row) => [row.id, row.displayOrder, row.isHero])).toEqual([
      [second.body.id, 0, false],
      [first.body.id, 1, false],
      [third.body.id, 2, true],
    ]);
    expect(await blobKeys()).toHaveLength(9);
  });

  it("returns 503 with Retry-After 5 when the sharp semaphore is saturated, writing nothing", async () => {
    const id = await addCocktail();
    const release = gate();
    const held = withSharpSlot(() => release.opened, { exclusive: true });
    const queued = gate();
    const delays: unknown[] = [];
    let unwrapSetTimeout = () => {};
    restoreQueueTest = () => {
      unwrapSetTimeout();
      // Once only: after a timeout this test's `finally` can still run, and would reinstall the fake.
      unwrapSetTimeout = () => {};
      release.open();
    };
    // Faked only from the pipeline on: the earlier queries keep their real pg timers.
    const deps: Partial<PhotoServiceDeps> = {
      processAndUploadCocktailPhoto: (...args) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const fakeSetTimeout = globalThis.setTimeout;
        unwrapSetTimeout = () => void (globalThis.setTimeout = fakeSetTimeout);
        // Assigned, not spied: restoreAllMocks would put a spied fake back after useRealTimers.
        globalThis.setTimeout = ((handler: () => void, ms?: number) => {
          const timer = fakeSetTimeout(handler, ms);
          delays.push(ms);
          queued.open();
          return timer;
        }) as typeof setTimeout;
        return processAndUploadCocktailPhoto(...args);
      },
    };
    let res: Awaited<ReturnType<typeof upload>>;
    let pending: ReturnType<typeof upload> | undefined;
    try {
      pending = upload(id, {}, { deps });
      await Promise.race([
        queued.opened,
        pending.then((r) => {
          throw new Error(`upload settled without queueing: ${r.status}`);
        }),
      ]);
      expect(delays).toEqual([QUEUE_TIMEOUT_MS]);
      expect(QUEUE_TIMEOUT_MS).toBe(3_000);
      await vi.advanceTimersByTimeAsync(QUEUE_TIMEOUT_MS);
      res = await pending;
    } finally {
      // The fake goes back first: useRealTimers deletes a setTimeout it does not recognize.
      unwrapSetTimeout();
      vi.useRealTimers();
      release.open();
      await held;
      await pending?.catch(() => {});
      restoreQueueTest = () => {};
    }
    expect([res.status, res.code, res.headers.get("retry-after")]).toEqual([503, "SERVICE_UNAVAILABLE", "5"]);
    expect(res.body.error.retryable).toBe(true);
    expect(await rows(id)).toEqual([]);
    expect(await blobKeys()).toEqual([]);
    expect(getInFlightUploadCount()).toBe(0);
  });

  it("rolls back every blob when the database commit fails", async () => {
    const id = await addCocktail();
    await getDb().execute(sql`
      CREATE FUNCTION fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
    await getDb().execute(sql`
      CREATE CONSTRAINT TRIGGER fail_commit AFTER INSERT ON cocktail_photos
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_commit()`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await upload(id);
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(await rows(id)).toEqual([]);
      expect(await blobKeys()).toEqual([]);
    } finally {
      await getDb().execute(sql`DROP FUNCTION fail_commit() CASCADE`);
    }
  });

  it("stops waiting on a rollback that hangs", async () => {
    const id = await addCocktail();
    const res = await upload(id, {}, {
      deps: {
        processAndUploadCocktailPhoto: async (...args) => {
          const result = await processAndUploadCocktailPhoto(...args);
          await getDb().delete(schema.cocktails).where(eq(schema.cocktails.id, id));
          return result;
        },
        rollbackUploadedPhotoKeys: () => new Promise<void>(() => {}),
        rollbackWaitMs: 50,
      },
    });
    expect([res.status, res.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("returns 404 and rolls back when the Cocktail is deleted while encoding", async () => {
    const id = await addCocktail();
    const pipeline = pausedPipeline();
    const pending = upload(id, {}, { deps: { processAndUploadCocktailPhoto: pipeline.process } });
    await pipeline.entered;
    await getDb().delete(schema.cocktails).where(eq(schema.cocktails.id, id));
    pipeline.release();
    expect((await pending).status).toBe(404);
    expect(await blobKeys()).toEqual([]);
  });

  it("holds no transaction or lock across the upload", async () => {
    const id = await addCocktail();
    const existing = await seedPhoto(id, true, 0);
    const pipeline = pausedPipeline();
    const pending = upload(id, {}, { deps: { processAndUploadCocktailPhoto: pipeline.process } });
    await pipeline.entered;
    await vi.waitFor(async () => {
      const open = await getDb().execute(sql`
        SELECT state, query FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`);
      expect(open.rows).toEqual([]);
    });
    const patched = await patch(id, existing, { altText: "while uploading" });
    expect(patched.status).toBe(200);
    pipeline.release();
    expect((await pending).status).toBe(201);
    expect((await rows(id))[0]!.altText).toBe("while uploading");
  });
});

describe("upload input, idempotency and backpressure", () => {
  it("validates the request before any image work", async () => {
    const id = await addCocktail();
    const process = vi.fn();
    const deps = { processAndUploadCocktailPhoto: process };
    const fields = async (input: Record<string, string>) => {
      const res = await upload(id, input, { deps });
      return [res.status, res.body.error.details.fields[0].field];
    };
    expect(await fields({ isHero: "yes" })).toEqual([422, "isHero"]);
    expect(await fields({ displayOrder: "-1" })).toEqual([422, "displayOrder"]);
    expect(await fields({ displayOrder: "1.5" })).toEqual([422, "displayOrder"]);
    expect(await fields({ altText: "a".repeat(201) })).toEqual([422, "altText"]);

    expect((await upload(id, {}, { deps, file: null })).code).toBe("BAD_REQUEST");
    expect((await upload(id, {}, { deps, file: Buffer.alloc(10_485_761) })).status).toBe(413);
    expect((await upload(id, {}, { deps, file: Buffer.alloc(MAX_UPLOAD_BODY_BYTES) })).status).toBe(413);
    expect((await upload("nope", {}, { deps })).code).toBe("BAD_REQUEST");
    expect((await upload(uuidv7(), {}, { deps })).status).toBe(404);

    resetRateLimitStateForTest();
    const raw = async (contentType: string, body: string) => {
      const headers = headersFor({});
      headers.set("content-type", contentType);
      const request = new Request(photosUrl(id), { method: "POST", headers, body });
      return (await reply(await handleUploadPhoto(request, { cocktailId: id }, deps))).status;
    };
    expect(await raw("application/json", "{}")).toBe(415);
    expect(await raw("multipart/form-data; boundary=x", "not multipart")).toBe(400);
    expect(process).not.toHaveBeenCalled();
    expect(getInFlightUploadCount()).toBe(0);
  });

  it("passes pipeline rejections through", async () => {
    const id = await addCocktail();
    const res = await upload(id, {}, { file: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") });
    expect([res.status, res.code]).toEqual([415, "UNSUPPORTED_MEDIA_TYPE"]);
    expect(await blobKeys()).toEqual([]);
  });

  it("releases the slot after a stalled or aborted body", async () => {
    const id = await addCocktail();
    const send = async (source: UnderlyingDefaultSource<Uint8Array>) => {
      const headers = headersFor({});
      headers.set("content-type", "multipart/form-data; boundary=x");
      const init = { method: "POST", headers, body: new ReadableStream(source), duplex: "half" };
      const request = new Request(photosUrl(id), init as RequestInit);
      const res = await reply(await handleUploadPhoto(request, { cocktailId: id }, { uploadIdleTimeoutMs: 50 }));
      return [res.status, res.body.error.details.reason];
    };
    expect(await send({ pull: () => new Promise<void>(() => {}) })).toEqual([400, "upload_timeout"]);
    expect(await send({ pull: (controller) => controller.error(new Error("reset")) })).toEqual([400, "upload_aborted"]);
    expect(getInFlightUploadCount()).toBe(0);
  });

  it.each([
    ["a valid override outside APP_ENV=test", "development", "50"],
    ["an out-of-range override under APP_ENV=test", "test", "49"],
  ])("keeps the 15 s idle limit for %s", async (_name, appEnv, override) => {
    const id = await addCocktail();
    vi.stubEnv("APP_ENV", appEnv);
    vi.stubEnv("TEST_PHOTO_UPLOAD_IDLE_TIMEOUT_MS", override);
    resetEnvForTest();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    let pending: ReturnType<typeof reply> | undefined;
    try {
      const headers = headersFor({});
      headers.set("content-type", "multipart/form-data; boundary=x");
      const stream = new ReadableStream<Uint8Array>({ start: (controller) => void (body = controller) });
      const init = { method: "POST", headers, body: stream, duplex: "half" };
      const armed = vi.spyOn(globalThis, "setTimeout");
      pending = handleUploadPhoto(new Request(photosUrl(id), init as RequestInit), { cocktailId: id }).then(reply);
      await vi.waitFor(() => expect(armed.mock.calls.map(([, ms]) => ms)).toContain(15_000));
      body.error(new Error("reset"));
      expect((await pending).body.error.details.reason).toBe("upload_aborted");
    } finally {
      body.error(new Error("reset"));
      await pending?.catch(() => {});
      vi.stubEnv("APP_ENV", "test");
      vi.stubEnv("TEST_PHOTO_UPLOAD_IDLE_TIMEOUT_MS", undefined);
      resetEnvForTest();
    }
  });

  /** Holds every upload that reaches the pipeline until `release` is called. */
  function heldUploads() {
    const release = gate();
    const state = { entered: 0 };
    const deps: Partial<PhotoServiceDeps> = {
      processAndUploadCocktailPhoto: async (...args) => {
        state.entered += 1;
        await release.opened;
        return processAndUploadCocktailPhoto(...args);
      },
    };
    return { state, deps, release: release.open };
  }

  /** An upload whose body records whether anything read it. */
  async function unreadUpload(cocktailId: string, caller: Caller) {
    const headers = headersFor(caller);
    headers.set("content-type", "multipart/form-data; boundary=x");
    let pulled = false;
    const body = new ReadableStream<Uint8Array>(
      { pull: (controller) => ((pulled = true), controller.close()) },
      { highWaterMark: 0 },
    );
    const init = { method: "POST", headers, body, duplex: "half" };
    const request = new Request(photosUrl(cocktailId), init as RequestInit);
    const res = await reply(await handleUploadPhoto(request, { cocktailId }));
    return { res, pulled };
  }

  const busy = (res: Awaited<ReturnType<typeof reply>>) => [
    res.status,
    res.headers.get("retry-after"),
    res.body.error?.details.reason,
  ];
  const BUSY = [503, "5", "photo_upload_busy"];

  it("caps one actor's uploads without blocking another actor, then caps everyone", async () => {
    expect([MAX_IN_FLIGHT_UPLOADS_PER_ACTOR, MAX_IN_FLIGHT_UPLOADS]).toEqual([2, 4]);
    const id = await addCocktail();
    const first = { authorization: await bearer("write") };
    const second = {};
    const third = { authorization: await bearer("write") };
    const { state, deps, release } = heldUploads();
    const held: ReturnType<typeof upload>[] = [];
    const hold = async (caller: Caller) => {
      held.push(upload(id, {}, { ...caller, deps }));
      await vi.waitFor(() => expect(state.entered).toBe(held.length));
    };
    try {
      await hold(first);
      await hold(first);
      const refused = await unreadUpload(id, first);
      expect(busy(refused.res)).toEqual(BUSY);
      expect(refused.pulled).toBe(false);

      await hold(second);
      await hold(second);
      // The fifth comes from an actor holding nothing, so only the global cap can refuse it.
      const full = await unreadUpload(id, third);
      expect(busy(full.res)).toEqual(BUSY);
      expect(full.pulled).toBe(false);
      expect([getInFlightUploadCount(), getInFlightUploadActorCount()]).toEqual([4, 2]);
    } finally {
      release();
      await Promise.all(held);
    }
    expect((await Promise.all(held)).map((res) => res.status)).toEqual([201, 201, 201, 201]);
    expect([getInFlightUploadCount(), getInFlightUploadActorCount()]).toEqual([0, 0]);
  });

  it("passes the request ID to the pipeline, which logs it when storage fails", async () => {
    const id = await addCocktail();
    const process = vi.fn(processAndUploadCocktailPhoto);
    const res = await upload(id, {}, { deps: { processAndUploadCocktailPhoto: process } });
    expect(res.status).toBe(201);
    expect(process.mock.calls[0]![3]).toEqual({ requestId: res.headers.get("x-request-id") });
  });

  it("frees an actor's slots after success and failure", async () => {
    const id = await addCocktail();
    const failing: Partial<PhotoServiceDeps> = {
      processAndUploadCocktailPhoto: async () => {
        throw new Error("pipeline down");
      },
    };
    const invalidFile = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>");
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Each round is more uploads than one actor may hold, so a leaked slot would answer 503.
    for (let round = 0; round <= MAX_IN_FLIGHT_UPLOADS_PER_ACTOR; round += 1) {
      resetRateLimitStateForTest();
      expect((await upload(id, {}, { deps: failing })).status).toBe(500);
      expect((await upload(id, {}, { file: invalidFile })).status).toBe(415);
      expect((await upload(id, { isHero: "yes" })).status).toBe(422);
      expect((await upload(id)).status).toBe(201);
    }
    expect([getInFlightUploadCount(), getInFlightUploadActorCount()]).toEqual([0, 0]);
  });

  it("replays by Idempotency-Key and rejects a changed payload", async () => {
    const id = await addCocktail();
    const headers = { "idempotency-key": "upload-1" };
    const first = await upload(id, { altText: "one" }, { headers });
    const process = vi.fn();
    const again = await upload(id, { altText: "one" }, { headers, deps: { processAndUploadCocktailPhoto: process } });
    expect([again.status, again.body]).toEqual([201, first.body]);
    expect(process).not.toHaveBeenCalled();
    expect((await upload(id, { altText: "two" }, { headers })).code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(await rows(id)).toHaveLength(1);
    expect(await blobKeys()).toHaveLength(3);
  });

  it("discards the losing upload of a concurrent duplicate", async () => {
    const id = await addCocktail();
    const headers = { "idempotency-key": "upload-race" };
    const both = gate();
    let entered = 0;
    const deps: Partial<PhotoServiceDeps> = {
      processAndUploadCocktailPhoto: async (...args) => {
        if (++entered === 2) both.open();
        await both.opened;
        return processAndUploadCocktailPhoto(...args);
      },
    };
    const [a, b] = await Promise.all([upload(id, {}, { headers, deps }), upload(id, {}, { headers, deps })]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body).toEqual(b.body);
    expect(await rows(id)).toHaveLength(1);
    expect(await blobKeys()).toHaveLength(3);
  });
});

describe("unknown commit outcome", () => {
  const lost = () => new Error("Connection terminated unexpectedly");

  /** Lets the upload's COMMIT succeed but loses its acknowledgement. */
  function loseCommitAck(failCheck: boolean) {
    const original = pg.Client.prototype.query as (...args: unknown[]) => Promise<unknown>;
    const state = { armed: false, lost: false };
    vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const [query] = args;
      const text = typeof query === "string" ? query : (query as { text: string }).text;
      if (state.armed && !state.lost && /^commit/i.test(text)) {
        state.lost = true;
        return original.apply(this, args).then(() => Promise.reject(lost()));
      }
      if (failCheck && state.lost && /for update/i.test(text)) return Promise.reject(lost());
      return original.apply(this, args);
    } as never);
    const deps: Partial<PhotoServiceDeps> = {
      processAndUploadCocktailPhoto: async (...args) => {
        const result = await processAndUploadCocktailPhoto(...args);
        state.armed = true;
        return result;
      },
    };
    return { state, deps };
  }

  it.each([
    ["the commit check also fails", true],
    ["the commit check finds the row", false],
  ])("keeps a committed photo's blobs when %s", async (_name, failCheck) => {
    const id = await addCocktail();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { state, deps } = loseCommitAck(failCheck);
    const res = await upload(id, {}, { deps });
    expect(state.lost).toBe(true);
    expect(res.status).toBe(503);
    vi.restoreAllMocks();
    expect(await rows(id)).toHaveLength(1);
    expect(await blobKeys()).toHaveLength(3);
  });
});

it("replays a same-key retry that finds the gallery just filled", async () => {
  const id = await addCocktail();
  for (let i = 0; i < 19; i++) await seedPhoto(id, i === 0, i);
  const headers = { "idempotency-key": "last-place" };
  const original = pg.Pool.prototype.query as (...args: unknown[]) => unknown;
  let winner: Awaited<ReturnType<typeof upload>> | undefined;
  let intercepted = false;
  // The first gallery count waits for a whole same-key upload, so it sees 20 after a missed lookup.
  vi.spyOn(pg.Pool.prototype, "query").mockImplementation(function (this: pg.Pool, ...args: unknown[]) {
    const text = (args[0] as { text?: string }).text ?? "";
    if (intercepted || !/count\("cocktail_photos"\."id"\)/.test(text)) return original.apply(this, args);
    intercepted = true;
    return upload(id, {}, { headers }).then((res) => {
      winner = res;
      return original.apply(this, args);
    });
  } as never);
  const retry = await upload(id, {}, { headers });
  expect(winner?.status).toBe(201);
  expect([retry.status, retry.body]).toEqual([201, winner!.body]);
  expect(await rows(id)).toHaveLength(20);
});

// --- T23 -------------------------------------------------------------------

describe("T23 gallery cap", () => {
  it("lets exactly one of three concurrent uploads take the 20th place", async () => {
    const id = await addCocktail();
    for (let i = 0; i < 19; i++) await seedPhoto(id, i === 0, i);
    // All three pass the pre-check before any of them commits.
    const all = gate();
    let entered = 0;
    const deps: Partial<PhotoServiceDeps> = {
      processAndUploadCocktailPhoto: async (...args) => {
        if (++entered === 3) all.open();
        await all.opened;
        return processAndUploadCocktailPhoto(...args);
      },
    };
    // One actor may hold only two upload slots, so the third comes from another.
    const callers = [{}, {}, { authorization: await bearer("write") }];
    const results = await Promise.all(callers.map((caller) => upload(id, {}, { ...caller, deps })));
    expect(results.map((res) => res.status).sort()).toEqual([201, 422, 422]);
    expect(await rows(id)).toHaveLength(20);
    expect(await blobKeys()).toHaveLength(60);

    const process = vi.fn();
    const full = await upload(id, {}, { deps: { processAndUploadCocktailPhoto: process } });
    expect(full.body.error.details.fields[0].message).toBe("Gallery limit of 20 photos reached");
    expect(process).not.toHaveBeenCalled();
  });
});

// --- T24 -------------------------------------------------------------------

describe("T24 patch and reorder", () => {
  it("swaps the Hero, edits altText and refuses the forbidden changes", async () => {
    const id = await addCocktail();
    const hero = await seedPhoto(id, true, 0);
    const other = await seedPhoto(id, false, 1);

    const swapped = await patch(id, other, { isHero: true, altText: " Coupe " });
    expect(swapped.status).toBe(200);
    expect(swapped.body).toMatchObject({ id: other, isHero: true, altText: "Coupe", displayOrder: 1 });
    expect((await rows(id)).map((row) => row.isHero)).toEqual([false, true]);
    expect((await patch(id, hero, { isHero: false })).status).toBe(200);
    expect((await patch(id, other, { altText: "  " })).body).toMatchObject({ altText: null, isHero: true });

    for (const body of [{ isHero: false }, { displayOrder: 1 }, {}, { altText: "a".repeat(201) }, { isHero: "true" }]) {
      expect((await patch(id, other, body)).code).toBe("VALIDATION_ERROR");
    }
    expect((await patch(id, other, { displayOrder: 1 })).body.error.details.fields[0].field).toBe("displayOrder");
    expect((await rows(id)).map((row) => [row.isHero, row.displayOrder])).toEqual([
      [false, 0],
      [true, 1],
    ]);
    expect((await patch(id, uuidv7(), { isHero: true })).status).toBe(404);
    expect((await patch(uuidv7(), other, { isHero: true })).status).toBe(404);
    expect((await patch(id, "nope", { isHero: true })).code).toBe("BAD_REQUEST");
  });

  it("reorders an exact permutation only", async () => {
    const id = await addCocktail();
    const a = await seedPhoto(id, true, 0);
    const b = await seedPhoto(id, false, 4);
    const c = await seedPhoto(id, false, 9);

    const res = await reorder(id, { photoIds: [c, a, b] });
    expect(res.status).toBe(200);
    expect(res.body.cocktailId).toBe(id);
    expect(res.body.photos.map((photo: { id: string }) => photo.id)).toEqual([c, a, b]);
    expect((await rows(id)).map((row) => [row.id, row.displayOrder, row.isHero])).toEqual([
      [c, 0, false],
      [a, 1, true],
      [b, 2, false],
    ]);
    for (const photoIds of [[a, b], [a, b, b], [a, b, uuidv7()], [a, b, c, uuidv7()], [a, b, c, c]]) {
      expect((await reorder(id, { photoIds })).code).toBe("VALIDATION_ERROR");
    }
    expect((await reorder(uuidv7(), { photoIds: [] })).status).toBe(404);
  });
});

// --- T25 -------------------------------------------------------------------

describe("T25 Hero auto-promotion", () => {
  it("promotes by display order, then empties the gallery", async () => {
    const id = await addCocktail();
    const p0 = await seedPhoto(id, true, 0);
    const p1 = await seedPhoto(id, false, 2);
    const p2 = await seedPhoto(id, false, 1);

    const first = await remove(id, p0);
    expect([first.status, first.body]).toEqual([
      200,
      { deletedPhotoId: p0, promotedHeroPhotoId: p2, remainingPhotoCount: 2 },
    ]);
    await vi.waitFor(async () => expect(await blobKeys()).toHaveLength(6));
    expect((await remove(id, p2)).body).toEqual({
      deletedPhotoId: p2,
      promotedHeroPhotoId: p1,
      remainingPhotoCount: 1,
    });
    expect((await remove(id, p1)).body).toEqual({
      deletedPhotoId: p1,
      promotedHeroPhotoId: null,
      remainingPhotoCount: 0,
    });
    expect((await remove(id, p1)).status).toBe(404);
    await drainMediaDeletionOutbox();
    await vi.waitFor(async () => expect(await blobKeys()).toEqual([]));
  });

  it("enqueues the three keys and keeps the Hero when a non-Hero is deleted", async () => {
    const id = await addCocktail();
    const hero = await seedPhoto(id, true, 0);
    const other = await seedPhoto(id, false, 1);
    // A failing store leaves the outbox rows in place and must not fail the delete.
    vi.spyOn(getMediaBlobStore(), "delete").mockRejectedValue(new Error("R2 down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await remove(id, other);
    expect([res.status, res.body.promotedHeroPhotoId, res.body.remainingPhotoCount]).toEqual([200, null, 1]);
    expect(await outboxKeys()).toEqual(
      ["detail", "display", "thumb"].map((variant) => `cocktails/${id}/${other}/${variant}.webp`),
    );
    expect((await rows(id)).map((row) => [row.id, row.isHero])).toEqual([[hero, true]]);
    await vi.waitFor(async () => {
      const pending = await getDb().select().from(schema.mediaDeletionOutbox);
      expect(pending.every((row) => row.attempts > 0)).toBe(true);
    });
  });
});

// --- T26 -------------------------------------------------------------------

describe("T26 concurrent gallery writes", () => {
  it("keeps exactly one Hero at every commit boundary", async () => {
    // Fails any commit that would leave a non-empty gallery without exactly one Hero.
    await getDb().execute(sql`
      CREATE FUNCTION one_hero() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE target uuid := COALESCE(NEW.cocktail_id, OLD.cocktail_id);
      BEGIN
        IF (SELECT count(*) > 0 AND count(*) FILTER (WHERE is_hero) <> 1
            FROM cocktail_photos WHERE cocktail_id = target) THEN
          RAISE EXCEPTION 'hero invariant violated';
        END IF;
        RETURN NULL;
      END $$`);
    const id = await addCocktail();
    let hero = await seedPhoto(id, true, 0);
    await seedPhoto(id, false, 1);
    await getDb().execute(sql`
      CREATE CONSTRAINT TRIGGER one_hero AFTER INSERT OR UPDATE OR DELETE ON cocktail_photos
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION one_hero()`);
    try {
      for (let round = 0; round < 4; round++) {
        resetRateLimitStateForTest();
        const other = (await rows(id)).find((row) => row.id !== hero)!.id;
        const results = await Promise.all([
          remove(id, hero),
          patch(id, other, { isHero: true }),
          upload(id, { isHero: "true", displayOrder: "0" }),
          upload(id, { displayOrder: "0" }),
        ]);
        expect(results.map((res) => res.status)).toEqual([200, 200, 201, 201]);
        const after = await rows(id);
        expect(after.filter((row) => row.isHero)).toHaveLength(1);
        expect(new Set(after.map((row) => row.displayOrder)).size).toBe(after.length);
        hero = after.find((row) => row.isHero)!.id;
      }
      const ids = (await rows(id)).map((row) => row.id);
      const mixed = await Promise.all([reorder(id, { photoIds: [...ids].reverse() }), remove(id, hero)]);
      expect(mixed[1].status).toBe(200);
      expect([200, 422]).toContain(mixed[0].status);
      expect((await rows(id)).filter((row) => row.isHero)).toHaveLength(1);
    } finally {
      await getDb().execute(sql`DROP FUNCTION one_hero() CASCADE`);
    }
  });
});

// --- Authorization and OpenAPI ----------------------------------------------

describe("authorization and limits", () => {
  it("admits only Co-Hosts and write tokens on all four routes", async () => {
    const id = await addCocktail();
    const photo = await seedPhoto(id, true, 0);
    const [policy] = await getDb().select().from(schema.guestAccessPolicy);
    const iat = Math.floor(Date.now() / 1000);
    const guest = `hb_guest_pass=${signGuestPassToken({ v: 1, ep: policy!.accessEpoch, iat, exp: iat + 3600, src: "code" })}`;
    const read = await bearer("read");
    const callers: [Caller, number, string][] = [
      [{ cookie: "" }, 401, "AUTH_REQUIRED"],
      [{ cookie: guest }, 403, "FORBIDDEN_COHOST_REQUIRED"],
      [{ authorization: read }, 403, "API_TOKEN_INSUFFICIENT_SCOPE"],
      [{ headers: { origin: "http://evil.example" } }, 400, "BAD_REQUEST"],
    ];
    for (const [caller, status, code] of callers) {
      for (const res of [
        await upload("nope", {}, caller),
        await patch("nope", "nope", { isHero: true }, caller),
        await reorder("nope", { photoIds: [] }, caller),
        await remove("nope", "nope", caller),
      ]) {
        expect([res.status, res.code]).toEqual([status, code]);
      }
    }
    const write = await bearer("write");
    const res = await patch(id, photo, { altText: "by script" }, { authorization: write });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-limit")).toBeTruthy();
  });

  it("charges the photo_upload bucket for uploads", async () => {
    const id = await addCocktail();
    const deps = { processAndUploadCocktailPhoto: vi.fn() };
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await upload(id, { isHero: "x" }, { deps })).status);
    expect(statuses).toEqual([...Array(10).fill(422), 429]);
  });
});

describe("upload response headers", () => {
  it("replaces a client request id and adds HSTS in production", async () => {
    vi.stubEnv("APP_ENV", "production");
    try {
      const headers = { "x-request-id": "req_chosen_by_client" };
      const res = await upload("nope", {}, { headers });
      expect(res.headers.get("x-request-id")).toMatch(/^req_[0-9a-f]{32}$/);
      expect(res.body.error.requestId).toBe(res.headers.get("x-request-id"));
      expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
    } finally {
      vi.stubEnv("APP_ENV", "test");
    }
  });
});

describe("OpenAPI single-owner boundary", () => {
  it("registers exactly the four photo operations on three paths", () => {
    const paths = buildOpenApiDocument().paths!;
    const base = "/api/v1/cocktails/{cocktailId}/photos";
    const photoPaths = Object.keys(paths).filter((name) => name.startsWith(base));
    expect(photoPaths.sort()).toEqual([base, `${base}/order`, `${base}/{photoId}`]);
    expect(Object.keys(paths[base]!)).toEqual(["post"]);
    expect(Object.keys(paths[`${base}/order`]!)).toEqual(["put"]);
    expect(Object.keys(paths[`${base}/{photoId}`]!).sort()).toEqual(["delete", "patch"]);
    expect(paths[base]!.post!).toHaveProperty(["requestBody", "content", "multipart/form-data"]);
    expect(Object.keys(paths[base]!.post!.responses!)).toEqual(
      expect.arrayContaining(["201", "413", "415", "422", "429", "503"]),
    );
    const bodySchema = (path: string, method: "post" | "patch", type: string) =>
      (paths[path]![method]!.requestBody as { content: Record<string, { schema: object }> }).content[type]!.schema;
    expect(bodySchema(`${base}/{photoId}`, "patch", "application/json")).toMatchObject({
      minProperties: 1,
      properties: { altText: { maxLength: 200 } },
    });
    expect(bodySchema(base, "post", "multipart/form-data")).toMatchObject({
      properties: { displayOrder: { maximum: 2_000_000_000 }, altText: { maxLength: 200 } },
    });
  });
});

// --- Built standalone server -----------------------------------------------

/** A valid JPEG of exactly `bytes` bytes, padded with comment segments. */
async function jpegOfSize(bytes: number): Promise<Buffer> {
  const base = await sharp(image).jpeg().toBuffer();
  const segments: Buffer[] = [];
  let remaining = bytes - base.length;
  while (remaining > 0) {
    // A segment is at least 4 bytes, so never leave fewer than that for the last one.
    const size = remaining > 65_537 ? Math.min(65_537, remaining - 4) : remaining;
    const segment = Buffer.alloc(size);
    segment.writeUInt16BE(0xfffe, 0);
    segment.writeUInt16BE(size - 2, 2);
    segments.push(segment);
    remaining -= size;
  }
  return Buffer.concat([base.subarray(0, 2), ...segments, base.subarray(2)]);
}

/** A port that was free a moment ago, so parallel worktrees do not reach each other's server. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// Needs `npm run build` first: only the real server runs Next's proxy and body handling.
describe("RES-1: photo upload on the built standalone server", () => {
  let origin: string;
  const serverPath = path.resolve(".next/standalone/server.js");
  let server: ChildProcess | undefined;
  let output = "";

  beforeAll(async () => {
    if (!existsSync(serverPath)) throw new Error("Run `npm run build` before this test.");
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        NODE_ENV: "production",
        PORT: String(port),
        HOSTNAME: "127.0.0.1",
        APP_ORIGIN: origin,
        // The host's prebuilt sharp cannot decode HEIC.
        SKIP_STARTUP_CHECKS: "true",
        TEST_PHOTO_UPLOAD_IDLE_TIMEOUT_MS: "500",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout!.on("data", (chunk) => (output += chunk));
    server.stderr!.on("data", (chunk) => (output += chunk));
    await vi.waitFor(
      async () => {
        const assertAlive = () => {
          if (server!.exitCode !== null || server!.signalCode !== null) {
            throw new Error(`server on port ${port} exited before readiness: ${output}`);
          }
        };
        assertAlive();
        await fetch(`${origin}/api/health`);
        // An answer may come from another process that took the port while ours was still failing.
        if (!output.includes("Ready in")) throw new Error(`server on port ${port} is not ready: ${output}`);
        assertAlive();
      },
      { timeout: 30_000, interval: 200 },
    );
  }, 40_000);

  afterAll(async () => {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const exited = new Promise((resolve) => server!.once("exit", resolve));
    const force = setTimeout(() => server!.kill("SIGKILL"), 10_000);
    server.kill("SIGTERM");
    await exited;
    clearTimeout(force);
  }, 20_000);

  const send = async (cocktailId: string, file: Buffer) => {
    const form = new FormData();
    form.set("file", new File([new Uint8Array(file)], "photo.jpg", { type: "image/jpeg" }));
    const response = await fetch(`${origin}/api/v1/cocktails/${cocktailId}/photos`, {
      method: "POST",
      headers: { cookie: hostCookie, origin, "x-request-id": "req_chosen_by_client" },
      body: form,
    });
    return { response, body: await response.json() };
  };

  const expectSecurityHeaders = (headers: Headers) => {
    expect(headers.get("x-request-id")).toMatch(/^req_[0-9a-f]{32}$/);
    expect(headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  };

  /** Declares a 10 MB body, sends a few bytes and never finishes. */
  function stall(cocktailId: string, headers: Record<string, string>) {
    return new Promise<{ status: number; code: string; reason?: string; ms: number }>((resolve, reject) => {
      const started = Date.now();
      const request = http.request(`${origin}/api/v1/cocktails/${cocktailId}/photos`, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "multipart/form-data; boundary=x",
          "content-length": "10000000",
        },
      });
      const giveUp = setTimeout(() => request.destroy(new Error(`no response: ${output}`)), 25_000);
      request.on("error", reject);
      request.on("response", (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => {
          clearTimeout(giveUp);
          request.destroy();
          const { error } = JSON.parse(text);
          resolve({ status: response.statusCode!, code: error.code, reason: error.details?.reason, ms: Date.now() - started });
        });
      });
      request.write("--x\r\n");
    });
  }

  it("accepts a file of exactly 10,485,760 bytes and sets the security headers", async () => {
    const id = await addCocktail();
    const file = await jpegOfSize(10_485_760);
    expect(file.length).toBe(10_485_760);
    const { response, body } = await send(id, file);
    expect([response.status, body.error]).toEqual([201, undefined]);
    expectSecurityHeaders(response.headers);
    expect(await rows(id)).toHaveLength(1);
  });

  it("answers 413 to a file one byte over", async () => {
    const id = await addCocktail();
    const { response, body } = await send(id, await jpegOfSize(10_485_761));
    expect([response.status, body.error.code]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
    expectSecurityHeaders(response.headers);
    expect(body.error.requestId).toBe(response.headers.get("x-request-id"));
  });

  it("refuses a stalled unauthenticated upload without waiting for the body", async () => {
    const res = await stall(uuidv7(), {});
    expect([res.status, res.code]).toEqual([401, "AUTH_REQUIRED"]);
    expect(res.ms).toBeLessThan(5_000);
  });

  it("times out a stalled authenticated upload after the idle limit", async () => {
    const res = await stall(await addCocktail(), { cookie: hostCookie, origin });
    expect([res.status, res.code, res.reason]).toEqual([400, "BAD_REQUEST", "upload_timeout"]);
    // The server runs with a 500 ms idle limit; the production default stays pinned here.
    expect(UPLOAD_IDLE_TIMEOUT_MS).toBe(15_000);
    expect(res.ms).toBeGreaterThanOrEqual(400);
    expect(res.ms).toBeLessThan(5_000);
  });

  it("keeps the proxy on every other path", async () => {
    for (const url of ["/api/health", `/api/v1/cocktails/${uuidv7()}/photos/order`]) {
      const response = await fetch(`${origin}${url}`);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });
});
