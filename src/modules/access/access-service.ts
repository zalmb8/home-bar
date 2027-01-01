// CMP-001 access, House Code, Invite Link and Display Pairing services (CTR-002, DOM-002, STR-010),
// plus the small HTTP helpers their route handlers share.
import { createHmac, hkdfSync } from "node:crypto";
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { z } from "zod";

import { getDb, type DbExecutor, type DbTransaction } from "@/db";
import {
  displayPairingCodes,
  guestAccessPolicy,
  printedGuestCodes,
  promotionDisplaySessions,
  userSessions,
  type PrintedGuestCodeRow,
} from "@/db/schema/access";
import { getEnv } from "@/env";
import {
  COOKIE_DISPLAY_TTL_SECONDS,
  COOKIE_GUEST_PASS,
  COOKIE_GUEST_PASS_TTL_SECONDS,
  serializeSetCookie,
  COOKIE_DISPLAY,
} from "@/lib/http/cookies";
import {
  AppError,
  badRequest,
  fromZodError,
  getRequestId,
  notFound,
  payloadTooLarge,
  rateLimited,
  serviceUnavailable,
  toErrorResponse,
  unauthorized,
  validationError,
} from "@/lib/http/errors";
import { buildApiJsonHeaders, buildEntryRedirectHeaders, toIsoUtcSeconds } from "@/lib/http/headers";
import { buildPaginatedResponse } from "@/lib/http/pagination";
import { cocktailExists } from "@/modules/catalog/projections";
import { authenticateRequest, isUserSessionLive } from "./auth-middleware";
import {
  canonicalizeHouseCode,
  CryptoDecryptionError,
  decryptHouseCode,
  encryptHouseCode,
  generateOpaqueToken,
  generateUnambiguousCode,
  hashHouseCode,
  normalizePairingCode,
  openPairingHandoff,
  sealPairingHandoff,
  sha256Bytes,
  signGuestPassToken,
  signInviteLinkToken,
  signPrintedCodeToken,
  verifyHouseCode,
  verifyInviteLinkToken,
  verifyPrintedCodeToken,
  verifyRollingQrToken,
  type GuestPassPayload,
} from "./crypto";
import { DISPLAY_IDLE_MS, DISPLAY_MAX_MS, isDisplayExpired } from "./display-lifetime";
import { HOUSE_CODE_LENGTH } from "./house-code";
import { guardedTransaction, withIdempotencyKey } from "./idempotency";
import {
  checkDbBucket,
  extractClientIp,
  failClosed,
  logDbWarning,
  rateLimitHeadersFor,
  recordDbBucketFailure,
  type RateLimitDecision,
} from "./rate-limit";
import type { AuthContext, RoutePolicy } from "./types";

const PAIRING_TTL_MS = 600_000;
const PAIRING_RETENTION_MS = 86_400_000;
const WINDOW_SECONDS = 900;
const HC_LIMIT = 10;
const PAIR_APPROVE_LIMIT = 10;
const PAIR_CREATE_LIMIT = 10;
const MAX_BODY_BYTES = 4096;
// One under Node's default UV_THREADPOOL_SIZE of 4, which DNS lookups share with scrypt.
const SCRYPT_CONCURRENCY_LIMIT = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

export interface RouteReply {
  status?: number;
  body: unknown;
}

function appendCookies(headers: Headers, auth: AuthContext): Headers {
  for (const cookie of auth.setCookieHeaders) headers.append("set-cookie", cookie);
  return headers;
}

// Connection exceptions, server shutdown or startup, too many connections, statement timeout, deadlock,
// idle-in-transaction timeout, and network or DNS failures.
const TRANSIENT_DB_CODE = /^(08[0-9A-Z]{3}|57P0[123]|53300|57014|40P01|25P03|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/;
// pg and pg-pool raise these without any code.
const TRANSIENT_DB_MESSAGE =
  /^(timeout exceeded when trying to connect|Connection terminated( unexpectedly| due to connection timeout)?|Query read timeout|Client has encountered a connection error and is not queryable)$/;

/** Drizzle wraps the driver error, so the cause chain is searched. */
export function isTransientDbError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    const { code } = current as { code?: unknown };
    if (typeof code === "string" ? TRANSIENT_DB_CODE.test(code) : TRANSIENT_DB_MESSAGE.test(current.message)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/**
 * Authenticates, runs the handler and renders JSON. Cookies the handler pushes onto
 * `auth.setCookieHeaders` are sent on success and on error.
 */
export async function accessRoute(
  request: Request,
  policy: RoutePolicy,
  handle: (auth: AuthContext) => Promise<RouteReply>,
): Promise<Response> {
  const result = await authenticateRequest(request, policy);
  if (!result.ok) return result.response;
  const { auth } = result;
  try {
    const { status = 200, body } = await handle(auth);
    const headers = appendCookies(buildApiJsonHeaders(auth.requestId, auth.rateLimitHeaders), auth);
    return new Response(JSON.stringify(body), { status, headers });
  } catch (caught) {
    let error = caught;
    if (!(caught instanceof AppError) && isTransientDbError(caught)) {
      logDbWarning("route_database_unavailable", caught, auth.requestId);
      error = serviceUnavailable();
    }
    // A 429 reports the bucket that refused it, not the caller's general quota.
    const exhausted = error instanceof AppError && error.status === 429;
    const headers = new Headers(exhausted ? {} : auth.rateLimitHeaders);
    return toErrorResponse(error, auth.requestId, appendCookies(headers, auth));
  }
}

/** Bounded read: several of these routes are public. */
export async function readBodyText(request: Request): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      void reader.cancel();
      throw payloadTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** An omitted body is an empty object. */
export function parseBody<T>(text: string, schema: z.ZodType<T>): T {
  let json: unknown = {};
  if (text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      throw badRequest("The request body is not valid JSON.", { reason: "invalid_json" });
    }
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw fromZodError(parsed.error);
  return parsed.data;
}

const limited = (decision: RateLimitDecision) =>
  rateLimited(decision.retryAfterSeconds, decision.bucket, rateLimitHeadersFor(decision));

export async function assertDbBucket(key: string, limit: number): Promise<void> {
  const decision = await checkDbBucket(key, limit, WINDOW_SECONDS);
  if (!decision.allowed) throw limited(decision);
}

/** `rotated_by_label` and `paired_by_label`: at most 80 Unicode code points. */
const actorLabel = (auth: AuthContext) => Array.from(auth.displayName ?? "Unknown").slice(0, 80).join("");

export function actorOf(auth: AuthContext) {
  return auth.principalType === "API_TOKEN"
    ? { type: "api_token" as const, id: auth.apiTokenId!, key: `api_token:${auth.apiTokenId}` }
    : { type: "cohost_browser" as const, id: auth.userProfileId!, key: `cohost:${auth.userProfileId}` };
}

/** `CryptoDecryptionError` usually means APP_SIGNING_SECRET changed. Nothing secret is logged. */
function decrypting<T>(operation: string, requestId: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof CryptoDecryptionError) {
      console.error(JSON.stringify({ level: "error", event: "crypto_decryption_failed", operation, requestId }));
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Guest Access policy, Guest Pass and entry tokens
// ---------------------------------------------------------------------------

async function readPolicy(txOrDb: DbExecutor = getDb(), requestId?: string) {
  const [row] = await txOrDb.select().from(guestAccessPolicy).where(eq(guestAccessPolicy.id, 1));
  if (!row) throw failClosed("GUEST_ACCESS_POLICY_MISSING", requestId);
  return row;
}

export const readAccessEpoch = async (txOrDb: DbExecutor = getDb(), requestId?: string): Promise<number> =>
  (await readPolicy(txOrDb, requestId)).accessEpoch;

export function issueGuestPass(accessEpoch: number, src: GuestPassPayload["src"]) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + COOKIE_GUEST_PASS_TTL_SECONDS;
  const token = signGuestPassToken({ v: 1, ep: accessEpoch, iat, exp, src });
  return {
    cookie: serializeSetCookie(COOKIE_GUEST_PASS, token, COOKIE_GUEST_PASS_TTL_SECONDS, getEnv()),
    expiresAt: toIsoUtcSeconds(exp),
  };
}

export type EntryRedemption =
  // `genuine`: we signed this token, so refusing it is not a guess and is not counted as one.
  | { ok: false; genuine?: boolean }
  // `admitted` runs once the visitor is let in; it must not reject.
  | { ok: true; accessEpoch: number; cocktailId: string | null; admitted?: () => Promise<void> };

export async function redeemRollingQr(token: string, requestId?: string): Promise<EntryRedemption> {
  const accessEpoch = await readAccessEpoch(getDb(), requestId);
  const result = verifyRollingQrToken(token, accessEpoch);
  if (!result.valid || !UUID.test(result.payload.dsid)) return { ok: false };
  const [display] = await getDb()
    .select()
    .from(promotionDisplaySessions)
    .where(eq(promotionDisplaySessions.id, result.payload.dsid));
  if (!display || deriveDisplayStatus(display, new Date()) !== "active") return { ok: false };
  return { ok: true, accessEpoch, cocktailId: result.payload.cid };
}

export async function redeemInviteLink(token: string, requestId?: string): Promise<EntryRedemption> {
  const accessEpoch = await readAccessEpoch(getDb(), requestId);
  return verifyInviteLinkToken(token, accessEpoch).valid
    ? { ok: true, accessEpoch, cocktailId: null }
    : { ok: false };
}

const SCAN_WRITE_INTERVAL_MS = 60_000;

/** Best effort and at most once a minute per code: recording a scan never refuses a guest. */
async function recordPrintedCodeScan(id: string, requestId?: string): Promise<void> {
  const now = new Date();
  const table = printedGuestCodes;
  try {
    await getDb()
      .update(table)
      .set({ lastScannedAt: now })
      .where(
        and(
          eq(table.id, id),
          isNull(table.revokedAt),
          or(isNull(table.lastScannedAt), lt(table.lastScannedAt, new Date(now.getTime() - SCAN_WRITE_INTERVAL_MS))),
        ),
      );
  } catch (error) {
    logDbWarning("printed_code_scan_write_failed", error, requestId);
  }
}

export async function redeemPrintedCode(token: string, requestId?: string): Promise<EntryRedemption> {
  const accessEpoch = await readAccessEpoch(getDb(), requestId);
  const result = verifyPrintedCodeToken(token, accessEpoch);
  if (!result.valid) return { ok: false, genuine: result.reason === "epoch_mismatch" };
  const { id, ep } = result.payload;
  const [row] = await getDb().select().from(printedGuestCodes).where(eq(printedGuestCodes.id, id));
  if (!row || row.accessEpoch !== ep || row.revokedAt !== null) return { ok: false, genuine: true };
  // Skips an UPDATE that would match nothing. Its own condition still settles concurrent scans.
  const scanDue = row.lastScannedAt === null || Date.now() - row.lastScannedAt.getTime() > SCAN_WRITE_INTERVAL_MS;
  const admitted = scanDue ? () => recordPrintedCodeScan(id, requestId) : undefined;
  return { ok: true, accessEpoch, cocktailId: null, admitted };
}

/** Takes the caller's transaction: a second pool connection inside one could exhaust the pool. */
export async function mintInviteLink(tx: DbExecutor, ttlSeconds: number, requestId?: string) {
  const accessEpoch = await readAccessEpoch(tx, requestId);
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + ttlSeconds;
  const token = signInviteLinkToken({ v: 1, ep: accessEpoch, iat, exp });
  return {
    inviteUrl: `${getEnv().APP_ORIGIN}/enter/invite?t=${token}`,
    accessEpoch,
    ttlSeconds,
    expiresAt: toIsoUtcSeconds(exp),
    serverTime: toIsoUtcSeconds(iat),
  };
}

export async function revokeUserSession(sessionId: string): Promise<void> {
  await getDb()
    .update(userSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(userSessions.id, sessionId), isNull(userSessions.revokedAt)));
}

// ---------------------------------------------------------------------------
// House Code
// ---------------------------------------------------------------------------

const queues = new Map<string, Promise<unknown>>();

/** One at a time per key, so parallel guesses cannot all pass the limit check before any is counted. */
async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
  const settled = run.catch(() => {});
  queues.set(key, settled);
  try {
    return await run;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}

let activeScrypts = 0;

/** Caps House Code verification across all clients. A full cap is refused, not queued, and counts as no guess. */
async function withScryptSlot<T>(work: () => Promise<T>, requestId?: string): Promise<T> {
  if (activeScrypts >= SCRYPT_CONCURRENCY_LIMIT) throw failClosed("SCRYPT_CAPACITY_EXHAUSTED", requestId, 1);
  activeScrypts++;
  try {
    return await work();
  } finally {
    activeScrypts--;
  }
}

/** Rate limit, then validation, then scrypt. Never touches the ciphertext. */
export async function verifyHouseCodeAttempt(
  headers: Headers,
  readHouseCode: () => Promise<string>,
  requestId?: string,
): Promise<{ accessEpoch: number }> {
  const key = `hc:${extractClientIp(headers, requestId)}`;
  await assertDbBucket(key, HC_LIMIT);
  const houseCode = await readHouseCode();
  return serialized(key, async () => {
    await assertDbBucket(key, HC_LIMIT);
    const policy = await readPolicy(getDb(), requestId);
    const canonical = canonicalizeHouseCode(houseCode);
    if (!(await withScryptSlot(() => verifyHouseCode(canonical, policy.houseCodeHash), requestId))) {
      await recordDbBucketFailure(key, HC_LIMIT, WINDOW_SECONDS);
      throw unauthorized("HOUSE_CODE_INVALID", "The House Code is not valid.");
    }
    return { accessEpoch: policy.accessEpoch };
  });
}

export async function viewHouseCode(requestId: string) {
  const policy = await readPolicy(getDb(), requestId);
  return {
    houseCode: decrypting("house_code_view", requestId, () =>
      decryptHouseCode(policy.houseCodeCiphertext, policy.houseCodeNonce),
    ),
    accessEpoch: policy.accessEpoch,
    rotatedAt: toIsoUtcSeconds(policy.rotatedAt),
  };
}

/** Returns undefined for "generate one". Whitespace-only input is too short, not omitted. */
export function validateNewHouseCode(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const canonical = canonicalizeHouseCode(raw);
  const length = Array.from(canonical).length;
  const { min, max } = HOUSE_CODE_LENGTH;
  if (length < min || length > max) {
    throw validationError([
      { field: "houseCode", code: "out_of_range", message: `houseCode must be between ${min} and ${max} characters` },
    ]);
  }
  return canonical;
}

async function rotateHouseCode(tx: DbTransaction, auth: AuthContext, requested: string | undefined) {
  const houseCode = requested ?? generateUnambiguousCode();
  const { ciphertext, nonce } = encryptHouseCode(houseCode);
  const actor = actorOf(auth);
  const [row] = await tx
    .update(guestAccessPolicy)
    .set({
      accessEpoch: sql`${guestAccessPolicy.accessEpoch} + 1`,
      houseCodeHash: await hashHouseCode(houseCode),
      houseCodeCiphertext: ciphertext,
      houseCodeNonce: nonce,
      rotatedAt: new Date(),
      rotatedByActorType: actor.type,
      rotatedByActorId: actor.id,
      rotatedByLabel: actorLabel(auth),
    })
    .where(eq(guestAccessPolicy.id, 1))
    .returning({ accessEpoch: guestAccessPolicy.accessEpoch, rotatedAt: guestAccessPolicy.rotatedAt });
  if (!row) throw failClosed("GUEST_ACCESS_POLICY_MISSING", auth.requestId);
  return { houseCode: houseCode as string | null, accessEpoch: row.accessEpoch, rotatedAt: toIsoUtcSeconds(row.rotatedAt) };
}

export function rotateHouseCodeIdempotent(input: {
  auth: AuthContext;
  idempotencyKey: string | null;
  path: string;
  rawBody: string;
  requested: string | undefined;
}) {
  // Keyed, so a database dump cannot be used to guess the House Code from the stored fingerprint.
  const key = hkdfSync("sha256", getEnv().APP_SIGNING_SECRET_BYTES, "home-bar-hkdf-v1", "idempotency-fingerprint", 32);
  const fingerprint = createHmac("sha256", Buffer.from(key)).update(input.rawBody).digest();
  return withIdempotencyKey({
    actorKey: actorOf(input.auth).key,
    idempotencyKey: input.idempotencyKey,
    method: "POST",
    path: input.path,
    requestFingerprint: fingerprint,
    requestId: input.auth.requestId,
    sanitizeForCache: (res: Awaited<ReturnType<typeof rotateHouseCode>>) => ({ ...res, houseCode: null }),
    execute: async (tx) => ({ statusCode: 200, body: await rotateHouseCode(tx, input.auth, input.requested) }),
  });
}

// ---------------------------------------------------------------------------
// Display pairing
// ---------------------------------------------------------------------------

const invalidPairingCode = () => unauthorized("PAIRING_CODE_INVALID", "The pairing code is not valid.");

/** Expires approved pairings matching `where` and drops their sealed display tokens. */
async function expireApprovedPairings(db: DbExecutor, where?: SQL): Promise<void> {
  await db
    .update(displayPairingCodes)
    .set({ status: "expired", handoffCiphertext: null, handoffNonce: null })
    .where(and(eq(displayPairingCodes.status, "approved"), where));
}

/** No device holds the token of a pairing that expired unclaimed, so its display must not stay listed (#61). */
async function revokeUnclaimedDisplays(db: DbExecutor, now: Date): Promise<void> {
  const unclaimed = db
    .select({ id: displayPairingCodes.displaySessionId })
    .from(displayPairingCodes)
    .where(and(eq(displayPairingCodes.status, "expired"), isNull(displayPairingCodes.claimedAt)));
  // No revoked_reason: nobody revoked it.
  await db
    .update(promotionDisplaySessions)
    .set({ revokedAt: now })
    .where(and(isNull(promotionDisplaySessions.revokedAt), inArray(promotionDisplaySessions.id, unclaimed)));
}

/**
 * Unclaimed sealed display tokens must not linger past expiry (STR-006 SEC-N1). Also prunes codes
 * more than a day past expiry, after their unclaimed displays are revoked.
 */
export async function wipeElapsedApprovedPairings(now = new Date()): Promise<void> {
  await guardedTransaction(async (tx) => {
    await expireApprovedPairings(tx, lte(displayPairingCodes.expiresAt, now));
    await revokeUnclaimedDisplays(tx, now);
    await tx
      .delete(displayPairingCodes)
      .where(lte(displayPairingCodes.expiresAt, new Date(now.getTime() - PAIRING_RETENTION_MS)));
  });
}

/** Counts every request, atomically: the block starts at the first request past the limit. */
export async function countPairingCreate(headers: Headers, requestId?: string): Promise<Record<string, string>> {
  const key = `pair_create:${extractClientIp(headers, requestId)}`;
  const decision = await recordDbBucketFailure(key, PAIR_CREATE_LIMIT + 1, WINDOW_SECONDS);
  const quota = { ...decision, limit: PAIR_CREATE_LIMIT, remaining: Math.max(0, decision.remaining - 1) };
  if (!quota.allowed) throw limited(quota);
  return rateLimitHeadersFor(quota);
}

export async function createPairing() {
  const now = new Date();
  await wipeElapsedApprovedPairings(now);
  const pairingId = uuidv7();
  const pairingCode = generateUnambiguousCode();
  const pollSecret = generateOpaqueToken();
  const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
  await getDb()
    .insert(displayPairingCodes)
    .values({
      id: pairingId,
      codeHash: sha256Bytes(pairingCode),
      pollSecretHash: sha256Bytes(pollSecret),
      status: "pending",
      createdAt: now,
      expiresAt,
    });
  return {
    pollSecret,
    body: {
      pairingId,
      pairingCode,
      approvalUrl: `${getEnv().APP_ORIGIN}/admin/displays/pair?code=${pairingCode}`,
      expiresAt: toIsoUtcSeconds(expiresAt),
      serverTime: toIsoUtcSeconds(now),
    },
  };
}

export type PairingClaim =
  | { status: "invalid" }
  | { status: "pending"; expiresAt: Date }
  | { status: "claimed"; expiresAt: Date; displaySessionId: string; label: string | null; displayToken: string };

export function claimPairing(pollSecret: string, requestId: string): Promise<PairingClaim> {
  return guardedTransaction(async (tx): Promise<PairingClaim> => {
    const [row] = await tx
      .select()
      .from(displayPairingCodes)
      .where(eq(displayPairingCodes.pollSecretHash, sha256Bytes(pollSecret)))
      .for("update");
    // Read after the lock is held: a claim that waited must not use a stale clock.
    const now = new Date();
    if (!row || row.status === "claimed" || row.status === "expired") return { status: "invalid" };
    // Returned, not thrown, so the wipe commits.
    const expire = async (): Promise<PairingClaim> => {
      await tx
        .update(displayPairingCodes)
        .set({ status: "expired", handoffCiphertext: null, handoffNonce: null })
        .where(eq(displayPairingCodes.id, row.id));
      await revokeUnclaimedDisplays(tx, now);
      return { status: "invalid" };
    };
    if (now >= row.expiresAt) return expire();
    if (row.status === "pending") return { status: "pending", expiresAt: row.expiresAt };

    const { handoffCiphertext, handoffNonce, displaySessionId } = row;
    if (!handoffCiphertext || !handoffNonce || !displaySessionId) return { status: "invalid" };
    const [display] = await tx
      .select({ label: promotionDisplaySessions.label, revokedAt: promotionDisplaySessions.revokedAt })
      .from(promotionDisplaySessions)
      .where(eq(promotionDisplaySessions.id, displaySessionId));
    if (!display || display.revokedAt !== null) return expire();
    const [claimed] = await tx
      .update(displayPairingCodes)
      .set({ status: "claimed", claimedAt: now, handoffCiphertext: null, handoffNonce: null })
      .where(
        and(
          eq(displayPairingCodes.id, row.id),
          eq(displayPairingCodes.status, "approved"),
          gt(displayPairingCodes.expiresAt, now),
        ),
      )
      .returning({ id: displayPairingCodes.id });
    if (!claimed) return { status: "invalid" };
    const displayToken = decrypting("pairing_claim", requestId, () =>
      openPairingHandoff(handoffCiphertext, handoffNonce),
    );
    return {
      status: "claimed",
      expiresAt: row.expiresAt,
      displaySessionId,
      label: display.label,
      displayToken,
    };
  });
}

export const displayCookie = (token: string) =>
  serializeSetCookie(COOKIE_DISPLAY, token, COOKIE_DISPLAY_TTL_SECONDS, getEnv());

/**
 * Admission was checked before this transaction began. The share lock makes a concurrent revocation
 * either visible here or wait until the write has committed.
 */
async function assertSessionStillLive(tx: DbTransaction, auth: AuthContext): Promise<void> {
  const [session] = await tx.select().from(userSessions).where(eq(userSessions.id, auth.userSessionId!)).for("share");
  if (!session || !isUserSessionLive(session, new Date())) throw unauthorized("COHOST_SESSION_EXPIRED");
}

async function approveInTransaction(tx: DbTransaction, auth: AuthContext, pairingCode: string, label: string | null) {
  const now = new Date();
  const [pairing] = await tx
    .select({ id: displayPairingCodes.id })
    .from(displayPairingCodes)
    .where(
      and(
        eq(displayPairingCodes.codeHash, sha256Bytes(pairingCode)),
        eq(displayPairingCodes.status, "pending"),
        gt(displayPairingCodes.expiresAt, now),
      ),
    )
    .for("update");
  if (!pairing) throw invalidPairingCode();
  await assertSessionStillLive(tx, auth);

  const id = uuidv7();
  const displayToken = generateOpaqueToken();
  const actor = actorOf(auth);
  await tx.insert(promotionDisplaySessions).values({
    id,
    tokenHash: sha256Bytes(displayToken),
    label,
    pairedByActorType: actor.type,
    pairedByActorId: actor.id,
    pairedByLabel: actorLabel(auth),
    createdAt: now,
  });
  const { ciphertext, nonce } = sealPairingHandoff(displayToken);
  await tx
    .update(displayPairingCodes)
    .set({
      status: "approved",
      approvedAt: now,
      displaySessionId: id,
      handoffCiphertext: ciphertext,
      handoffNonce: nonce,
    })
    .where(eq(displayPairingCodes.id, pairing.id));
  return { displaySessionId: id, label, status: "active", createdAt: toIsoUtcSeconds(now), lastCheckInAt: null };
}

/**
 * Malformed codes are a 422 and are deliberately not counted (STR-007 COR-N2): they can never match
 * a stored hash, so they reveal nothing, and a typo should not spend the Co-Host's budget.
 */
export async function approvePairing(input: {
  auth: AuthContext;
  headers: Headers;
  idempotencyKey: string | null;
  path: string;
  readInput: () => Promise<{ rawBody: string; pairingCode: string; label: string | null }>;
}) {
  const actor = actorOf(input.auth);
  const buckets = [`pair_approve_actor:${actor.key}`, `pair_approve_ip:${extractClientIp(input.headers, input.auth.requestId)}`] as const;
  const assertQuota = async () => {
    for (const bucket of buckets) await assertDbBucket(bucket, PAIR_APPROVE_LIMIT);
  };
  await assertQuota();

  // Read before queueing, so a slow body cannot stall the caller's other requests.
  const { rawBody, pairingCode, label } = await input.readInput();
  const normalized = normalizePairingCode(pairingCode);
  const attempt = async () => {
    // Checked again in the queue: every earlier failure has been counted by now.
    await assertQuota();
    await wipeElapsedApprovedPairings();
    try {
      return await withIdempotencyKey({
        actorKey: actor.key,
        idempotencyKey: input.idempotencyKey,
        method: "POST",
        path: input.path,
        requestFingerprint: rawBody,
        requestId: input.auth.requestId,
        execute: async (tx) => ({
          statusCode: 201,
          body: await approveInTransaction(tx, input.auth, normalized, label),
        }),
      });
    } catch (error) {
      // The approval has rolled back by now, so these counts commit on their own.
      if (error instanceof AppError && error.code === "PAIRING_CODE_INVALID") {
        for (const bucket of buckets) await recordDbBucketFailure(bucket, PAIR_APPROVE_LIMIT, WINDOW_SECONDS);
      }
      throw error;
    }
  };
  // Always actor then IP: a fixed order over two separate namespaces cannot deadlock.
  const [actorBucket, ipBucket] = buckets;
  return serialized(actorBucket, () => serialized(ipBucket, attempt));
}

// ---------------------------------------------------------------------------
// Paired displays
// ---------------------------------------------------------------------------

export type DisplayStatus = "active" | "revoked" | "idle_expired";

function deriveDisplayStatus(
  display: { revokedAt: Date | null; lastCheckInAt: Date | null; createdAt: Date },
  now: Date,
): DisplayStatus {
  if (display.revokedAt !== null) return "revoked";
  // "idle_expired" also covers a display past its maximum lifetime: the wire values are unchanged.
  return isDisplayExpired(display, now) ? "idle_expired" : "active";
}

export async function listDisplays(params: { limit: number; offset: number; status: DisplayStatus | "all" }) {
  await wipeElapsedApprovedPairings().catch((error) => logDbWarning("pairing_maintenance_failed", error));
  const now = new Date();
  const table = promotionDisplaySessions;
  const cutoff = sql`${new Date(now.getTime() - DISPLAY_IDLE_MS).toISOString()}::timestamptz`;
  const seen = sql`COALESCE(${table.lastCheckInAt}, ${table.createdAt})`;
  const oldest = sql`${new Date(now.getTime() - DISPLAY_MAX_MS).toISOString()}::timestamptz`;
  const filters: Record<DisplayStatus | "all", SQL | undefined> = {
    active: and(isNull(table.revokedAt), sql`${seen} >= ${cutoff}`, sql`${table.createdAt} >= ${oldest}`),
    idle_expired: and(isNull(table.revokedAt), sql`(${seen} < ${cutoff} OR ${table.createdAt} < ${oldest})`),
    revoked: isNotNull(table.revokedAt),
    all: undefined,
  };
  const where = filters[params.status];
  const rows = await getDb()
    .select()
    .from(table)
    .where(where)
    .orderBy(desc(table.createdAt), desc(table.id))
    .limit(params.limit)
    .offset(params.offset);
  const [total] = await getDb().select({ value: count() }).from(table).where(where);
  const items = rows.map((row) => ({
    id: row.id,
    label: row.label,
    status: deriveDisplayStatus(row, now),
    createdAt: toIsoUtcSeconds(row.createdAt),
    lastCheckInAt: row.lastCheckInAt && toIsoUtcSeconds(row.lastCheckInAt),
    revokedAt: row.revokedAt && toIsoUtcSeconds(row.revokedAt),
    pairedByLabel: row.pairedByLabel,
  }));
  return buildPaginatedResponse(items, total!.value, params);
}

export async function revokeDisplay(id: string) {
  if (!UUID_V7.test(id)) throw badRequest("The display id is malformed.", { reason: "invalid_id" });
  const table = promotionDisplaySessions;
  // Pairing rows are locked before the display, as in claim, so a revoke and a claim cannot interleave.
  const [revoked] = await guardedTransaction(async (tx) => {
    await expireApprovedPairings(tx, eq(displayPairingCodes.displaySessionId, id));
    return tx
      .update(table)
      .set({ revokedAt: new Date(), revokedReason: "individual" })
      .where(and(eq(table.id, id), isNull(table.revokedAt)))
      .returning({ revokedAt: table.revokedAt });
  });
  const [row] = revoked ? [revoked] : await getDb().select({ revokedAt: table.revokedAt }).from(table).where(eq(table.id, id));
  if (!row) throw notFound();
  return {
    id: id.toLowerCase(),
    status: "revoked",
    alreadyRevoked: !revoked,
    revokedAt: toIsoUtcSeconds(row.revokedAt!),
  };
}

export async function revokeAllDisplays() {
  const now = new Date();
  const rows = await guardedTransaction(async (tx) => {
    await expireApprovedPairings(tx);
    return tx
      .update(promotionDisplaySessions)
      .set({ revokedAt: now, revokedReason: "revoke_all" })
      .where(isNull(promotionDisplaySessions.revokedAt))
      .returning({ id: promotionDisplaySessions.id });
  });
  return { revokedCount: rows.length, revokedAt: toIsoUtcSeconds(now) };
}

// ---------------------------------------------------------------------------
// Printed guest codes
// ---------------------------------------------------------------------------

export type PrintedCodeStatus = "active" | "revoked" | "ended";

/** The only place a code becomes JSON. Only an active code has a URL. */
function printedCodeItem(row: PrintedGuestCodeRow, accessEpoch: number) {
  const status: PrintedCodeStatus =
    row.revokedAt !== null ? "revoked" : row.accessEpoch !== accessEpoch ? "ended" : "active";
  return {
    id: row.id,
    label: row.label,
    status,
    entryUrl:
      status === "active"
        ? `${getEnv().APP_ORIGIN}/enter/print?t=${signPrintedCodeToken({ id: row.id, ep: row.accessEpoch })}`
        : null,
    createdAt: toIsoUtcSeconds(row.createdAt),
    createdByLabel: row.createdByLabel,
    lastScannedAt: row.lastScannedAt && toIsoUtcSeconds(row.lastScannedAt),
    revokedAt: row.revokedAt && toIsoUtcSeconds(row.revokedAt),
  };
}

async function insertPrintedCode(tx: DbTransaction, auth: AuthContext, label: string) {
  await assertSessionStillLive(tx, auth);
  // The share lock holds off a House Code rotation until this code has committed with the current epoch.
  const [policy] = await tx
    .select({ accessEpoch: guestAccessPolicy.accessEpoch })
    .from(guestAccessPolicy)
    .where(eq(guestAccessPolicy.id, 1))
    .for("share");
  if (!policy) throw failClosed("GUEST_ACCESS_POLICY_MISSING", auth.requestId);
  const [row] = await tx
    .insert(printedGuestCodes)
    .values({
      id: uuidv7(),
      label,
      accessEpoch: policy.accessEpoch,
      createdByUserId: auth.userProfileId,
      createdByLabel: actorLabel(auth),
      createdAt: new Date(),
    })
    .returning();
  return printedCodeItem(row!, policy.accessEpoch);
}

async function readPrintedCode(id: string, requestId: string) {
  const accessEpoch = await readAccessEpoch(getDb(), requestId);
  const [row] = await getDb().select().from(printedGuestCodes).where(eq(printedGuestCodes.id, id));
  if (!row) throw notFound();
  return printedCodeItem(row, accessEpoch);
}

/**
 * The entry URL is never stored, so the cached response holds `null` and a replay rebuilds the item
 * from the row, as it is now.
 */
export async function createPrintedCode(input: {
  auth: AuthContext;
  idempotencyKey: string | null;
  path: string;
  rawBody: string;
  label: string;
}) {
  const outcome = await withIdempotencyKey({
    actorKey: actorOf(input.auth).key,
    idempotencyKey: input.idempotencyKey,
    method: "POST",
    path: input.path,
    requestFingerprint: input.rawBody,
    requestId: input.auth.requestId,
    sanitizeForCache: (item: ReturnType<typeof printedCodeItem>) => ({ ...item, entryUrl: null }),
    execute: async (tx) => ({ statusCode: 201, body: await insertPrintedCode(tx, input.auth, input.label) }),
  });
  if (!outcome.replayed) return { status: outcome.statusCode, body: outcome.body };
  const { id } = outcome.body as { id: string };
  return { status: outcome.statusCode, body: await readPrintedCode(id, input.auth.requestId) };
}

export async function listPrintedCodes(
  params: { limit: number; offset: number; status: PrintedCodeStatus | "all" },
  requestId: string,
) {
  const accessEpoch = await readAccessEpoch(getDb(), requestId);
  const table = printedGuestCodes;
  const filters: Record<PrintedCodeStatus | "all", SQL | undefined> = {
    active: and(isNull(table.revokedAt), eq(table.accessEpoch, accessEpoch)),
    ended: and(isNull(table.revokedAt), ne(table.accessEpoch, accessEpoch)),
    revoked: isNotNull(table.revokedAt),
    all: undefined,
  };
  const where = filters[params.status];
  const rows = await getDb()
    .select()
    .from(table)
    .where(where)
    .orderBy(desc(table.createdAt), desc(table.id))
    .limit(params.limit)
    .offset(params.offset);
  const [total] = await getDb().select({ value: count() }).from(table).where(where);
  const items = rows.map((row) => printedCodeItem(row, accessEpoch));
  return buildPaginatedResponse(items, total!.value, params);
}

export async function revokePrintedCode(id: string) {
  if (!UUID_V7.test(id)) throw badRequest("The printed code id is malformed.", { reason: "invalid_id" });
  const table = printedGuestCodes;
  const [revoked] = await getDb()
    .update(table)
    .set({ revokedAt: new Date() })
    .where(and(eq(table.id, id), isNull(table.revokedAt)))
    .returning({ revokedAt: table.revokedAt });
  const [row] = revoked ? [revoked] : await getDb().select({ revokedAt: table.revokedAt }).from(table).where(eq(table.id, id));
  if (!row) throw notFound();
  return {
    id: id.toLowerCase(),
    status: "revoked",
    alreadyRevoked: !revoked,
    revokedAt: toIsoUtcSeconds(row.revokedAt!),
  };
}

// ---------------------------------------------------------------------------
// Entry redirects
// ---------------------------------------------------------------------------

const ENTRY_LIMIT = 30;

const ENTRY_POLICY = {
  allowedPrincipals: [
    "ANONYMOUS",
    "GUEST_PASS",
    "BAR_GUEST_AUTH_UNLOCKED",
    "BAR_GUEST_AUTH_LOCKED",
    "COHOST_BROWSER",
    "DISPLAY_SESSION",
  ],
  hardBanReason: "browser_entry_only",
  isPromotionRoute: false,
  failureMode: "html_gate_redirect",
} satisfies RoutePolicy;

// Zero household data: these pages are served to callers who have presented nothing valid.
const gatePage = (message: string) =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Home Bar</title></head>' +
  `<body><h1>Home Bar is locked</h1><p>${message}</p></body></html>`;

function entryHtml(status: number, requestId: string, message: string, extra: Record<string, string> = {}) {
  const headers = buildEntryRedirectHeaders(requestId);
  headers.set("Content-Type", "text/html; charset=utf-8");
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(gatePage(message), { status, headers });
}

function seeOther(location: string, requestId: string, cookies: string[] = []) {
  const headers = buildEntryRedirectHeaders(requestId);
  headers.set("Location", location);
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

const REDEEMERS = { qr: redeemRollingQr, invite: redeemInviteLink, print: redeemPrintedCode };

/** `GET /enter/{qr,invite,print}`: redeems `?t=` and always redirects the token out of the URL bar. */
export async function handleEntry(request: Request, source: keyof typeof REDEEMERS): Promise<Response> {
  const requestId = getRequestId(request);
  try {
    const key = `entry:${extractClientIp(request.headers, requestId)}`;
    const quota = await checkDbBucket(key, ENTRY_LIMIT, WINDOW_SECONDS);
    if (!quota.allowed) {
      return entryHtml(429, requestId, "Too many attempts. Please try again later.", {
        "Retry-After": String(quota.retryAfterSeconds),
      });
    }

    const token = new URL(request.url).searchParams.get("t") ?? "";
    const redemption = await REDEEMERS[source](token, requestId);
    if (!redemption.ok) {
      if (!redemption.genuine) await recordDbBucketFailure(key, ENTRY_LIMIT, WINDOW_SECONDS);
      return seeOther("/gate?error=entry_invalid", requestId);
    }

    // A rejected credential (say, a revoked display) never blocks a valid entry token.
    const result = await authenticateRequest(request, ENTRY_POLICY);
    if (!result.ok && result.response.status === 503) return result.response;
    const cookies = result.ok ? result.auth.setCookieHeaders : result.setCookieHeaders;
    if (!result.ok || result.auth.principalType !== "COHOST_BROWSER") {
      cookies.push(issueGuestPass(redemption.accessEpoch, source).cookie);
    }
    await redemption.admitted?.();

    const { cocktailId } = redemption;
    const location =
      cocktailId === null
        ? "/"
        : (await cocktailExists(cocktailId))
          ? `/cocktails/${cocktailId}`
          : "/?notice=cocktail_unavailable";
    return seeOther(location, requestId, cookies);
  } catch (error) {
    logDbWarning("entry_redemption_unavailable", error, requestId);
    return entryHtml(503, requestId, "The service is temporarily unavailable.");
  }
}
