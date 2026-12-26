// Browser-only Promotion Display persistence and dual-clock evaluation (STR-032, DOM-006 §4).
// Imports nothing: no server, Node or database modules may reach the display bundle.

// ---------------------------------------------------------------------------
// CTR-006 wire types (`GET /api/v1/promotion/deck`)
// ---------------------------------------------------------------------------

export interface PromotionRotationSettings {
  slideDurationSeconds: number;
  rotateCommentsWithinSlide: boolean;
  commentRotationSeconds: number;
}

export interface PromotionHeroPhoto {
  photoId: string;
  displayUrl: string;
  width: number;
  height: number;
}

export interface PromotionAggregateRating {
  averageRating: number | null;
  reviewCount: number;
}

export interface PromotionHighRaterComment {
  reviewId: string;
  cocktailId: string;
  rating: number;
  comment: string;
  authorDisplayName: string;
  authorAvatarUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PromotionSlide {
  cocktailId: string;
  name: string;
  description: string;
  isPinned: boolean;
  tags: string[];
  keyIngredients: string[];
  heroPhoto: PromotionHeroPhoto;
  aggregateRating: PromotionAggregateRating;
  highRaterComments: PromotionHighRaterComment[];
  qrUrl: string | null;
}

export interface PromotionDeckPayload {
  deckVersion: string;
  serverTime: string;
  qrTokenExpiresAt: string | null;
  rotationSettings: PromotionRotationSettings;
  standbyQrUrl: string | null;
  slides: PromotionSlide[];
}

/** The only shape ever written to IndexedDB. No credentials, no `performance.now()`. */
export interface PersistedPromoCacheRecord {
  etag: string | null;
  cachedDeck: PromotionDeckPayload | null;
  lastCheckInClientEpochMs: number | null;
  qrTokenRemainingAtCheckInMs: number | null;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const QR_SAFETY_BUFFER_MS = 60_000;
export const OFFLINE_CUTOFF_MS = 43_200_000;
export const WATCHDOG_INTERVAL_MS = 5_000;
export const POLL_TIMEOUT_MS = 10_000;

export const PROMO_DB_NAME = "homebar_promo_cache";
export const PROMO_DB_VERSION = 1;
export const PROMO_STORE_NAME = "runtime";
export const PROMO_STATE_KEY = "state";
export const PROMO_MEDIA_CACHE_NAME = "homebar-promo-media-v1";
export const MAX_CACHED_HERO_PHOTOS = 100;
export const MAX_CACHED_AVATARS = 100;

const HERO_PATH_PREFIX = "/api/v1/media/cocktails/";
const AVATAR_PATH_PREFIX = "/api/v1/media/avatars/";
/** Bounds an IndexedDB request that never settles, so it cannot stall the display. */
const IDB_TIMEOUT_MS = 5_000;
const PREFETCH_TIMEOUT_MS = 30_000;
const SAME_ORIGIN_BASE = "http://same-origin.invalid";

// ---------------------------------------------------------------------------
// Dual-clock evaluator
// ---------------------------------------------------------------------------

export interface PromoClock {
  nowEpochMs(): number;
  nowMonotonicMs(): number;
}

export const browserClock: PromoClock = {
  nowEpochMs: () => Date.now(),
  nowMonotonicMs: () => performance.now(),
};

/** In-memory clock anchor. `lastSuccessfulCheckInMonotonicMs` is never persisted. */
export interface ClockAnchor {
  lastSuccessfulCheckInMonotonicMs: number | null;
  coldReloadBaseElapsedMs: number;
  backwardClockJumpDetected: boolean;
  qrTokenRemainingAtCheckInMs: number | null;
}

export type ColdBootResult =
  | { bootStatus: "NoCache"; requiresWipe: false }
  | { bootStatus: "OfflineCutoffWiped"; requiresWipe: true }
  | {
      bootStatus: "DegradedOfflineQrValid" | "DegradedOfflineQrExpired";
      requiresWipe: false;
      anchor: ClockAnchor;
    };

export function evaluateColdBootCache(
  persisted: PersistedPromoCacheRecord | null | undefined,
  clock: PromoClock,
): ColdBootResult {
  if (!persisted || !persisted.cachedDeck || typeof persisted.lastCheckInClientEpochMs !== "number") {
    return { bootStatus: "NoCache", requiresWipe: false };
  }
  const offlineElapsedMs = clock.nowEpochMs() - persisted.lastCheckInClientEpochMs;
  if (offlineElapsedMs >= OFFLINE_CUTOFF_MS) {
    return { bootStatus: "OfflineCutoffWiped", requiresWipe: true };
  }
  const backwardClockJumpDetected = offlineElapsedMs < 0;
  const remaining = persisted.qrTokenRemainingAtCheckInMs;
  const anchor: ClockAnchor = {
    lastSuccessfulCheckInMonotonicMs: clock.nowMonotonicMs(),
    coldReloadBaseElapsedMs: backwardClockJumpDetected ? 0 : offlineElapsedMs,
    backwardClockJumpDetected,
    qrTokenRemainingAtCheckInMs: remaining,
  };
  const expired =
    backwardClockJumpDetected || remaining === null || remaining - offlineElapsedMs <= QR_SAFETY_BUFFER_MS;
  return {
    bootStatus: expired ? "DegradedOfflineQrExpired" : "DegradedOfflineQrValid",
    requiresWipe: false,
    anchor,
  };
}

export interface ClockWatchdogResult {
  elapsedSinceCheckInMs: number;
  qrRemainingMs: number;
  offlineCutoffReached: boolean;
  qrExpired: boolean;
}

export function elapsedSinceCheckIn(anchor: ClockAnchor, clock: PromoClock): number {
  if (anchor.lastSuccessfulCheckInMonotonicMs === null) return 0;
  return anchor.coldReloadBaseElapsedMs + (clock.nowMonotonicMs() - anchor.lastSuccessfulCheckInMonotonicMs);
}

export function evaluateClockWatchdog(anchor: ClockAnchor, clock: PromoClock): ClockWatchdogResult {
  const elapsed = elapsedSinceCheckIn(anchor, clock);
  const qrRemainingMs = (anchor.qrTokenRemainingAtCheckInMs ?? 0) - elapsed;
  return {
    elapsedSinceCheckInMs: elapsed,
    qrRemainingMs,
    offlineCutoffReached: elapsed >= OFFLINE_CUTOFF_MS,
    qrExpired: anchor.backwardClockJumpDetected || qrRemainingMs <= QR_SAFETY_BUFFER_MS,
  };
}

// ---------------------------------------------------------------------------
// Storage: IndexedDB record + Cache API media
// ---------------------------------------------------------------------------

export interface MediaFetchOptions {
  signal?: AbortSignal;
  onAuthWipeRequired?: (code: string) => void;
}

export interface OfflineStore {
  loadState(): Promise<PersistedPromoCacheRecord | null>;
  saveState(record: PersistedPromoCacheRecord): Promise<void>;
  syncMediaCacheForDeck(deck: PromotionDeckPayload, opts?: MediaFetchOptions): Promise<void>;
  getCachedMediaBlob(url: string, opts?: MediaFetchOptions): Promise<Blob | null>;
  wipeDisplayCache(revokeObjectUrls?: () => void): Promise<void>;
  /** Removes all cached media, for a boot that finds media but no deck record. */
  wipeMediaCache(): Promise<void>;
  /** Marks a deck restored from storage as in use, so the ceiling never evicts its media. */
  protectDeckMedia(deck: PromotionDeckPayload): void;
}

export interface OfflineStoreDeps {
  /** `null` disables the layer; `undefined` uses the browser global when present. */
  indexedDB?: IDBFactory | null;
  caches?: CacheStorage | null;
  fetch?: typeof fetch;
}

type MediaClass = "hero" | "avatar";

function mediaPath(url: string): string {
  try {
    return new URL(url, "http://localhost").pathname;
  } catch {
    return "";
  }
}

function mediaClass(url: string): MediaClass | null {
  const path = mediaPath(url);
  if (path.startsWith(HERO_PATH_PREFIX)) return "hero";
  if (path.startsWith(AVATAR_PATH_PREFIX)) return "avatar";
  return null;
}

/** Media may only be requested from this origin, by a root-relative path. */
function isSameOriginPath(url: string): boolean {
  if (!url.startsWith("/") || url.startsWith("//")) return false;
  try {
    // Also catches spellings such as "/\\host" that the URL parser reads as another origin.
    return new URL(url, SAME_ORIGIN_BASE).origin === SAME_ORIGIN_BASE;
  } catch {
    return false;
  }
}

const CEILINGS: Record<MediaClass, number> = { hero: MAX_CACHED_HERO_PHOTOS, avatar: MAX_CACHED_AVATARS };

function deckMediaUrls(deck: PromotionDeckPayload): string[] {
  const heroes = new Map<string, string>();
  const avatars = new Map<string, string>();
  for (const slide of deck.slides) {
    const hero = slide.heroPhoto?.displayUrl;
    if (hero && isSameOriginPath(hero) && mediaClass(hero) === "hero" && heroes.size < MAX_CACHED_HERO_PHOTOS) {
      heroes.set(mediaPath(hero), hero);
    }
    for (const comment of slide.highRaterComments ?? []) {
      const avatar = comment.authorAvatarUrl;
      if (avatar && isSameOriginPath(avatar) && mediaClass(avatar) === "avatar" && avatars.size < MAX_CACHED_AVATARS) {
        avatars.set(mediaPath(avatar), avatar);
      }
    }
  }
  return [...heroes.values(), ...avatars.values()];
}

/** Rejects if a browser storage call never settles. The call itself cannot be cancelled. */
function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Storage operation timed out")), timeoutMs);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Runs tasks one at a time so ceilings hold and a wipe is never overtaken by an older write. */
function createQueue(taskTimeoutMs?: number) {
  let tail: Promise<unknown> = Promise.resolve();
  return function run<T>(task: () => Promise<T>): Promise<T> {
    const start = () => (taskTimeoutMs === undefined ? task() : withTimeout(task(), taskTimeoutMs));
    const next = tail.then(start, start);
    tail = next.catch(() => undefined);
    return next;
  };
}

async function readErrorCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: { code?: unknown } } | null;
    const code = body?.error?.code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

function idbRun<T>(
  factory: IDBFactory,
  mode: IDBTransactionMode,
  operate: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("IndexedDB timed out")), IDB_TIMEOUT_MS);
    const fail = (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    };
    try {
      const open = factory.open(PROMO_DB_NAME, PROMO_DB_VERSION);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(PROMO_STORE_NAME)) {
          open.result.createObjectStore(PROMO_STORE_NAME);
        }
      };
      open.onerror = () => fail(open.error);
      open.onsuccess = () => {
        const db = open.result;
        try {
          const tx = db.transaction(PROMO_STORE_NAME, mode);
          const request = operate(tx.objectStore(PROMO_STORE_NAME));
          tx.oncomplete = () => {
            clearTimeout(timer);
            db.close();
            resolve(request.result);
          };
          tx.onabort = tx.onerror = () => {
            db.close();
            fail(tx.error);
          };
        } catch (error) {
          db.close();
          fail(error);
        }
      };
    } catch (error) {
      fail(error);
    }
  });
}

/** Last resort when the state store cannot be cleared. */
function idbDelete(factory: IDBFactory): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("IndexedDB delete timed out")), IDB_TIMEOUT_MS);
    const fail = (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    };
    try {
      const request = factory.deleteDatabase(PROMO_DB_NAME);
      request.onsuccess = () => {
        clearTimeout(timer);
        resolve();
      };
      request.onerror = () => fail(request.error);
      // The delete stays queued and may still succeed once the other connection closes,
      // so keep waiting until the timeout.
      request.onblocked = () => console.warn("[promotion] Display state database delete is blocked");
    } catch (error) {
      fail(error);
    }
  });
}

async function clearState(factory: IDBFactory): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await idbRun(factory, "readwrite", (store) => store.clear());
      return;
    } catch (error) {
      console.warn("[promotion] Could not clear the display state store", error);
    }
  }
  try {
    await idbDelete(factory);
  } catch (error) {
    console.warn("[promotion] Could not delete the display state database", error);
  }
}

export function createOfflineStore(deps: OfflineStoreDeps = {}): OfflineStore {
  // Globals are resolved per call: merely touching them can throw in locked-down TV browsers.
  const idb = (): IDBFactory | null => {
    if (deps.indexedDB !== undefined) return deps.indexedDB;
    try {
      return typeof indexedDB === "undefined" ? null : indexedDB;
    } catch {
      return null;
    }
  };
  const cacheStorage = (): CacheStorage | null => {
    if (deps.caches !== undefined) return deps.caches;
    try {
      return typeof caches === "undefined" ? null : caches;
    } catch {
      return null;
    }
  };
  const doFetch: typeof fetch = (input, init) => (deps.fetch ?? fetch)(input, init);

  const stateQueue = createQueue();
  const mediaQueue = createQueue(IDB_TIMEOUT_MS);
  /** Bumped by every wipe; work started under an older value must not write or return data. */
  let generation = 0;
  let syncAbort: AbortController | null = null;
  let allowedPaths = new Set<string>();

  async function openMediaCache(): Promise<Cache | null> {
    const storage = cacheStorage();
    if (!storage) return null;
    try {
      return await storage.open(PROMO_MEDIA_CACHE_NAME);
    } catch {
      return null;
    }
  }

  function storeMedia(url: string, cls: MediaClass, res: Response, startedAt: number): Promise<void> {
    return mediaQueue(async () => {
      if (startedAt !== generation) return;
      const cache = await openMediaCache();
      // A task that outlived its timeout must not write after a wipe.
      if (!cache || startedAt !== generation) return;
      try {
        const path = mediaPath(url);
        const sameClass = (await cache.keys()).filter((req) => mediaClass(req.url) === cls);
        const present = sameClass.some((req) => mediaPath(req.url) === path);
        if (!present && sameClass.length >= CEILINGS[cls]) {
          // Evict only something the current deck no longer uses.
          const retired = sameClass.find((req) => !allowedPaths.has(mediaPath(req.url)));
          if (!retired) return;
          await cache.delete(retired);
        }
        if (startedAt !== generation) return;
        await cache.put(url, res);
      } catch {
        // Quota or private mode: keep rotating from the network / memory.
      }
    }).catch(() => undefined);
  }

  async function readCachedBlob(url: string): Promise<Blob | null> {
    const cache = await openMediaCache();
    const hit = await cache?.match(url, { ignoreVary: true });
    return hit ? hit.blob() : null;
  }

  async function getCachedMediaBlob(url: string, opts: MediaFetchOptions = {}): Promise<Blob | null> {
    const cls = isSameOriginPath(url) ? mediaClass(url) : null;
    if (!cls) return null;
    const startedAt = generation;
    const request = new AbortController();
    const cancel = () => request.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A slow or broken cache falls through to the network.
      const hit = await withTimeout(readCachedBlob(url), IDB_TIMEOUT_MS).catch(() => null);
      if (hit) return startedAt === generation ? hit : null;

      if (opts.signal?.aborted) return null;
      opts.signal?.addEventListener("abort", cancel);
      // Stays armed until the body has been read.
      timer = setTimeout(cancel, PREFETCH_TIMEOUT_MS);
      const res = await doFetch(url, { credentials: "same-origin", signal: request.signal });
      if (res.status === 200) {
        if (!res.headers.get("Content-Type")?.toLowerCase().startsWith("image/webp")) return null;
        const copy = res.clone();
        const blob = await res.blob();
        if (startedAt !== generation) return null;
        await storeMedia(url, cls, copy, startedAt);
        return startedAt === generation ? blob : null;
      }
      if (res.status === 401 || res.status === 403) {
        const code = await readErrorCode(res);
        if (res.status === 401 && code?.startsWith("DISPLAY_SESSION_")) {
          // A response from before a wipe says nothing about the current session.
          if (startedAt === generation) opts.onAuthWipeRequired?.(code);
        } else if (res.status === 403 && code === "FORBIDDEN_SCOPE") {
          console.warn("[promotion] Non-fatal 403 FORBIDDEN_SCOPE on media; preserving display cache");
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", cancel);
    }
  }

  /** Prunes retired media, then fills the cache with the deck's media so it is available offline. */
  async function syncMediaCacheForDeck(deck: PromotionDeckPayload, opts: MediaFetchOptions = {}): Promise<void> {
    if (opts.signal?.aborted) return;
    syncAbort?.abort();
    const abort = new AbortController();
    syncAbort = abort;
    const cancel = () => abort.abort();
    opts.signal?.addEventListener("abort", cancel);
    const startedAt = generation;
    const stale = () => abort.signal.aborted || startedAt !== generation;
    try {
      const urls = deckMediaUrls(deck);
      const allowed = new Set(urls.map(mediaPath));
      allowedPaths = allowed;
      const cached = await mediaQueue(async () => {
        const present = new Set<string>();
        if (stale()) return null;
        const cache = await openMediaCache();
        if (!cache) return null;
        for (const req of await cache.keys()) {
          if (stale()) return null;
          const path = mediaPath(req.url);
          if (allowed.has(path)) present.add(path);
          else await cache.delete(req);
        }
        return present;
      });
      if (!cached) return;
      for (const url of urls) {
        if (stale()) return;
        if (cached.has(mediaPath(url))) continue;
        let authLost = false;
        await getCachedMediaBlob(url, {
          signal: abort.signal,
          onAuthWipeRequired: (code) => {
            authLost = true;
            opts.onAuthWipeRequired?.(code);
          },
        });
        if (authLost) return;
      }
    } catch {
      // Media sync is best-effort; the next 200 OK retries it.
    } finally {
      opts.signal?.removeEventListener("abort", cancel);
    }
  }

  async function wipeDisplayCache(revokeObjectUrls?: () => void): Promise<void> {
    // Everything before the first await is synchronous.
    try {
      revokeObjectUrls?.();
    } catch (error) {
      console.warn("[promotion] revokeObjectUrls failed during wipe", error);
    }
    generation += 1;
    syncAbort?.abort();
    allowedPaths = new Set();
    await Promise.all([
      stateQueue(async () => {
        const factory = idb();
        if (factory) await clearState(factory);
      }),
      wipeMediaCache(),
    ]);
  }

  function wipeMediaCache(): Promise<void> {
    return mediaQueue(async () => {
      try {
        await cacheStorage()?.delete(PROMO_MEDIA_CACHE_NAME);
      } catch (error) {
        console.warn("[promotion] Could not delete the display media cache", error);
      }
    }).catch((error) => console.warn("[promotion] Timed out deleting the display media cache", error));
  }

  return {
    loadState: () =>
      stateQueue(async () => {
        const factory = idb();
        if (!factory) return null;
        try {
          const record = await idbRun(factory, "readonly", (store) => store.get(PROMO_STATE_KEY));
          return (record as PersistedPromoCacheRecord | undefined) ?? null;
        } catch {
          return null;
        }
      }),
    saveState: (record) => {
      const startedAt = generation;
      // Copy field by field so nothing else can ride along into storage.
      const clean: PersistedPromoCacheRecord = {
        etag: record.etag,
        cachedDeck: record.cachedDeck,
        lastCheckInClientEpochMs: record.lastCheckInClientEpochMs,
        qrTokenRemainingAtCheckInMs: record.qrTokenRemainingAtCheckInMs,
      };
      return stateQueue(async () => {
        const factory = idb();
        if (!factory || startedAt !== generation) return;
        try {
          await idbRun(factory, "readwrite", (store) => store.put(clean, PROMO_STATE_KEY));
        } catch {
          // Quota or private mode: in-memory rotation continues.
        }
      });
    },
    syncMediaCacheForDeck,
    getCachedMediaBlob,
    wipeDisplayCache,
    wipeMediaCache,
    protectDeckMedia: (deck) => {
      allowedPaths = new Set(deckMediaUrls(deck).map(mediaPath));
    },
  };
}

/** Shared instance so the UI's media reads and the controller's wipes see the same generation. */
export const defaultOfflineStore: OfflineStore = createOfflineStore();

export const syncMediaCacheForDeck = (deck: PromotionDeckPayload, opts?: MediaFetchOptions) =>
  defaultOfflineStore.syncMediaCacheForDeck(deck, opts);
export const getCachedMediaBlob = (url: string, opts?: MediaFetchOptions) =>
  defaultOfflineStore.getCachedMediaBlob(url, opts);
export const wipeDisplayCache = (revokeObjectUrls?: () => void) =>
  defaultOfflineStore.wipeDisplayCache(revokeObjectUrls);
