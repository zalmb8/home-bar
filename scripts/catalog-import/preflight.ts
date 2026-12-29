// Offline validation of a catalog import manifest and its photo folder (#350). No network, no
// database. Issue messages never carry file system paths or raw error text.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { catalogManifestSchema, normalizeCatalogKey, type CatalogManifest } from "./schema";

export type { CatalogManifest } from "./schema";

export const MAX_PHOTO_BYTES = 10_485_760;

export type PhotoMimeType = "image/jpeg" | "image/png" | "image/webp" | "image/heic" | "image/heif";

export interface PreflightIssue {
  /** Position in the manifest, such as `cocktails[0].photos[1].file`. */
  path: string;
  code: string;
  message: string;
}

export interface VerifiedPhotoFile {
  cocktailIndex: number;
  photoIndex: number;
  /** Symlinks resolved. */
  absolutePath: string;
  byteSize: number;
  mimeType: PhotoMimeType;
  sha256: string;
}

export type PreflightResult =
  | { ok: true; manifest: CatalogManifest; photos: VerifiedPhotoFile[]; issues: [] }
  | { ok: false; issues: PreflightIssue[] };

export type PreflightOptions =
  /** Photos resolve against `photosBaseDir`, which defaults to the manifest's directory. */
  | { manifestPath: string; photosBaseDir?: string }
  | { manifest: unknown; photosBaseDir: string };

type Report = (path: string, code: string, message: string) => void;

const formatPath = (segments: readonly PropertyKey[]) =>
  segments.reduce<string>(
    (out, part) => (typeof part === "number" ? `${out}[${part}]` : out ? `${out}.${String(part)}` : String(part)),
    "",
  );

// The checks below read the raw input, so they still run when the schema rejects part of it.
type Raw = Record<string, unknown>;
const asRecord = (value: unknown): Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : {};
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** Null for a value the schema already reports: not a string, or blank. */
const keyOf = (value: unknown) => (typeof value === "string" ? normalizeCatalogKey(value) || null : null);

function unique<K>(report: Report, message: string) {
  const seen = new Set<K>();
  return (key: K | null, at: string, code: string) => {
    if (key === null) return;
    if (seen.has(key)) report(at, code, message);
    seen.add(key);
  };
}

/** Uniqueness, Domain Rule 2 and recipe cross-references. */
function checkRelations(input: unknown, report: Report): void {
  const root = asRecord(input);
  const bottlesByIngredient = new Map<string, Set<string>>();

  const ingredientName = unique<string>(report, "another ingredient has the same name");
  asArray(root.ingredients).forEach((value, i) => {
    const ingredient = asRecord(value);
    const at = `ingredients[${i}]`;
    const name = keyOf(ingredient.name);
    ingredientName(name, `${at}.name`, "duplicate_ingredient");

    const bottles = asArray(ingredient.bottles);
    if (bottles.length > 0 && ingredient.inStock !== undefined) {
      report(`${at}.inStock`, "bottle_derived", "omit inStock: stock is derived from this ingredient's bottles");
    }
    const brands = (name !== null && bottlesByIngredient.get(name)) || new Set<string>();
    const brandName = unique<string>(report, "this ingredient has another bottle with the same brandName");
    bottles.forEach((bottle, j) => {
      const brand = keyOf(asRecord(bottle).brandName);
      brandName(brand, `${at}.bottles[${j}].brandName`, "duplicate_bottle");
      if (brand !== null) brands.add(brand);
    });
    if (name !== null) bottlesByIngredient.set(name, brands);
  });

  const cocktailName = unique<string>(report, "another cocktail has the same name");
  asArray(root.cocktails).forEach((value, i) => {
    const cocktail = asRecord(value);
    const at = `cocktails[${i}]`;
    cocktailName(keyOf(cocktail.name), `${at}.name`, "duplicate_cocktail");

    asArray(cocktail.recipeItems).forEach((value, j) => {
      const item = asRecord(value);
      const name = keyOf(item.ingredient);
      if (name === null) return;
      const brands = bottlesByIngredient.get(name);
      if (!brands) {
        report(`${at}.recipeItems[${j}].ingredient`, "unknown_ingredient", "no ingredient in the manifest has this name");
        return;
      }
      const pinned = keyOf(item.pinnedBottle);
      if (pinned !== null && !brands.has(pinned)) {
        report(`${at}.recipeItems[${j}].pinnedBottle`, "unknown_bottle", "this ingredient has no bottle with this brandName");
      }
    });

    const order = unique<number>(report, "another photo of this cocktail has the same displayOrder");
    asArray(cocktail.photos).forEach((value, j) => {
      const { displayOrder = j } = asRecord(value);
      order(
        typeof displayOrder === "number" ? displayOrder : null,
        `${at}.photos[${j}].displayOrder`,
        "duplicate_display_order",
      );
    });
  });
}

const HEIC_BRANDS = new Set(["heic", "heix", "hevc"]);
const HEIF_BRANDS = new Set(["mif1", "msf1"]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The sniffing below mirrors src/modules/media/photo-pipeline.ts, which also loads sharp and storage.
function isAnimatedPng(buf: Buffer): boolean {
  for (let offset = 8; offset + 8 <= buf.length; offset += 12 + buf.readUInt32BE(offset)) {
    const type = buf.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT" || type === "IEND") return false;
  }
  return false;
}

function isAnimatedWebp(buf: Buffer): boolean {
  if (buf.toString("latin1", 12, 16) === "VP8X" && buf.length > 20 && (buf[20]! & 0x02) !== 0) return true;
  for (let offset = 12; offset + 8 <= buf.length; ) {
    if (buf.toString("latin1", offset, offset + 4) === "ANIM") return true;
    const size = buf.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
  }
  return false;
}

/** Null when the server would refuse the bytes. */
function sniffMimeType(buf: Buffer): PhotoMimeType | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return isAnimatedPng(buf) ? null : "image/png";
  }
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
    return isAnimatedWebp(buf) ? null : "image/webp";
  }
  if (buf.length >= 16 && buf.toString("latin1", 4, 8) === "ftyp") {
    const declared = buf.readUInt32BE(0);
    if (declared < 16 || declared > 4096) return null;
    const brands = [buf.toString("latin1", 8, 12)];
    for (let offset = 16; offset + 4 <= Math.min(declared, buf.length); offset += 4) {
      brands.push(buf.toString("latin1", offset, offset + 4));
    }
    if (brands.some((brand) => brand === "avif" || brand === "avis")) return null;
    if (brands.some((brand) => HEIC_BRANDS.has(brand))) return "image/heic";
    if (brands.some((brand) => HEIF_BRANDS.has(brand))) return "image/heif";
  }
  return null;
}

const escapes = (base: string, target: string) => {
  const relative = path.relative(base, target);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
};

type PhotoCheck =
  | (Pick<VerifiedPhotoFile, "absolutePath" | "byteSize" | "mimeType" | "sha256"> & { identity: string })
  | { code: string; message: string };

const OUTSIDE = { code: "photo_outside_base", message: "must stay inside the photo directory" };
const BAD_SIZE = { code: "photo_size", message: `must be 1 to ${MAX_PHOTO_BYTES} bytes` };

async function checkPhoto(baseDir: string, realBaseDir: string, file: string): Promise<PhotoCheck> {
  // win32 covers drive prefixes and leading backslashes on every platform.
  if (path.isAbsolute(file) || path.win32.isAbsolute(file) || /^[a-z]:/i.test(file)) {
    return { code: "photo_absolute_path", message: "must be a relative path" };
  }
  const resolved = path.resolve(baseDir, file);
  if (escapes(path.resolve(baseDir), resolved)) return OUTSIDE;

  try {
    const absolutePath = await realpath(resolved);
    if (escapes(realBaseDir, absolutePath)) return OUTSIDE;
    // Checked before opening, so that a FIFO or device is never opened.
    const info = await stat(absolutePath);
    if (!info.isFile()) return { code: "photo_not_regular_file", message: "must be a regular file" };
    if (info.size < 1 || info.size > MAX_PHOTO_BYTES) return BAD_SIZE;

    const handle = await open(absolutePath, constants.O_RDONLY | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
    if (bytes.length < 1 || bytes.length > MAX_PHOTO_BYTES) return BAD_SIZE;

    const mimeType = sniffMimeType(bytes);
    if (!mimeType) {
      return { code: "photo_unsupported_format", message: "must be a JPEG, still PNG, still WebP, HEIC or HEIF image" };
    }
    return {
      absolutePath,
      byteSize: bytes.length,
      mimeType,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      // Device and inode, so two spellings of one file count as the same photo.
      identity: `${info.dev}:${info.ino}`,
    };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return missing
      ? { code: "photo_not_found", message: "file does not exist" }
      : { code: "photo_unreadable", message: "file could not be read" };
  }
}

async function checkPhotos(input: unknown, baseDir: string, report: Report): Promise<VerifiedPhotoFile[]> {
  const entries = asArray(asRecord(input).cocktails).flatMap((cocktail, cocktailIndex) =>
    asArray(asRecord(cocktail).photos).map((photo, photoIndex) => ({ cocktailIndex, photoIndex, photo })),
  );
  if (entries.length === 0) return [];

  let realBaseDir: string;
  try {
    realBaseDir = await realpath(baseDir);
  } catch {
    report("photosBaseDir", "photos_base_dir_unavailable", "the photo directory could not be read");
    return [];
  }

  const verified: VerifiedPhotoFile[] = [];
  const seen = new Set<string>();
  // One at a time, so only one photo is held in memory.
  for (const { cocktailIndex, photoIndex, photo } of entries) {
    const raw = asRecord(photo).file;
    const file = typeof raw === "string" ? raw.trim() : "";
    // The schema reports these.
    if (!file || file.includes("\0")) continue;

    const at = `cocktails[${cocktailIndex}].photos[${photoIndex}].file`;
    const result = await checkPhoto(baseDir, realBaseDir, file);
    if ("code" in result) {
      report(at, result.code, result.message);
      continue;
    }
    const { identity, ...found } = result;
    if (seen.has(`${cocktailIndex}:${identity}`)) {
      report(at, "duplicate_photo_file", "this cocktail already lists this file");
    }
    seen.add(`${cocktailIndex}:${identity}`);
    verified.push({ cocktailIndex, photoIndex, ...found });
  }
  return verified;
}

/** Collects every issue instead of stopping at the first. */
export async function preflightCatalogManifest(options: PreflightOptions): Promise<PreflightResult> {
  const issues: PreflightIssue[] = [];
  const report: Report = (at, code, message) => issues.push({ path: at, code, message });
  const fail = (code: string, message: string): PreflightResult => ({ ok: false, issues: [{ path: "", code, message }] });

  let input: unknown;
  let baseDir: string;
  if ("manifestPath" in options) {
    let source: string;
    try {
      source = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(options.manifestPath));
    } catch {
      return fail("manifest_unreadable", "the manifest could not be read as UTF-8 text");
    }
    try {
      input = JSON.parse(source);
    } catch {
      // The parser's message quotes the file, so it is dropped.
      return fail("invalid_json", "the manifest is not valid JSON");
    }
    baseDir = options.photosBaseDir ?? path.dirname(path.resolve(options.manifestPath));
  } else {
    input = options.manifest;
    baseDir = options.photosBaseDir;
  }

  const parsed = catalogManifestSchema.safeParse(input);
  for (const issue of parsed.error?.issues ?? []) report(formatPath(issue.path), issue.code, issue.message);
  checkRelations(input, report);
  const photos = await checkPhotos(input, baseDir, report);

  if (!parsed.success || issues.length > 0) return { ok: false, issues };
  return { ok: true, manifest: parsed.data, photos, issues: [] };
}
