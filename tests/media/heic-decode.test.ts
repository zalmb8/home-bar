// VER-003 T1 (HEIC/HEIF) and assertLibheifAvailable(), harness step 5. Runs only in the `builder`
// image: prebuilt host sharp binaries cannot decode HEVC.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LocalFsMediaBlobStore, type MediaBlobPutInput } from "@/lib/media/blob-store";
import { assertLibheifAvailable, processAndUploadCocktailPhoto } from "@/modules/media/photo-pipeline";

const COCKTAIL = "019b31a4-7b20-7c10-9c42-1a2b3c4d5e6f";
const PHOTO = "019b31b0-9911-7e20-b123-abcdef012345";
const NAMES = ["thumb", "detail", "display"] as const;
const MAX_EDGE = { thumb: 640, detail: 1200, display: 2048 };

const sample = await readFile(new URL("../fixtures/sample.heic", import.meta.url));
/** A flat-colour 3000x2000 HEIC with EXIF, written by macOS `sips`. */
const large = await readFile(new URL("../fixtures/sample-3000x2000.heic", import.meta.url));
/** The ftyp box's brands: major first, then the compatible ones (bytes 12-15 are a version). */
const brands = (buf: Buffer) => {
  const found = [buf.toString("latin1", 8, 12)];
  for (let offset = 16; offset < buf.readUInt32BE(0); offset += 4) {
    found.push(buf.toString("latin1", offset, offset + 4));
  }
  return found;
};
const withMajorBrand = (major: string) => {
  const copy = Buffer.from(sample);
  copy.write(major, 8, "latin1");
  return copy;
};

let mediaDir: string;
let store: LocalFsMediaBlobStore;
let puts: MediaBlobPutInput[];

beforeEach(async () => {
  mediaDir = await mkdtemp(path.join(tmpdir(), "homebar-heic-"));
  store = new LocalFsMediaBlobStore({ localMediaDir: mediaDir });
  puts = [];
  const put = store.put.bind(store);
  store.put = async (input) => {
    puts.push(input);
    await put(input);
  };
});

afterEach(async () => {
  await rm(mediaDir, { recursive: true, force: true });
});

const upload = (buf: Buffer) =>
  processAndUploadCocktailPhoto(COCKTAIL, PHOTO, Readable.from([buf]), { blobStore: store });

async function storedKeys() {
  const keys: string[] = [];
  for (const prefix of ["cocktails/", "avatars/"] as const) {
    for await (const object of store.listPrefix(prefix)) keys.push(object.key);
  }
  return keys.sort();
}

describe("HEIC decoding (T1)", () => {
  it("passes the libheif probe", async () => {
    await expect(assertLibheifAvailable()).resolves.toBeUndefined();
  });

  it.each([
    ["heic", sample],
    ["mif1", withMajorBrand("mif1")],
  ])("turns a %s-branded HEVC image into three stripped WebP derivatives", async (major, input) => {
    expect(brands(input)).toEqual([major, "mif1", "heic", "miaf"]);
    const source = await sharp(input).metadata();
    expect(source).toMatchObject({ format: "heif", compression: "hevc", width: 64, height: 64 });

    const { variants } = await upload(input);

    const keys = NAMES.map((name) => `cocktails/${COCKTAIL}/${PHOTO}/${name}.webp`);
    expect(puts.map((put) => put.key)).toEqual(keys);
    expect(puts.every((put) => put.contentType === "image/webp")).toBe(true);
    // Nothing else reached storage, so the raw original was not kept.
    expect(await storedKeys()).toEqual([...keys].sort());

    for (const name of NAMES) {
      const out = await readFile(path.join(mediaDir, `cocktails/${COCKTAIL}/${PHOTO}/${name}.webp`));
      // 64x64 is inside every bounding box, so an unchanged size also proves no upscaling.
      expect(variants[name]).toEqual({
        url: `/api/v1/media/cocktails/${PHOTO}/${name}`,
        width: source.width,
        height: source.height,
        byteSize: out.length,
        mimeType: "image/webp",
      });
      expect(Math.max(variants[name].width, variants[name].height)).toBeLessThanOrEqual(MAX_EDGE[name]);
      const meta = await sharp(out).metadata();
      expect(meta).toMatchObject({ format: "webp", space: "srgb", width: 64, height: 64 });
      expect(meta.exif).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
      expect(meta.iptc).toBeUndefined();
    }
  });

  it("downscales a 3000x2000 HEIC into each bounding box", async () => {
    const source = await sharp(large).metadata();
    expect(source).toMatchObject({ format: "heif", compression: "hevc", width: 3000, height: 2000 });
    expect(source.exif).toBeDefined();

    const { variants } = await upload(large);

    const keys = NAMES.map((name) => `cocktails/${COCKTAIL}/${PHOTO}/${name}.webp`);
    expect(puts.map((put) => put.key)).toEqual(keys);
    expect(puts.every((put) => put.contentType === "image/webp")).toBe(true);
    expect(await storedKeys()).toEqual([...keys].sort());

    const sizes = { thumb: [640, 427], detail: [1200, 800], display: [2048, 1365] } as const;
    for (const name of NAMES) {
      const out = await readFile(path.join(mediaDir, `cocktails/${COCKTAIL}/${PHOTO}/${name}.webp`));
      const [width, height] = sizes[name];
      expect(variants[name]).toEqual({
        url: `/api/v1/media/cocktails/${PHOTO}/${name}`,
        width,
        height,
        byteSize: out.length,
        mimeType: "image/webp",
      });
      const meta = await sharp(out).metadata();
      expect(meta).toMatchObject({ format: "webp", space: "srgb", width, height });
      expect(meta.exif).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
      expect(meta.iptc).toBeUndefined();
    }
  });

  it("rejects AVIF listing mif1, which libheif could otherwise open", async () => {
    const avif = withMajorBrand("avif");
    expect(brands(avif).slice(0, 2)).toEqual(["avif", "mif1"]);
    await expect(upload(avif)).rejects.toMatchObject({
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      retryable: false,
    });
    expect(puts).toEqual([]);
    expect(await storedKeys()).toEqual([]);
  });
});
