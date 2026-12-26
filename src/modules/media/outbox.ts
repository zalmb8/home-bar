// CTR-007 media deletion outbox and orphan blob reconciliation (ADR-003 §5), owned by CMP-005.
import { and, asc, DrizzleQueryError, eq, lte, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";

import { getDb, guardedTransaction, type DbClient, type DbExecutor, type DbTransaction } from "@/db";
import { userProfiles } from "@/db/schema/access";
import { mediaDeletionOutbox } from "@/db/schema/media-outbox";
import { assertValidMediaKey, getMediaBlobStore, type MediaBlobStore } from "@/lib/media/blob-store";
import { getUserProfilesForExport } from "@/modules/access/projections";
import { getCatalogExportProjection } from "@/modules/catalog/projections";

export interface OutboxDrainResult {
  processed: number;
  deleted: number;
  failed: number;
}

export interface OrphanSweepResult {
  scanned: number;
  skippedGraceWindow: number;
  referenced: number;
  orphansDeleted: number;
  errors: number;
}

const DEFAULT_BATCH_SIZE = 50;
/** Deleting under a prefix ends for the pass after this many failures in a row; storage is likely down. */
const MAX_CONSECUTIVE_SWEEP_FAILURES = 3;
/** How many keys whose delete failed the sweeper remembers between passes. */
const MAX_REMEMBERED_FAILURES = 1_000;
/**
 * A prefix whose orphans are both more than this many files and more than this share of the files old
 * enough to delete is left untouched: that is what an older or shared database looks like (#133).
 */
export const ORPHAN_SWEEP_REFUSE_MIN_COUNT = 10;
export const ORPHAN_SWEEP_REFUSE_MAX_RATIO = 0.2;
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_CAP_SECONDS = 3_600;
/** How long an avatar delete may run while its profile row is locked. */
export const AVATAR_DELETE_TIMEOUT_MS = 5_000;
/** How long a sign-in may spend confirming its upload while the profile row is locked. */
export const AVATAR_CHECK_TIMEOUT_MS = 2_000;
/** A sign-in may have re-uploaded an avatar this recently and not yet committed it. */
const AVATAR_SETTLE_WINDOW_MS = 10 * 60_000;

/**
 * What shutdown allows deletes already running before it cancels them, then allows them to settle.
 * Both follow the request drain in instrumentation.ts and must fit inside its forced exit.
 */
export const OUTBOX_SHUTDOWN_WAIT_MS = 3_000;
export const OUTBOX_SHUTDOWN_SETTLE_MS = 500;

const RETRY_INTERVAL_MS = 60_000;
const ORPHAN_INTERVAL_MS = 6 * 60 * 60_000;
const ORPHAN_FIRST_DELAY_MS = 60_000;
const ORPHAN_GRACE_WINDOW_MS = 24 * 60 * 60_000;

const AVATAR_KEY_PARTS = /^avatars\/([0-9a-f-]{36})\/([0-9a-f]{16})\.webp$/;

/** 30s, 60s, 120s, ... capped at 1h. `attempts` is the count before the failure being scheduled. */
export function computeNextRetryAt(attempts: number, now: Date): Date {
  const delaySeconds = Math.min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * 2 ** Math.min(attempts, 10));
  return new Date(now.getTime() + delaySeconds * 1_000);
}

const DB_ERROR_CODE = /^[0-9A-Z_]{2,32}$/;
// No ".", "/", ":" or "-", so a host name, URL, path or UUID cannot pass.
const STORAGE_ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{1,47}$/;
// An avatar hash, an unhyphenated UUID or an R2 account id would pass the pattern above.
const LONG_HEX = /[0-9a-f]{16}/i;
// Most SQLSTATEs start with a digit; a raw pg error, such as a failed pool connection, carries one.
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * What may be logged or stored about a failure: a fixed classification and validated codes. The
 * message is never kept, since it can name the bucket host or an avatar path with a user ID (#147).
 */
function sanitizeError(error: unknown): string {
  const failure = (error ?? {}) as {
    message?: unknown;
    name?: unknown;
    code?: unknown;
    Code?: unknown;
    cause?: { code?: unknown };
    $metadata?: { httpStatusCode?: unknown };
  };
  // A failed query's message carries the SQL and its bound parameters.
  if (error instanceof DrizzleQueryError || String(failure.message ?? error).startsWith("Failed query:")) {
    const code = failure.cause?.code ?? failure.code;
    return typeof code === "string" && DB_ERROR_CODE.test(code)
      ? `database query failed (${code})`
      : "database query failed";
  }
  const details = new Set<string>();
  for (const value of [failure.code, failure.cause?.code, failure.Code, failure.name]) {
    // "Error" is every plain error's name and says nothing.
    if (typeof value !== "string" || value === "Error" || LONG_HEX.test(value)) continue;
    if (STORAGE_ERROR_CODE.test(value) || SQLSTATE.test(value)) details.add(value);
  }
  const status = failure.$metadata?.httpStatusCode;
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
    details.add(`HTTP ${status}`);
  }
  return details.size > 0 ? `media operation failed (${[...details].join(", ")})` : "media operation failed";
}

function logFailure(event: string, error: unknown, requestId?: string, fields?: Record<string, string>): void {
  console.error(JSON.stringify({ event, requestId, ...fields, error: sanitizeError(error) }));
}

/**
 * A key as it may be logged. A cocktail photo key holds only cocktail and photo IDs. An avatar key
 * holds a user ID, so only the end of its hash is kept. A stray file's name could say anything.
 */
function loggableKey(key: string): string {
  const avatar = AVATAR_KEY_PARTS.exec(key);
  if (avatar) return `avatars/<redacted>/${avatar[2]!.slice(-4)}.webp`;
  if (key.startsWith("avatars/")) return "avatars/<redacted>";
  try {
    assertValidMediaKey(key);
    return key;
  } catch {
    return "cocktails/<redacted>";
  }
}

interface DrainState {
  drainInFlight: boolean;
  rerunRequested: boolean;
  stopped: boolean;
  /** Aborts avatar deletes, which hold a database connection, once shutdown stops waiting for them. */
  cancel: AbortController;
  running: Set<Promise<unknown>>;
}

// On globalThis because Next bundles instrumentation and route handlers separately.
const globalCache = globalThis as typeof globalThis & { __homeBarOutboxDrain?: DrainState };

const newDrainState = (): DrainState => ({
  drainInFlight: false,
  rerunRequested: false,
  stopped: false,
  cancel: new AbortController(),
  running: new Set(),
});

const drainState = () => (globalCache.__homeBarOutboxDrain ??= newDrainState());

export function resetMediaOutboxDrainForTest(): void {
  delete globalCache.__homeBarOutboxDrain;
}

/** Lets shutdown wait for `work`. */
function track<T>(work: Promise<T>): Promise<T> {
  const { running } = drainState();
  running.add(work);
  const done = () => void running.delete(work);
  work.then(done, done);
  return work;
}

/**
 * Queues object keys for deletion inside the caller's transaction. Throws before any SQL on a key
 * that is not a canonical cocktail photo or avatar key. A key already pending is left as it is.
 */
export async function enqueueMediaDeletions(tx: DbTransaction, objectKeys: string[]): Promise<void> {
  const keys = [...new Set(objectKeys.map((key) => key.trim()).filter(Boolean))];
  for (const key of keys) assertValidMediaKey(key);
  if (keys.length === 0) return;

  const now = new Date();
  await tx
    .insert(mediaDeletionOutbox)
    .values(
      keys.map((objectKey) => ({
        id: uuidv7(),
        objectKey,
        createdAt: now,
        attempts: 0,
        lastError: null,
        nextRetryAt: now,
      })),
    )
    .onConflictDoNothing({ target: mediaDeletionOutbox.objectKey });
}

type DueRow = { id: string; objectKey: string; attempts: number };

const removeRow = (executor: DbExecutor, id: string) =>
  executor.delete(mediaDeletionOutbox).where(eq(mediaDeletionOutbox.id, id));

/**
 * Stops waiting at the deadline, even if the work does not heed the signal. Only for reads, which
 * are safe to abandon; pass the same signal to the read so that it is cancelled too.
 */
async function withDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function findLastModified(
  blobStore: MediaBlobStore,
  prefix: string,
  key: string,
  signal: AbortSignal,
): Promise<Date | null> {
  for await (const item of blobStore.listPrefix(prefix, { signal })) {
    if (item.key === key) return item.lastModified;
  }
  return null;
}

export type StoredAvatarCheck = "stored" | "missing" | "check_failed";

/**
 * Whether an avatar blob is still stored. Call with the profile row locked FOR UPDATE: no avatar
 * delete can then be running, so "stored" holds through the commit. Never throws; a store that
 * fails or is too slow gives "check_failed".
 */
export async function checkStoredAvatar(
  userId: string,
  hash: string,
  opts: { requestId: string; blobStore?: MediaBlobStore; timeoutMs?: number },
): Promise<StoredAvatarCheck> {
  try {
    const signal = AbortSignal.timeout(opts.timeoutMs ?? AVATAR_CHECK_TIMEOUT_MS);
    const found = findLastModified(
      opts.blobStore ?? getMediaBlobStore(),
      `avatars/${userId}/`,
      `avatars/${userId}/${hash}.webp`,
      signal,
    );
    return (await withDeadline(found, signal)) === null ? "missing" : "stored";
  } catch (error) {
    logFailure("media_avatar_check_failed", error, opts.requestId);
    return "check_failed";
  }
}

type AvatarDelete = "deleted" | "live" | "recent";

/**
 * The one way an avatar blob is deleted. Avatar keys are content-addressed, so an unwanted key can
 * become live again (A → B → A). The share lock holds off a concurrent profile update until the
 * caller's transaction ends. A blob written within `minAgeMs` of `now` is kept, since its profile
 * update may still be coming.
 */
async function deleteAvatarUnlessLive(
  tx: DbTransaction,
  blobStore: MediaBlobStore,
  [key, userId, hash]: RegExpExecArray,
  now: Date,
  minAgeMs: number,
  timeoutMs: number,
): Promise<AvatarDelete> {
  const [profile] = await tx
    .select({ avatarHash16: userProfiles.avatarHash16 })
    .from(userProfiles)
    .where(eq(userProfiles.id, userId!))
    .for("share");
  if (profile?.avatarHash16 === hash) return "live";

  // One deadline for all store traffic, which bounds how long the lock is held. Shutdown cuts it short.
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), drainState().cancel.signal]);
  const lastModified = await withDeadline(findLastModified(blobStore, `avatars/${userId}/`, key, signal), signal);
  if (lastModified && now.getTime() - lastModified.getTime() < minAgeMs) return "recent";

  // Aborted by the signal rather than raced, so the request is over before the lock is released.
  await blobStore.delete(key, { signal });
  return "deleted";
}

/** Only a pool owner needs the leak-proof checkout; a caller's transaction nests as a savepoint. */
function inTransaction<T>(executor: DbExecutor, work: (tx: DbTransaction) => Promise<T>): Promise<T> {
  return track(
    "$client" in executor ? guardedTransaction(work, undefined, executor as DbClient) : executor.transaction(work),
  );
}

/** Settles one outbox row in the transaction that holds the profile lock. */
function drainAvatarRow(
  executor: DbExecutor,
  blobStore: MediaBlobStore,
  row: DueRow,
  avatar: RegExpExecArray,
  now: Date,
  timeoutMs: number,
): Promise<AvatarDelete> {
  return inTransaction(executor, async (tx) => {
    const outcome = await deleteAvatarUnlessLive(tx, blobStore, avatar, now, AVATAR_SETTLE_WINDOW_MS, timeoutMs);
    if (outcome === "recent") {
      await tx
        .update(mediaDeletionOutbox)
        .set({ nextRetryAt: new Date(now.getTime() + AVATAR_SETTLE_WINDOW_MS) })
        .where(eq(mediaDeletionOutbox.id, row.id));
    } else {
      await removeRow(tx, row.id);
    }
    return outcome;
  });
}

/**
 * One batch of due rows, one at a time. A failed row is backed off and the batch continues. Once
 * shutdown has begun, no further row is started.
 */
export async function drainMediaDeletionOutbox(opts?: {
  batchSize?: number;
  now?: Date;
  blobStore?: MediaBlobStore;
  db?: DbExecutor;
  avatarDeleteTimeoutMs?: number;
}): Promise<OutboxDrainResult> {
  const result: OutboxDrainResult = { processed: 0, deleted: 0, failed: 0 };
  // Before getDb(), which would open a new pool after closeDb().
  if (drainState().stopped) return result;
  const executor = opts?.db ?? getDb();
  const timeoutMs = opts?.avatarDeleteTimeoutMs ?? AVATAR_DELETE_TIMEOUT_MS;
  const clock = () => opts?.now ?? new Date();

  const rows = await executor
    .select({
      id: mediaDeletionOutbox.id,
      objectKey: mediaDeletionOutbox.objectKey,
      attempts: mediaDeletionOutbox.attempts,
    })
    .from(mediaDeletionOutbox)
    .where(lte(mediaDeletionOutbox.nextRetryAt, clock()))
    .orderBy(asc(mediaDeletionOutbox.nextRetryAt), asc(mediaDeletionOutbox.createdAt), asc(mediaDeletionOutbox.id))
    .limit(opts?.batchSize ?? DEFAULT_BATCH_SIZE);

  if (rows.length === 0) return result;
  const blobStore = opts?.blobStore ?? getMediaBlobStore();

  for (const row of rows) {
    if (drainState().stopped) break;
    result.processed += 1;
    try {
      const avatar = AVATAR_KEY_PARTS.exec(row.objectKey);
      if (avatar) {
        if ((await drainAvatarRow(executor, blobStore, row, avatar, clock(), timeoutMs)) === "deleted") result.deleted += 1;
      } else {
        await blobStore.delete(row.objectKey);
        await removeRow(executor, row.id);
        result.deleted += 1;
      }
    } catch (error) {
      result.failed += 1;
      await executor
        .update(mediaDeletionOutbox)
        .set({
          attempts: sql`${mediaDeletionOutbox.attempts} + 1`,
          lastError: sanitizeError(error),
          nextRetryAt: computeNextRetryAt(row.attempts, clock()),
        })
        // A concurrent drain may already have counted this attempt.
        .where(and(eq(mediaDeletionOutbox.id, row.id), eq(mediaDeletionOutbox.attempts, row.attempts)));
    }
  }
  return result;
}

async function runCoalescedDrain(): Promise<void> {
  const state = drainState();
  try {
    let again: boolean;
    do {
      state.rerunRequested = false;
      const { processed, deleted } = await drainMediaDeletionOutbox();
      // A full batch that made progress probably has more behind it.
      again = state.rerunRequested || (processed === DEFAULT_BATCH_SIZE && deleted > 0);
    } while (again && !state.stopped);
  } catch (error) {
    // The retry sweeper picks up whatever is left.
    logFailure("media_outbox_drain_failed", error);
  } finally {
    state.drainInFlight = false;
  }
}

/** Call after commit. Returns at once; concurrent calls collapse into one follow-up pass. */
export function triggerOutboxDrain(): void {
  const state = drainState();
  if (state.stopped) return;
  if (state.drainInFlight) {
    state.rerunRequested = true;
    return;
  }
  state.drainInFlight = true;
  void track(new Promise<void>((resolve) => setImmediate(resolve)).then(runCoalescedDrain));
}

/** Resolves once everything tracked has settled, or after `timeoutMs`. */
async function settled(work: Set<Promise<unknown>>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled([...work]),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs))),
  ]);
  clearTimeout(timer);
}

/**
 * Shutdown hook, for before closeDb(). No drain or further row starts after the call. Waits
 * `waitMs` for what is running, then cancels avatar deletes and gives them a moment to end. Rows
 * left behind are drained after the next start.
 */
export async function stopMediaOutboxDrain(opts?: { waitMs?: number }): Promise<void> {
  const state = drainState();
  state.stopped = true;
  await settled(state.running, opts?.waitMs ?? OUTBOX_SHUTDOWN_WAIT_MS);
  if (state.running.size === 0) return;
  state.cancel.abort();
  await settled(state.running, OUTBOX_SHUTDOWN_SETTLE_MS);
}

/** A chained timer, so a slow run can never overlap the next one. */
function startChain(event: string, run: () => Promise<unknown>, firstDelayMs: number, intervalMs: number) {
  let stopped = false;
  let timer: NodeJS.Timeout;
  const schedule = (delayMs: number) => {
    timer = setTimeout(async () => {
      try {
        await run();
      } catch (error) {
        logFailure(event, error);
      }
      if (!stopped) schedule(intervalMs);
    }, delayMs);
    timer.unref();
  };
  schedule(firstDelayMs);
  return (): void => {
    stopped = true;
    clearTimeout(timer);
  };
}

export function startOutboxRetrySweeper(opts?: {
  intervalMs?: number;
  blobStore?: MediaBlobStore;
  db?: DbExecutor;
}): () => void {
  const intervalMs = opts?.intervalMs ?? RETRY_INTERVAL_MS;
  return startChain(
    "media_outbox_retry_failed",
    () => track(drainMediaDeletionOutbox({ blobStore: opts?.blobStore, db: opts?.db })),
    intervalMs,
    intervalMs,
  );
}

/** The first pass runs 60s after startup, so frequent redeploys cannot starve the sweep. */
export function startOrphanMediaSweeper(opts?: {
  intervalMs?: number;
  graceWindowMs?: number;
  blobStore?: MediaBlobStore;
  getReferencedKeys?: () => Promise<Set<string>>;
  random?: () => number;
}): () => void {
  const random = opts?.random ?? Math.random;
  const stopping = new AbortController();
  const failedKeys = new Set<string>();
  const stopChain = startChain(
    "media_orphan_sweep_failed",
    async () => {
      const result = await reconcileOrphanMediaBlobs({
        graceWindowMs: opts?.graceWindowMs,
        blobStore: opts?.blobStore,
        getReferencedKeys: opts?.getReferencedKeys,
        signal: stopping.signal,
        failedKeys,
        random,
      });
      if (result.orphansDeleted > 0 || result.errors > 0) {
        console.info(JSON.stringify({ event: "media_orphan_sweep", ...result }));
      }
    },
    ORPHAN_FIRST_DELAY_MS,
    opts?.intervalMs ?? ORPHAN_INTERVAL_MS,
  );
  // Also ends a running pass, which could otherwise open a new database pool after closeDb().
  return (): void => {
    stopping.abort();
    stopChain();
  };
}

// Through the CTR-002 and CTR-003 projections only: CMP-005 does not query sibling tables for this.
async function readReferencedKeys(signal?: AbortSignal): Promise<Set<string>> {
  // Called without an executor so the catalog projection opens its own REPEATABLE READ snapshot.
  const catalog = await getCatalogExportProjection();
  // Each projection takes the pool afresh, so a stopped pass must not reach the next one.
  signal?.throwIfAborted();
  const profiles = await getUserProfilesForExport();
  const keys = new Set<string>();
  for (const { variants } of catalog.cocktailPhotos) {
    for (const variant of [variants.thumb, variants.detail, variants.display]) keys.add(variant.key);
  }
  for (const { id, avatarHash16 } of profiles) {
    if (avatarHash16 !== null) keys.add(`avatars/${id}/${avatarHash16}.webp`);
  }
  return keys;
}

/**
 * Deletes unreferenced blobs at least `graceWindowMs` old. Fails closed: if the referenced keys
 * cannot be read, nothing is listed or deleted. A prefix with no referenced key at all is left
 * untouched, because that is what an empty or wrong database looks like. So is a prefix with too
 * large a share of orphans (ORPHAN_SWEEP_REFUSE_*), so each prefix is listed in full before anything
 * under it is deleted. A dry run deletes and counts no orphans. An avatar is checked again under its
 * profile lock before it is deleted. A prefix whose listing fails is counted as an error and left
 * alone, and the pass goes on. Repeated delete failures end the deletes under that prefix only. The
 * pass ends before the next item once `signal` aborts.
 *
 * `failedKeys` carries failed deletes from one pass to the next, and the pass updates it. Those keys
 * are tried after all others, longest untried first, so a few that can never be deleted do not stop
 * the pass before it reaches the rest. Their failures count toward the early end only while no
 * delete has worked in this pass, and they carry on the longest run of failures a prefix ended on,
 * which keeps a pass short when storage is down altogether.
 *
 * A restart forgets `failedKeys`. `random` (in [0, 1)) picks where in each prefix's orphans to start,
 * so files that can never be deleted are not tried first after every restart.
 */
export async function reconcileOrphanMediaBlobs(opts?: {
  graceWindowMs?: number;
  now?: Date;
  dryRun?: boolean;
  blobStore?: MediaBlobStore;
  getReferencedKeys?: () => Promise<Set<string>>;
  signal?: AbortSignal;
  failedKeys?: Set<string>;
  avatarDeleteTimeoutMs?: number;
  random?: () => number;
}): Promise<OrphanSweepResult> {
  const result: OrphanSweepResult = {
    scanned: 0,
    skippedGraceWindow: 0,
    referenced: 0,
    orphansDeleted: 0,
    errors: 0,
  };
  const signal = opts?.signal;
  let referencedKeys: Set<string>;
  try {
    referencedKeys = await (opts?.getReferencedKeys ? opts.getReferencedKeys() : readReferencedKeys(signal));
  } catch (error) {
    if (signal?.aborted) return result;
    throw error;
  }
  if (signal?.aborted) return result;
  const blobStore = opts?.blobStore ?? getMediaBlobStore();
  const graceWindowMs = opts?.graceWindowMs ?? ORPHAN_GRACE_WINDOW_MS;
  const now = (opts?.now ?? new Date()).getTime();
  const avatarDeleteTimeoutMs = opts?.avatarDeleteTimeoutMs ?? AVATAR_DELETE_TIMEOUT_MS;
  const failedKeys = opts?.failedKeys ?? new Set<string>();
  const retries = new Set<string>();
  let consecutiveFailures = 0;
  /** The longest run of failures a prefix ended on. */
  let worstRun = 0;
  const ended = () => signal?.aborted === true || consecutiveFailures >= MAX_CONSECUTIVE_SWEEP_FAILURES;

  // Call only when not ended(), with no await in between: an avatar delete takes the pool.
  const deleteOrphan = async (key: string): Promise<void> => {
    try {
      const avatar = AVATAR_KEY_PARTS.exec(key);
      let outcome: AvatarDelete = "deleted";
      if (avatar) {
        outcome = await inTransaction(getDb(), (tx) =>
          deleteAvatarUnlessLive(tx, blobStore, avatar, new Date(now), graceWindowMs, avatarDeleteTimeoutMs),
        );
      } else {
        await blobStore.delete(key);
      }
      failedKeys.delete(key);
      // "live" never reached the store, so it says nothing about whether the store is back.
      if (outcome !== "live") consecutiveFailures = 0;
      if (outcome === "deleted") result.orphansDeleted += 1;
      else if (outcome === "live") result.referenced += 1;
      else result.skippedGraceWindow += 1;
    } catch (error) {
      result.errors += 1;
      if (!retries.has(key) || result.orphansDeleted === 0) consecutiveFailures += 1;
      // Re-adding moves the key to the back of the queue; the oldest is forgotten when it is full.
      failedKeys.delete(key);
      failedKeys.add(key);
      if (failedKeys.size > MAX_REMEMBERED_FAILURES) failedKeys.delete(failedKeys.values().next().value!);
      logFailure("media_orphan_delete_failed", error, undefined, { key: loggableKey(key) });
    }
  };

  for (const prefix of ["cocktails/", "avatars/"]) {
    if (signal?.aborted) break;
    consecutiveFailures = 0;
    // Judged per prefix: one sign-in on an empty database must not unlock the cocktail photos.
    const unreferencedPrefix = ![...referencedKeys].some((key) => key.startsWith(prefix));
    let refused = 0;
    let referenced = 0;
    const orphans: string[] = [];
    try {
      for await (const { key, lastModified } of blobStore.listPrefix(prefix)) {
        // A stop can land while a list request is pending.
        if (ended()) break;
        result.scanned += 1;
        if (now - lastModified.getTime() < graceWindowMs) {
          result.skippedGraceWindow += 1;
        } else if (referencedKeys.has(key)) {
          referenced += 1;
          result.referenced += 1;
        } else if (unreferencedPrefix) {
          refused += 1;
        } else {
          try {
            // A stray file is refused by name, before storage is reached, so it says nothing about storage.
            // It can never be deleted, so it does not count toward the share of orphans either.
            assertValidMediaKey(key);
            orphans.push(key);
          } catch (error) {
            if (opts?.dryRun) continue;
            result.errors += 1;
            logFailure("media_orphan_delete_failed", error, undefined, { key: loggableKey(key) });
          }
        }
      }
    } catch (error) {
      if (signal?.aborted) break;
      // What was not listed cannot be judged, so nothing under this prefix is deleted.
      result.errors += 1;
      logFailure("media_orphan_list_failed", error, undefined, { prefix });
      continue;
    }
    if (refused > 0) {
      console.error(JSON.stringify({ event: "media_orphan_sweep_refused", prefix, kept: refused }));
    }
    // A listing that was cut short cannot be judged.
    if (signal?.aborted) break;
    const eligible = orphans.length + referenced;
    if (orphans.length > ORPHAN_SWEEP_REFUSE_MIN_COUNT && orphans.length / eligible > ORPHAN_SWEEP_REFUSE_MAX_RATIO) {
      console.error(
        JSON.stringify({
          event: "media_orphan_sweep_refused",
          prefix,
          reason: "too large a share is unreferenced; keeping unreferenced files for an operator to investigate",
          orphans: orphans.length,
          eligible,
          referenced,
          minCount: ORPHAN_SWEEP_REFUSE_MIN_COUNT,
          maxRatio: ORPHAN_SWEEP_REFUSE_MAX_RATIO,
        }),
      );
      continue;
    }
    if (opts?.dryRun) continue;
    const start = Math.floor((opts?.random?.() ?? 0) * orphans.length);
    const rotated = [...orphans.slice(start), ...orphans.slice(0, start)];
    // All noted first: an early end must not drop a remembered key from this pass's retries.
    for (const key of rotated) if (failedKeys.has(key)) retries.add(key);
    for (const key of rotated) {
      if (ended()) break;
      if (!retries.has(key)) await deleteOrphan(key);
    }
    worstRun = Math.max(worstRun, consecutiveFailures);
  }
  // The retries carry that run on while nothing has been deleted.
  consecutiveFailures = result.orphansDeleted > 0 ? 0 : worstRun;
  // A copy, because a failure reorders the set.
  for (const key of [...failedKeys]) {
    if (ended()) break;
    if (retries.has(key)) await deleteOrphan(key);
  }
  worstRun = Math.max(worstRun, consecutiveFailures);
  if (worstRun >= MAX_CONSECUTIVE_SWEEP_FAILURES) {
    console.error(JSON.stringify({ event: "media_orphan_sweep_aborted", consecutiveFailures: worstRun }));
  }
  return result;
}
