// VER-006 T12-T16 (STR-032): offline store, dual-clock watchdog, polling state machine and shell worker.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OFFLINE_CUTOFF_MS,
  PROMO_MEDIA_CACHE_NAME,
  WATCHDOG_INTERVAL_MS,
  createOfflineStore,
  evaluateColdBootCache,
  type PersistedPromoCacheRecord,
  type PromotionDeckPayload,
} from "@/modules/promotion/client/offline-store";
import { createPromotionPollingController } from "@/modules/promotion/client/polling";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Minimal IndexedDB: one database, out-of-line keys, async callbacks. */
function fakeIndexedDB() {
  const stores = new Map<string, Map<string, unknown>>();
  let failingClears = 0;
  let clearCalls = 0;
  const deleted: string[] = [];
  let deleteOutcome: "success" | "error" | "blocked" = "success";
  const factory = {
    deleteDatabase(name: string) {
      const request: Record<string, unknown> = {};
      deleted.push(name);
      queueMicrotask(() => {
        if (deleteOutcome === "success") {
          stores.clear();
          (request.onsuccess as () => void)();
        } else if (deleteOutcome === "error") (request.onerror as () => void)();
        else (request.onblocked as () => void)();
      });
      return request;
    },
    open() {
      const request: Record<string, unknown> = {};
      const db = {
        objectStoreNames: { contains: (name: string) => stores.has(name) },
        createObjectStore: (name: string) => stores.set(name, new Map()),
        close: () => undefined,
        transaction(name: string) {
          const tx: Record<string, unknown> = {};
          const data = stores.get(name)!;
          const done = <T>(result: T) => {
            queueMicrotask(() => (tx.oncomplete as () => void)());
            return { result };
          };
          tx.objectStore = () => ({
            get: (key: string) => done(structuredClone(data.get(key))),
            put: (value: unknown, key: string) => done(void data.set(key, structuredClone(value))),
            clear: () => {
              clearCalls += 1;
              if (failingClears === 0) return done(data.clear());
              failingClears -= 1;
              queueMicrotask(() => (tx.onerror as () => void)());
              return { result: undefined };
            },
          });
          return tx;
        },
      };
      request.result = db;
      queueMicrotask(() => {
        if (stores.size === 0) (request.onupgradeneeded as () => void)();
        (request.onsuccess as () => void)();
      });
      return request;
    },
  };
  return {
    factory: factory as unknown as IDBFactory,
    record: () => stores.get("runtime")?.get("state") as PersistedPromoCacheRecord | undefined,
    keys: () => [...(stores.get("runtime")?.keys() ?? [])],
    failClears: (count: number) => (failingClears = count),
    setDeleteOutcome: (outcome: typeof deleteOutcome) => (deleteOutcome = outcome),
    clearCalls: () => clearCalls,
    deleted,
  };
}

const ORIGIN = "http://bar.test";
const absolute = (key: string | { url: string }) => new URL(typeof key === "string" ? key : key.url, ORIGIN).href;

function fakeCaches() {
  const byName = new Map<string, Map<string, Response>>();
  const storage = {
    async open(name: string) {
      const entries = byName.get(name) ?? new Map<string, Response>();
      byName.set(name, entries);
      return {
        match: async (key: string | { url: string }) => entries.get(absolute(key))?.clone(),
        put: async (key: string | { url: string }, res: Response) => void entries.set(absolute(key), res),
        delete: async (key: string | { url: string }) => entries.delete(absolute(key)),
        keys: async () => [...entries.keys()].map((url) => ({ url })),
      };
    },
    delete: async (name: string) => byName.delete(name),
    keys: async () => [...byName.keys()],
  };
  return {
    storage: storage as unknown as CacheStorage,
    has: (name: string) => byName.has(name),
    paths: (name: string) => [...(byName.get(name)?.keys() ?? [])].map((url) => new URL(url).pathname),
  };
}

class FakeTime {
  mono = 1_000;
  wallOffset = 1_800_000_000_000;
  private seq = 0;
  readonly pending = new Map<number, { at: number; delay: number; run: () => void }>();
  clock = { nowEpochMs: () => this.wallOffset + this.mono, nowMonotonicMs: () => this.mono };
  timers = {
    setTimeout: (run: () => void, delay: number) => {
      this.pending.set(++this.seq, { at: this.mono + delay, delay, run });
      return this.seq;
    },
    clearTimeout: (handle: unknown) => void this.pending.delete(handle as number),
  };
  async advance(ms: number): Promise<void> {
    const end = this.mono + ms;
    for (;;) {
      // Earliest due timer; ties go to the one scheduled first (Map insertion order).
      let handle: number | undefined;
      let due: { at: number; delay: number; run: () => void } | undefined;
      for (const [key, timer] of this.pending) {
        if (timer.at <= end && (!due || timer.at < due.at)) [handle, due] = [key, timer];
      }
      if (!due) break;
      this.pending.delete(handle!);
      this.mono = Math.max(this.mono, due.at);
      const scheduled = this.seq;
      due.run();
      // The watchdog arms its next tick only once its work (including any wipe) has settled,
      // so an idle tick needs a few microtasks. Everything else gets a full flush.
      if (due.delay === WATCHDOG_INTERVAL_MS) {
        for (let i = 0; i < 10 && this.seq === scheduled; i += 1) await undefined;
        if (this.seq !== scheduled) continue;
      }
      await flush();
    }
    this.mono = end;
  }
  /** Delay of the scheduled poll (everything but the 5s watchdog and 10s request timeout). */
  pollDelay(): number | undefined {
    return [...this.pending.values()].find((t) => t.delay > 10_000)?.delay;
  }
}

const SERVER_NOW = "2026-12-18T21:15:00Z";

function deck(overrides: { version?: string; heroes?: number; avatars?: number; ttlSeconds?: number } = {}) {
  const { version = "deck-a", heroes = 1, avatars = 1, ttlSeconds = 2700 } = overrides;
  const comments = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => ({
      reviewId: `r${from + i}`,
      cocktailId: "c0",
      rating: 5,
      comment: "Great",
      authorDisplayName: "Alex",
      authorAvatarUrl: `/api/v1/media/avatars/u${from + i}/hash`,
      createdAt: SERVER_NOW,
      updatedAt: SERVER_NOW,
    }));
  const payload: PromotionDeckPayload = {
    deckVersion: version,
    serverTime: SERVER_NOW,
    qrTokenExpiresAt: new Date(Date.parse(SERVER_NOW) + ttlSeconds * 1000).toISOString(),
    rotationSettings: { slideDurationSeconds: 15, rotateCommentsWithinSlide: true, commentRotationSeconds: 5 },
    standbyQrUrl: `${ORIGIN}/enter/qr?t=standby`,
    slides: Array.from({ length: heroes }, (_, i) => ({
      cocktailId: `c${i}`,
      name: `Cocktail ${i}`,
      description: "",
      isPinned: false,
      tags: [],
      keyIngredients: [],
      heroPhoto: { photoId: `p${i}`, displayUrl: `/api/v1/media/cocktails/p${i}/display`, width: 1, height: 1 },
      aggregateRating: { averageRating: null, reviewCount: 0 },
      highRaterComments: i === 0 ? comments(0, avatars) : [],
      qrUrl: `${ORIGIN}/enter/qr?t=${i}`,
    })),
  };
  return payload;
}

const webp = () => new Response("img", { headers: { "Content-Type": "image/webp" } });
const ok = (payload = deck()) =>
  new Response(JSON.stringify(payload), { status: 200, headers: { ETag: `"${payload.deckVersion}"` } });
const notModified = () => new Response(null, { status: 304 });
const failure = (status: number, code: string, headers: Record<string, string> = {}, details: unknown = null) =>
  new Response(JSON.stringify({ error: { code, details } }), { status, headers });

type Reply = () => Response | Promise<Response>;
const offline: Reply = () => Promise.reject(new TypeError("offline"));

function harness(shared?: { idb: ReturnType<typeof fakeIndexedDB>; cache: ReturnType<typeof fakeCaches>; time?: FakeTime }) {
  const idb = shared?.idb ?? fakeIndexedDB();
  const cache = shared?.cache ?? fakeCaches();
  const time = shared?.time ?? new FakeTime();
  const queue: Reply[] = [];
  let fallback: Reply = offline;
  const deckCalls: RequestInit[] = [];
  const mediaCalls: string[] = [];
  const mediaSignals: AbortSignal[] = [];
  let mediaReply: Reply = webp;
  const fetchFake = (async (input: string, init: RequestInit) => {
    if (input.startsWith("/api/v1/media/")) {
      mediaCalls.push(input);
      mediaSignals.push(init.signal!);
      return mediaReply();
    }
    deckCalls.push(init);
    return (queue.shift() ?? fallback)();
  }) as unknown as typeof fetch;
  const store = createOfflineStore({ indexedDB: idb.factory, caches: cache.storage, fetch: fetchFake });
  const revoke = vi.fn();
  const onUnpaired = vi.fn();
  const onDeckUpdated = vi.fn();
  const controller = createPromotionPollingController({
    clock: time.clock,
    timers: time.timers,
    random: () => 0.5,
    fetch: fetchFake,
    store,
    revokeObjectUrls: revoke,
    onUnpaired,
    onDeckUpdated,
  });
  return {
    idb,
    cache,
    time,
    store,
    controller,
    revoke,
    onUnpaired,
    onDeckUpdated,
    deckCalls,
    mediaCalls,
    mediaSignals,
    reply: (...replies: Reply[]) => queue.push(...replies),
    setFallback: (reply: Reply) => (fallback = reply),
    setMediaReply: (reply: Reply) => (mediaReply = reply),
    header: (call: number) => (deckCalls[call]?.headers as Record<string, string>)["If-None-Match"],
    status: () => controller.getState().runtimeStatus,
    async start() {
      await controller.start();
      await flush();
    },
    async checkIn() {
      await controller.triggerCheckInNow();
      await flush();
    },
  };
}

let intervalSpy: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  intervalSpy = vi.spyOn(globalThis, "setInterval");
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  expect(intervalSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// T12
// ---------------------------------------------------------------------------

describe("T12 media ceilings, pruning and storage isolation", () => {
  it("caps each asset class at 100 and prunes retired entries", async () => {
    const h = harness();
    await h.store.syncMediaCacheForDeck(deck({ heroes: 105, avatars: 105 }));
    const count = (prefix: string) => h.cache.paths(PROMO_MEDIA_CACHE_NAME).filter((p) => p.startsWith(prefix)).length;
    expect(count("/api/v1/media/cocktails/")).toBe(100);
    expect(count("/api/v1/media/avatars/")).toBe(100);

    await h.store.syncMediaCacheForDeck(deck({ heroes: 3, avatars: 2 }));
    expect(count("/api/v1/media/cocktails/")).toBe(3);
    expect(count("/api/v1/media/avatars/")).toBe(2);
  });

  it("keeps on-demand reads under the ceiling and serves hits without fetching", async () => {
    const h = harness();
    await h.store.syncMediaCacheForDeck(deck({ heroes: 100 }));
    const extra = await h.store.getCachedMediaBlob("/api/v1/media/cocktails/extra/display");
    expect(extra).not.toBeNull();
    expect(h.cache.paths(PROMO_MEDIA_CACHE_NAME)).not.toContain("/api/v1/media/cocktails/extra/display");
    const fetched = h.mediaCalls.length;
    expect(await h.store.getCachedMediaBlob("/api/v1/media/cocktails/p1/display")).not.toBeNull();
    expect(h.mediaCalls).toHaveLength(fetched);
  });

  it("persists exactly four fields and never the monotonic clock", async () => {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    expect(h.idb.keys()).toEqual(["state"]);
    expect(Object.keys(h.idb.record()!).sort()).toEqual(
      ["cachedDeck", "etag", "lastCheckInClientEpochMs", "qrTokenRemainingAtCheckInMs"].sort(),
    );
    expect(h.idb.record()!.lastCheckInClientEpochMs).toBe(h.time.clock.nowEpochMs());
    expect(h.idb.record()!.qrTokenRemainingAtCheckInMs).toBe(2_700_000);
    expect(JSON.stringify(h.idb.record())).not.toMatch(/hb_display|hb_identity|hb_guest_pass|Monotonic/);
    for (const call of h.deckCalls) expect(Object.keys(call.headers as object)).not.toContain("Authorization");
  });

  it("degrades cleanly when storage is unavailable or over quota", async () => {
    const quota = () => Promise.reject(new DOMException("full", "QuotaExceededError"));
    const store = createOfflineStore({
      indexedDB: null,
      caches: { open: quota, delete: quota } as unknown as CacheStorage,
      fetch: async () => webp(),
    });
    const revoke = vi.fn();
    await expect(store.loadState()).resolves.toBeNull();
    await expect(store.syncMediaCacheForDeck(deck())).resolves.toBeUndefined();
    await expect(store.getCachedMediaBlob("/api/v1/media/cocktails/p0/display")).resolves.not.toBeNull();
    const wiped = store.wipeDisplayCache(revoke);
    expect(revoke).toHaveBeenCalledOnce();
    await expect(wiped).resolves.toBeUndefined();
  });

  it("separates media auth failures: 401 asks for a wipe, 403 scope does not", async () => {
    const h = harness();
    const onAuthWipeRequired = vi.fn();
    const url = "/api/v1/media/cocktails/p0/display";
    h.setMediaReply(() => failure(403, "FORBIDDEN_SCOPE"));
    expect(await h.store.getCachedMediaBlob(url, { onAuthWipeRequired })).toBeNull();
    h.setMediaReply(() => failure(503, "SERVICE_UNAVAILABLE"));
    expect(await h.store.getCachedMediaBlob(url, { onAuthWipeRequired })).toBeNull();
    expect(onAuthWipeRequired).not.toHaveBeenCalled();
    h.setMediaReply(() => failure(401, "DISPLAY_SESSION_REVOKED"));
    expect(await h.store.getCachedMediaBlob(url, { onAuthWipeRequired })).toBeNull();
    expect(onAuthWipeRequired).toHaveBeenCalledWith("DISPLAY_SESSION_REVOKED");
  });

  it("unpairs when the background media sync hits a revoked session", async () => {
    const h = harness();
    h.setMediaReply(() => failure(401, "DISPLAY_SESSION_REVOKED"));
    h.reply(() => ok());
    await h.start();
    expect(h.status()).toBe("Unpaired");
    expect(h.onUnpaired).toHaveBeenCalledWith("DISPLAY_SESSION_REVOKED");
    expect(h.idb.record()).toBeUndefined();
  });

  it("does not let a media response that lands after a wipe repopulate the cache", async () => {
    let release!: (res: Response) => void;
    const h = harness();
    h.setMediaReply(() => new Promise<Response>((resolve) => (release = resolve)));
    const pending = h.store.getCachedMediaBlob("/api/v1/media/cocktails/p0/display");
    await flush();
    await h.store.wipeDisplayCache();
    release(webp());
    expect(await pending).toBeNull();
    expect(h.cache.paths(PROMO_MEDIA_CACHE_NAME)).toEqual([]);
  });
});

describe("hung storage, stopped runs and foreign media URLs", () => {
  it("still returns media and finishes a wipe when the Cache API never settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hang = () => new Promise<never>(() => undefined);
      const store = createOfflineStore({
        indexedDB: null,
        caches: { open: hang, delete: hang } as unknown as CacheStorage,
        fetch: async () => webp(),
      });
      const blob = store.getCachedMediaBlob("/api/v1/media/cocktails/p0/display");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await blob).not.toBeNull();
      const wiped = store.wipeDisplayCache();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(wiped).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts background media downloads on stop", async () => {
    const h = harness();
    h.setMediaReply(() => new Promise<Response>(() => undefined));
    h.reply(() => ok());
    await h.start();
    const signal = h.mediaSignals[0];
    expect(signal!.aborted).toBe(false);
    h.controller.stop();
    expect(signal!.aborted).toBe(true);
  });

  it("leaves no timer behind when a listener stops the controller", async () => {
    const time = new FakeTime();
    const controller = createPromotionPollingController({
      clock: time.clock,
      timers: time.timers,
      fetch: async () => ok(),
      store: createOfflineStore({ indexedDB: null, caches: null }),
      onStateChange: () => controller.stop(),
    });
    await controller.start();
    expect(time.pending.size).toBe(0);
  });

  it("never requests media from another origin", async () => {
    const h = harness();
    const path = "/api/v1/media/cocktails/p0/display";
    for (const url of [`https://evil.test${path}`, `//evil.test${path}`, `/\\evil.test${path}`]) {
      expect(await h.store.getCachedMediaBlob(url)).toBeNull();
      const payload = deck({ avatars: 0 });
      payload.slides[0]!.heroPhoto.displayUrl = url;
      await h.store.syncMediaCacheForDeck(payload);
    }
    expect(h.mediaCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T13
// ---------------------------------------------------------------------------

describe("T13 dual-clock QR watchdog", () => {
  it("expires at the 60s buffer on the monotonic clock despite wall-clock drift", async () => {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    h.time.wallOffset += 50 * 60_000;
    await h.time.advance(2_639_000);
    expect(h.status()).toBe("DegradedOfflineQrValid");
    expect(h.controller.getState().qrVisible).toBe(true);
    await h.time.advance(1_000);
    await h.controller.evaluateNow();
    expect(h.status()).toBe("DegradedOfflineQrExpired");
    expect(h.controller.getState().qrVisible).toBe(false);
  });

  it("lets a 304 reset the offline clock without extending the QR token", async () => {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    h.time.mono += 600_000;
    h.reply(notModified);
    await h.checkIn();
    expect(h.status()).toBe("ActiveOnline");
    expect(h.header(1)).toBe('"deck-a"');
    expect(h.idb.record()!.qrTokenRemainingAtCheckInMs).toBe(2_100_000);
    await h.time.advance(2_039_000);
    expect(h.controller.getState().qrVisible).toBe(true);
    await h.time.advance(1_000);
    await h.controller.evaluateNow();
    expect(h.status()).toBe("DegradedOfflineQrExpired");
    expect(h.controller.getState().qrVisible).toBe(false);
  });

  it("degrades from the 5s watchdog alone while the next poll is far off", async () => {
    const h = harness();
    h.reply(() => ok(deck({ ttlSeconds: 600 })));
    await h.start();
    h.reply(() => failure(429, "RATE_LIMITED", { "Retry-After": "3600" }));
    await h.checkIn();
    await h.time.advance(535_000);
    expect(h.status()).toBe("DegradedOfflineQrValid");
    await h.time.advance(5_000);
    expect(h.status()).toBe("DegradedOfflineQrExpired");
    expect(h.deckCalls).toHaveLength(2);
  });

  it("keeps the remaining lifetime an integer and drops If-None-Match once expired", async () => {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    h.time.mono += 600_000.4;
    h.reply(notModified);
    await h.checkIn();
    expect(h.idb.record()!.qrTokenRemainingAtCheckInMs).toBe(2_099_999);
    h.time.mono += 2_050_000;
    await h.checkIn();
    expect(h.header(2)).toBeUndefined();
  });

  it("boots expired after a backward clock jump and re-syncs with a full 200", async () => {
    const first = harness();
    first.reply(() => ok());
    await first.start();
    first.controller.stop();
    first.time.wallOffset -= 5_000;

    const h = harness({ idb: first.idb, cache: first.cache, time: first.time });
    await h.start();
    expect(h.status()).toBe("DegradedOfflineQrExpired");
    expect(h.controller.getState()).toMatchObject({ backwardClockJumpDetected: true, qrVisible: false });
    expect(h.header(0)).toBeUndefined();
    expect(h.deckCalls[0]).toMatchObject({ cache: "no-store", credentials: "same-origin" });

    h.reply(() => ok(deck({ version: "deck-b", ttlSeconds: 1500 })));
    await h.checkIn();
    expect(h.header(1)).toBeUndefined();
    expect(h.status()).toBe("ActiveOnline");
    await h.time.advance(1_439_000);
    expect(h.controller.getState().qrVisible).toBe(true);
    await h.time.advance(1_000);
    expect(h.controller.getState().qrVisible).toBe(false);
  });

  it("anchors a cold reload to the persisted wall clock", async () => {
    const record: PersistedPromoCacheRecord = {
      etag: '"deck-a"',
      cachedDeck: deck(),
      lastCheckInClientEpochMs: 10_000_000,
      qrTokenRemainingAtCheckInMs: 2_700_000,
    };
    const at = (elapsed: number) =>
      evaluateColdBootCache(record, { nowEpochMs: () => 10_000_000 + elapsed, nowMonotonicMs: () => 7 });
    expect(at(2_639_999)).toMatchObject({ bootStatus: "DegradedOfflineQrValid" });
    expect(at(2_640_000)).toMatchObject({ bootStatus: "DegradedOfflineQrExpired" });
    expect(at(OFFLINE_CUTOFF_MS - 1)).toMatchObject({ bootStatus: "DegradedOfflineQrExpired" });
    expect(at(OFFLINE_CUTOFF_MS)).toEqual({ bootStatus: "OfflineCutoffWiped", requiresWipe: true });
    expect(evaluateColdBootCache(null, { nowEpochMs: () => 0, nowMonotonicMs: () => 0 })).toMatchObject({
      bootStatus: "NoCache",
    });
  });
});

// ---------------------------------------------------------------------------
// T14
// ---------------------------------------------------------------------------

describe("T14 12-hour offline wipe", () => {
  async function expectWiped(h: ReturnType<typeof harness>) {
    await flush();
    expect(h.status()).toBe("OfflineCutoffWiped");
    expect(h.controller.getState()).toMatchObject({ cachedDeck: null, etag: null, qrVisible: false });
    expect(h.idb.record()).toBeUndefined();
    expect(h.cache.has(PROMO_MEDIA_CACHE_NAME)).toBe(false);
    expect(h.revoke).toHaveBeenCalled();
  }

  it("cuts off at exactly 12 hours", () => {
    expect(OFFLINE_CUTOFF_MS).toBe(43_200_000);
  });

  it("wipes mid-session, keeps polling at 120s and recovers on 200", async () => {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    await h.time.advance(OFFLINE_CUTOFF_MS - 1_000);
    expect(h.status()).toBe("DegradedOfflineQrExpired");
    // No poll falls in this last second, so only the 5s watchdog can trigger the wipe.
    const polls = h.deckCalls.length;
    await h.time.advance(1_000);
    expect(h.deckCalls).toHaveLength(polls);
    await expectWiped(h);

    const before = h.deckCalls.length;
    await h.time.advance(120_000);
    expect(h.deckCalls.length).toBeGreaterThan(before);
    expect(h.time.pollDelay()).toBe(120_000);

    h.setFallback(() => ok());
    const reconnect = h.deckCalls.length;
    await h.time.advance(120_000);
    expect(h.header(reconnect)).toBeUndefined();
    expect(h.status()).toBe("ActiveOnline");
    expect(h.idb.record()!.cachedDeck).not.toBeNull();
    expect(h.cache.has(PROMO_MEDIA_CACHE_NAME)).toBe(true);
  });

  it("wipes on cold boot before any deck is handed to the UI", async () => {
    const first = harness();
    first.reply(() => ok());
    await first.start();
    first.controller.stop();
    first.time.wallOffset += OFFLINE_CUTOFF_MS;

    const h = harness({ idb: first.idb, cache: first.cache, time: first.time });
    await h.start();
    await expectWiped(h);
    expect(h.onDeckUpdated).not.toHaveBeenCalled();
    expect(h.header(0)).toBeUndefined();

    h.reply(() => ok());
    await h.checkIn();
    expect(h.status()).toBe("ActiveOnline");
  });
});

// ---------------------------------------------------------------------------
// Failed wipes and cold-boot media
// ---------------------------------------------------------------------------

describe("failed IndexedDB clear during a wipe", () => {
  async function paired() {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    return h;
  }

  it("retries the clear once and keeps the database when the retry works", async () => {
    const h = await paired();
    h.idb.failClears(1);
    await h.store.wipeDisplayCache();
    expect(h.idb.clearCalls()).toBe(2);
    expect(h.idb.record()).toBeUndefined();
    expect(h.idb.deleted).toEqual([]);
  });

  it("deletes the database when the retry also fails", async () => {
    const h = await paired();
    h.idb.failClears(2);
    await h.store.wipeDisplayCache();
    expect(h.idb.deleted).toEqual(["homebar_promo_cache"]);
    expect(h.idb.record()).toBeUndefined();
    await expect(h.store.loadState()).resolves.toBeNull();
  });

  it.each(["error", "blocked"] as const)("still finishes the wipe when the delete reports %s", async (outcome) => {
    const h = await paired();
    h.controller.stop();
    h.idb.failClears(2);
    h.idb.setDeleteOutcome(outcome);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const wiped = h.store.wipeDisplayCache();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(wiped).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    expect(h.cache.has(PROMO_MEDIA_CACHE_NAME)).toBe(false);
    expect(warn.mock.calls.map((args: unknown[]) => args[0])).toContain("[promotion] Could not delete the display state database");
  });
});

describe("cold-boot media", () => {
  const hero = (id: string) => `/api/v1/media/cocktails/${id}/display`;

  /** A second boot over the storage a paired, then stopped, display left behind. */
  async function rebooted(payload = deck({ heroes: 100 })) {
    const first = harness();
    first.reply(() => ok(payload));
    await first.start();
    first.controller.stop();
    return harness({ idb: first.idb, cache: first.cache, time: first.time });
  }

  it("wipes orphaned media on an offline boot with no cached deck", async () => {
    const h = harness();
    const media = await h.cache.storage.open(PROMO_MEDIA_CACHE_NAME);
    await media.put(hero("orphan"), webp());
    await h.start();
    expect(h.status()).toBe("OfflineCutoffWiped");
    expect(h.cache.paths(PROMO_MEDIA_CACHE_NAME)).toEqual([]);
  });

  it("protects the cached deck's media from eviction before any check-in succeeds", async () => {
    const h = await rebooted();
    await h.start();
    expect(await h.store.getCachedMediaBlob(hero("extra"))).not.toBeNull();
    const paths = h.cache.paths(PROMO_MEDIA_CACHE_NAME);
    expect(paths).not.toContain(hero("extra"));
    expect(paths).toContain(hero("p0"));
  });

  it("prefetches missing media on the first 304 only", async () => {
    const h = await rebooted(deck({ heroes: 3 }));
    const media = await h.cache.storage.open(PROMO_MEDIA_CACHE_NAME);
    await media.delete(hero("p1"));
    h.reply(notModified);
    await h.start();
    expect(h.header(0)).toBe('"deck-a"');
    expect(h.mediaCalls).toEqual([hero("p1")]);
    expect(h.cache.paths(PROMO_MEDIA_CACHE_NAME)).toContain(hero("p1"));

    await media.delete(hero("p2"));
    h.reply(notModified);
    await h.checkIn();
    expect(h.mediaCalls).toEqual([hero("p1")]);
  });

  it("unpairs when the 304 prefetch hits a revoked session", async () => {
    const h = await rebooted(deck({ heroes: 3 }));
    await (await h.cache.storage.open(PROMO_MEDIA_CACHE_NAME)).delete(hero("p1"));
    h.setMediaReply(() => failure(401, "DISPLAY_SESSION_REVOKED"));
    h.reply(notModified);
    await h.start();
    expect(h.status()).toBe("Unpaired");
    expect(h.onUnpaired).toHaveBeenCalledWith("DISPLAY_SESSION_REVOKED");
  });
});

// ---------------------------------------------------------------------------
// T15
// ---------------------------------------------------------------------------

describe("T15 cadence and backoff", () => {
  it("follows 30s polls, the 10s timeout, 15-30-60-120 backoff, Retry-After and reset", async () => {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    expect(h.time.pollDelay()).toBe(30_000);
    h.reply(notModified);
    await h.checkIn();
    expect(h.time.pollDelay()).toBe(30_000);

    let signal: AbortSignal | undefined;
    h.reply(
      () =>
        new Promise<Response>((_, reject) => {
          signal = h.deckCalls.at(-1)!.signal!;
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const hung = h.controller.triggerCheckInNow();
    void h.controller.triggerCheckInNow();
    await flush();
    expect(h.deckCalls).toHaveLength(3);
    await h.time.advance(9_999);
    expect(signal!.aborted).toBe(false);
    await h.time.advance(1);
    await hung;
    expect(signal!.aborted).toBe(true);
    expect(h.time.pollDelay()).toBe(15_000);

    const unavailable = () => failure(503, "SERVICE_UNAVAILABLE");
    for (const expected of [30_000, 60_000, 120_000]) {
      h.reply(unavailable);
      await h.checkIn();
      expect(h.time.pollDelay()).toBe(expected);
    }
    h.reply(() => failure(429, "RATE_LIMITED", { "Retry-After": "150" }));
    await h.checkIn();
    expect(h.time.pollDelay()).toBe(150_000);
    h.reply(unavailable);
    await h.checkIn();
    expect(h.time.pollDelay()).toBe(120_000);
    h.reply(() => ok());
    await h.checkIn();
    expect(h.controller.getState().backoffStep).toBe(0);
    expect(h.time.pollDelay()).toBe(30_000);
    expect(h.revoke).not.toHaveBeenCalled();
  });

  it("honours a larger Retry-After from the header or the error body", async () => {
    const h = harness();
    h.reply(() => failure(429, "RATE_LIMITED", { "Retry-After": "45" }));
    await h.start();
    expect(h.time.pollDelay()).toBe(45_000);
    h.reply(() => failure(503, "SERVICE_UNAVAILABLE", {}, { retryAfterSeconds: 90 }));
    await h.checkIn();
    expect(h.time.pollDelay()).toBe(90_000);
  });

  it.each([
    [0, 27_000, 12_750],
    [1, 33_000, 17_250],
  ])("jitter at rng=%s stays inside the bounds", async (value, steady, firstBackoff) => {
    const time = new FakeTime();
    const replies = [ok(), failure(500, "INTERNAL_ERROR")];
    const controller = createPromotionPollingController({
      clock: time.clock,
      timers: time.timers,
      random: () => value,
      fetch: async () => replies.shift()!,
      store: createOfflineStore({ indexedDB: null, caches: null }),
    });
    await controller.start();
    expect(time.pollDelay()).toBe(steady);
    await controller.triggerCheckInNow();
    expect(time.pollDelay()).toBe(firstBackoff);
    controller.destroy();
    expect(time.pending.size).toBe(0);
  });

  it("shows the zero-data reconnecting state when booting offline with no cache", async () => {
    const h = harness();
    await h.start();
    expect(h.status()).toBe("OfflineCutoffWiped");
    expect(h.controller.getState()).toMatchObject({ cachedDeck: null, isBooting: false });
    expect(h.time.pollDelay()).toBe(15_000);
  });
});

// ---------------------------------------------------------------------------
// T16
// ---------------------------------------------------------------------------

describe("T16 wipe versus non-wipe error codes", () => {
  it("preserves everything on 403 FORBIDDEN_SCOPE", async () => {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    h.reply(() => failure(403, "FORBIDDEN_SCOPE"));
    await h.checkIn();
    await h.controller.handleExternalStatusCode(403, "FORBIDDEN_SCOPE");
    expect(warn).toHaveBeenCalledWith("[promotion] Non-fatal 403 FORBIDDEN_SCOPE; preserving display cache");
    expect(h.status()).toBe("ActiveOnline");
    expect(h.idb.record()!.cachedDeck).not.toBeNull();
    expect(h.cache.has(PROMO_MEDIA_CACHE_NAME)).toBe(true);
    expect(h.revoke).not.toHaveBeenCalled();
    expect(h.time.pollDelay()).toBe(30_000);
  });

  it.each([
    [401, "DISPLAY_SESSION_REVOKED"],
    [401, "DISPLAY_SESSION_EXPIRED"],
    [401, "DISPLAY_SESSION_INVALID"],
    [403, "PROMOTION_DISPLAY_REQUIRED"],
  ])("halts, wipes and unpairs on %s %s", async (status, code) => {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    h.reply(() => failure(status, code));
    await h.checkIn();
    expect(h.status()).toBe("Unpaired");
    expect(h.controller.getState()).toMatchObject({ cachedDeck: null, etag: null, qrVisible: false });
    expect(h.onUnpaired).toHaveBeenCalledExactlyOnceWith(code);
    expect(h.idb.record()).toBeUndefined();
    expect(h.cache.has(PROMO_MEDIA_CACHE_NAME)).toBe(false);
    expect(h.revoke).toHaveBeenCalled();
    expect(h.time.pending.size).toBe(0);
  });

  it("reports one unpair for repeated wipe signals", async () => {
    const h = harness();
    h.reply(() => ok());
    await h.start();
    await h.controller.handleExternalStatusCode(401, "DISPLAY_SESSION_REVOKED");
    await h.controller.handleExternalStatusCode(401, "DISPLAY_SESSION_REVOKED");
    expect(h.onUnpaired).toHaveBeenCalledTimes(1);
  });

  it("can be restarted after re-pairing", async () => {
    const h = harness();
    h.reply(() => failure(401, "DISPLAY_SESSION_INVALID"));
    await h.start();
    expect(h.status()).toBe("Unpaired");
    h.reply(() => ok());
    await h.start();
    expect(h.status()).toBe("ActiveOnline");
  });

  it("ignores a response that arrives after stop", async () => {
    let release!: (res: Response) => void;
    const h = harness();
    h.reply(() => new Promise<Response>((resolve) => (release = resolve)));
    const started = h.controller.start();
    await flush();
    h.controller.stop();
    release(ok());
    await started;
    expect(h.controller.getState().cachedDeck).toBeNull();
    expect(h.time.pending.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Static invariants and the offline shell worker
// ---------------------------------------------------------------------------

const root = fileURLToPath(new URL("../..", import.meta.url));

describe("static invariants", () => {
  it("never uses setInterval in the display components either", () => {
    const components = `${root}src/components/promotion/`;
    const files = readdirSync(components, { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) expect(readFileSync(components + name, "utf8"), name).not.toMatch(/\bsetInterval\b/);
  });

  const dir = `${root}src/modules/promotion/client/`;
  const sources = readdirSync(dir).map((name) => readFileSync(dir + name, "utf8"));
  const worker = readFileSync(`${root}public/promotion-sw.js`, "utf8");

  it("never uses setInterval", () => {
    for (const source of [...sources, worker]) expect(source).not.toMatch(/\bsetInterval\b/);
  });

  it("imports only sibling client modules", () => {
    for (const source of sources) {
      for (const [, specifier] of source.matchAll(/(?:from|import\()\s*["']([^"']+)["']/g)) {
        expect(specifier).toMatch(/^\.\/(offline-store|polling)$/);
      }
    }
  });
});

describe("promotion-sw.js", () => {
  const SHELL = "homebar-promo-shell-v1";

  function loadWorker() {
    const cache = fakeCaches();
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    let network: (url: string) => Response = () => new Response("ok");
    let online = true;
    runInNewContext(readFileSync(`${root}public/promotion-sw.js`, "utf8"), {
      self: {
        location: { origin: ORIGIN },
        addEventListener: (type: string, listener: never) => listeners.set(type, listener),
        skipWaiting: vi.fn(),
        clients: { claim: async () => undefined },
      },
      caches: cache.storage,
      URL,
      Response,
      AbortController,
      setTimeout,
      clearTimeout,
      fetch: async (input: string | { url: string }) => {
        if (!online) throw new TypeError("offline");
        return network(absolute(input));
      },
    });
    const dispatch = async (type: string, event: Record<string, unknown>) => {
      const waits: unknown[] = [];
      listeners.get(type)!({ ...event, waitUntil: (p: unknown) => waits.push(p) });
      await Promise.all(waits);
    };
    const request = (path: string, mode = "cors") => {
      let response: Promise<Response> | undefined;
      listeners.get("fetch")!({
        request: { url: ORIGIN + path, method: "GET", mode },
        respondWith: (p: Promise<Response>) => (response = p),
      });
      return response;
    };
    return {
      cache,
      dispatch,
      request,
      cacheShell: (assetUrls: string[]) => dispatch("message", { data: { type: "CACHE_SHELL", assetUrls } }),
      setNetwork: (next: typeof network) => (network = next),
      goOffline: () => (online = false),
    };
  }

  it("stores only the document and listed static assets, then serves them offline", async () => {
    const sw = loadWorker();
    await sw.cacheShell(["/_next/static/a.js", "/_next/static/old.js"]);
    await sw.cacheShell(["/_next/static/a.js", "/api/v1/promotion/deck", "https://evil.test/_next/static/x.js"]);
    expect(sw.cache.paths(SHELL).sort()).toEqual(["/_next/static/a.js", "/promotion"]);
    sw.goOffline();
    expect((await sw.request("/promotion", "navigate"))!.status).toBe(200);
    expect((await sw.request("/_next/static/a.js"))!.status).toBe(200);
  });

  it("never handles /api and never overwrites the document on navigation", async () => {
    const sw = loadWorker();
    sw.setNetwork(() => new Response("paired"));
    await sw.cacheShell([]);
    expect(sw.request("/api/v1/promotion/deck")).toBeUndefined();
    expect(sw.request("/api/v1/media/cocktails/p/display")).toBeUndefined();
    sw.setNetwork(() => new Response("pairing screen"));
    expect(await (await sw.request("/promotion", "navigate"))!.text()).toBe("pairing screen");
    sw.setNetwork(() => new Response("down", { status: 503 }));
    expect(await (await sw.request("/promotion", "navigate"))!.text()).toBe("paired");
    expect((await sw.request("/_next/static/missing.js"))!.status).toBe(503);
    expect(sw.cache.paths(SHELL)).toEqual(["/promotion"]);
  });

  it("keeps the previous shell when an update is incomplete", async () => {
    const sw = loadWorker();
    await sw.cacheShell(["/_next/static/a.js"]);
    sw.setNetwork((url) => new Response("x", { status: url.includes("b.js") ? 404 : 200 }));
    await sw.cacheShell(["/_next/static/b.js"]);
    expect(sw.cache.paths(SHELL).sort()).toEqual(["/_next/static/a.js", "/promotion"]);
  });

  it("caches assets named by the document before storing the document", async () => {
    const sw = loadWorker();
    const html = '<script src="/_next/static/chunks/new.js"></script><link href="/_next/static/css/a.css?v=1&amp;d=2">';
    const stored: string[] = [];
    const open = sw.cache.storage.open.bind(sw.cache.storage);
    sw.cache.storage.open = async (name: string) => {
      const cache = await open(name);
      const put = cache.put.bind(cache);
      cache.put = async (key, res) => {
        stored.push(new URL(absolute(key as string)).pathname);
        await put(key, res);
      };
      return cache;
    };
    sw.setNetwork((url) => new Response(url.endsWith("/promotion") ? html : "asset"));
    await sw.cacheShell(["/_next/static/a.js"]);
    expect([...stored].sort()).toEqual(
      ["/_next/static/a.js", "/_next/static/chunks/new.js", "/_next/static/css/a.css", "/promotion"].sort(),
    );
    expect(stored.at(-1)).toBe("/promotion");

    // A referenced asset that cannot be fetched keeps the previous shell.
    sw.setNetwork((url) =>
      url.endsWith("/promotion")
        ? new Response('<script src="/_next/static/chunks/gone.js"></script>')
        : new Response("x", { status: url.endsWith("gone.js") ? 404 : 200 }),
    );
    await sw.cacheShell(["/_next/static/a.js"]);
    sw.goOffline();
    expect(await (await sw.request("/promotion", "navigate"))!.text()).toBe(html);
  });

  it("removes only older shell caches on activate", async () => {
    const sw = loadWorker();
    for (const name of ["homebar-promo-shell-v0", SHELL, PROMO_MEDIA_CACHE_NAME]) await sw.cache.storage.open(name);
    await sw.dispatch("activate", {});
    expect(await sw.cache.storage.keys()).toEqual([SHELL, PROMO_MEDIA_CACHE_NAME]);
  });
});
