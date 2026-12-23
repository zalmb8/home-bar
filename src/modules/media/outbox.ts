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
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_CAP_SECONDS = 3_600;
const MAX_ERROR_LENGTH = 500;
/** How long an avatar delete may run while its profile row is locked. */
const AVATAR_DELETE_TIMEOUT_MS = 5_000;
/** A sign-in may have re-uploaded an avatar this recently and not yet committed it. */
const AVATAR_SETTLE_WINDOW_MS = 10 * 60_000;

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

const ERROR_CODE = /^[0-9A-Z_]{2,32}$/;

// Redacts before truncating, so a cut can never leave part of a secret that no longer matches.
function sanitizeError(error: unknown): string {
  const failure = error as { message?: unknown; code?: unknown; cause?: { code?: unknown } } | null | undefined;
  const message = String(failure?.message ?? error);
  // A failed query's message carries the SQL and its bound parameters, so only the code is kept.
  if (error instanceof DrizzleQueryError || message.startsWith("Failed query:")) {
    const code = failure?.cause?.code ?? failure?.code;
    return typeof code === "string" && ERROR_CODE.test(code)
      ? `database query failed (${code})`
      : "database query failed";
  }
  return message
    .replace(/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/]+@/gi, "$1[redacted]@")
    .replace(/\b(bearer|basic)\s+[^\s,;"']+/gi, "$1 [redacted]")
    .replace(
      /((?:secret|token|password|passwd|signature|credential|authorization|access[_-]?key(?:[_-]?id)?|x-amz-[a-z-]{1,40})["']?\s*[=:]\s*["']?)(?!(?:bearer|basic)\b)[^\s&,;"']+/gi,
      "$1[redacted]",
    )
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{12,}\b/g, "[redacted]")
    // Long unbroken runs cover R2 keys (32 and 64 hex). Hyphenated UUIDs in object keys survive.
    .replace(/[A-Za-z0-9+=]{32,}/g, "[redacted]")
    .slice(0, MAX_ERROR_LENGTH);
}

function logFailure(event: string, error: unknown): void {
  console.error(JSON.stringify({ event, error: sanitizeError(error) }));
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
type RowOutcome = "deleted" | "kept";

const removeRow = (executor: DbExecutor, id: string) =>
  executor.delete(mediaDeletionOutbox).where(eq(mediaDeletionOutbox.id, id));

/** Stops waiting at the deadline. Only for reads: the abandoned work is not cancelled. */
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

async function findLastModified(blobStore: MediaBlobStore, prefix: string, key: string): Promise<Date | null> {
  for await (const item of blobStore.listPrefix(prefix)) {
    if (item.key === key) return item.lastModified;
  }
  return null;
}

/**
 * Avatar keys are content-addressed, so a pending key can become live again (A → B → A). The share
 * lock holds off a concurrent profile update until this row is settled, which makes this the one
 * delete that runs inside a transaction.
 */
function drainAvatarRow(
  executor: DbExecutor,
  blobStore: MediaBlobStore,
  row: DueRow,
  [, userId, hash]: RegExpExecArray,
  now: Date,
): Promise<RowOutcome> {
  const work = async (tx: DbTransaction): Promise<RowOutcome> => {
    const [profile] = await tx
      .select({ avatarHash16: userProfiles.avatarHash16 })
      .from(userProfiles)
      .where(eq(userProfiles.id, userId!))
      .for("share");
    if (profile?.avatarHash16 === hash) {
      await removeRow(tx, row.id);
      return "kept";
    }

    // One deadline for all store traffic, which bounds how long the lock is held.
    const signal = AbortSignal.timeout(AVATAR_DELETE_TIMEOUT_MS);
    const lastModified = await withDeadline(
      findLastModified(blobStore, `avatars/${userId}/`, row.objectKey),
      signal,
    );
    if (lastModified && now.getTime() - lastModified.getTime() < AVATAR_SETTLE_WINDOW_MS) {
      await tx
        .update(mediaDeletionOutbox)
        .set({ nextRetryAt: new Date(now.getTime() + AVATAR_SETTLE_WINDOW_MS) })
        .where(eq(mediaDeletionOutbox.id, row.id));
      return "kept";
    }

    // Aborted by the signal rather than raced, so the request is over before the lock is released.
    await blobStore.delete(row.objectKey, { signal });
    await removeRow(tx, row.id);
    return "deleted";
  };
  // Only a pool owner needs the leak-proof checkout; a caller's transaction nests as a savepoint.
  return "$client" in executor ? guardedTransaction(work, undefined, executor as DbClient) : executor.transaction(work);
}

/** One batch of due rows, one at a time. A failed row is backed off and the batch continues. */
export async function drainMediaDeletionOutbox(opts?: {
  batchSize?: number;
  now?: Date;
  blobStore?: MediaBlobStore;
  db?: DbExecutor;
}): Promise<OutboxDrainResult> {
  const executor = opts?.db ?? getDb();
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

  const result: OutboxDrainResult = { processed: 0, deleted: 0, failed: 0 };
  if (rows.length === 0) return result;
  const blobStore = opts?.blobStore ?? getMediaBlobStore();

  for (const row of rows) {
    result.processed += 1;
    try {
      const avatar = AVATAR_KEY_PARTS.exec(row.objectKey);
      if (avatar) {
        if ((await drainAvatarRow(executor, blobStore, row, avatar, clock())) === "deleted") result.deleted += 1;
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

let drainInFlight = false;
let rerunRequested = false;

async function runCoalescedDrain(): Promise<void> {
  try {
    let again: boolean;
    do {
      rerunRequested = false;
      const { processed, deleted } = await drainMediaDeletionOutbox();
      // A full batch that made progress probably has more behind it.
      again = rerunRequested || (processed === DEFAULT_BATCH_SIZE && deleted > 0);
    } while (again);
  } catch (error) {
    // The retry sweeper picks up whatever is left.
    logFailure("media_outbox_drain_failed", error);
  } finally {
    drainInFlight = false;
  }
}

/** Call after commit. Returns at once; concurrent calls collapse into one follow-up pass. */
export function triggerOutboxDrain(): void {
  if (drainInFlight) {
    rerunRequested = true;
    return;
  }
  drainInFlight = true;
  setImmediate(() => void runCoalescedDrain());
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
    () => drainMediaDeletionOutbox({ blobStore: opts?.blobStore, db: opts?.db }),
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
}): () => void {
  return startChain(
    "media_orphan_sweep_failed",
    async () => {
      const result = await reconcileOrphanMediaBlobs({
        graceWindowMs: opts?.graceWindowMs,
        blobStore: opts?.blobStore,
        getReferencedKeys: opts?.getReferencedKeys,
      });
      if (result.orphansDeleted > 0 || result.errors > 0) {
        console.info(JSON.stringify({ event: "media_orphan_sweep", ...result }));
      }
    },
    ORPHAN_FIRST_DELAY_MS,
    opts?.intervalMs ?? ORPHAN_INTERVAL_MS,
  );
}

// Through the CTR-002 and CTR-003 projections only: CMP-005 does not query sibling tables for this.
async function readReferencedKeys(): Promise<Set<string>> {
  // Called without an executor so the catalog projection opens its own REPEATABLE READ snapshot.
  const catalog = await getCatalogExportProjection();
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
 * cannot be read, nothing is listed or deleted. A dry run deletes and counts no orphans.
 */
export async function reconcileOrphanMediaBlobs(opts?: {
  graceWindowMs?: number;
  now?: Date;
  dryRun?: boolean;
  blobStore?: MediaBlobStore;
  getReferencedKeys?: () => Promise<Set<string>>;
}): Promise<OrphanSweepResult> {
  const referencedKeys = await (opts?.getReferencedKeys ?? readReferencedKeys)();
  const blobStore = opts?.blobStore ?? getMediaBlobStore();
  const graceWindowMs = opts?.graceWindowMs ?? ORPHAN_GRACE_WINDOW_MS;
  const now = (opts?.now ?? new Date()).getTime();
  const result: OrphanSweepResult = {
    scanned: 0,
    skippedGraceWindow: 0,
    referenced: 0,
    orphansDeleted: 0,
    errors: 0,
  };

  for (const prefix of ["cocktails/", "avatars/"]) {
    for await (const { key, lastModified } of blobStore.listPrefix(prefix)) {
      result.scanned += 1;
      if (now - lastModified.getTime() < graceWindowMs) {
        result.skippedGraceWindow += 1;
      } else if (referencedKeys.has(key)) {
        result.referenced += 1;
      } else if (!opts?.dryRun) {
        try {
          await blobStore.delete(key);
          result.orphansDeleted += 1;
        } catch (error) {
          result.errors += 1;
          logFailure("media_orphan_delete_failed", error);
        }
      }
    }
  }
  return result;
}
