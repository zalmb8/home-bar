// Promotion Display check-in loop and resilience state machine (DOM-006 State Machine 2, ADR-004 §4).
// Every timer is a chained setTimeout, so polls and watchdog ticks can never stack.

import {
  POLL_TIMEOUT_MS,
  WATCHDOG_INTERVAL_MS,
  browserClock,
  defaultOfflineStore,
  elapsedSinceCheckIn,
  evaluateClockWatchdog,
  evaluateColdBootCache,
  type ClockAnchor,
  type OfflineStore,
  type PromoClock,
  type PromotionDeckPayload,
} from "./offline-store";

export const DECK_ENDPOINT = "/api/v1/promotion/deck";
export const POLL_INTERVAL_MS = 30_000;
export const POLL_JITTER_MS = 3_000;
export const BACKOFF_STEPS_MS = [15_000, 30_000, 60_000, 120_000] as const;

const MAX_BACKOFF_STEP = BACKOFF_STEPS_MS.length - 1;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type DisplayRuntimeStatus =
  | "Unpaired"
  | "ActiveOnline"
  | "DegradedOfflineQrValid"
  | "DegradedOfflineQrExpired"
  | "OfflineCutoffWiped";

export interface DisplayClientRuntimeState {
  runtimeStatus: DisplayRuntimeStatus;
  /** True until cached data or a first server answer settles what to render. */
  isBooting: boolean;
  cachedDeck: PromotionDeckPayload | null;
  etag: string | null;
  /** The only signal the UI needs to decide whether a live QR code may be drawn. */
  qrVisible: boolean;
  backwardClockJumpDetected: boolean;
  backoffStep: number;
}

export interface PromoTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PromotionPollingOptions {
  clock?: PromoClock;
  random?: () => number;
  fetch?: typeof fetch;
  store?: OfflineStore;
  timers?: PromoTimers;
  /** Releases the UI's live ObjectURLs; called synchronously at the start of every wipe. */
  revokeObjectUrls?: () => void;
  onStateChange?: (state: DisplayClientRuntimeState) => void;
  onDeckUpdated?: (deck: PromotionDeckPayload) => void;
  onUnpaired?: (errorCode: string) => void;
}

export interface PromotionPollingController {
  /** Runs the cold-boot guard, then the first check-in. */
  start(): Promise<void>;
  stop(): void;
  destroy(): void;
  /** Runs the watchdog now (call on slide transitions). */
  evaluateNow(): Promise<DisplayClientRuntimeState>;
  handleExternalStatusCode(status: number, errorCode: string | null): Promise<void>;
  getState(): DisplayClientRuntimeState;
  triggerCheckInNow(): Promise<void>;
}

type CheckInOutcome =
  | { kind: "ok"; deck: PromotionDeckPayload; etag: string }
  | { kind: "notModified" }
  | { kind: "unpair"; code: string }
  | { kind: "forbiddenScope" }
  | { kind: "transient"; retryAfterMs: number };

function isUnpairSignal(status: number, code: string | null): code is string {
  if (code === null) return false;
  if (status === 401) {
    return code === "DISPLAY_SESSION_REVOKED" || code === "DISPLAY_SESSION_EXPIRED" || code === "DISPLAY_SESSION_INVALID";
  }
  return status === 403 && code === "PROMOTION_DISPLAY_REQUIRED";
}

function isDeckPayload(value: unknown): value is PromotionDeckPayload {
  const deck = value as Partial<PromotionDeckPayload> | null;
  return (
    typeof deck?.deckVersion === "string" &&
    typeof deck.serverTime === "string" &&
    typeof deck.rotationSettings === "object" &&
    Array.isArray(deck.slides)
  );
}

interface ErrorBody {
  error?: { code?: unknown; details?: { retryAfterSeconds?: unknown } | null };
}

async function classifyResponse(res: Response): Promise<CheckInOutcome> {
  if (res.status === 304) return { kind: "notModified" };
  if (res.status === 200) {
    const deck: unknown = await res.json();
    if (!isDeckPayload(deck)) return { kind: "transient", retryAfterMs: 0 };
    return { kind: "ok", deck, etag: res.headers.get("ETag") ?? `"${deck.deckVersion}"` };
  }
  let body: ErrorBody | null = null;
  try {
    body = (await res.json()) as ErrorBody | null;
  } catch {
    // Proxies answer with HTML; treat as an uncoded failure.
  }
  const code = typeof body?.error?.code === "string" ? body.error.code : null;
  if (isUnpairSignal(res.status, code)) return { kind: "unpair", code };
  if (res.status === 403 && code === "FORBIDDEN_SCOPE") return { kind: "forbiddenScope" };

  let retryAfterMs = 0;
  if (res.status === 429 || res.status === 503) {
    for (const candidate of [res.headers.get("Retry-After"), body?.error?.details?.retryAfterSeconds]) {
      const seconds = Number(candidate ?? Number.NaN);
      if (Number.isFinite(seconds)) retryAfterMs = Math.max(retryAfterMs, seconds * 1000);
    }
  }
  return { kind: "transient", retryAfterMs };
}

const emptyAnchor = (): ClockAnchor => ({
  lastSuccessfulCheckInMonotonicMs: null,
  coldReloadBaseElapsedMs: 0,
  backwardClockJumpDetected: false,
  qrTokenRemainingAtCheckInMs: null,
});

export function createPromotionPollingController(options: PromotionPollingOptions = {}): PromotionPollingController {
  const clock = options.clock ?? browserClock;
  const random = options.random ?? Math.random;
  const store = options.store ?? defaultOfflineStore;
  // Wrapped so browser builtins keep their global receiver.
  const doFetch: typeof fetch = (input, init) => (options.fetch ?? fetch)(input, init);
  const timers: PromoTimers = options.timers ?? {
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  let running = false;
  /** Bumped on stop and unpair so late async work is discarded. */
  let runId = 0;
  let status: DisplayRuntimeStatus = "Unpaired";
  let booting = true;
  let deck: PromotionDeckPayload | null = null;
  let etag: string | null = null;
  let anchor = emptyAnchor();
  let backoffStep = 0;
  /** Whether this run has started a media sync; until then a 304 has to. */
  let mediaSynced = false;
  let pollTimer: unknown = null;
  let watchdogTimer: unknown = null;
  let inFlight: Promise<void> | null = null;
  let requestAbort: AbortController | null = null;
  /** Aborted by halt(), cancelling this run's background media downloads. */
  let runAbort = new AbortController();
  /** Set by the first wipe signal and held until restart, so late duplicates are ignored. */
  let unpairing: Promise<void> | null = null;

  function getState(): DisplayClientRuntimeState {
    return {
      runtimeStatus: status,
      isBooting: booting,
      cachedDeck: deck,
      etag,
      qrVisible: deck !== null && !evaluateClockWatchdog(anchor, clock).qrExpired,
      backwardClockJumpDetected: anchor.backwardClockJumpDetected,
      backoffStep,
    };
  }

  /** A throwing UI callback must not break the loop. */
  function notify(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      console.warn("[promotion] Display listener threw", error);
    }
  }
  const emitState = () => notify(() => options.onStateChange?.(getState()));

  function setStatus(next: DisplayRuntimeStatus): void {
    const changed = status !== next || booting;
    status = next;
    booting = false;
    if (changed) emitState();
  }

  function clearDeck(): void {
    deck = null;
    etag = null;
    anchor = emptyAnchor();
  }

  function cancelTimers(): void {
    if (pollTimer !== null) timers.clearTimeout(pollTimer);
    if (watchdogTimer !== null) timers.clearTimeout(watchdogTimer);
    pollTimer = null;
    watchdogTimer = null;
  }

  function halt(): void {
    running = false;
    runId += 1;
    cancelTimers();
    runAbort.abort();
    requestAbort?.abort();
    requestAbort = null;
    inFlight = null;
  }

  function wipeForCutoff(): Promise<void> {
    clearDeck();
    backoffStep = MAX_BACKOFF_STEP;
    const wiped = store.wipeDisplayCache(options.revokeObjectUrls);
    setStatus("OfflineCutoffWiped");
    return wiped;
  }

  function unpair(code: string): Promise<void> {
    if (unpairing) return unpairing;
    halt();
    clearDeck();
    backoffStep = 0;
    const wiped = store.wipeDisplayCache(options.revokeObjectUrls);
    setStatus("Unpaired");
    unpairing = wiped.then(() => {
      notify(() => options.onUnpaired?.(code));
    });
    return unpairing;
  }

  /** Watchdog: 12h cutoff first, then the 60s QR buffer. Never restores a hidden QR. */
  async function evaluateNow(): Promise<DisplayClientRuntimeState> {
    if (deck) {
      const result = evaluateClockWatchdog(anchor, clock);
      if (result.offlineCutoffReached) await wipeForCutoff();
      else if (result.qrExpired) setStatus("DegradedOfflineQrExpired");
    }
    return getState();
  }

  function scheduleWatchdog(): void {
    if (watchdogTimer !== null) timers.clearTimeout(watchdogTimer);
    watchdogTimer = timers.setTimeout(() => {
      watchdogTimer = null;
      const run = runId;
      void evaluateNow().finally(() => {
        if (running && run === runId) scheduleWatchdog();
      });
    }, WATCHDOG_INTERVAL_MS);
  }

  function schedulePoll(delayMs: number): void {
    // A listener may have called stop() synchronously just before this.
    if (!running) return;
    if (pollTimer !== null) timers.clearTimeout(pollTimer);
    pollTimer = timers.setTimeout(
      () => {
        pollTimer = null;
        void checkIn();
      },
      Math.min(delayMs, MAX_TIMER_DELAY_MS),
    );
  }

  const steadyDelay = () => POLL_INTERVAL_MS + Math.round((random() * 2 - 1) * POLL_JITTER_MS);

  function persist(): void {
    void store.saveState({
      etag,
      cachedDeck: deck,
      lastCheckInClientEpochMs: clock.nowEpochMs(),
      qrTokenRemainingAtCheckInMs: anchor.qrTokenRemainingAtCheckInMs,
    });
  }

  function anchorNow(qrTokenRemainingAtCheckInMs: number): void {
    anchor = {
      lastSuccessfulCheckInMonotonicMs: clock.nowMonotonicMs(),
      coldReloadBaseElapsedMs: 0,
      backwardClockJumpDetected: false,
      qrTokenRemainingAtCheckInMs,
    };
  }

  /** Both 200 and 304 count as a check-in. */
  function completeCheckIn(): void {
    backoffStep = 0;
    persist();
    setStatus(evaluateClockWatchdog(anchor, clock).qrExpired ? "DegradedOfflineQrExpired" : "ActiveOnline");
    schedulePoll(steadyDelay());
  }

  async function handleTransient(retryAfterMs: number): Promise<void> {
    const run = runId;
    if (!deck) {
      // Nothing cached and no server: the zero-data reconnecting screen.
      setStatus("OfflineCutoffWiped");
    } else {
      const result = evaluateClockWatchdog(anchor, clock);
      if (result.offlineCutoffReached) await wipeForCutoff();
      else setStatus(result.qrExpired ? "DegradedOfflineQrExpired" : "DegradedOfflineQrValid");
    }
    if (!running || run !== runId) return;
    const base = BACKOFF_STEPS_MS[backoffStep] ?? BACKOFF_STEPS_MS[MAX_BACKOFF_STEP]!;
    const jittered = Math.round(base * (0.85 + random() * 0.3));
    backoffStep = Math.min(backoffStep + 1, MAX_BACKOFF_STEP);
    emitState();
    schedulePoll(Math.max(jittered, retryAfterMs));
  }

  function syncMedia(current: PromotionDeckPayload, run: number): void {
    mediaSynced = true;
    void store.syncMediaCacheForDeck(current, {
      signal: runAbort.signal,
      onAuthWipeRequired: (code) => {
        if (run === runId) void handleExternalStatusCode(401, code);
      },
    });
  }

  async function performCheckIn(run: number): Promise<void> {
    const abort = new AbortController();
    requestAbort = abort;
    const timeout = timers.setTimeout(() => abort.abort(), POLL_TIMEOUT_MS);
    const headers: Record<string, string> = { Accept: "application/json" };
    // An expired token (or a backward clock jump) needs a 200: a 304 could not bring a new one.
    if (deck && etag && !evaluateClockWatchdog(anchor, clock).qrExpired) headers["If-None-Match"] = etag;

    let outcome: CheckInOutcome;
    try {
      const res = await doFetch(DECK_ENDPOINT, {
        cache: "no-store",
        credentials: "same-origin",
        signal: abort.signal,
        headers,
      });
      outcome = await classifyResponse(res);
    } catch {
      outcome = { kind: "transient", retryAfterMs: 0 };
    } finally {
      timers.clearTimeout(timeout);
    }
    if (run !== runId) return;

    switch (outcome.kind) {
      case "ok": {
        const next = outcome.deck;
        deck = next;
        etag = outcome.etag;
        const remaining = Date.parse(next.qrTokenExpiresAt ?? "") - Date.parse(next.serverTime);
        anchorNow(Number.isFinite(remaining) ? Math.max(0, remaining) : 0);
        completeCheckIn();
        emitState();
        notify(() => options.onDeckUpdated?.(next));
        if (run !== runId) return;
        syncMedia(next, run);
        return;
      }
      case "notModified": {
        // A 304 with nothing to confirm (e.g. wiped mid-request) is not a check-in.
        if (!deck || anchor.backwardClockJumpDetected) return handleTransient(0);
        const previous = anchor.qrTokenRemainingAtCheckInMs ?? 0;
        anchorNow(Math.floor(Math.max(0, previous - elapsedSinceCheckIn(anchor, clock))));
        completeCheckIn();
        // A listener may have stopped the run during completeCheckIn().
        if (run === runId && !mediaSynced) syncMedia(deck, run);
        return;
      }
      case "unpair":
        return unpair(outcome.code);
      case "forbiddenScope":
        console.warn("[promotion] Non-fatal 403 FORBIDDEN_SCOPE; preserving display cache");
        booting = false;
        schedulePoll(steadyDelay());
        return;
      case "transient":
        return handleTransient(outcome.retryAfterMs);
    }
  }

  function checkIn(): Promise<void> {
    if (!running) return Promise.resolve();
    if (inFlight) return inFlight;
    if (pollTimer !== null) timers.clearTimeout(pollTimer);
    pollTimer = null;
    const current: Promise<void> = performCheckIn(runId).finally(() => {
      if (inFlight === current) inFlight = null;
    });
    inFlight = current;
    return current;
  }

  async function start(): Promise<void> {
    if (running) return;
    running = true;
    unpairing = null;
    runAbort = new AbortController();
    const run = ++runId;
    status = "Unpaired";
    booting = true;
    backoffStep = 0;
    mediaSynced = false;
    clearDeck();

    const persisted = await store.loadState();
    if (run !== runId) return;
    const boot = evaluateColdBootCache(persisted, clock);
    if (boot.requiresWipe) {
      // Must finish before anything can render.
      await wipeForCutoff();
    } else if (boot.bootStatus !== "NoCache" && persisted?.cachedDeck) {
      const cached = persisted.cachedDeck;
      deck = cached;
      etag = persisted.etag;
      anchor = boot.anchor;
      store.protectDeckMedia(cached);
      setStatus(boot.bootStatus);
      notify(() => options.onDeckUpdated?.(cached));
    } else {
      // No deck record: any media still cached is orphaned.
      await store.wipeMediaCache();
    }
    if (run !== runId) return;
    scheduleWatchdog();
    await checkIn();
  }

  function handleExternalStatusCode(statusCode: number, errorCode: string | null): Promise<void> {
    if (isUnpairSignal(statusCode, errorCode)) return unpair(errorCode);
    if (statusCode === 403 && errorCode === "FORBIDDEN_SCOPE") {
      console.warn("[promotion] Non-fatal 403 FORBIDDEN_SCOPE; preserving display cache");
    }
    return Promise.resolve();
  }

  return {
    start,
    stop: halt,
    destroy: halt,
    evaluateNow,
    handleExternalStatusCode,
    getState,
    triggerCheckInNow: checkIn,
  };
}
