// CMP-002 Cocktail Photo gallery (STR-022, CTR-004, DOM-003). Every gallery write locks the parent
// cocktails row, so writes to one gallery serialize.
import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { and, asc, eq, gte, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { z } from "zod";

import { getDb, guardedTransaction, type DbTransaction } from "@/db";
import { cocktailPhotos, cocktails, type CocktailPhotoRow } from "@/db/schema/catalog";
import { getEnv } from "@/env";
import {
  badRequest,
  fromZodError,
  NotFoundError,
  payloadTooLarge,
  serviceUnavailable,
  unsupportedMediaType,
  validationError,
  ValidationError,
  type ValidationFieldIssue,
} from "@/lib/http/errors";
import { toIsoUtcSeconds } from "@/lib/http/headers";
import { readJsonBody } from "@/lib/http/json";
import { accessRoute, actorOf } from "@/modules/access/access-service";
import { lookupIdempotencyKey, withIdempotencyKey } from "@/modules/access/idempotency";
import { enqueueMediaDeletions, triggerOutboxDrain } from "@/modules/media/outbox";
import {
  buildCocktailPhotoKeys,
  processAndUploadCocktailPhoto,
  rollbackUploadedPhotoKeys,
  type CocktailPhotoVariants,
} from "@/modules/media/photo-pipeline";

import { isUuid } from "./makeable";
import {
  MAX_ALT_TEXT,
  MAX_DISPLAY_ORDER,
  PHOTO_MUTATION_POLICY,
  PHOTO_UPLOAD_POLICY,
  reorderPhotosBody,
  updatePhotoBody,
} from "./openapi-catalog-photos";

export const MAX_GALLERY_PHOTOS = 20;
export const MAX_IN_FLIGHT_UPLOADS = 4;
/** So one caller's slow bodies cannot hold every slot. */
export const MAX_IN_FLIGHT_UPLOADS_PER_ACTOR = 2;
const MAX_FILE_BYTES = 10_485_760;
/** Room for the boundaries, part headers and text fields around the file. */
export const MAX_UPLOAD_BODY_BYTES = MAX_FILE_BYTES + 65_536;
const BUSY_RETRY_AFTER_SECONDS = 5;
const ROLLBACK_WAIT_MS = 5_000;
export const UPLOAD_IDLE_TIMEOUT_MS = 15_000;
const UPLOAD_TOTAL_TIMEOUT_MS = 120_000;

/** The CTR-007 adapters and upload limits, replaceable by tests. */
export interface PhotoServiceDeps {
  processAndUploadCocktailPhoto: typeof processAndUploadCocktailPhoto;
  rollbackUploadedPhotoKeys: typeof rollbackUploadedPhotoKeys;
  enqueueMediaDeletions: typeof enqueueMediaDeletions;
  triggerOutboxDrain: typeof triggerOutboxDrain;
  rollbackWaitMs: number;
  uploadIdleTimeoutMs: number;
  uploadTotalTimeoutMs: number;
}

/** Only `APP_ENV=test` may shorten the idle limit, so a built server's test need not wait it out. */
function liveIdleTimeoutMs(): number {
  if (getEnv().APP_ENV !== "test") return UPLOAD_IDLE_TIMEOUT_MS;
  const raw = process.env.TEST_PHOTO_UPLOAD_IDLE_TIMEOUT_MS ?? "";
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  return value >= 50 && value <= UPLOAD_IDLE_TIMEOUT_MS ? value : UPLOAD_IDLE_TIMEOUT_MS;
}

const LIVE_DEPS: PhotoServiceDeps = {
  processAndUploadCocktailPhoto,
  rollbackUploadedPhotoKeys,
  enqueueMediaDeletions,
  triggerOutboxDrain,
  rollbackWaitMs: ROLLBACK_WAIT_MS,
  // A getter, so the environment is read per request and never at import time.
  get uploadIdleTimeoutMs() {
    return liveIdleTimeoutMs();
  },
  uploadTotalTimeoutMs: UPLOAD_TOTAL_TIMEOUT_MS,
};

export interface CocktailPhoto {
  id: string;
  isHero: boolean;
  displayOrder: number;
  altText: string | null;
  variants: CocktailPhotoVariants;
  createdAt: string;
}

function toCocktailPhoto(row: CocktailPhotoRow): CocktailPhoto {
  const variant = (name: keyof CocktailPhotoVariants) => ({
    url: `/api/v1/media/cocktails/${row.id}/${name}`,
    width: row[`${name}Width`],
    height: row[`${name}Height`],
    byteSize: row[`${name}ByteSize`],
    mimeType: "image/webp" as const,
  });
  return {
    id: row.id,
    isHero: row.isHero,
    displayOrder: row.displayOrder,
    altText: row.altText,
    variants: { thumb: variant("thumb"), detail: variant("detail"), display: variant("display") },
    createdAt: toIsoUtcSeconds(row.createdAt),
  };
}

const invalid = (field: string, code: string, message: string) => validationError([{ field, code, message }]);

const galleryFull = () =>
  invalid("file", "gallery_limit_reached", `Gallery limit of ${MAX_GALLERY_PHOTOS} photos reached`);

function normalizeAltText(value: string | null): string | null {
  const text = value?.trim() ?? "";
  if (text === "") return null;
  // PostgreSQL text cannot hold NUL, and a lone surrogate would be stored altered.
  if (text.includes("\u0000") || /\p{Surrogate}/u.test(text)) {
    throw invalid("altText", "invalid_characters", "altText must be well-formed text without NUL");
  }
  if (Array.from(text).length > MAX_ALT_TEXT) {
    throw invalid("altText", "too_big", `altText must be at most ${MAX_ALT_TEXT} characters`);
  }
  return text;
}

// ---------------------------------------------------------------------------
// Gallery transactions
// ---------------------------------------------------------------------------

const inGallery = (cocktailId: string) => eq(cocktailPhotos.cocktailId, cocktailId);

const galleryOrder = [asc(cocktailPhotos.displayOrder), asc(cocktailPhotos.createdAt), asc(cocktailPhotos.id)];

async function lockCocktail(tx: DbTransaction, cocktailId: string): Promise<void> {
  const [row] = await tx.select({ id: cocktails.id }).from(cocktails).where(eq(cocktails.id, cocktailId)).for("update");
  if (!row) throw new NotFoundError();
}

const touchCocktail = (tx: DbTransaction, cocktailId: string, now: Date) =>
  tx.update(cocktails).set({ updatedAt: now }).where(eq(cocktails.id, cocktailId));

async function findPhoto(tx: DbTransaction, cocktailId: string, photoId: string): Promise<CocktailPhotoRow> {
  const [row] = await tx
    .select()
    .from(cocktailPhotos)
    .where(and(inGallery(cocktailId), eq(cocktailPhotos.id, photoId)));
  if (!row) throw new NotFoundError();
  return row;
}

const demoteHero = (tx: DbTransaction, cocktailId: string) =>
  tx.update(cocktailPhotos).set({ isHero: false }).where(and(inGallery(cocktailId), eq(cocktailPhotos.isHero, true)));

interface PhotoMetadata {
  isHero: boolean;
  displayOrder: number | null;
  altText: string | null;
}

async function insertPhoto(
  tx: DbTransaction,
  cocktailId: string,
  photoId: string,
  metadata: PhotoMetadata,
  variants: CocktailPhotoVariants,
): Promise<CocktailPhoto> {
  await lockCocktail(tx, cocktailId);
  const [gallery] = await tx
    .select({
      count: sql<number>`count(*)::int`,
      maxOrder: sql<number>`coalesce(max(${cocktailPhotos.displayOrder}), -1)::int`,
    })
    .from(cocktailPhotos)
    .where(inGallery(cocktailId));
  const { count, maxOrder } = gallery!;
  if (count >= MAX_GALLERY_PHOTOS) throw galleryFull();

  const isHero = count === 0 || metadata.isHero;
  if (isHero && count > 0) await demoteHero(tx, cocktailId);

  const requested = metadata.displayOrder;
  if (requested !== null) {
    const [taken] = await tx
      .select({ id: cocktailPhotos.id })
      .from(cocktailPhotos)
      .where(and(inGallery(cocktailId), eq(cocktailPhotos.displayOrder, requested)));
    if (taken) {
      // The display_order constraint is deferred, so the rows may collide until commit.
      await tx
        .update(cocktailPhotos)
        .set({ displayOrder: sql`${cocktailPhotos.displayOrder} + 1` })
        .where(and(inGallery(cocktailId), gte(cocktailPhotos.displayOrder, requested)));
    }
  }

  const now = new Date();
  const [row] = await tx
    .insert(cocktailPhotos)
    .values({
      id: photoId,
      cocktailId,
      isHero,
      displayOrder: requested ?? maxOrder + 1,
      altText: metadata.altText,
      mimeType: "image/webp",
      thumbWidth: variants.thumb.width,
      thumbHeight: variants.thumb.height,
      thumbByteSize: variants.thumb.byteSize,
      detailWidth: variants.detail.width,
      detailHeight: variants.detail.height,
      detailByteSize: variants.detail.byteSize,
      displayWidth: variants.display.width,
      displayHeight: variants.display.height,
      displayByteSize: variants.display.byteSize,
      createdAt: now,
    })
    .returning();
  await touchCocktail(tx, cocktailId, now);
  return toCocktailPhoto(row!);
}

/** Step 1: fails a doomed upload before any image work. Holds no lock. */
async function assertGalleryHasRoom(cocktailId: string): Promise<void> {
  const [row] = await getDb()
    .select({ count: sql<number>`count(${cocktailPhotos.id})::int` })
    .from(cocktails)
    .leftJoin(cocktailPhotos, eq(cocktailPhotos.cocktailId, cocktails.id))
    .where(eq(cocktails.id, cocktailId))
    .groupBy(cocktails.id);
  if (!row) throw new NotFoundError();
  if (row.count >= MAX_GALLERY_PHOTOS) throw galleryFull();
}

/** Best-effort and bounded; the orphan sweeper collects whatever is left. */
async function discardUpload(cocktailId: string, photoId: string, deps: PhotoServiceDeps): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const keys = Object.values(buildCocktailPhotoKeys(cocktailId, photoId));
    await Promise.race([
      deps.rollbackUploadedPhotoKeys(keys),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, deps.rollbackWaitMs))),
    ]);
  } catch (error) {
    const reason = error instanceof Error ? error.name : typeof error;
    console.error(`[catalog] photo rollback failed photoId=${photoId} error=${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a transaction that failed after its insert stored the row anyway, say because the COMMIT
 * acknowledgement was lost. The lock waits out a commit still running. Unknown means yes: the orphan
 * sweeper can reclaim spare blobs, but nothing restores a committed photo's.
 */
async function wasCommitted(cocktailId: string, photoId: string): Promise<boolean> {
  try {
    return await guardedTransaction(async (tx) => {
      await tx.select({ id: cocktails.id }).from(cocktails).where(eq(cocktails.id, cocktailId)).for("update");
      const rows = await tx.select({ id: cocktailPhotos.id }).from(cocktailPhotos).where(eq(cocktailPhotos.id, photoId));
      return rows.length > 0;
    });
  } catch (error) {
    const reason = error instanceof Error ? error.name : typeof error;
    console.error(`[catalog] photo commit state unknown photoId=${photoId} error=${reason}`);
    return true;
  }
}

export interface UploadPhotoInput extends PhotoMetadata {
  cocktailId: string;
  file: Buffer;
  idempotency: { actorKey: string; key: string | null };
  /** Only names the request in logs. */
  requestId?: string;
}

/** `POST .../photos`: images are processed and stored before the commit transaction opens. */
export async function uploadCocktailPhoto(
  input: UploadPhotoInput,
  overrides: Partial<PhotoServiceDeps> = {},
): Promise<{ statusCode: number; body: unknown }> {
  const deps = { ...LIVE_DEPS, ...overrides };
  const { cocktailId, file, isHero, displayOrder, altText } = input;
  const request = {
    actorKey: input.idempotency.actorKey,
    idempotencyKey: input.idempotency.key,
    method: "POST",
    path: `/api/v1/cocktails/${cocktailId}/photos`,
    requestFingerprint: createHash("sha256")
      .update(JSON.stringify({ isHero, displayOrder, altText }))
      .update(createHash("sha256").update(file).digest())
      .digest(),
    requestId: input.requestId,
  };

  const cached = await lookupIdempotencyKey(request);
  if (cached.hit) return { statusCode: cached.statusCode, body: cached.body };
  try {
    await assertGalleryHasRoom(cocktailId);
  } catch (error) {
    // A same-key request may have committed the last photo since the lookup above.
    if (error instanceof ValidationError) {
      const replay = await lookupIdempotencyKey(request);
      if (replay.hit) return { statusCode: replay.statusCode, body: replay.body };
    }
    throw error;
  }

  const photoId = uuidv7();
  const { variants } = await deps.processAndUploadCocktailPhoto(cocktailId, photoId, Readable.from([file]), {
    requestId: input.requestId,
  });

  let outcome: Awaited<ReturnType<typeof withIdempotencyKey>>;
  // Until the insert has run, a failed transaction cannot have committed the row.
  let insertCompleted = false;
  try {
    outcome = await withIdempotencyKey({
      ...request,
      execute: async (tx) => {
        const body = await insertPhoto(tx, cocktailId, photoId, { isHero, displayOrder, altText }, variants);
        insertCompleted = true;
        return { statusCode: 201, body };
      },
    });
  } catch (error) {
    if (!insertCompleted || !(await wasCommitted(cocktailId, photoId))) {
      await discardUpload(cocktailId, photoId, deps);
    }
    throw error;
  }
  // A concurrent request with the same key won; this upload is redundant.
  if (outcome.replayed) await discardUpload(cocktailId, photoId, deps);
  return { statusCode: outcome.statusCode, body: outcome.body };
}

/** `PATCH .../photos/{photoId}`. `altText` must already be normalized. */
export async function updateCocktailPhoto(
  cocktailId: string,
  photoId: string,
  changes: { isHero?: boolean; altText?: string | null },
): Promise<CocktailPhoto> {
  return guardedTransaction(async (tx) => {
    await lockCocktail(tx, cocktailId);
    const photo = await findPhoto(tx, cocktailId, photoId);
    if (changes.isHero === false && photo.isHero) {
      throw invalid("isHero", "hero_required", "Set another photo as the Hero instead");
    }
    if (changes.isHero === true && !photo.isHero) await demoteHero(tx, cocktailId);
    const [row] = await tx
      .update(cocktailPhotos)
      .set({
        isHero: changes.isHero === true || photo.isHero,
        altText: changes.altText === undefined ? photo.altText : changes.altText,
      })
      .where(eq(cocktailPhotos.id, photoId))
      .returning();
    await touchCocktail(tx, cocktailId, new Date());
    return toCocktailPhoto(row!);
  });
}

/** `PUT .../photos/order`: `photoIds` must be a permutation of the gallery. */
export async function reorderCocktailPhotos(
  cocktailId: string,
  photoIds: string[],
): Promise<{ cocktailId: string; photos: CocktailPhoto[] }> {
  const ordered = photoIds.map((id) => id.toLowerCase());
  return guardedTransaction(async (tx) => {
    await lockCocktail(tx, cocktailId);
    const rows = await tx.select().from(cocktailPhotos).where(inGallery(cocktailId));
    const byId = new Map(rows.map((row) => [row.id, row]));
    if (ordered.length !== rows.length || new Set(ordered).size !== ordered.length || !ordered.every((id) => byId.has(id))) {
      throw invalid("photoIds", "not_a_permutation", "photoIds must list every photo of the Cocktail exactly once");
    }
    for (const [displayOrder, id] of ordered.entries()) {
      await tx.update(cocktailPhotos).set({ displayOrder }).where(eq(cocktailPhotos.id, id));
    }
    await touchCocktail(tx, cocktailId, new Date());
    return {
      cocktailId,
      photos: ordered.map((id, displayOrder) => toCocktailPhoto({ ...byId.get(id)!, displayOrder })),
    };
  });
}

/** `DELETE .../photos/{photoId}`: deleting the Hero promotes the first remaining photo (REV-002 D1). */
export async function deleteCocktailPhoto(
  cocktailId: string,
  photoId: string,
  overrides: Partial<PhotoServiceDeps> = {},
): Promise<{ deletedPhotoId: string; promotedHeroPhotoId: string | null; remainingPhotoCount: number }> {
  const deps = { ...LIVE_DEPS, ...overrides };
  const result = await guardedTransaction(async (tx) => {
    await lockCocktail(tx, cocktailId);
    const target = await findPhoto(tx, cocktailId, photoId);
    await tx.delete(cocktailPhotos).where(eq(cocktailPhotos.id, photoId));
    await deps.enqueueMediaDeletions(tx, Object.values(buildCocktailPhotoKeys(cocktailId, photoId)));
    const remaining = await tx
      .select({ id: cocktailPhotos.id })
      .from(cocktailPhotos)
      .where(inGallery(cocktailId))
      .orderBy(...galleryOrder);
    const promoted = target.isHero ? (remaining[0]?.id ?? null) : null;
    if (promoted) await tx.update(cocktailPhotos).set({ isHero: true }).where(eq(cocktailPhotos.id, promoted));
    await touchCocktail(tx, cocktailId, new Date());
    return { deletedPhotoId: photoId, promotedHeroPhotoId: promoted, remainingPhotoCount: remaining.length };
  });
  try {
    deps.triggerOutboxDrain();
  } catch (error) {
    // The delete is committed and the outbox sweeper retries.
    console.error(`[catalog] outbox drain trigger failed error=${error instanceof Error ? error.name : typeof error}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Multipart upload
// ---------------------------------------------------------------------------

let inFlightUploads = 0;
/** Holds only actors with an upload in flight, so it never outgrows the global cap. */
const inFlightByActor = new Map<string, number>();

export const getInFlightUploadCount = (): number => inFlightUploads;
export const getInFlightUploadActorCount = (): number => inFlightByActor.size;

/** Caps how many upload bodies are held in memory at once; refuses rather than queues. */
async function withUploadSlot<T>(actorKey: string, work: () => Promise<T>): Promise<T> {
  const held = inFlightByActor.get(actorKey) ?? 0;
  if (inFlightUploads >= MAX_IN_FLIGHT_UPLOADS || held >= MAX_IN_FLIGHT_UPLOADS_PER_ACTOR) {
    throw serviceUnavailable(BUSY_RETRY_AFTER_SECONDS, {
      reason: "photo_upload_busy",
      retryAfterSeconds: BUSY_RETRY_AFTER_SECONDS,
    });
  }
  inFlightUploads += 1;
  inFlightByActor.set(actorKey, held + 1);
  try {
    return await work();
  } finally {
    inFlightUploads -= 1;
    const remaining = inFlightByActor.get(actorKey)! - 1;
    if (remaining === 0) inFlightByActor.delete(actorKey);
    else inFlightByActor.set(actorKey, remaining);
  }
}

const tooLarge = () => payloadTooLarge(undefined, { maxBytes: MAX_FILE_BYTES });

/** Reads the body under a byte cap and two deadlines: one between chunks, one overall. */
async function readUploadBody(request: Request, deps: PhotoServiceDeps): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get("content-length")) > MAX_UPLOAD_BODY_BYTES) throw tooLarge();
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const deadline = Date.now() + deps.uploadTotalTimeoutMs;
  const chunks: Uint8Array[] = [];
  let size = 0;
  let finished = false;
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const wait = Math.max(0, Math.min(deps.uploadIdleTimeoutMs, deadline - Date.now()));
      const next = await Promise.race([
        reader.read().catch(() => {
          throw badRequest("The upload was interrupted.", { reason: "upload_aborted" });
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(badRequest("The upload took too long.", { reason: "upload_timeout" })),
            wait,
          );
        }),
      ]).finally(() => clearTimeout(timer));
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_UPLOAD_BODY_BYTES) throw tooLarge();
      chunks.push(next.value);
    }
    finished = true;
  } finally {
    // Not awaited: a source that never settles its cancel must not hold the response.
    if (!finished) void reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

function textField(form: FormData, name: string): string | undefined {
  const values = form.getAll(name);
  if (values.length === 0) return undefined;
  const [value] = values;
  if (values.length > 1 || typeof value !== "string") {
    throw invalid(name, "invalid_type", `${name} must be a single text field`);
  }
  return value;
}

function parseMetadata(form: FormData): PhotoMetadata {
  const isHero = textField(form, "isHero") ?? "";
  if (!["", "true", "false"].includes(isHero)) {
    throw invalid("isHero", "invalid_value", 'isHero must be "true" or "false"');
  }
  const order = textField(form, "displayOrder") ?? "";
  if (order !== "" && !(/^\d+$/.test(order) && Number(order) <= MAX_DISPLAY_ORDER)) {
    throw invalid("displayOrder", "invalid_value", "displayOrder must be a non-negative integer");
  }
  return {
    isHero: isHero === "true",
    displayOrder: order === "" ? null : Number(order),
    altText: normalizeAltText(textField(form, "altText") ?? null),
  };
}

async function readUploadForm(request: Request, deps: PhotoServiceDeps) {
  const contentType = request.headers.get("content-type")!.trim();
  const body = await readUploadBody(request, deps);
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": contentType } }).formData();
  } catch {
    throw badRequest("The multipart body is malformed.", { reason: "invalid_multipart" });
  }
  const files = form.getAll("file");
  const [file] = files;
  if (files.length !== 1 || file === undefined || typeof file === "string") {
    throw badRequest("Exactly one file part named \"file\" is required.", { reason: "missing_file" });
  }
  if (file.size > MAX_FILE_BYTES) throw tooLarge();
  return { metadata: parseMetadata(form), file: Buffer.from(await file.arrayBuffer()) };
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

function pathId(value: string): string {
  if (!isUuid(value)) throw badRequest("The path id is not a valid UUID.", { reason: "invalid_path_parameter" });
  return value.toLowerCase();
}

/** Like `fromZodError`, but names each unrecognized key as its own field. */
function bodyError(error: z.ZodError) {
  const unknown: ValidationFieldIssue[] = error.issues.flatMap((issue) =>
    issue.code === "unrecognized_keys"
      ? issue.keys.map((key) => ({ field: key.slice(0, 64), code: issue.code, message: "Unrecognized field" }))
      : [],
  );
  return unknown.length > 0 ? validationError(unknown.slice(0, 50)) : fromZodError(error);
}

async function parseJson<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await readJsonBody(request));
  if (!parsed.success) throw bodyError(parsed.error);
  return parsed.data;
}

/**
 * The upload path bypasses `src/proxy.ts`, so this supplies its request id and headers.
 * A client-sent X-Request-Id is replaced before anything reads it.
 */
export async function withMiddlewareDefaults(
  request: Request,
  handle: (request: Request) => Promise<Response>,
): Promise<Response> {
  const requestId = `req_${crypto.randomUUID().replaceAll("-", "")}`;
  const headers = new Headers(request.headers);
  headers.set("x-request-id", requestId);
  const init = { method: request.method, headers, body: request.body, signal: request.signal, duplex: "half" };
  const response = await handle(new Request(request.url, init as RequestInit));
  response.headers.set("X-Request-Id", requestId);
  response.headers.set("X-Robots-Tag", "noindex, nofollow");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  if (process.env.APP_ENV === "production") {
    response.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  return response;
}

export function handleUploadPhoto(
  incoming: Request,
  params: { cocktailId: string },
  overrides: Partial<PhotoServiceDeps> = {},
): Promise<Response> {
  const deps = { ...LIVE_DEPS, ...overrides };
  return withMiddlewareDefaults(incoming, (request) =>
    accessRoute(request, PHOTO_UPLOAD_POLICY, async (auth) => {
      const cocktailId = pathId(params.cocktailId);
      if (!/^multipart\/form-data\s*(?:;|$)/i.test(request.headers.get("content-type")?.trim() ?? "")) {
        throw unsupportedMediaType("The request must be multipart/form-data.");
      }
      // Held until the response is ready, because the file stays in memory that long.
      const actorKey = actorOf(auth).key;
      const { statusCode, body } = await withUploadSlot(actorKey, async () => {
        const { metadata, file } = await readUploadForm(request, deps);
        const idempotency = { actorKey, key: request.headers.get("idempotency-key") };
        const { requestId } = auth;
        return uploadCocktailPhoto({ cocktailId, file, idempotency, requestId, ...metadata }, deps);
      });
      return { status: statusCode, body };
    }),
  );
}

export function handleUpdatePhoto(
  request: Request,
  params: { cocktailId: string; photoId: string },
): Promise<Response> {
  return accessRoute(request, PHOTO_MUTATION_POLICY, async () => {
    const cocktailId = pathId(params.cocktailId);
    const photoId = pathId(params.photoId);
    const changes = await parseJson(request, updatePhotoBody);
    if (changes.isHero === undefined && changes.altText === undefined) {
      throw invalid("", "empty_body", "Provide isHero or altText");
    }
    if (changes.altText !== undefined) changes.altText = normalizeAltText(changes.altText);
    return { body: await updateCocktailPhoto(cocktailId, photoId, changes) };
  });
}

export function handleReorderPhotos(request: Request, params: { cocktailId: string }): Promise<Response> {
  return accessRoute(request, PHOTO_MUTATION_POLICY, async () => {
    const cocktailId = pathId(params.cocktailId);
    const { photoIds } = await parseJson(request, reorderPhotosBody);
    return { body: await reorderCocktailPhotos(cocktailId, photoIds) };
  });
}

export function handleDeletePhoto(
  request: Request,
  params: { cocktailId: string; photoId: string },
  overrides: Partial<PhotoServiceDeps> = {},
): Promise<Response> {
  return accessRoute(request, PHOTO_MUTATION_POLICY, async () => ({
    body: await deleteCocktailPhoto(pathId(params.cocktailId), pathId(params.photoId), overrides),
  }));
}
