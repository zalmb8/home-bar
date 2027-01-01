import type { Readable } from "node:stream";

import sharp, { type Metadata } from "sharp";

import {
  PayloadTooLargeError,
  ServiceUnavailableError,
  UnsupportedMediaTypeError,
  ValidationError,
} from "@/lib/http/errors";
import { assertValidMediaKey, getMediaBlobStore, type MediaBlobStore } from "@/lib/media/blob-store";
import { logDbWarning } from "@/modules/access/rate-limit";

import { countJpegScans, MAX_JPEG_SCANS } from "./jpeg-scans";
import { isSharpTimeout, withSharpSlot } from "./semaphore";

export { assertLibheifAvailable } from "@/instrumentation";

export interface CocktailPhotoVariantMeta {
  url: string;
  width: number;
  height: number;
  byteSize: number;
  mimeType: "image/webp";
}

export interface CocktailPhotoVariants {
  thumb: CocktailPhotoVariantMeta;
  detail: CocktailPhotoVariantMeta;
  display: CocktailPhotoVariantMeta;
}

type Variant = keyof CocktailPhotoVariants;
type Format = "jpeg" | "png" | "webp" | "heif";

const MAX_INPUT_BYTES = 10_485_760;
const MAX_EDGE_PX = 10_000;
const MAX_PIXELS = 40_000_000;
/**
 * Above this, progressive, interlaced, and lossless or alpha WebP images buffer too much memory to
 * decode two at once.
 */
const EXCLUSIVE_PIXELS = 12_000_000;
/** Per sharp pipeline; libvips counts whole seconds. */
const SHARP_TIMEOUT_SECONDS = 15;
const TIMEOUT_RETRY_AFTER_SECONDS = 5;
/** Covers all three `put` calls together; R2 alone would allow about 45s for each. */
const UPLOAD_TIMEOUT_MS = 30_000;
/** How long a failed upload waits for its rollback; the deletes carry on after this. */
const ROLLBACK_WAIT_MS = 5_000;

const VARIANT_SPECS: { name: Variant; maxEdge: number; maxBytes: number; qualities: number[] }[] = [
  { name: "thumb", maxEdge: 640, maxBytes: 153_600, qualities: [78, 74, 70, 65] },
  { name: "detail", maxEdge: 1200, maxBytes: 307_200, qualities: [82, 78, 75, 72] },
  { name: "display", maxEdge: 2048, maxBytes: 614_400, qualities: [82, 78, 74, 70] },
];

const HEIF_BRANDS = new Set(["heic", "heix", "mif1", "msf1", "hevc"]);
const MIN_FTYP_BYTES = 16;
const MAX_FTYP_BYTES = 4096;
/** HEIF item types holding pixels in a codec other than HEVC. libheif picks its decoder by these. */
const NON_HEVC_ITEM_TYPES = new Set(["av01", "avc1", "vvc1", "evc1", "jpeg", "j2k1", "unci"]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function buildCocktailPhotoKeys(
  cocktailId: string,
  photoId: string,
): { thumb: string; detail: string; display: string } {
  const key = (variant: Variant) => `cocktails/${cocktailId}/${photoId}/${variant}.webp`;
  const keys = { thumb: key("thumb"), detail: key("detail"), display: key("display") };
  Object.values(keys).forEach(assertValidMediaKey);
  return keys;
}

const unsupported = () =>
  new UnsupportedMediaTypeError(undefined, {
    allowedFormats: ["jpeg", "png", "webp", "heic", "heif"],
  });

const invalidFile = (code: string, message: string) =>
  new ValidationError([{ field: "file", code, message }]);

const corruptImage = () => invalidFile("corrupt_image", "Corrupt or unreadable image stream");

/** A missed deadline is retryable; any other decoder failure means the input is bad. */
const decodeFailure = (error: unknown) =>
  isSharpTimeout(error)
    ? new ServiceUnavailableError("The image took too long to process.", TIMEOUT_RETRY_AFTER_SECONDS, {
        reason: "image_processing_timeout",
        retryAfterSeconds: TIMEOUT_RETRY_AFTER_SECONDS,
      })
    : corruptImage();

async function readCapped(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk as Uint8Array | string);
    total += buffer.length;
    if (total > MAX_INPUT_BYTES) {
      stream.destroy();
      throw new PayloadTooLargeError(undefined, { maxBytes: MAX_INPUT_BYTES });
    }
    chunks.push(buffer);
  }
  if (total === 0) throw invalidFile("empty_file", "Uploaded file is empty");
  return Buffer.concat(chunks, total);
}

function isAnimatedPng(buf: Buffer): boolean {
  // Each chunk is a 4-byte length, a 4-byte type, the data and a 4-byte CRC.
  for (let offset = 8; offset + 8 <= buf.length; offset += 12 + buf.readUInt32BE(offset)) {
    const type = buf.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT" || type === "IEND") return false;
  }
  return false;
}

function isAnimatedWebp(buf: Buffer): boolean {
  if (buf.toString("latin1", 12, 16) === "VP8X" && buf.length > 20 && (buf[20]! & 0x02) !== 0) {
    return true;
  }
  // RIFF chunks are padded to an even length.
  for (let offset = 12; offset + 8 <= buf.length; ) {
    if (buf.toString("latin1", offset, offset + 4) === "ANIM") return true;
    const size = buf.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
  }
  return false;
}

function isLosslessWebp(buf: Buffer): boolean {
  for (let offset = 12; offset + 8 <= buf.length; ) {
    if (buf.toString("latin1", offset, offset + 4) === "VP8L") return true;
    const size = buf.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
  }
  return false;
}

/** The ISO BMFF boxes laid end to end in `buf`; throws on a size that does not fit. */
function* boxes(buf: Buffer): Generator<{ type: string; body: Buffer }> {
  for (let offset = 0; offset + 8 <= buf.length; ) {
    let size = buf.readUInt32BE(offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > buf.length) throw corruptImage();
      size = Number(buf.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = buf.length - offset;
    }
    if (size < header || size > buf.length - offset) throw corruptImage();
    const type = buf.toString("latin1", offset + 4, offset + 8);
    yield { type, body: buf.subarray(offset + header, offset + size) };
    offset += size;
  }
}

/** The first box of a type, which is the one libheif reads. Later bytes are not parsed. */
function findBox(buf: Buffer, type: string): Buffer {
  for (const box of boxes(buf)) if (box.type === type) return box.body;
  throw corruptImage();
}

/**
 * Brands are only a label, so a HEIF file must also hold HEVC and no other image codec. Read from
 * the item list because sharp's `compression` is itself derived from the major brand.
 */
function assertHevcOnly(buf: Buffer): void {
  // `meta` and `iinf` are full boxes: 4 bytes of version and flags, then for `iinf` an entry count.
  const iinf = findBox(findBox(buf, "meta").subarray(4), "iinf");
  let hevc = false;
  for (const { type, body } of boxes(iinf.subarray(iinf[0] === 0 ? 6 : 8))) {
    // Only versions 2 and 3 carry an item type, after a 2- or 4-byte ID and a 2-byte protection index.
    if (type !== "infe" || (body[0] !== 2 && body[0] !== 3)) continue;
    const at = body[0] === 2 ? 8 : 10;
    const itemType = body.toString("latin1", at, at + 4);
    if (NON_HEVC_ITEM_TYPES.has(itemType)) throw unsupported();
    hevc ||= itemType === "hvc1";
  }
  if (!hevc) throw unsupported();
}

function heifBrands(buf: Buffer): string[] {
  const declared = buf.readUInt32BE(0);
  // Also catches text such as "<!--ftypmif1-->" posing as a box header.
  if (declared < MIN_FTYP_BYTES || declared > MAX_FTYP_BYTES) throw unsupported();
  const boxSize = Math.min(declared, buf.length);
  const brands = [buf.toString("latin1", 8, 12)];
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    brands.push(buf.toString("latin1", offset, offset + 4));
  }
  return brands;
}

/** Decides the format from the bytes alone; filenames and Content-Type are never consulted. */
function sniffFormat(buf: Buffer): Format {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (isAnimatedPng(buf)) throw unsupported();
    return "png";
  }
  if (
    buf.length >= 12 &&
    buf.toString("latin1", 0, 4) === "RIFF" &&
    buf.toString("latin1", 8, 12) === "WEBP"
  ) {
    if (isAnimatedWebp(buf)) throw unsupported();
    return "webp";
  }
  if (buf.length >= 16 && buf.toString("latin1", 4, 8) === "ftyp") {
    const brands = heifBrands(buf);
    // AVIF first: AVIF files commonly list mif1 as a compatible brand too.
    if (brands.some((brand) => brand === "avif" || brand === "avis")) throw unsupported();
    if (brands.some((brand) => HEIF_BRANDS.has(brand))) return "heif";
  }
  throw unsupported();
}

async function inspect(input: Buffer, format: Format): Promise<Metadata> {
  let meta: Metadata;
  try {
    // Header only. The pixel limit is checked below, because sharp would otherwise throw here
    // and an oversized image could not be told apart from a corrupt one.
    meta = await sharp(input, { limitInputPixels: false, failOn: "error" }).metadata();
  } catch {
    throw corruptImage();
  }
  if ((meta.pages ?? 1) > 1 || meta.format !== format) {
    throw unsupported();
  }
  const { width, height } = meta;
  if (!(typeof width === "number" && typeof height === "number" && width > 0 && height > 0)) {
    throw corruptImage();
  }
  if (width > MAX_EDGE_PX || height > MAX_EDGE_PX || width * height > MAX_PIXELS) {
    throw invalidFile("image_dimensions_exceeded", "Image exceeds 10,000 px edge or 40 MP pixel limit");
  }
  return meta;
}

async function encodeVariant(
  input: Buffer,
  spec: (typeof VARIANT_SPECS)[number],
  deep: boolean,
  seconds: number,
) {
  // Decoded and resized once, so stepping down the quality ladder only re-encodes.
  let pixels;
  try {
    const image = sharp(input, { limitInputPixels: MAX_PIXELS, failOn: "error" });
    // Without this, 16-bit input keeps its wide-gamut values when the profile is dropped.
    // Not applied to 8-bit input, where it shifts untagged CMYK.
    if (deep) image.pipelineColourspace("srgb");
    pixels = await image
      .rotate()
      .resize({ width: spec.maxEdge, height: spec.maxEdge, fit: "inside", withoutEnlargement: true })
      .toColorspace("srgb")
      .raw()
      .timeout({ seconds })
      .toBuffer({ resolveWithObject: true });
  } catch (error) {
    throw decodeFailure(error);
  }
  const { width, height, channels } = pixels.info;
  let body!: Buffer;
  for (const quality of spec.qualities) {
    try {
      body = await sharp(pixels.data, { raw: { width, height, channels } })
        .webp({ quality })
        .timeout({ seconds })
        .toBuffer();
    } catch (error) {
      throw isSharpTimeout(error) ? decodeFailure(error) : error;
    }
    if (body.length <= spec.maxBytes) break;
  }
  return { name: spec.name, body, width, height };
}

async function transform(input: Buffer, deep: boolean, seconds: number) {
  const encoded = [];
  for (const spec of VARIANT_SPECS) {
    encoded.push(await encodeVariant(input, spec, deep, seconds));
  }
  return encoded;
}

/** Returns only the derivatives, so the raw upload can be collected before the network writes. */
async function readAndTransform(fileStream: Readable, seconds: number) {
  const input = await readCapped(fileStream);
  const format = sniffFormat(input);
  if (format === "jpeg" && countJpegScans(input, MAX_JPEG_SCANS) > MAX_JPEG_SCANS) {
    throw invalidFile("excessive_jpeg_scans", "JPEG exceeds maximum scan count");
  }
  // Before libheif sees the file, so no other decoder is ever handed it.
  if (format === "heif") assertHevcOnly(input);
  // Header only, so it runs before a slot is taken and decides how many to take.
  const { width, height, depth, isProgressive, hasAlpha } = await inspect(input, format);
  const memoryHeavy =
    isProgressive === true || (format === "webp" && (hasAlpha === true || isLosslessWebp(input)));
  const exclusive = memoryHeavy && width! * height! > EXCLUSIVE_PIXELS;
  return withSharpSlot(() => transform(input, depth !== "uchar", seconds), { exclusive });
}

/** Best-effort delete of stored derivatives; never throws, so it is safe inside a catch block. */
export async function rollbackUploadedPhotoKeys(
  objectKeys: string[],
  opts?: { blobStore?: MediaBlobStore },
): Promise<void> {
  await Promise.all(
    objectKeys.map(async (key) => {
      try {
        await (opts?.blobStore ?? getMediaBlobStore()).delete(key);
      } catch (error) {
        const reason = error instanceof Error ? error.name : typeof error;
        console.error(`[media] rollback delete failed key=${key} error=${reason}`);
      }
    }),
  );
}

async function waitAtMost(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

async function uploadAll(
  blobStore: MediaBlobStore,
  objects: { key: string; body: Buffer }[],
  timeoutMs: number,
  requestId?: string,
): Promise<void> {
  const uploaded: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("upload timeout"));
    }, timeoutMs);
  });
  let pending: { key: string; put: Promise<void> } | undefined;
  try {
    for (const { key, body } of objects) {
      pending = { key, put: blobStore.put({ key, body, contentType: "image/webp" }) };
      await Promise.race([pending.put, deadline]);
      uploaded.push(key);
    }
  } catch (error) {
    // Stopped first, so a storage error is not reported as a timeout during the rollback.
    clearTimeout(timer);
    // Logged before the rollback, which can wait seconds. Provider messages can name hosts and keys.
    const reason = timedOut ? "media_upload_timeout" : "media_upload_failed";
    logDbWarning(reason, timedOut ? { name: "UploadTimeout", code: "MEDIA_UPLOAD_TIMEOUT" } : error, requestId);
    // An abandoned put can still land later, so delete its key once it settles.
    if (timedOut && pending) {
      const { key, put } = pending;
      const cleanUp = () => rollbackUploadedPhotoKeys([key], { blobStore });
      void put.then(cleanUp, cleanUp);
    }
    await waitAtMost(rollbackUploadedPhotoKeys(uploaded, { blobStore }), ROLLBACK_WAIT_MS);
    throw new ServiceUnavailableError("The photo could not be stored.", undefined, { reason });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Validates one camera upload and stores its three WebP derivatives; the original is never kept.
 * Call it outside any database transaction.
 */
export async function processAndUploadCocktailPhoto(
  cocktailId: string,
  photoId: string,
  fileStream: Readable,
  opts?: {
    blobStore?: MediaBlobStore;
    uploadTimeoutMs?: number;
    sharpTimeoutSeconds?: number;
    /** Only names the request in logs. */
    requestId?: string;
  },
): Promise<{ variants: CocktailPhotoVariants }> {
  let keys: ReturnType<typeof buildCocktailPhotoKeys>;
  let blobStore: MediaBlobStore;
  try {
    keys = buildCocktailPhotoKeys(cocktailId, photoId);
    blobStore = opts?.blobStore ?? getMediaBlobStore();
  } catch (error) {
    fileStream.destroy();
    throw error;
  }

  // The slot is released before the uploads, so slow storage does not hold up other transforms.
  const encoded = await readAndTransform(
    fileStream,
    opts?.sharpTimeoutSeconds ?? SHARP_TIMEOUT_SECONDS,
  );

  await uploadAll(
    blobStore,
    encoded.map(({ name, body }) => ({ key: keys[name], body })),
    opts?.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS,
    opts?.requestId,
  );

  const variants = Object.fromEntries(
    encoded.map(({ name, body, width, height }) => [
      name,
      {
        url: `/api/v1/media/cocktails/${photoId}/${name}`,
        width,
        height,
        byteSize: body.length,
        mimeType: "image/webp",
      } satisfies CocktailPhotoVariantMeta,
    ]),
  ) as unknown as CocktailPhotoVariants;
  return { variants };
}
