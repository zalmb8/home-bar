// VER-003 T14-T16 and T27-T29 (STR-015) on PostgreSQL 18 and the local filesystem media store.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { S3Client } from "@aws-sdk/client-s3";
import { eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { closeDb, type DbExecutor } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { DRAIN_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS } from "@/instrumentation";
import {
  getMediaBlobStore,
  assertValidMediaKey,
  LocalFsMediaBlobStore,
  R2MediaBlobStore,
  resetMediaBlobStoreForTest,
  type MediaBlobStore,
} from "@/lib/media/blob-store";
import {
  AVATAR_CHECK_TIMEOUT_MS,
  AVATAR_DELETE_TIMEOUT_MS,
  computeNextRetryAt,
  checkStoredAvatar,
  drainMediaDeletionOutbox,
  enqueueMediaDeletions,
  OUTBOX_SHUTDOWN_SETTLE_MS,
  OUTBOX_SHUTDOWN_WAIT_MS,
  reconcileOrphanMediaBlobs,
  resetMediaOutboxDrainForTest,
  startOrphanMediaSweeper,
  startOutboxRetrySweeper,
  stopMediaOutboxDrain,
  triggerOutboxDrain,
} from "@/modules/media/outbox";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const { cocktailPhotos, cocktails, mediaDeletionOutbox, userProfiles } = schema;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Stands in for the production store deadlines, so the hung-storage tests do not wait them out. */
const SHORT_TIMEOUT_MS = 200;
/** Timers and the wall clock can disagree by a few milliseconds. */
const TIMER_SLACK_MS = 20;

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;
let mediaDir: string;
let store: LocalFsMediaBlobStore;

beforeAll(async () => {
  database = await createMigratedDb("ver003_outbox");
  pool = new pg.Pool({ connectionString: database.url, max: 4 });
  db = drizzle(pool, { schema });
  mediaDir = await mkdtemp(path.join(tmpdir(), "homebar-outbox-"));
  Object.assign(process.env, {
    APP_ENV: "test",
    APP_ORIGIN: "http://127.0.0.1:3000",
    APP_SIGNING_SECRET: "11".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    DATABASE_URL: database.url,
    MEDIA_STORE_MODE: "local",
    LOCAL_MEDIA_DIR: mediaDir,
  });
  resetEnvForTest();
  resetMediaBlobStoreForTest();
  await closeDb();
});

beforeEach(async () => {
  await db.delete(mediaDeletionOutbox);
  await db.delete(cocktailPhotos);
  await db.delete(cocktails);
  await db.delete(userProfiles);
  await rm(mediaDir, { recursive: true, force: true });
  store = new LocalFsMediaBlobStore({ localMediaDir: mediaDir });
});

afterAll(async () => {
  try {
    await closeDb();
    await pool?.end();
  } finally {
    await database?.drop();
    if (mediaDir) await rm(mediaDir, { recursive: true, force: true });
  }
});

const photoKey = () => `cocktails/${randomUUID()}/${randomUUID()}/thumb.webp`;
const avatarKey = (userId: string, hash = randomBytes(8).toString("hex")) => `avatars/${userId}/${hash}.webp`;

async function blob(key: string, ageMs = 0): Promise<string> {
  await store.put({ key, body: Buffer.from("webp"), contentType: "image/webp" });
  if (ageMs > 0) {
    const then = new Date(Date.now() - ageMs);
    await utimes(path.join(mediaDir, key), then, then);
  }
  return key;
}

async function exists(key: string): Promise<boolean> {
  const found = await store.getStream(key);
  found?.stream.destroy();
  return found !== null;
}

const rows = () => db.select().from(mediaDeletionOutbox).orderBy(mediaDeletionOutbox.objectKey);
const enqueue = (...keys: string[]) => db.transaction((tx) => enqueueMediaDeletions(tx, keys));

async function profile(avatarHash16: string | null, id: string = randomUUID()): Promise<string> {
  await db.insert(userProfiles).values({ id, googleSub: randomUUID(), displayName: "Guest", avatarHash16 });
  return id;
}

const setAvatar = (userId: string, avatarHash16: string) =>
  db.update(userProfiles).set({ avatarHash16 }).where(eq(userProfiles.id, userId));

/** The real local store with one method replaced. */
function storeWith(overrides: Partial<MediaBlobStore>): MediaBlobStore {
  return {
    put: (input) => store.put(input),
    getStream: (key, opts) => store.getStream(key, opts),
    delete: (key, opts) => store.delete(key, opts),
    listPrefix: (prefix, opts) => store.listPrefix(prefix, opts),
    ...overrides,
  };
}

/** A cocktail photo in the catalog, so the sweep sees a referenced key under `cocktails/`. */
async function referencedPhoto(): Promise<string> {
  const cocktailId = randomUUID();
  const photoId = randomUUID();
  await db.insert(cocktails).values({ id: cocktailId, name: `Daiquiri ${cocktailId}`, preparationSteps: ["Shake"] });
  await db.insert(cocktailPhotos).values({
    id: photoId,
    cocktailId,
    isHero: true,
    displayOrder: 0,
    thumbWidth: 1,
    thumbHeight: 1,
    thumbByteSize: 1,
    detailWidth: 1,
    detailHeight: 1,
    detailByteSize: 1,
    displayWidth: 1,
    displayHeight: 1,
    displayByteSize: 1,
  });
  return blob(`cocktails/${cocktailId}/${photoId}/thumb.webp`);
}

const failingStore = (message = "503 Service Unavailable") =>
  storeWith({ delete: vi.fn(async () => Promise.reject(new Error(message))) });

describe("T14 transactional enqueue", () => {
  it("leaves no rows after a rollback and deduplicates on commit, then drains", async () => {
    const [first, second] = [await blob(photoKey()), await blob(photoKey())];

    await expect(
      db.transaction(async (tx) => {
        await enqueueMediaDeletions(tx, [first, second, first]);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await rows()).toHaveLength(0);

    const before = Date.now();
    await enqueue(first, ` ${second} `, first, "", "  ");
    const pending = await rows();
    expect(pending.map((row) => row.objectKey)).toEqual([first, second].sort());
    for (const row of pending) {
      expect(row).toMatchObject({ attempts: 0, lastError: null });
      expect(row.id[14]).toBe("7");
      expect(row.nextRetryAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(row.nextRetryAt.getTime()).toBeLessThanOrEqual(Date.now());
    }

    triggerOutboxDrain();
    triggerOutboxDrain();
    triggerOutboxDrain();
    await vi.waitFor(async () => expect(await rows()).toHaveLength(0), { timeout: 5_000 });
    expect(await exists(first)).toBe(false);
    expect(await exists(second)).toBe(false);
  });

  it("follows a full batch with another pass and picks up work queued meanwhile", async () => {
    await enqueue(...Array.from({ length: 120 }, photoKey));
    triggerOutboxDrain();
    await vi.waitFor(async () => expect(await rows()).toHaveLength(0), { timeout: 10_000 });
  });

  it("coalesces triggers made while a pass is in flight into one follow-up pass", async () => {
    const [first, second] = [await blob(photoKey()), await blob(photoKey())];
    const shared = getMediaBlobStore();
    const original = shared.delete.bind(shared);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let active = 0;
    let maxActive = 0;
    const remove = vi.spyOn(shared, "delete").mockImplementation(async (key, opts) => {
      maxActive = Math.max(maxActive, ++active);
      try {
        await gate;
        await original(key, opts);
      } finally {
        active -= 1;
      }
    });
    try {
      await enqueue(first);
      triggerOutboxDrain();
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));

      // Queued after the first pass read its batch, so only a rerun can reach it.
      await enqueue(second);
      triggerOutboxDrain();
      triggerOutboxDrain();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(remove).toHaveBeenCalledTimes(1);

      release();
      await vi.waitFor(async () => expect(await rows()).toHaveLength(0), { timeout: 5_000 });
      expect(remove.mock.calls.map(([key]) => key)).toEqual([first, second]);
      expect(maxActive).toBe(1);
    } finally {
      release();
      remove.mockRestore();
    }
  });

  it.each(["../secret", "secret/a.webp", "cocktails/", "cocktails/../avatars/x", "avatars/abc/def.webp"])(
    "rejects %s before any insert",
    async (bad) => {
      await db.transaction(async (tx) => {
        await expect(enqueueMediaDeletions(tx, [photoKey(), bad])).rejects.toThrow("invalid media key");
      });
      expect(await rows()).toHaveLength(0);
    },
  );

  it("is a no-op for an empty list", async () => {
    const tx = { insert: vi.fn() };
    await enqueueMediaDeletions(tx as never, ["", "  "]);
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it("treats an already absent blob as deleted", async () => {
    await enqueue(photoKey());
    expect(await drainMediaDeletionOutbox({ db, blobStore: store })).toEqual({ processed: 1, deleted: 1, failed: 0 });
    expect(await rows()).toHaveLength(0);
  });
});

describe("T15 retry with backoff", () => {
  it("doubles from 30s and caps at one hour", () => {
    const now = new Date("2026-12-23T00:00:00Z");
    const delays = [0, 1, 2, 3, 4, 5, 6, 7, 8, 50].map(
      (attempts) => (computeNextRetryAt(attempts, now).getTime() - now.getTime()) / 1_000,
    );
    expect(delays).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]);
  });

  it("keeps the row with a classified error, skips it until due, then clears it", async () => {
    const key = await blob(photoKey());
    await enqueue(key);
    const now = new Date();
    const broken = failingStore("503 SlowDown");

    expect(await drainMediaDeletionOutbox({ db, blobStore: broken, now })).toEqual({
      processed: 1,
      deleted: 0,
      failed: 1,
    });
    const [row] = await rows();
    expect(row!.attempts).toBe(1);
    expect(row!.nextRetryAt.getTime()).toBe(now.getTime() + 30_000);
    expect(row!.lastError).toBe("media operation failed");

    const early = new Date(now.getTime() + 10_000);
    expect(await drainMediaDeletionOutbox({ db, blobStore: store, now: early })).toMatchObject({ processed: 0 });
    expect(await exists(key)).toBe(true);

    const due = new Date(now.getTime() + 31_000);
    expect(await drainMediaDeletionOutbox({ db, blobStore: store, now: due })).toMatchObject({ deleted: 1 });
    expect(await exists(key)).toBe(false);
    expect(await rows()).toHaveLength(0);
  });

  it("keeps SQL and bound parameters out of last_error and stderr", async () => {
    const userId = await profile(null);
    await enqueue(await blob(avatarKey(userId), HOUR));
    const badQuery = () => db.execute(sql`SELECT * FROM no_such_table WHERE x = ${"bound-secret"}`);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The avatar row's transaction fails with a real DrizzleQueryError, which lands in last_error.
      const failingTx = {
        select: db.select.bind(db),
        update: db.update.bind(db),
        transaction: badQuery,
      } as unknown as DbExecutor;
      expect(await drainMediaDeletionOutbox({ db: failingTx, blobStore: store })).toMatchObject({ failed: 1 });
      expect((await rows())[0]!.lastError).toBe("database query failed (42P01)");

      // A failure of the drain itself reaches the sweeper's log.
      const stop = startOutboxRetrySweeper({
        intervalMs: 10,
        db: countingDb(badQuery as unknown as () => Promise<[]>),
      });
      try {
        await vi.waitFor(() => expect(errors).toHaveBeenCalled());
      } finally {
        stop();
      }
      const logged = errors.mock.calls.flat().join("\n");
      expect(logged).toContain("database query failed (42P01)");
      for (const leaked of ["Failed query", "params:", "bound-secret", "no_such_table"]) {
        expect(logged).not.toContain(leaked);
      }
    } finally {
      errors.mockRestore();
    }
  });

  const leakyUser = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const leakyHost = "my-bucket.abc123.r2.cloudflarestorage.com";
  const leakyAvatar = `avatars/${leakyUser}/0123456789abcdef.webp`;
  const leakyMessage = [
    `getaddrinfo ENOTFOUND ${leakyHost}`,
    `PUT https://user:hunter2@${leakyHost}/${leakyAvatar}?X-Amz-Signature=deadbeef`,
    `open '/var/lib/homebar/media/${leakyAvatar}'`,
    "secretAccessKey=topsecret Authorization: Bearer abc.def AKIAIOSFODNN7EXAMPLE",
  ].join(" ");
  const storageError = (fields: object) => Object.assign(new Error(leakyMessage), fields);

  it.each<[string, unknown, string]>([
    ["an unclassified error", new Error(leakyMessage), "media operation failed"],
    ["a thrown string", leakyMessage, "media operation failed"],
    ["nothing", undefined, "media operation failed"],
    [
      "a Node error",
      storageError({ code: "EACCES", path: `/var/lib/homebar/media/${leakyAvatar}`, hostname: leakyHost }),
      "media operation failed (EACCES)",
    ],
    [
      "an S3 error",
      storageError({ name: "SlowDown", Code: "SlowDown", $metadata: { httpStatusCode: 503 } }),
      "media operation failed (SlowDown, HTTP 503)",
    ],
    ["a wrapped PostgreSQL error", storageError({ cause: { code: "57P01" } }), "media operation failed (57P01)"],
    ["a timeout", new DOMException(leakyMessage, "TimeoutError"), "media operation failed (TimeoutError)"],
    ["an abort", new DOMException(leakyMessage, "AbortError"), "media operation failed (AbortError)"],
    [
      "unsafe metadata",
      storageError({
        name: leakyHost,
        code: leakyAvatar,
        Code: leakyUser,
        $metadata: { httpStatusCode: leakyHost },
      }),
      "media operation failed",
    ],
    [
      "identifier-shaped metadata",
      storageError({ name: "abc123", code: "z".repeat(49), Code: "f0123456789abcdef", $metadata: { httpStatusCode: 7 } }),
      "media operation failed (abc123)",
    ],
  ])("keeps only safe codes from %s in last_error and stderr (#147)", async (_label, failure, expected) => {
    await enqueue(await blob(photoKey()));
    const failing = storeWith({ delete: async () => Promise.reject(failure) });
    await drainMediaDeletionOutbox({ db, blobStore: failing });
    expect((await rows())[0]!.lastError).toBe(expected);

    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const listing = storeWith({
        async *listPrefix() {
          throw failure;
        },
      });
      const opts = { requestId: "req-147", blobStore: listing };
      await expect(checkStoredAvatar(leakyUser, "0".repeat(16), opts)).resolves.toBe("check_failed");
      expect(errors.mock.calls).toEqual([
        [JSON.stringify({ event: "media_avatar_check_failed", requestId: "req-147", error: expected })],
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it("continues the batch past a failed row", async () => {
    const bad = await blob(photoKey());
    const good = await blob(photoKey());
    await enqueue(bad, good);
    const flaky = storeWith({
      delete: async (key) => (key === bad ? Promise.reject(new Error("503")) : store.delete(key)),
    });
    expect(await drainMediaDeletionOutbox({ db, blobStore: flaky })).toEqual({ processed: 2, deleted: 1, failed: 1 });
    expect((await rows()).map((row) => row.objectKey)).toEqual([bad]);
  });
});

describe("T16 orphan reconciliation", () => {
  it("keeps referenced and young blobs and deletes old orphans", async () => {
    const cocktailId = randomUUID();
    const photoId = randomUUID();
    await db.insert(cocktails).values({ id: cocktailId, name: "Negroni", preparationSteps: ["Stir"] });
    await db.insert(cocktailPhotos).values({
      id: photoId,
      cocktailId,
      isHero: true,
      displayOrder: 0,
      thumbWidth: 1,
      thumbHeight: 1,
      thumbByteSize: 1,
      detailWidth: 1,
      detailHeight: 1,
      detailByteSize: 1,
      displayWidth: 1,
      displayHeight: 1,
      displayByteSize: 1,
    });
    const hash = randomBytes(8).toString("hex");
    const userId = await profile(hash);
    const referenced: string[] = [];
    // All older than the grace window, so only the reference protects them.
    for (const [variant, age] of [["thumb", 90 * 24 * HOUR], ["detail", 90 * 24 * HOUR], ["display", 90 * 24 * HOUR]] as const) {
      referenced.push(await blob(`cocktails/${cocktailId}/${photoId}/${variant}.webp`, age));
    }
    referenced.push(await blob(avatarKey(userId, hash), 48 * HOUR));
    const young = await blob(photoKey(), 12 * HOUR);
    const almost = await blob(photoKey(), 24 * HOUR - MINUTE);
    const oldPhoto = await blob(photoKey(), 24 * HOUR + MINUTE);
    const oldAvatar = await blob(avatarKey(userId), 30 * HOUR);

    const expected = { scanned: 8, skippedGraceWindow: 2, referenced: 4, errors: 0 };
    expect(await reconcileOrphanMediaBlobs({ blobStore: store, dryRun: true })).toEqual({
      ...expected,
      orphansDeleted: 0,
    });
    expect(await exists(oldPhoto)).toBe(true);

    // Default getReferencedKeys: the real catalog and profile projections.
    expect(await reconcileOrphanMediaBlobs({ blobStore: store })).toEqual({ ...expected, orphansDeleted: 2 });
    for (const key of [...referenced, young, almost]) expect(await exists(key)).toBe(true);
    expect(await exists(oldPhoto)).toBe(false);
    expect(await exists(oldAvatar)).toBe(false);
  });

  it("counts a failed delete and carries on", async () => {
    await referencedPhoto();
    const bad = await blob(photoKey(), 25 * HOUR);
    const good = await blob(photoKey(), 25 * HOUR);
    const flaky = storeWith({
      delete: async (key) => (key === bad ? Promise.reject(new Error("503")) : store.delete(key)),
    });
    expect(await reconcileOrphanMediaBlobs({ blobStore: flaky })).toMatchObject({ orphansDeleted: 1, errors: 1 });
    expect(await exists(good)).toBe(false);
  });
});

describe("sweep against an empty or wrong database (#42)", () => {
  const refusals = (errors: { mock: { calls: unknown[][] } }) =>
    errors.mock.calls.map(([line]) => JSON.parse(line as string) as Record<string, unknown>);

  it("deletes nothing and says so when nothing is referenced", async () => {
    const keys = [await blob(photoKey(), 48 * HOUR), await blob(avatarKey(randomUUID()), 48 * HOUR)];
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reconcileOrphanMediaBlobs({ blobStore: store })).toMatchObject({ orphansDeleted: 0, errors: 0 });
      for (const key of keys) expect(await exists(key)).toBe(true);
      expect(refusals(errors)).toEqual([
        { event: "media_orphan_sweep_refused", prefix: "cocktails/", kept: 1 },
        { event: "media_orphan_sweep_refused", prefix: "avatars/", kept: 1 },
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it("does not let one avatar reference unlock the cocktail photos", async () => {
    const photos = [await blob(photoKey(), 48 * HOUR), await blob(photoKey(), 48 * HOUR)];
    const hash = randomBytes(8).toString("hex");
    const userId = await profile(hash);
    await blob(avatarKey(userId, hash));
    const oldAvatar = await blob(avatarKey(userId), 48 * HOUR);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reconcileOrphanMediaBlobs({ blobStore: store })).toMatchObject({ orphansDeleted: 1 });
      for (const key of photos) expect(await exists(key)).toBe(true);
      expect(await exists(oldAvatar)).toBe(false);
      expect(refusals(errors)).toEqual([{ event: "media_orphan_sweep_refused", prefix: "cocktails/", kept: 2 }]);
    } finally {
      errors.mockRestore();
    }
  });

  it("does not let a catalog photo unlock the avatars", async () => {
    await referencedPhoto();
    const avatar = await blob(avatarKey(randomUUID()), 48 * HOUR);
    const oldPhoto = await blob(photoKey(), 48 * HOUR);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reconcileOrphanMediaBlobs({ blobStore: store })).toMatchObject({ orphansDeleted: 1 });
      expect(await exists(avatar)).toBe(true);
      expect(await exists(oldPhoto)).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("proportional sweep refusal (#133)", () => {
  const OLD = 48 * HOUR;

  /** Every JSON line written to stderr while `work` ran. */
  async function logged<T>(work: () => Promise<T>): Promise<{ result: T; lines: Record<string, unknown>[] }> {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await work();
      return { result, lines: errors.mock.calls.map(([line]) => JSON.parse(line as string) as Record<string, unknown>) };
    } finally {
      errors.mockRestore();
    }
  }

  const refusal = (prefix: string, orphans: number, eligible: number) => ({
    event: "media_orphan_sweep_refused",
    prefix,
    reason: expect.stringContaining("keeping unreferenced files"),
    orphans,
    eligible,
    referenced: eligible - orphans,
    minCount: 10,
    maxRatio: 0.2,
  });

  const oldBlobs = (count: number, key: () => string) =>
    Promise.all(Array.from({ length: count }, () => blob(key(), OLD)));

  async function expectAllStored(keys: string[]): Promise<void> {
    for (const key of keys) expect(await exists(key)).toBe(true);
  }

  async function signedInAvatar(ageMs = 0): Promise<string> {
    const hash = randomBytes(8).toString("hex");
    return blob(avatarKey(await profile(hash), hash), ageMs);
  }

  it("deletes nothing after an older backup is restored", async () => {
    const restored = [];
    for (let i = 0; i < 4; i += 1) restored.push(await referencedPhoto());
    for (const key of restored) await utimes(path.join(mediaDir, key), new Date(0), new Date(0));
    restored.push(await signedInAvatar(OLD));
    const newerPhotos = await oldBlobs(11, photoKey);
    const newerAvatars = await oldBlobs(11, () => avatarKey(randomUUID()));

    const { result, lines } = await logged(() => reconcileOrphanMediaBlobs({ blobStore: store }));

    expect(result).toMatchObject({ scanned: 27, referenced: 5, orphansDeleted: 0, errors: 0 });
    await expectAllStored([...restored, ...newerPhotos, ...newerAvatars]);
    expect(lines).toEqual([refusal("cocktails/", 11, 15), refusal("avatars/", 11, 12)]);
  });

  it("deletes nothing on a fresh database after one new photo and one sign-in", async () => {
    const stored = [...(await oldBlobs(12, photoKey)), ...(await oldBlobs(12, () => avatarKey(randomUUID())))];
    stored.push(await referencedPhoto(), await signedInAvatar());

    const { result, lines } = await logged(() => reconcileOrphanMediaBlobs({ blobStore: store }));

    // The new files are young, so nothing at least 24 hours old is referenced.
    expect(result).toMatchObject({ skippedGraceWindow: 2, orphansDeleted: 0 });
    await expectAllStored(stored);
    expect(lines).toEqual([refusal("cocktails/", 12, 12), refusal("avatars/", 12, 12)]);
  });

  it("deletes nothing when another environment shares the storage", async () => {
    const mine = [];
    for (let i = 0; i < 20; i += 1) mine.push(await signedInAvatar(OLD));
    const theirs = await oldBlobs(20, () => avatarKey(randomUUID()));
    const remove = vi.fn(async () => {});

    const { lines } = await logged(() => reconcileOrphanMediaBlobs({ blobStore: storeWith({ delete: remove }) }));

    expect(remove).not.toHaveBeenCalled();
    await expectAllStored([...mine, ...theirs]);
    expect(lines).toEqual([refusal("avatars/", 20, 40)]);
    // Neither object keys nor user ids are logged.
    expect(JSON.stringify(lines)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}|webp/);
  });

  /** A listing held in memory: unreferenced and referenced files, old or young, under one prefix. */
  function listing(counts: { orphans: number; referenced: number; young?: number }, prefix = "cocktails/") {
    const key = () => (prefix === "cocktails/" ? photoKey() : avatarKey(randomUUID()));
    const make = (count: number) => Array.from({ length: count }, key);
    const orphans = make(counts.orphans);
    const referenced = make(counts.referenced);
    const young = make(counts.young ?? 0);
    const remove = vi.fn<(key: string) => Promise<void>>(async () => {});
    const blobStore = storeWith({
      delete: remove,
      async *listPrefix(asked) {
        if (asked !== prefix) return;
        for (const item of [...orphans, ...referenced]) yield { key: item, lastModified: new Date(0), sizeBytes: 1 };
        for (const item of young) yield { key: item, lastModified: new Date(), sizeBytes: 1 };
      },
    });
    // Young files are referenced too: they must not count toward the share either way.
    const getReferencedKeys = async () => new Set([...referenced, ...young]);
    return { orphans, remove, blobStore, getReferencedKeys };
  }

  it.each([
    { name: "at most 10 orphans, however large their share", orphans: 3, referenced: 1 },
    { name: "more than 10 orphans that are a small share", orphans: 15, referenced: 85 },
    { name: "exactly 10 orphans", orphans: 10, referenced: 1 },
    { name: "exactly 20%", orphans: 11, referenced: 44 },
  ])("sweeps $name", async ({ orphans, referenced }) => {
    // An avatar with no profile row is deletable, so this covers the locked delete too.
    for (const prefix of ["cocktails/", "avatars/"]) {
      const sweep = listing({ orphans, referenced }, prefix);
      const { result, lines } = await logged(() => reconcileOrphanMediaBlobs(sweep));
      expect(result).toMatchObject({ orphansDeleted: orphans, referenced, errors: 0 });
      expect(sweep.remove.mock.calls.map(([key]) => key)).toEqual(sweep.orphans);
      expect(lines).toEqual([]);
    }
  });

  it.each([
    { name: "11 orphans", orphans: 11, referenced: 1 },
    { name: "just over 20%", orphans: 11, referenced: 43 },
    { name: "over 20% of the old files, though not of all files", orphans: 11, referenced: 40, young: 20 },
  ])("refuses $name", async (counts) => {
    for (const dryRun of [true, false]) {
      const sweep = listing(counts);
      const { result, lines } = await logged(() => reconcileOrphanMediaBlobs({ ...sweep, dryRun }));
      expect(result).toMatchObject({ orphansDeleted: 0, errors: 0 });
      expect(sweep.remove).not.toHaveBeenCalled();
      expect(lines).toEqual([refusal("cocktails/", counts.orphans, counts.orphans + counts.referenced)]);
    }
  });

  it("does not count stray files that could never be deleted", async () => {
    const orphans = Array.from({ length: 10 }, photoKey);
    const kept = photoKey();
    const stray = "cocktails/a/.DS_Store";
    const remove = vi.fn<(key: string) => Promise<void>>(async () => {});
    const blobStore = storeWith({
      delete: remove,
      async *listPrefix(prefix) {
        if (prefix !== "cocktails/") return;
        for (const key of [stray, ...orphans, kept]) yield { key, lastModified: new Date(0), sizeBytes: 1 };
      },
    });

    const { result } = await logged(() =>
      reconcileOrphanMediaBlobs({ blobStore, getReferencedKeys: async () => new Set([kept]) }),
    );

    expect(result).toMatchObject({ orphansDeleted: 10, errors: 1 });
  });

  it.each([
    { refused: "cocktails/", swept: "avatars/" },
    { refused: "avatars/", swept: "cocktails/" },
  ])("still sweeps $swept when $refused is refused", async ({ refused, swept }) => {
    const many = listing({ orphans: 11, referenced: 1 }, refused);
    const few = listing({ orphans: 2, referenced: 1 }, swept);
    const remove = vi.fn<(key: string) => Promise<void>>(async () => {});
    const blobStore = storeWith({
      delete: remove,
      async *listPrefix(prefix) {
        yield* (prefix === refused ? many : few).blobStore.listPrefix(prefix);
      },
    });
    const getReferencedKeys = async () =>
      new Set([...(await many.getReferencedKeys()), ...(await few.getReferencedKeys())]);

    const { lines } = await logged(() => reconcileOrphanMediaBlobs({ blobStore, getReferencedKeys }));

    expect(remove.mock.calls.map(([key]) => key)).toEqual(few.orphans);
    expect(lines).toEqual([refusal(refused, 11, 12)]);
  });
});

describe("sweep against a revived avatar (#42)", () => {
  /** A referenced avatar, so the sweep is allowed to delete under `avatars/`. */
  async function anotherGuest(): Promise<string> {
    const hash = randomBytes(8).toString("hex");
    return blob(avatarKey(await profile(hash), hash));
  }

  it("keeps an avatar that was committed after the references were read", async () => {
    const other = await anotherGuest();
    const userId = await profile(null);
    const hash = randomBytes(8).toString("hex");
    const key = await blob(avatarKey(userId, hash), 48 * HOUR);
    const getReferencedKeys = async () => {
      await setAvatar(userId, hash);
      return new Set([other]);
    };

    expect(await reconcileOrphanMediaBlobs({ blobStore: store, getReferencedKeys })).toMatchObject({
      referenced: 1,
      orphansDeleted: 0,
      errors: 0,
    });
    expect(await exists(key)).toBe(true);
  });

  it("keeps an avatar uploaded again since it was listed", async () => {
    await anotherGuest();
    const userId = await profile(null);
    const key = await blob(avatarKey(userId), 48 * HOUR);
    const reuploading = storeWith({
      async *listPrefix(prefix) {
        const items = [];
        for await (const item of store.listPrefix(prefix)) items.push(item);
        if (prefix === "avatars/") await blob(key);
        yield* items;
      },
    });

    expect(await reconcileOrphanMediaBlobs({ blobStore: reuploading })).toMatchObject({
      skippedGraceWindow: 2,
      orphansDeleted: 0,
      errors: 0,
    });
    expect(await exists(key)).toBe(true);
  });

  it("deletes the avatar of a purged profile under the default 5s deadline", async () => {
    await anotherGuest();
    const key = await blob(avatarKey(randomUUID()), 48 * HOUR);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      expect(await reconcileOrphanMediaBlobs({ blobStore: store })).toMatchObject({ orphansDeleted: 1 });
      expect(timeout).toHaveBeenCalledWith(AVATAR_DELETE_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
    }
    expect(await exists(key)).toBe(false);
  });

  it("aborts a hung delete at the configured deadline, holding the profile lock until then, and carries on", async () => {
    await anotherGuest();
    await referencedPhoto();
    const userId = await profile(null);
    const key = await blob(avatarKey(userId), 48 * HOUR);
    let started!: () => void;
    const deleting = new Promise<void>((resolve) => (started = resolve));
    const hung = storeWith({
      delete: (_key, opts) =>
        new Promise<void>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(opts.signal!.reason));
          started();
        }),
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(AVATAR_DELETE_TIMEOUT_MS).toBe(5_000);
      const startedAt = Date.now();
      const sweep = reconcileOrphanMediaBlobs({ blobStore: hung, avatarDeleteTimeoutMs: SHORT_TIMEOUT_MS });
      await deleting;
      await expect(
        pool.query("SELECT id FROM user_profiles WHERE id = $1 FOR UPDATE NOWAIT", [userId]),
      ).rejects.toMatchObject({ code: "55P03" });
      expect(await sweep).toMatchObject({ orphansDeleted: 0, errors: 1 });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(SHORT_TIMEOUT_MS - TIMER_SLACK_MS);
      expect(Date.now() - startedAt).toBeLessThan(AVATAR_DELETE_TIMEOUT_MS);
      expect(await exists(key)).toBe(true);
    } finally {
      errors.mockRestore();
    }
  }, 15_000);
});

describe("T27 pending keys and live avatars", () => {
  it("(a) re-enqueues a pending key without error", async () => {
    const key = photoKey();
    await enqueue(key);
    await enqueue(key);
    expect(await rows()).toHaveLength(1);
  });

  it("(b) never deletes a reverted A → B → A avatar", async () => {
    const userId = await profile(null);
    const hashA = randomBytes(8).toString("hex");
    const keyA = await blob(avatarKey(userId, hashA), HOUR);
    await setAvatar(userId, randomBytes(8).toString("hex"));
    await enqueue(keyA);

    const now = new Date();
    const broken = failingStore();
    expect(await drainMediaDeletionOutbox({ db, blobStore: broken, now })).toMatchObject({ failed: 1 });
    expect((await rows())[0]).toMatchObject({ attempts: 1 });

    await setAvatar(userId, hashA);
    const due = new Date(now.getTime() + 31_000);
    expect(await drainMediaDeletionOutbox({ db, blobStore: store, now: due })).toEqual({
      processed: 1,
      deleted: 0,
      failed: 0,
    });
    expect(await exists(keyA)).toBe(true);
    expect(await rows()).toHaveLength(0);
  });

  it("(c) defers a recently written avatar and deletes it once 10 minutes old", async () => {
    const userId = await profile(null);
    const key = await blob(avatarKey(userId), 9 * MINUTE);
    await enqueue(key);
    const now = new Date();

    expect(await drainMediaDeletionOutbox({ db, blobStore: store, now })).toEqual({
      processed: 1,
      deleted: 0,
      failed: 0,
    });
    expect(await exists(key)).toBe(true);
    expect((await rows())[0]).toMatchObject({ attempts: 0 });
    expect((await rows())[0]!.nextRetryAt.getTime()).toBe(now.getTime() + 10 * MINUTE);

    const later = new Date(now.getTime() + 10 * MINUTE);
    expect(await drainMediaDeletionOutbox({ db, blobStore: store, now: later })).toMatchObject({ deleted: 1 });
    expect(await exists(key)).toBe(false);
    expect(await rows()).toHaveLength(0);
  });

  it("deletes the avatar of a purged profile under the default 5s deadline", async () => {
    const key = await blob(avatarKey(randomUUID()), HOUR);
    await enqueue(key);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      expect(await drainMediaDeletionOutbox({ db, blobStore: store })).toMatchObject({ deleted: 1 });
      expect(timeout).toHaveBeenCalledWith(AVATAR_DELETE_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
    }
    expect(await exists(key)).toBe(false);
  });

  it("aborts a hung avatar delete at the configured deadline, holding the profile lock until then", async () => {
    const userId = await profile(null);
    const key = await blob(avatarKey(userId), HOUR);
    await enqueue(key);
    let started!: () => void;
    const deleting = new Promise<void>((resolve) => (started = resolve));
    let aborted = false;
    const hung = storeWith({
      delete: (_key, opts) =>
        new Promise<void>((_resolve, reject) => {
          opts!.signal!.addEventListener("abort", () => {
            aborted = true;
            reject(opts!.signal!.reason);
          });
          started();
        }),
    });

    expect(AVATAR_DELETE_TIMEOUT_MS).toBe(5_000);
    const startedAt = Date.now();
    const drain = drainMediaDeletionOutbox({ db, blobStore: hung, avatarDeleteTimeoutMs: SHORT_TIMEOUT_MS });
    await deleting;
    await expect(
      pool.query("SELECT id FROM user_profiles WHERE id = $1 FOR UPDATE NOWAIT", [userId]),
    ).rejects.toMatchObject({ code: "55P03" });

    expect(await drain).toMatchObject({ deleted: 0, failed: 1 });
    expect(aborted).toBe(true);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(SHORT_TIMEOUT_MS - TIMER_SLACK_MS);
    expect(Date.now() - startedAt).toBeLessThan(AVATAR_DELETE_TIMEOUT_MS);
    expect((await rows())[0]).toMatchObject({ attempts: 1 });
    await expect(setAvatar(userId, "0".repeat(16))).resolves.toBeDefined();
  });

  it("passes the signal to R2 and honours it locally", async () => {
    const send = vi.fn(async () => ({}));
    const r2 = new R2MediaBlobStore({
      bucket: "b",
      endpoint: "http://127.0.0.1:1",
      accessKeyId: "a",
      secretAccessKey: "s",
      client: { send } as unknown as S3Client,
    });
    const { signal } = new AbortController();
    await r2.delete(photoKey(), { signal });
    expect(send).toHaveBeenCalledWith(expect.anything(), { abortSignal: signal });

    const key = await blob(photoKey());
    await expect(store.delete(key, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(await exists(key)).toBe(true);
  });
});

/** Just enough of the query builder to count retry passes without real I/O under fake timers. */
function countingDb(limit: () => Promise<[]>): DbExecutor {
  return { select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }) }) } as never;
}

describe("T28 sweeper lifecycle", () => {
  it("chains both sweepers on their cadence, survives errors and stops cleanly", async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const intervals = vi.spyOn(globalThis, "setInterval");
    try {
      const retry = vi.fn(async (): Promise<[]> => Promise.reject(new Error("db down")));
      const referenced = vi.fn(async () => new Set<string>());
      const stopRetry = startOutboxRetrySweeper({ db: countingDb(retry) });
      const stopOrphan = startOrphanMediaSweeper({ blobStore: store, getReferencedKeys: referenced });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(retry).toHaveBeenCalledTimes(0);
      expect(referenced).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(retry).toHaveBeenCalledTimes(1);
      expect(referenced).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(retry).toHaveBeenCalledTimes(2);
      expect(referenced).toHaveBeenCalledTimes(1);
      // The sweep reads the real filesystem, so let it finish before moving the clock.
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2));
      await vi.advanceTimersByTimeAsync(6 * HOUR);
      expect(referenced).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2));

      stopRetry();
      stopOrphan();
      expect(vi.getTimerCount()).toBe(0);
      expect(intervals).not.toHaveBeenCalled();
    } finally {
      intervals.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it("is started by register() and stopped on SIGTERM", async () => {
    const stopRetry = vi.fn();
    const stopOrphan = vi.fn();
    const stopDrain = vi.fn(async () => {});
    const startRetry = vi.fn(() => stopRetry);
    const startOrphan = vi.fn(() => stopOrphan);
    vi.resetModules();
    vi.doMock("@/modules/media/outbox", () => ({
      startOutboxRetrySweeper: startRetry,
      startOrphanMediaSweeper: startOrphan,
      stopMediaOutboxDrain: stopDrain,
    }));
    const signals = ["SIGTERM", "SIGINT"] as const;
    const saved = signals.map((signal) => [signal, process.rawListeners(signal)] as const);
    for (const signal of signals) process.removeAllListeners(signal);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("SKIP_STARTUP_CHECKS", "true");
    try {
      (await import("@/env")).resetEnvForTest();
      await (await import("@/instrumentation")).register();
      expect(exit).not.toHaveBeenCalled();
      expect(startRetry).toHaveBeenCalledExactlyOnceWith({ intervalMs: 60_000 });
      expect(startOrphan).toHaveBeenCalledExactlyOnceWith({ intervalMs: 21_600_000, graceWindowMs: 86_400_000 });
      expect(stopRetry).not.toHaveBeenCalled();

      process.emit("SIGTERM", "SIGTERM");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      expect(stopRetry).toHaveBeenCalledOnce();
      expect(stopOrphan).toHaveBeenCalledOnce();
      expect(stopDrain).toHaveBeenCalledOnce();
      expect(stopDrain.mock.invocationCallOrder[0]).toBeGreaterThan(stopOrphan.mock.invocationCallOrder[0]!);
    } finally {
      for (const [signal, listeners] of saved) {
        process.removeAllListeners(signal);
        for (const listener of listeners) process.on(signal, listener as NodeJS.SignalsListener);
      }
      exit.mockRestore();
      vi.unstubAllEnvs();
      vi.doUnmock("@/modules/media/outbox");
    }
  });
});

describe("T29 fail closed", () => {
  it("deletes nothing when the referenced keys cannot be read", async () => {
    const keys = [await blob(photoKey(), 48 * HOUR), await blob(avatarKey(randomUUID()), 48 * HOUR)];
    const remove = vi.fn(async () => {});
    const list = vi.fn((prefix: string) => store.listPrefix(prefix));

    await expect(
      reconcileOrphanMediaBlobs({
        blobStore: storeWith({ delete: remove, listPrefix: list }),
        getReferencedKeys: async () => Promise.reject(new Error("projection failed")),
      }),
    ).rejects.toThrow("projection failed");

    expect(remove).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    for (const key of keys) expect(await exists(key)).toBe(true);
  });
});

/** A list request that never answers, and only ends if its signal cancels it. */
function hungList() {
  const seen: { signal?: AbortSignal } = {};
  const listPrefix: MediaBlobStore["listPrefix"] = async function* (_prefix, opts) {
    seen.signal = opts?.signal;
    await new Promise<never>((_resolve, reject) => {
      opts?.signal?.addEventListener("abort", () => reject(opts.signal!.reason), { once: true });
    });
  };
  return { seen, store: storeWith({ listPrefix }) };
}

describe("slow storage: list requests are cancelled at their deadline (#67)", () => {
  it("cancels the avatar check's list at the configured deadline and reports a failed check with the request id (#134)", async () => {
    const { seen, store: hung } = hungList();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const userId = randomUUID();
      expect(AVATAR_CHECK_TIMEOUT_MS).toBe(2_000);
      const startedAt = Date.now();
      const opts = { requestId: "req-1", blobStore: hung, timeoutMs: SHORT_TIMEOUT_MS };
      await expect(checkStoredAvatar(userId, "0".repeat(16), opts)).resolves.toBe("check_failed");
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(SHORT_TIMEOUT_MS - TIMER_SLACK_MS);
      expect(Date.now() - startedAt).toBeLessThan(AVATAR_CHECK_TIMEOUT_MS);
      expect(seen.signal?.aborted).toBe(true);
      expect(errors.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
        expect.objectContaining({ event: "media_avatar_check_failed", requestId: "req-1" }),
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it("tells a stored avatar from a missing one under the default 2s deadline", async () => {
    const userId = randomUUID();
    const hash = "a".repeat(16);
    const opts = { requestId: "req-2", blobStore: store };
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      await expect(checkStoredAvatar(userId, hash, opts)).resolves.toBe("missing");
      expect(timeout).toHaveBeenCalledWith(AVATAR_CHECK_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
    }
    await blob(avatarKey(userId, hash));
    await expect(checkStoredAvatar(userId, hash, opts)).resolves.toBe("stored");
  });

  it("cancels the locked avatar delete's list at the configured deadline", async () => {
    const userId = await profile(null);
    await enqueue(avatarKey(userId));
    const { seen, store: hung } = hungList();
    expect(AVATAR_DELETE_TIMEOUT_MS).toBe(5_000);
    const startedAt = Date.now();
    const drain = drainMediaDeletionOutbox({ db, blobStore: hung, avatarDeleteTimeoutMs: SHORT_TIMEOUT_MS });
    expect(await drain).toMatchObject({ deleted: 0, failed: 1 });
    expect(seen.signal?.aborted).toBe(true);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(SHORT_TIMEOUT_MS - TIMER_SLACK_MS);
    expect(Date.now() - startedAt).toBeLessThan(AVATAR_DELETE_TIMEOUT_MS);
  }, 15_000);
});

/** Orphaned cocktail photos held only in memory, so a sweep does no I/O and no database work. */
function memorySweep(count: number, remove: (key: string) => Promise<void>) {
  const orphans = Array.from({ length: count }, photoKey);
  const kept = photoKey();
  const deleteBlob = vi.fn(remove);
  const blobStore = storeWith({
    delete: deleteBlob,
    async *listPrefix(prefix) {
      if (prefix !== "cocktails/") return;
      for (const key of orphans) yield { key, lastModified: new Date(0), sizeBytes: 1 };
    },
  });
  return { orphans, deleteBlob, blobStore, getReferencedKeys: async () => new Set([kept]) };
}

describe("sweep against failing storage (#134)", () => {
  const down = async () => Promise.reject(new Error("503"));

  it("ends a pass after three consecutive failures and runs the next one as scheduled", async () => {
    const { deleteBlob, blobStore, getReferencedKeys } = memorySweep(10, down);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const stop = startOrphanMediaSweeper({ intervalMs: HOUR, blobStore, getReferencedKeys });
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(deleteBlob).toHaveBeenCalledTimes(3);
      expect(errors.mock.calls.map(([line]) => JSON.parse(line as string))).toContainEqual({
        event: "media_orphan_sweep_aborted",
        consecutiveFailures: 3,
      });
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(deleteBlob).toHaveBeenCalledTimes(6);
      stop();
    } finally {
      vi.useRealTimers();
      errors.mockRestore();
      info.mockRestore();
    }
  });

  it("starts the count again after a delete that works", async () => {
    let calls = 0;
    const { blobStore, getReferencedKeys } = memorySweep(9, async () => {
      if (++calls % 3 !== 0) throw new Error("503");
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reconcileOrphanMediaBlobs({ blobStore, getReferencedKeys })).toMatchObject({
        scanned: 9,
        orphansDeleted: 3,
        errors: 6,
      });
    } finally {
      errors.mockRestore();
    }
  });
});

describe("stray files and the early end of a pass (#134)", () => {
  it("does not take stray files for failing storage", async () => {
    const stray = ["a", "b", "c"].map((folder) => `cocktails/${folder}/.DS_Store`);
    const healthy = photoKey();
    // Like the real stores, a name that is not a media key is refused.
    const remove = vi.fn(async (key: string) => assertValidMediaKey(key));
    const blobStore = storeWith({
      delete: remove,
      async *listPrefix(prefix) {
        if (prefix !== "cocktails/") return;
        for (const key of [...stray, healthy]) yield { key, lastModified: new Date(0), sizeBytes: 1 };
      },
    });
    const failedKeys = new Set<string>();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        reconcileOrphanMediaBlobs({ blobStore, failedKeys, getReferencedKeys: async () => new Set([photoKey()]) }),
      ).resolves.toMatchObject({ orphansDeleted: 1, errors: 3 });
      expect(remove.mock.calls).toEqual([[healthy]]);
      expect(failedKeys.size).toBe(0);
      expect(errors.mock.calls.map(([line]) => (JSON.parse(line as string) as { event: string }).event)).toEqual(
        Array(3).fill("media_orphan_delete_failed"),
      );
    } finally {
      errors.mockRestore();
    }
  });

  it("deletes nothing when stopped while a list request is pending", async () => {
    const stopping = new AbortController();
    const remove = vi.fn(async () => {});
    const blobStore = storeWith({
      delete: remove,
      async *listPrefix() {
        // The stop lands before the answer to the list request does.
        stopping.abort();
        yield { key: photoKey(), lastModified: new Date(0), sizeBytes: 1 };
      },
    });

    await expect(
      reconcileOrphanMediaBlobs({
        blobStore,
        signal: stopping.signal,
        getReferencedKeys: async () => new Set([photoKey()]),
      }),
    ).resolves.toMatchObject({ scanned: 0, orphansDeleted: 0 });
    expect(remove).not.toHaveBeenCalled();
  });

  it("does not let an avatar found to be live restart the failure count", async () => {
    const hash = randomBytes(8).toString("hex");
    const live = avatarKey(await profile(hash), hash);
    const avatars = [1, 2, 3, 4].map(() => avatarKey(randomUUID()));
    const [a, b, c, d] = avatars as [string, string, string, string];
    const remove = vi.fn<(key: string) => Promise<never>>(async () => Promise.reject(new Error("503")));
    const blobStore = storeWith({
      delete: remove,
      async *listPrefix(prefix) {
        const keys = prefix === "avatars/" ? [a, b, live, c, d] : [];
        for (const key of keys) yield { key, lastModified: new Date(0), sizeBytes: 1 };
      },
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Read before the profile took the live avatar.
      const getReferencedKeys = async () => new Set([photoKey(), avatarKey(randomUUID())]);
      await expect(reconcileOrphanMediaBlobs({ blobStore, getReferencedKeys })).resolves.toMatchObject({
        referenced: 1,
        errors: 3,
      });
      expect(remove.mock.calls.map(([key]) => key)).toEqual([a, b, c]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("keys that keep failing do not starve the rest (#134)", () => {
  /** The sweeper on fake timers; each call to `pass` runs the next scheduled one. */
  async function sweeping(
    sweep: ReturnType<typeof memorySweep>,
    work: (pass: () => Promise<{ attempted: string[] }>) => Promise<void>,
  ) {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    const stop = startOrphanMediaSweeper({ intervalMs: HOUR, random: () => 0, ...sweep });
    try {
      let delayMs = MINUTE;
      await work(async () => {
        sweep.deleteBlob.mockClear();
        await vi.advanceTimersByTimeAsync(delayMs);
        delayMs = HOUR;
        return { attempted: sweep.deleteBlob.mock.calls.map(([key]) => key) };
      });
    } finally {
      stop();
      vi.useRealTimers();
      errors.mockRestore();
      info.mockRestore();
    }
  }

  /** Deletes fail for the keys in `bad` and remove every other orphan from the listing. */
  function lasting(count: number) {
    const bad = new Set<string>();
    const sweep = memorySweep(count, async (key) => {
      if (bad.has(key)) throw new Error("EACCES");
      sweep.orphans.splice(sweep.orphans.indexOf(key), 1);
    });
    return { bad, sweep };
  }

  it("reaches a healthy orphan behind three lasting failures, and still tries those", async () => {
    const { bad, sweep } = lasting(4);
    const [a, b, c, healthy] = [...sweep.orphans] as [string, string, string, string];
    for (const key of [a, b, c]) bad.add(key);
    await sweeping(sweep, async (pass) => {
      expect((await pass()).attempted).toEqual([a, b, c]);
      expect((await pass()).attempted).toEqual([healthy, a, b, c]);
      expect(sweep.orphans).toEqual([a, b, c]);
      expect(vi.mocked(console.info).mock.calls.at(-1)![0]).toContain('"errors":3');
    });
  });

  it("gets past two such groups", async () => {
    const { bad, sweep } = lasting(7);
    for (const key of sweep.orphans.slice(0, 6)) bad.add(key);
    await sweeping(sweep, async (pass) => {
      for (let i = 0; i < 3; i += 1) await pass();
      expect(sweep.orphans).toHaveLength(6);
    });
  });

  it("keeps ending early on every pass while storage is down for every key", async () => {
    const { bad, sweep } = lasting(10);
    for (const key of sweep.orphans) bad.add(key);
    await sweeping(sweep, async (pass) => {
      for (let i = 0; i < 8; i += 1) expect((await pass()).attempted).toHaveLength(3);
      // And once it is back, everything remembered from the outage is deleted.
      bad.clear();
      await pass();
      expect(sweep.orphans).toEqual([]);
    });
  });

  it("takes turns, so keys remembered from an outage are not stuck behind lasting failures", async () => {
    const { bad, sweep } = lasting(6);
    const all = [...sweep.orphans];
    for (const key of all) bad.add(key);
    await sweeping(sweep, async (pass) => {
      await pass();
      await pass();
      // Storage is back, except for the first three.
      for (const key of all.slice(3)) bad.delete(key);
      await pass();
      await pass();
      expect(sweep.orphans).toEqual(all.slice(0, 3));
    });
  });

  it("deletes nothing under a prefix whose listing fails part way", async () => {
    const remove = vi.fn(async () => {});
    const blobStore = storeWith({
      delete: remove,
      async *listPrefix(prefix) {
        if (prefix !== "cocktails/") return;
        yield { key: photoKey(), lastModified: new Date(0), sizeBytes: 1 };
        throw new Error("next page failed");
      },
    });
    await expect(
      reconcileOrphanMediaBlobs({ blobStore, getReferencedKeys: async () => new Set([photoKey()]) }),
    ).resolves.toMatchObject({ orphansDeleted: 0, errors: 1 });
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("stopping the orphan sweeper ends a running pass (#134)", () => {
  it("deletes nothing after the item in hand", async () => {
    let stop = () => {};
    const { deleteBlob, blobStore, getReferencedKeys } = memorySweep(5, async () => stop());
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      stop = startOrphanMediaSweeper({ blobStore, getReferencedKeys });
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(deleteBlob).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      info.mockRestore();
    }
  });

  it("does not go on to a second database read once stopped", async () => {
    let stop = () => {};
    const profiles = vi.fn(async () => []);
    vi.resetModules();
    vi.doMock("@/modules/catalog/projections", () => ({
      getCatalogExportProjection: async () => {
        stop();
        return { cocktailPhotos: [] };
      },
    }));
    vi.doMock("@/modules/access/projections", () => ({ getUserProfilesForExport: profiles }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const fresh = await import("@/modules/media/outbox");
      const listPrefix = vi.fn((prefix: string) => store.listPrefix(prefix));
      stop = fresh.startOrphanMediaSweeper({ blobStore: storeWith({ listPrefix }) });
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(profiles).not.toHaveBeenCalled();
      expect(listPrefix).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      errors.mockRestore();
      vi.doUnmock("@/modules/catalog/projections");
      vi.doUnmock("@/modules/access/projections");
    }
  });
});

/** The logged lines of one event, parsed. */
const logged = (errors: { mock: { calls: unknown[][] } }, event: string) =>
  errors.mock.calls
    .map(([line]) => JSON.parse(line as string) as Record<string, unknown>)
    .filter((entry) => entry.event === event);

describe("a failing prefix or stuck files do not hold up the rest (#146, #184)", () => {
  const listed = (key: string) => ({ key, lastModified: new Date(0), sizeBytes: 1 });

  it.each([
    ["cocktails/", "avatars/"],
    ["avatars/", "cocktails/"],
  ])("sweeps and retries the other prefix when listing %s fails", async (broken, healthy) => {
    const make = (prefix: string) => (prefix === "cocktails/" ? photoKey() : avatarKey(randomUUID()));
    const [orphan, retried, unlisted] = [make(healthy), make(healthy), make(broken)];
    const remove = vi.fn(async () => {});
    const blobStore = storeWith({
      delete: remove,
      async *listPrefix(prefix) {
        if (prefix === broken) throw Object.assign(new Error("/private/path"), { code: "EACCES" });
        if (prefix === healthy) yield* [orphan, retried].map(listed);
        else yield listed(orphan);
      },
    });
    const failedKeys = new Set([retried, unlisted]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        reconcileOrphanMediaBlobs({
          blobStore,
          failedKeys,
          getReferencedKeys: async () => new Set([photoKey(), avatarKey(randomUUID())]),
        }),
      ).resolves.toMatchObject({ orphansDeleted: 2, errors: 1 });
      expect(remove.mock.calls.map((call) => (call as unknown[])[0])).toEqual([orphan, retried]);
      expect([...failedKeys]).toEqual([unlisted]);
      expect(logged(errors, "media_orphan_list_failed")).toEqual([
        { event: "media_orphan_list_failed", prefix: broken, error: "media operation failed (EACCES)" },
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it("gives avatars their own failure count after stuck cocktail files", async () => {
    const photos = [photoKey(), photoKey(), photoKey(), photoKey()];
    const avatar = avatarKey(randomUUID());
    const remove = vi.fn(async (key: string) => {
      if (key !== avatar) throw new Error("EACCES");
    });
    const blobStore = storeWith({
      delete: remove,
      async *listPrefix(prefix) {
        yield* (prefix === "cocktails/" ? photos : [avatar]).map(listed);
      },
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        reconcileOrphanMediaBlobs({
          blobStore,
          getReferencedKeys: async () => new Set([photoKey(), avatarKey(randomUUID())]),
        }),
      ).resolves.toMatchObject({ orphansDeleted: 1, errors: 3 });
      expect(remove.mock.calls.map(([key]) => key)).toEqual([...photos.slice(0, 3), avatar]);
    } finally {
      errors.mockRestore();
    }
  });

  it("starts elsewhere after a restart, so three stuck files do not block the rest", async () => {
    const { orphans, deleteBlob, blobStore, getReferencedKeys } = memorySweep(5, async (key) => {
      if (orphans.indexOf(key) < 3) throw new Error("EACCES");
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // No remembered failures, as after a restart.
      await reconcileOrphanMediaBlobs({ blobStore, getReferencedKeys, random: () => 0.6 });
      expect(deleteBlob.mock.calls.map(([key]) => key)).toEqual([...orphans.slice(3), ...orphans.slice(0, 3)]);
    } finally {
      errors.mockRestore();
    }
  });

  it("has the sweeper pick its start with Math.random by default", async () => {
    const { orphans, deleteBlob, blobStore, getReferencedKeys } = memorySweep(5, async () => {});
    const random = vi.spyOn(Math, "random").mockReturnValue(0.6);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    const stop = startOrphanMediaSweeper({ blobStore, getReferencedKeys });
    try {
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(deleteBlob.mock.calls.map(([key]) => key)).toEqual([...orphans.slice(3), ...orphans.slice(0, 3)]);
    } finally {
      stop();
      vi.useRealTimers();
      random.mockRestore();
      info.mockRestore();
    }
  });

  it("names the failed file in the log without a user ID or a stray file name", async () => {
    const userId = randomUUID();
    const hash = "0123456789abcdef";
    const photo = photoKey();
    const blobStore = storeWith({
      delete: async () => Promise.reject(new Error("503")),
      async *listPrefix(prefix) {
        yield* (prefix === "cocktails/" ? [photo, "cocktails/x/private-name.jpg"] : [avatarKey(userId, hash)]).map(
          listed,
        );
      },
    });
    // The avatar delete lists its own blob under the lock.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await reconcileOrphanMediaBlobs({
        blobStore,
        getReferencedKeys: async () => new Set([photoKey(), avatarKey(randomUUID())]),
      });
      expect(logged(errors, "media_orphan_delete_failed").map((entry) => entry.key)).toEqual([
        "cocktails/<redacted>",
        photo,
        "avatars/<redacted>/cdef.webp",
      ]);
      expect(JSON.stringify(errors.mock.calls)).not.toContain(userId);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("shutdown stops the outbox drain (#146)", () => {
  beforeEach(resetMediaOutboxDrainForTest);
  afterAll(resetMediaOutboxDrainForTest);

  it("fits its waits inside the forced exit after the request drain", () => {
    expect(DRAIN_TIMEOUT_MS + OUTBOX_SHUTDOWN_WAIT_MS + OUTBOX_SHUTDOWN_SETTLE_MS).toBeLessThan(SHUTDOWN_TIMEOUT_MS);
  });

  it("waits for the delete in hand and starts no queued rerun or later row", async () => {
    const [first, second] = [await blob(photoKey()), await blob(photoKey())];
    const shared = getMediaBlobStore();
    const original = shared.delete.bind(shared);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const remove = vi.spyOn(shared, "delete").mockImplementation(async (key, opts) => {
      await gate;
      await original(key, opts);
    });
    try {
      // Both in the first batch, so only the stop keeps the second row from starting.
      await enqueue(first);
      await enqueue(second);
      triggerOutboxDrain();
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
      triggerOutboxDrain();

      let done = false;
      const stopping = stopMediaOutboxDrain().then(() => (done = true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(done).toBe(false);
      release();
      await stopping;

      triggerOutboxDrain();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await drainMediaDeletionOutbox()).toMatchObject({ processed: 0 });
      expect(remove.mock.calls.map(([key]) => key)).toEqual([first]);
      expect((await rows()).map((row) => row.objectKey)).toEqual([second]);
    } finally {
      release();
      remove.mockRestore();
    }
  });

  it("cancels an avatar delete that outlasts the wait", async () => {
    await enqueue(avatarKey(await profile(null)));
    const { seen, store: hung } = hungList();
    const drain = drainMediaDeletionOutbox({ db, blobStore: hung });
    await vi.waitFor(() => expect(seen.signal).toBeDefined());

    const startedAt = Date.now();
    await stopMediaOutboxDrain({ waitMs: SHORT_TIMEOUT_MS });
    expect(Date.now() - startedAt).toBeLessThan(AVATAR_DELETE_TIMEOUT_MS);
    expect(seen.signal?.aborted).toBe(true);
    await expect(drain).resolves.toMatchObject({ deleted: 0, failed: 1 });
  });
});
