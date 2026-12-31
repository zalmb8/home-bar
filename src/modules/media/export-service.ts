// CTR-007 portable backup export (CMP-005, STR-017): one point-in-time database snapshot, then a
// single-pass .tar.gz of data.json, the media derivatives and, strictly last, manifest.json.
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";

import * as tar from "tar-stream";

import { getDb, guardedTransaction, type DbClient } from "@/db";
import { getMediaBlobStore, type MediaBlobGetResult, type MediaBlobStore } from "@/lib/media/blob-store";
import { toIsoUtcSeconds } from "@/lib/http/headers";
import { getUserProfilesForExport } from "@/modules/access/projections";
import { getCatalogExportProjection } from "@/modules/catalog/projections";
import { getPromotionExportProjection } from "@/modules/promotion/projections";
import { getReviewsExportProjection } from "@/modules/reviews/projections";

import { logSafeMediaKey } from "./log-safe-key";

export const EXPORT_SCHEMA_VERSION = "home-bar-export/v1";

const VARIANTS = ["thumb", "detail", "display"] as const;
// Only reached when a store does not report an avatar's length; real avatars are <= 25 KB.
const MAX_BUFFERED_AVATAR_BYTES = 1024 * 1024;
// A client (or store) that moves nothing for this long loses the export, so it cannot keep the lock.
const DEFAULT_STALL_TIMEOUT_MS = 60_000;

// One export per server instance.
let exportInProgress = false;

export type ReleaseExportLock = () => void;

/** Null while another export holds the lock. The release function only ever frees its own hold. */
export function acquireExportLock(): ReleaseExportLock | null {
  if (exportInProgress) return null;
  exportInProgress = true;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    exportInProgress = false;
  };
}

export function resetExportLockForTest(): void {
  exportInProgress = false;
}

/** All four projections read the same snapshot; the transaction is over before any media is read. */
function readSnapshot(db: DbClient) {
  return guardedTransaction(
    async (tx) => ({
      userProfiles: await getUserProfilesForExport(tx),
      ...(await getCatalogExportProjection(tx)),
      ...(await getReviewsExportProjection(tx)),
      ...(await getPromotionExportProjection(tx)),
    }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
    db,
  );
}

type Snapshot = Awaited<ReturnType<typeof readSnapshot>>;

const variantPath = (cocktailId: string, photoId: string, variant: string) =>
  `media/cocktails/${cocktailId}/${photoId}/${variant}.webp`;

/**
 * Every field is named: nothing a projection or a table gains later reaches data.json by itself.
 * Timestamps arrive from the projections as whole-second UTC ISO strings; sub-second precision is
 * intentionally not exported.
 */
function buildData(snapshot: Snapshot) {
  return {
    userProfiles: snapshot.userProfiles.map((row) => ({
      id: row.id,
      googleSub: row.googleSub,
      displayName: row.displayName,
      avatarHash16: row.avatarHash16,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    canonicalIngredients: snapshot.canonicalIngredients.map((row) => ({
      id: row.id,
      name: row.name,
      category: row.category,
      directInStock: row.directInStock,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    stockedBottles: snapshot.stockedBottles.map((row) => ({
      id: row.id,
      ingredientId: row.ingredientId,
      brandName: row.brandName,
      inStock: row.inStock,
      note: row.note,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    cocktails: snapshot.cocktails.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      preparationSteps: row.preparationSteps,
      preparationNotes: row.preparationNotes,
      attribution: row.attribution,
      baseSpirit: row.baseSpirit,
      flavorProfiles: row.flavorProfiles,
      tags: row.tags,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    recipeItems: snapshot.recipeItems.map((row) => ({
      id: row.id,
      cocktailId: row.cocktailId,
      ingredientId: row.ingredientId,
      pinnedBottleId: row.pinnedBottleId,
      quantity: row.quantity,
      unit: row.unit,
      preparationNote: row.preparationNote,
      isRequired: row.isRequired,
      displayOrder: row.displayOrder,
    })),
    cocktailPhotos: snapshot.cocktailPhotos.map((row) => {
      const variant = (name: (typeof VARIANTS)[number]) => ({
        path: variantPath(row.cocktailId, row.id, name),
        width: row.variants[name].width,
        height: row.variants[name].height,
        byteSize: row.variants[name].byteSize,
      });
      return {
        id: row.id,
        cocktailId: row.cocktailId,
        isHero: row.isHero,
        displayOrder: row.displayOrder,
        altText: row.altText,
        mimeType: row.mimeType,
        variants: { thumb: variant("thumb"), detail: variant("detail"), display: variant("display") },
        createdAt: row.createdAt,
      };
    }),
    reviews: snapshot.reviews.map((row) => ({
      id: row.id,
      cocktailId: row.cocktailId,
      authorUserId: row.authorUserId,
      rating: row.rating,
      comment: row.comment,
      visibility: row.visibility,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    reviewHides: snapshot.reviewHides.map((row) => ({
      id: row.id,
      cocktailId: row.cocktailId,
      authorUserId: row.authorUserId,
      hiddenAt: row.hiddenAt,
      hiddenByActorType: row.hiddenByActorType,
      hiddenByUserId: row.hiddenByUserId,
      reason: row.reason,
    })),
    catalogFeatureSettings: {
      featuredCocktailId: snapshot.catalogFeatureSettings.featuredCocktailId,
      featuredNote: snapshot.catalogFeatureSettings.featuredNote,
      showFavouritesShelf: snapshot.catalogFeatureSettings.showFavouritesShelf,
      updatedAt: snapshot.catalogFeatureSettings.updatedAt,
    },
    promotionModeSettings: {
      slideDurationSeconds: snapshot.promotionModeSettings.slideDurationSeconds,
      rotateCommentsWithinSlide: snapshot.promotionModeSettings.rotateCommentsWithinSlide,
      commentRotationSeconds: snapshot.promotionModeSettings.commentRotationSeconds,
      updatedAt: snapshot.promotionModeSettings.updatedAt,
    },
    promotionCocktailOverrides: snapshot.promotionCocktailOverrides.map((row) => ({
      cocktailId: row.cocktailId,
      overrideType: row.overrideType,
      pinOrder: row.pinOrder,
      updatedAt: row.updatedAt,
    })),
  };
}

type ExportData = ReturnType<typeof buildData>;

interface MediaMember {
  key: string;
  /** Used when the store does not report a length. Undefined means: buffer the object to learn it. */
  byteSize: number | undefined;
}

function* mediaMembers(data: ExportData): Generator<MediaMember> {
  for (const photo of data.cocktailPhotos) {
    for (const name of VARIANTS) {
      yield { key: `cocktails/${photo.cocktailId}/${photo.id}/${name}.webp`, byteSize: photo.variants[name].byteSize };
    }
  }
  for (const user of data.userProfiles) {
    if (user.avatarHash16 !== null) {
      yield { key: `avatars/${user.id}/${user.avatarHash16}.webp`, byteSize: undefined };
    }
  }
}

async function bufferAvatar(source: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += (chunk as Buffer).byteLength;
    if (size > MAX_BUFFERED_AVATAR_BYTES) throw new RangeError("avatar exceeds the buffering limit");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks, size);
}

export interface ExportStreamOptions {
  requestId: string;
  release: ReleaseExportLock;
  signal?: AbortSignal;
  db?: DbClient;
  blobStore?: MediaBlobStore;
  now?: Date;
  stallTimeoutMs?: number;
}

export interface PortableBackupExport {
  filename: string;
  stream: ReadableStream<Uint8Array>;
}

/**
 * Rejects if the snapshot cannot be read. After that, any failure destroys the stream before
 * manifest.json and the gzip trailer exist, so a partial download can never pass for a backup.
 * The lock is released on every path.
 */
export async function createPortableBackupExportStream(options: ExportStreamOptions): Promise<PortableBackupExport> {
  const { requestId, release, signal } = options;
  let data: ExportData;
  let blobStore: MediaBlobStore;
  try {
    signal?.throwIfAborted();
    blobStore = options.blobStore ?? getMediaBlobStore();
    data = buildData(await readSnapshot(options.db ?? getDb()));
    signal?.throwIfAborted();
  } catch (error) {
    release();
    throw error;
  }

  const now = options.now ?? new Date();
  const exportedAt = toIsoUtcSeconds(now);
  const pack = tar.pack();
  const gzip = createGzip();
  let source: Readable | undefined;
  // Cancels a read still waiting on storage when the export fails, stalls or is abandoned.
  const reads = new AbortController();
  let currentKey: string | null = null;
  let settled = false;
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;

  /** Ends the export exactly once; with an error, nothing more reaches the client. */
  function settle(error?: Error) {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", onAbort);
    clearTimeout(watchdog);
    release();
    if (!error) return;
    reads.abort();
    source?.destroy();
    pack.destroy(error);
    gzip.destroy(error);
    // A stalled client is not pulling, so it would otherwise not learn of this until it did.
    body?.error(error);
  }
  const onAbort = () => settle(new Error("export aborted by the client"));

  pack.on("error", () => {});
  gzip.on("error", () => {});
  // Registered before the body is read, so the lock is free by the time the client sees the end of the body.
  // A close without a finished read means the response was cancelled.
  gzip.once("close", () => settle(gzip.readableEnded ? undefined : new Error("export stream cancelled")));
  signal?.addEventListener("abort", onAbort, { once: true });
  pack.pipe(gzip);

  const checksums: Record<string, string> = {};

  function addBuffer(name: string, body: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const entry = pack.entry({ name, size: body.byteLength, mtime: now }, body, (error) =>
        error ? reject(error) : resolve(),
      );
      // Destroying the pack also errors the open entry; unheard, that would crash the process.
      entry.on("error", () => {});
    });
  }

  async function addMedia({ key, byteSize }: MediaMember): Promise<void> {
    currentKey = key;
    const object: MediaBlobGetResult | null = await blobStore.getStream(key, { signal: reads.signal });
    if (object === null) throw new Error("media object is missing");
    source = object.stream;
    // Kept until the iterator below takes over, so an early error cannot crash the process.
    source.on("error", () => {});
    if (settled) {
      source.destroy();
      throw new Error("export already ended");
    }

    const name = `media/${key}`;
    const size = object.contentLength ?? byteSize;
    if (size === undefined) {
      const body = await bufferAvatar(source);
      checksums[name] = createHash("sha256").update(body).digest("hex");
      await addBuffer(name, body);
      return;
    }

    const hash = createHash("sha256");
    let finish!: (error?: Error | null) => void;
    const written = new Promise<void>((resolve, reject) => {
      finish = (error) => (error ? reject(error) : resolve());
    });
    // Awaited below; this only stops an early rejection from being reported as unhandled.
    written.catch(() => {});
    const entry = pack.entry({ name, size, mtime: now }, (error) => finish(error));
    // As above. The failure itself reaches us through `written`.
    entry.on("error", () => {});
    for await (const chunk of source) {
      hash.update(chunk as Buffer);
      if (!entry.write(chunk as Buffer)) {
        // `written` rejects if the pack is destroyed, so a drain that never comes cannot hang this.
        await Promise.race([new Promise<void>((resolve) => entry.once("drain", () => resolve())), written]);
      }
    }
    entry.end(null);
    // tar-stream rejects a size mismatch here, so a short object also fails the export.
    await written;
    checksums[name] = hash.digest("hex");
  }

  async function produce(): Promise<void> {
    const dataBody = Buffer.from(JSON.stringify(data), "utf8");
    checksums["data.json"] = createHash("sha256").update(dataBody).digest("hex");
    await addBuffer("data.json", dataBody);

    let mediaFiles = 0;
    for (const member of mediaMembers(data)) {
      await addMedia(member);
      mediaFiles += 1;
    }
    currentKey = null;

    const manifest = {
      schemaVersion: EXPORT_SCHEMA_VERSION,
      exportedAt,
      counts: {
        userProfiles: data.userProfiles.length,
        canonicalIngredients: data.canonicalIngredients.length,
        stockedBottles: data.stockedBottles.length,
        cocktails: data.cocktails.length,
        recipeItems: data.recipeItems.length,
        cocktailPhotos: data.cocktailPhotos.length,
        reviews: data.reviews.length,
        reviewHides: data.reviewHides.length,
        promotionCocktailOverrides: data.promotionCocktailOverrides.length,
        mediaFiles,
      },
      checksums,
    };
    await addBuffer("manifest.json", Buffer.from(JSON.stringify(manifest), "utf8"));
    pack.finalize();
  }

  // Not Readable.toWeb: seen on Node 22, a cancel with chunks still buffered makes it enqueue on the
  // closed stream, which is an uncaughtException.
  const chunks: AsyncIterator<Uint8Array> = gzip[Symbol.asyncIterator]();
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        body = controller;
      },
      async pull(controller) {
        // Rejects, erroring the response, if the export failed.
        const next = await chunks.next();
        if (next.done) return controller.close();
        controller.enqueue(next.value);
        // Progress is the client taking a chunk, so a slow but active download never times out.
        watchdog.refresh();
      },
      cancel: () => settle(new Error("export stream cancelled")),
    },
    // Nothing is queued ahead of the client, so backpressure reaches the media store.
    { highWaterMark: 0 },
  );

  const watchdog = setTimeout(() => {
    console.error(JSON.stringify({ level: "warn", event: "export_stalled", requestId, key: logSafeMediaKey(currentKey) }));
    settle(new Error("export stalled"));
  }, options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS);
  // A signal that aborted before the listener or controller existed.
  if (signal?.aborted) onAbort();

  void produce().catch((error: unknown) => {
    // An abort or cancel has already ended the export and is not a server fault.
    if (settled) return;
    const failure = error instanceof Error ? error : new Error("export failed");
    // Name and code only: driver and SDK messages can carry endpoints or credentials.
    const code = (failure as { code?: unknown }).code;
    console.error(
      JSON.stringify({
        level: "error",
        event: "export_stream_failed",
        requestId,
        key: logSafeMediaKey(currentKey),
        error: failure.name,
        code: typeof code === "string" ? code : null,
      }),
    );
    // Generic on purpose: Next logs the error a response stream ends with.
    settle(new Error("export failed mid-stream"));
  });

  return { filename: `home-bar-backup-${exportedAt.replace(/:/g, "-")}.tar.gz`, stream };
}
