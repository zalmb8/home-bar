// 24-hour Idempotency-Key replay protection (ADR-004 §1.7).
import { createHash } from "node:crypto";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { z } from "zod";

import { getDb, guardedTransaction, type DbExecutor, type DbTransaction } from "@/db";
import { idempotencyKeys } from "@/db/schema/access";
import { AppError, badRequest, conflict, serviceUnavailable } from "@/lib/http/errors";
import { timingSafeEqualBytes } from "./crypto";
import { failClosed, logDbWarning } from "./rate-limit";

const KEY_FORMAT = /^[\x21-\x7e]{1,128}$/;
const TTL_MS = 86_400_000;

// Every body is wrapped: Drizzle's jsonb re-parses a top-level string, and a bare null would
// violate the NOT NULL column.
const envelopeSchema = z.object({ body: z.unknown() });

interface Fingerprint {
  actorKey: string;
  method: string;
  path: string;
  requestFingerprint: string | Buffer;
  /** Only names the request in logs. */
  requestId?: string;
}

function assertKeyFormat(key: string): void {
  if (!KEY_FORMAT.test(key)) {
    throw badRequest("Idempotency-Key must be 1 to 128 printable ASCII characters.", {
      reason: "invalid_idempotency_key",
    });
  }
}

const digest = ({ method, path, requestFingerprint }: Fingerprint): Buffer =>
  createHash("sha256").update(`${method}\n${path}\n`).update(requestFingerprint).digest();

const rowFor = (actorKey: string, key: string) =>
  and(eq(idempotencyKeys.actorKey, actorKey), eq(idempotencyKeys.idempotencyKey, key));

function replay(row: typeof idempotencyKeys.$inferSelect, input: Fingerprint, hash: Buffer) {
  if (row.method !== input.method || row.path !== input.path || !timingSafeEqualBytes(row.requestSha256, hash)) {
    throw conflict("IDEMPOTENCY_KEY_CONFLICT", "This Idempotency-Key was already used for a different request.");
  }
  const envelope = envelopeSchema.safeParse(row.responseBody);
  if (!envelope.success) throw failClosed("IDEMPOTENCY_ENVELOPE_INVALID", input.requestId);
  return { statusCode: row.statusCode, body: envelope.data.body ?? null };
}

export { guardedTransaction };

export async function withIdempotencyKey<T>(input: {
  actorKey: string;
  idempotencyKey: string | null;
  method: string;
  path: string;
  requestFingerprint: string | Buffer;
  requestId?: string;
  sanitizeForCache?: (body: T) => unknown;
  execute: (tx: DbTransaction) => Promise<{ statusCode: number; body: T }>;
}): Promise<{ statusCode: number; body: unknown; replayed: boolean }> {
  const key = input.idempotencyKey;
  if (key !== null) assertKeyFormat(key);

  // Errors thrown by `execute` belong to the caller; anything else here is the database's.
  let executed = false;
  let executeFailure: { error: unknown } | undefined;
  const run = async (tx: DbTransaction) => {
    try {
      const result = await input.execute(tx);
      executed = true;
      return result;
    } catch (error) {
      executeFailure = { error };
      throw error;
    }
  };

  const now = new Date();
  let outcome: { statusCode: number; body: unknown; replayed: boolean };
  try {
    outcome = await guardedTransaction(async (tx) => {
      if (key === null) return { ...(await run(tx)), replayed: false };
      // Waiting here is bounded by statement_timeout, which surfaces as a 503 below.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.actorKey}:${key}`}, 0))`);
      await tx.delete(idempotencyKeys).where(and(rowFor(input.actorKey, key), lte(idempotencyKeys.expiresAt, now)));
      const [row] = await tx.select().from(idempotencyKeys).where(rowFor(input.actorKey, key));
      const hash = digest(input);
      if (row) return { ...replay(row, input, hash), replayed: true };

      const result = await run(tx);
      if (result.statusCode >= 200 && result.statusCode < 300) {
        const body = input.sanitizeForCache ? input.sanitizeForCache(result.body) : result.body;
        await tx.insert(idempotencyKeys).values({
          actorKey: input.actorKey,
          idempotencyKey: key,
          method: input.method,
          path: input.path,
          requestSha256: hash,
          statusCode: result.statusCode,
          responseBody: { body: body ?? null },
          createdAt: now,
          expiresAt: new Date(Date.now() + TTL_MS),
        });
      }
      return { ...result, replayed: false };
    });
  } catch (error) {
    if (executeFailure) throw executeFailure.error;
    if (error instanceof AppError) throw error;
    // A constraint violation raised by the caller's own writes at commit (deferred) is theirs too.
    const code = (error as { code?: string; cause?: { code?: string } }).code ??
      (error as { cause?: { code?: string } }).cause?.code;
    if (executed && code?.startsWith("23")) throw error;
    logDbWarning("idempotency_transaction_failed", error, input.requestId);
    throw serviceUnavailable();
  }

  if (key !== null) {
    try {
      await getDb().delete(idempotencyKeys).where(lte(idempotencyKeys.expiresAt, now));
    } catch (error) {
      logDbWarning("idempotency_prune_failed", error, input.requestId);
    }
  }
  return outcome;
}

/** Read-only pre-check, for callers that do expensive work before their write transaction. */
export async function lookupIdempotencyKey(
  input: Fingerprint & { idempotencyKey: string | null },
  txOrDb?: DbExecutor,
): Promise<{ hit: true; statusCode: number; body: unknown } | { hit: false }> {
  const key = input.idempotencyKey;
  if (key === null) return { hit: false };
  assertKeyFormat(key);
  let row: typeof idempotencyKeys.$inferSelect | undefined;
  try {
    [row] = await (txOrDb ?? getDb())
      .select()
      .from(idempotencyKeys)
      .where(and(rowFor(input.actorKey, key), gt(idempotencyKeys.expiresAt, new Date())));
  } catch (error) {
    logDbWarning("idempotency_lookup_failed", error, input.requestId);
    throw serviceUnavailable();
  }
  return row ? { hit: true, ...replay(row, input, digest(input)) } : { hit: false };
}
