import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";

import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { InvalidMediaKeyError, type MediaBlobPutInput, type MediaBlobStore } from "@/lib/media/blob-store";
import {
  assertLibheifAvailable,
  buildCocktailPhotoKeys,
  processAndUploadCocktailPhoto,
  rollbackUploadedPhotoKeys,
} from "@/modules/media/photo-pipeline";
import {
  getActiveSharpSlotCount,
  MAX_CONCURRENT_TRANSFORMS,
  QUEUE_TIMEOUT_MS,
  withSharpSlot,
} from "@/modules/media/semaphore";
import { progressiveJpeg, withDecoys, withScans } from "./jpeg-fixtures";
import { assertLibheifAvailable as probe } from "@/instrumentation";

const COCKTAIL = "019b31a4-7b20-7c10-9c42-1a2b3c4d5e6f";
const PHOTO = "019b31b0-9911-7e20-b123-abcdef012345";
const KEYS = buildCocktailPhotoKeys(COCKTAIL, PHOTO);
const NAMES = ["thumb", "detail", "display"] as const;

class MemoryStore implements MediaBlobStore {
  objects = new Map<string, Buffer>();
  puts: MediaBlobPutInput[] = [];
  deletes: string[] = [];
  async put(input: MediaBlobPutInput): Promise<void> {
    this.puts.push(input);
    this.objects.set(input.key, input.body as Buffer);
  }
  async delete(key: string): Promise<void> {
    this.deletes.push(key);
    this.objects.delete(key);
  }
  async getStream(): Promise<null> {
    return null;
  }
  async *listPrefix(): AsyncGenerator<never> {}
}

const stream = (buf: Buffer) => Readable.from([buf]);
const run = (buf: Buffer, blobStore: MediaBlobStore = new MemoryStore()) =>
  processAndUploadCocktailPhoto(COCKTAIL, PHOTO, stream(buf), { blobStore });

const canvas = (width: number, height: number, channels: 3 | 4 = 3) =>
  sharp({ create: { width, height, channels, background: { r: 180, g: 40, b: 60, alpha: 1 } } });
const translucent = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 4, background: { r: 180, g: 40, b: 60, alpha: 0.5 } } });
const smallJpeg = () => canvas(64, 48).jpeg().toBuffer();
const noise = (width: number, height: number) =>
  sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } });

const stored = (store: MemoryStore, name: (typeof NAMES)[number]) => store.objects.get(KEYS[name])!;

async function expectRejection(buf: Buffer, status: number, code?: string) {
  const store = new MemoryStore();
  const error = await run(buf, store).then(
    () => expect.fail("expected a rejection"),
    (e: unknown) => e,
  );
  const errorCodes: Record<number, string> = {
    413: "PAYLOAD_TOO_LARGE",
    415: "UNSUPPORTED_MEDIA_TYPE",
    422: "VALIDATION_ERROR",
  };
  expect(error).toMatchObject({ status, code: errorCodes[status], retryable: false });
  if (code) expect(error).toMatchObject({ details: { fields: [{ field: "file", code }] } });
  if (status === 415) {
    expect(error).toMatchObject({
      details: { allowedFormats: ["jpeg", "png", "webp", "heic", "heif"] },
    });
  }
  expect(store.puts).toHaveLength(0);
  expect(getActiveSharpSlotCount()).toBe(0);
}

function ftyp(major: string, ...compatible: string[]): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(16 + compatible.length * 4);
  head.write("ftyp", 4, "latin1");
  return Buffer.concat([head, Buffer.from(`${major}\0\0\0\0${compatible.join("")}`, "latin1")]);
}

const box = (type: string, ...parts: Buffer[]) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + parts.reduce((total, part) => total + part.length, 0));
  head.write(type, 4, "latin1");
  return Buffer.concat([head, ...parts]);
};

/** A HEIF container with an item list of these types and no picture data. */
function heif(major: string, ...itemTypes: string[]): Buffer {
  const infe = itemTypes.map((type, i) =>
    box("infe", Buffer.from([2, 0, 0, 0, 0, i + 1, 0, 0]), Buffer.from(`${type}\0`, "latin1")),
  );
  const iinf = box("iinf", Buffer.from([0, 0, 0, 0, 0, infe.length]), ...infe);
  return Buffer.concat([ftyp(major, "mif1"), box("meta", Buffer.alloc(4), iinf)]);
}

/** A real AVIF with every `avif` brand rewritten, so its label claims to be plain HEIF. */
async function relabelledAvif(major: string): Promise<Buffer> {
  const buf = await canvas(32, 32).avif().toBuffer();
  const end = buf.readUInt32BE(0);
  for (let offset = 8; offset < end; offset += 4) {
    if (buf.toString("latin1", offset, offset + 4) === "avif") buf.write("mif1", offset, "latin1");
  }
  buf.write(major, 8, "latin1");
  return buf;
}

/** Fakes only the timer pair, so sharp's threads and the stream plumbing keep running. */
const fakeTimeouts = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
/** Polls until `done` holds. A job waiting for a slot shows up as a pending (faked) queue timer. */
const until = (done: () => boolean) =>
  vi.waitFor(() => expect(done()).toBe(true), { interval: 1, timeout: 4_000 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("derivatives (T1)", () => {
  it.each(["jpeg", "png", "webp"] as const)("stores three WebP variants for %s", async (format) => {
    const store = new MemoryStore();
    const { variants } = await run(await canvas(3000, 2000).toFormat(format).toBuffer(), store);

    expect(store.puts.map((put) => put.key)).toEqual([KEYS.thumb, KEYS.detail, KEYS.display]);
    expect(store.puts.every((put) => put.contentType === "image/webp")).toBe(true);
    const sizes = { thumb: [640, 427], detail: [1200, 800], display: [2048, 1365] } as const;
    for (const name of NAMES) {
      const [width, height] = sizes[name];
      expect(variants[name]).toEqual({
        url: `/api/v1/media/cocktails/${PHOTO}/${name}`,
        width,
        height,
        byteSize: stored(store, name).length,
        mimeType: "image/webp",
      });
      expect(await sharp(stored(store, name)).metadata()).toMatchObject({
        format: "webp",
        space: "srgb",
        width,
        height,
      });
    }
  });

  it("keeps alpha and accepts CMYK input", async () => {
    const alpha = new MemoryStore();
    const translucent = { r: 180, g: 40, b: 60, alpha: 0.5 };
    const png = await sharp({ create: { width: 40, height: 40, channels: 4, background: translucent } })
      .png()
      .toBuffer();
    await run(png, alpha);
    expect((await sharp(stored(alpha, "thumb")).metadata()).hasAlpha).toBe(true);

    const cmyk = new MemoryStore();
    await run(await canvas(40, 40).toColorspace("cmyk").jpeg().toBuffer(), cmyk);
    expect((await sharp(stored(cmyk, "thumb")).metadata()).space).toBe("srgb");
  });

  it("re-exports the one libheif probe", () => {
    expect(assertLibheifAvailable).toBe(probe);
  });
});

describe("keys", () => {
  it("builds the immutable object keys", () => {
    expect(KEYS.thumb).toBe(`cocktails/${COCKTAIL}/${PHOTO}/thumb.webp`);
  });

  it.each([
    ["../etc", PHOTO],
    [COCKTAIL, "nope"],
  ])("rejects malformed IDs before reading the stream", async (cocktailId, photoId) => {
    const source = stream(Buffer.from("x"));
    const read = vi.spyOn(source, "read");
    await expect(
      processAndUploadCocktailPhoto(cocktailId, photoId, source, { blobStore: new MemoryStore() }),
    ).rejects.toThrow(InvalidMediaKeyError);
    expect(source.destroyed).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("input size (T2)", () => {
  it("destroys the stream as soon as it passes 10 MB", async () => {
    let produced = 0;
    const source = new Readable({
      read() {
        produced += 1;
        this.push(Buffer.alloc(1024 * 1024));
      },
    });
    await expect(
      processAndUploadCocktailPhoto(COCKTAIL, PHOTO, source, { blobStore: new MemoryStore() }),
    ).rejects.toMatchObject({
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      retryable: false,
      details: { maxBytes: 10_485_760 },
    });
    expect(source.destroyed).toBe(true);
    expect(produced).toBeLessThan(15);
  });

  it("rejects 10 MB + 1 byte", async () => {
    await expectRejection(Buffer.alloc(10_485_761), 413);
  });

  it("lets exactly 10 MB through to the format check", async () => {
    await expectRejection(Buffer.alloc(10_485_760), 415);
  });

  it("rejects an empty stream", async () => {
    await expectRejection(Buffer.alloc(0), 422, "empty_file");
  });
});

describe("disallowed formats (T3)", () => {
  it.each([
    ["SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')],
    ["XML", Buffer.from('<?xml version="1.0"?><svg/>')],
    ["GIF", Buffer.from("GIF89a\x01\0\x01\0\0\0\0;", "latin1")],
    ["PDF", Buffer.from("%PDF-1.7\n%fake .jpg upload")],
    ["TIFF little-endian", Buffer.from("II*\0\x08\0\0\0", "latin1")],
    ["TIFF big-endian", Buffer.from("MM\0*\0\0\0\x08", "latin1")],
    ["BMP", Buffer.from("BM\x3a\0\0\0\0\0\0\0", "latin1")],
    ["AVIF listing mif1", ftyp("avif", "mif1", "miaf")],
    ["AVIF sequence", ftyp("avis", "msf1")],
    ["AVIF as a compatible brand", ftyp("mif1", "heic", "avif")],
    ["unknown ftyp brand", ftyp("isom", "mp42")],
    ["text", Buffer.from("hello")],
  ])("rejects %s", async (_name, buf) => {
    await expectRejection(buf, 415);
  });

  it("rejects a real AVIF", async () => {
    await expectRejection(await canvas(32, 32).avif().toBuffer(), 415);
  });

  it.each(["mif1", "heic"])("rejects a real AVIF relabelled %s without opening it", async (major) => {
    const avif = await relabelledAvif(major);
    const toBuffer = vi.spyOn(Object.getPrototypeOf(sharp()) as sharp.Sharp, "toBuffer");
    const metadata = vi.spyOn(Object.getPrototypeOf(sharp()) as sharp.Sharp, "metadata");
    await expectRejection(avif, 415);
    expect(metadata).not.toHaveBeenCalled();
    expect(toBuffer).not.toHaveBeenCalled();
  });

  it.each([
    ["AV1 beside HEVC", ["hvc1", "av01"]],
    ["a grid of AV1 tiles", ["grid", "av01"]],
    ["a JPEG-coded item", ["jpeg"]],
    ["no HEVC item", ["grid", "Exif"]],
  ])("rejects a HEIF holding %s", async (_name, types) => {
    await expectRejection(heif("heic", ...types), 415);
  });

  it("lets an HEVC item list through to the decoder", async () => {
    // No picture data, so the decoder is what refuses it.
    await expectRejection(heif("mif1", "grid", "hvc1", "Exif"), 422, "corrupt_image");
  });

  it("rejects SVG posing as a HEIF ftyp box", async () => {
    const svg = '<!--ftypmif1--><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
    await expectRejection(Buffer.from(svg), 415);
  });

  it.each([0, 1, 15, 4097])("rejects a declared ftyp size of %i", async (size) => {
    const buf = ftyp("heic", "mif1");
    buf.writeUInt32BE(size, 0);
    await expectRejection(buf, 415);
  });

  it("cannot load formats outside the allowlist at all", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    await expect(sharp(svg).metadata()).rejects.toThrow("unsupported image format");
  });

  it("fails to decode a rebranded AVIF with a truncated ftyp box", async () => {
    const avif = await canvas(32, 32).avif().toBuffer();
    avif.writeUInt32BE(16, 0);
    avif.write("mif1", 8, "latin1");
    await expectRejection(avif, 422, "corrupt_image");
  });

  it("rejects APNG by its acTL chunk", async () => {
    const png = await canvas(8, 8).png().toBuffer();
    const actl = Buffer.alloc(20);
    actl.writeUInt32BE(8);
    actl.write("acTL", 4, "latin1");
    // After the signature (8 bytes) and IHDR (25 bytes).
    await expectRejection(Buffer.concat([png.subarray(0, 33), actl, png.subarray(33)]), 415);
  });

  const riff = (...chunks: Buffer[]) =>
    Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBP", "latin1"), ...chunks]);
  const chunk = (type: string, data: number[]) => {
    const head = Buffer.alloc(8);
    head.write(type, "latin1");
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, Buffer.from(data), Buffer.alloc(data.length % 2)]);
  };

  it("rejects WebP with the VP8X animation bit", async () => {
    await expectRejection(riff(chunk("VP8X", [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0])), 415);
  });

  it("rejects WebP with an ANIM chunk after an odd-sized chunk", async () => {
    await expectRejection(riff(chunk("ICCP", [1, 2, 3]), chunk("ANIM", [0, 0, 0, 0, 0, 0])), 415);
  });
});

describe("corrupt and oversized images (T4)", () => {
  it("rejects a truncated JPEG", async () => {
    const jpeg = await noise(600, 400).jpeg().toBuffer();
    await expectRejection(jpeg.subarray(0, jpeg.length / 2), 422, "corrupt_image");
  });

  it.each([
    ["JPEG", [0xff, 0xd8, 0xff, 0x00]],
    ["PNG", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ["HEIC", [...ftyp("heic", "mif1")]],
  ])("rejects a bare %s header", async (_name, bytes) => {
    await expectRejection(Buffer.from(bytes), 422, "corrupt_image");
  });

  it.each([
    [10_001, 100],
    [100, 10_001],
    [6500, 6500],
  ])("rejects %i x %i", async (width, height) => {
    const png = await canvas(width, height).png().toBuffer();
    await expectRejection(png, 422, "image_dimensions_exceeded");
  });
});

describe("normalisation (T5)", () => {
  it("rotates upright, converts Display P3 and strips all metadata", async () => {
    const jpeg = await canvas(300, 200)
      .withIccProfile("p3")
      .withExif({
        IFD0: { Copyright: "secret-owner" },
        IFD3: { GPSLatitudeRef: "N", GPSLatitude: "51/1 30/1 0/1" },
      })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    // sharp 0.33 cannot write XMP, so splice an APP1 segment in after the SOI marker.
    const xmp = Buffer.from(
      'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><secret-xmp/></x:xmpmeta>',
    );
    const app1 = Buffer.from([0xff, 0xe1, 0, 0]);
    app1.writeUInt16BE(xmp.length + 2, 2);
    // IPTC lives in APP13 as a Photoshop 8BIM resource (0x0404) holding a caption record.
    const caption = Buffer.from("secret-iptc");
    const record = Buffer.concat([Buffer.from([0x1c, 2, 120, 0, caption.length]), caption]);
    const resource = Buffer.from("Photoshop 3.0\x008BIM\x04\x04\0\0\0\0\0\0", "latin1");
    resource.writeUInt32BE(record.length, resource.length - 4);
    const iptc = Buffer.concat([resource, record, Buffer.alloc(record.length % 2)]);
    const app13 = Buffer.from([0xff, 0xed, 0, 0]);
    app13.writeUInt16BE(iptc.length + 2, 2);
    const source = Buffer.concat([
      jpeg.subarray(0, 2),
      app1,
      xmp,
      app13,
      iptc,
      jpeg.subarray(2),
    ]);
    const before = await sharp(source).metadata();
    expect(before).toMatchObject({ orientation: 6, hasProfile: true });
    expect(before.exif).toBeDefined();
    expect(before.xmp).toBeDefined();
    expect(before.iptc).toBeDefined();

    const store = new MemoryStore();
    const { variants } = await run(source, store);

    for (const name of NAMES) {
      expect(variants[name]).toMatchObject({ width: 200, height: 300 });
      const out = stored(store, name);
      const meta = await sharp(out).metadata();
      expect(meta).toMatchObject({ space: "srgb", hasProfile: false, width: 200, height: 300 });
      expect(meta.exif).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
      expect(meta.iptc).toBeUndefined();
      expect(meta.orientation).toBeUndefined();
      // Converted back to the sRGB colour the source started as, not left in P3 numbers.
      const [r, g, b] = await sharp(out).raw().toBuffer();
      expect(Math.abs(r! - 180)).toBeLessThanOrEqual(4);
      expect(Math.abs(g! - 40)).toBeLessThanOrEqual(4);
      expect(Math.abs(b! - 60)).toBeLessThanOrEqual(4);
      for (const marker of ["Exif", "GPS", "secret", "ICCP", "XMP "]) {
        expect(out.includes(marker)).toBe(false);
      }
    }
  });

  it("converts 16-bit Display P3 to sRGB", async () => {
    const png = await canvas(64, 48).toColourspace("rgb16").withIccProfile("p3").png().toBuffer();
    expect(await sharp(png).metadata()).toMatchObject({ depth: "ushort", hasProfile: true });
    const store = new MemoryStore();
    await run(png, store);
    for (const name of NAMES) {
      const [r, g, b] = await sharp(stored(store, name)).raw().toBuffer();
      expect(Math.abs(r! - 180)).toBeLessThanOrEqual(4);
      expect(Math.abs(g! - 40)).toBeLessThanOrEqual(4);
      expect(Math.abs(b! - 60)).toBeLessThanOrEqual(4);
    }
  });

  it("does not upscale a small image", async () => {
    const { variants } = await run(await canvas(400, 300).png().toBuffer());
    for (const name of NAMES) expect(variants[name]).toMatchObject({ width: 400, height: 300 });
  });
});

describe("semaphore (T7)", () => {
  function hold() {
    let done!: () => void;
    // Created up front: withSharpSlot calls fn a tick later, after `done` may already be needed.
    const gate = new Promise<void>((resolve) => (done = resolve));
    return { promise: withSharpSlot(() => gate), done };
  }

  it("times out the third job at 3s with Retry-After: 5", async () => {
    vi.useFakeTimers();
    expect(MAX_CONCURRENT_TRANSFORMS).toBe(2);
    const first = hold();
    const second = hold();
    const fn = vi.fn(async () => {});
    const third = withSharpSlot(fn).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(QUEUE_TIMEOUT_MS);
    const error = (await third) as { headers: HeadersInit };
    expect(error).toMatchObject({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      retryable: true,
      details: { reason: "image_pipeline_busy", retryAfterSeconds: 5 },
    });
    expect(new Headers(error.headers).get("Retry-After")).toBe("5");
    expect(fn).not.toHaveBeenCalled();
    expect(getActiveSharpSlotCount()).toBe(2);

    first.done();
    second.done();
    await Promise.all([first.promise, second.promise]);
    expect(getActiveSharpSlotCount()).toBe(0);
  });

  it("serves waiters in FIFO order and releases after failures", async () => {
    const first = hold();
    const second = hold();
    const order: number[] = [];
    const third = withSharpSlot(async () => {
      order.push(3);
      throw new Error("boom");
    });
    const fourth = withSharpSlot(async () => void order.push(4));
    const rejected = expect(third).rejects.toThrow("boom");

    first.done();
    await Promise.all([rejected, fourth]);
    second.done();
    await Promise.all([first.promise, second.promise]);
    expect(order).toEqual([3, 4]);
    expect(getActiveSharpSlotCount()).toBe(0);
  });

  it("makes the pipeline wait for a slot, then proceed", async () => {
    const jpeg = await smallJpeg();
    const first = hold();
    const second = hold();
    fakeTimeouts();
    let settled = false;
    const upload = run(jpeg).finally(() => (settled = true));
    await until(() => vi.getTimerCount() === 1);
    expect(settled).toBe(false);
    first.done();
    await expect(upload).resolves.toHaveProperty("variants");
    second.done();
    await Promise.all([first.promise, second.promise]);
    expect(getActiveSharpSlotCount()).toBe(0);
  });

  it("fails the pipeline with 503 and no writes when saturated", async () => {
    const jpeg = await smallJpeg();
    const first = hold();
    const second = hold();
    const store = new MemoryStore();
    fakeTimeouts();
    const rejected = expect(run(jpeg, store)).rejects.toMatchObject({ status: 503, retryable: true });
    await until(() => vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(QUEUE_TIMEOUT_MS);
    await rejected;
    expect(store.puts).toHaveLength(0);
    first.done();
    second.done();
    await Promise.all([first.promise, second.promise]);
    expect(getActiveSharpSlotCount()).toBe(0);
  });

  it("releases the slot before uploading", async () => {
    const counts: number[] = [];
    const store = new MemoryStore();
    store.put = async () => void counts.push(getActiveSharpSlotCount());
    await run(await smallJpeg(), store);
    expect(counts).toEqual([0, 0, 0]);
  });
});

describe("large memory-heavy input (#22)", () => {
  /** Runs the pipeline with one slot already held and reports whether it could start beside it. */
  async function runsBesideAnotherJob(buf: Buffer) {
    let done!: () => void;
    const held = withSharpSlot(() => new Promise<void>((resolve) => (done = resolve)));
    const store = new MemoryStore();
    fakeTimeouts();
    const upload = run(buf, store);
    // It either finishes beside the held slot or joins the queue behind it (an exclusive job).
    await until(() => store.puts.length === 3 || vi.getTimerCount() === 1);
    const beside = store.puts.length === 3;
    // The queue is strict FIFO, so a one-slot job runs now only if no exclusive job is ahead of it.
    let probed = false;
    const probe = withSharpSlot(async () => void (probed = true));
    expect(probed).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    const probedWhileHeld = probed;
    done();
    await Promise.all([held, upload, probe]);
    expect(probedWhileHeld).toBe(beside);
    expect(getActiveSharpSlotCount()).toBe(0);
    return beside;
  }

  const cases = [
    ["progressive JPEG", () => canvas(4000, 3100).jpeg({ progressive: true }).toBuffer(), false],
    ["interlaced PNG", () => canvas(4000, 3100).png({ progressive: true }).toBuffer(), false],
    ["small progressive JPEG", () => canvas(4000, 3000).jpeg({ progressive: true }).toBuffer(), true],
    ["large baseline JPEG", () => canvas(4000, 3100).jpeg().toBuffer(), true],
    ["large lossless WebP", () => canvas(4000, 3100).webp({ lossless: true }).toBuffer(), false],
    ["large lossless WebP with alpha", () => canvas(4000, 3100, 4).webp({ lossless: true }).toBuffer(), false],
    ["large lossy WebP with alpha", () => translucent(4000, 3100).webp({ effort: 0 }).toBuffer(), false],
    ["large opaque lossy WebP", () => canvas(4000, 3100).webp({ effort: 0 }).toBuffer(), true],
    ["small lossless WebP with alpha", () => canvas(4000, 3000, 4).webp({ lossless: true }).toBuffer(), true],
  ] as const;

  // Made together, outside the slots, so the encoders use more than one core.
  const inputs = new Map<string, Buffer>();
  beforeAll(async () => {
    await Promise.all(cases.map(async ([name, make]) => inputs.set(name, await make())));
  }, 60_000);

  it.each(cases)("%s", async (name, _make, beside) => {
    expect(await runsBesideAnotherJob(inputs.get(name)!)).toBe(beside);
  });
});

describe("JPEG scan limit (RES-1)", () => {
  it("accepts a progressive JPEG with SOS bytes in metadata and after EOI", async () => {
    const store = new MemoryStore();
    await run(withDecoys(await progressiveJpeg()), store);
    expect(store.puts).toHaveLength(3);
  });

  it("rejects too many scans without waiting for a busy pipeline", async () => {
    const input = withScans(await progressiveJpeg(), 101);
    await expectRejection(input, 422, "excessive_jpeg_scans");

    let done!: () => void;
    const held = withSharpSlot(() => new Promise<void>((resolve) => (done = resolve)), {
      exclusive: true,
    });
    await expect(run(input)).rejects.toMatchObject({
      status: 422,
      details: { fields: [{ field: "file", code: "excessive_jpeg_scans" }] },
    });
    done();
    await held;
  });
});

describe("processing deadline (#23)", () => {
  const sharpProto = Object.getPrototypeOf(sharp()) as sharp.Sharp;
  const expired = () => new Error('timeout: 10% complete\nVipsImage: killed for image "temp-1"');

  it.each([
    ["decode", 1],
    ["encode", 2],
  ])("maps a %s timeout to a retryable 503 and frees the slots", async (_stage, call) => {
    const input = await canvas(4000, 3100).jpeg({ progressive: true }).toBuffer();
    const original = sharpProto.toBuffer;
    let calls = 0;
    vi.spyOn(sharpProto, "toBuffer").mockImplementation(function (this: sharp.Sharp, ...args: unknown[]) {
      calls += 1;
      if (calls === call) return Promise.reject(expired());
      return (original as (...a: unknown[]) => Promise<Buffer>).apply(this, args);
    } as never);
    const deadline = vi.spyOn(sharpProto, "timeout");
    const store = new MemoryStore();

    const error = await processAndUploadCocktailPhoto(COCKTAIL, PHOTO, stream(input), {
      blobStore: store,
      sharpTimeoutSeconds: 7,
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      retryable: true,
      headers: { "Retry-After": "5" },
      details: { reason: "image_processing_timeout" },
    });
    expect(deadline).toHaveBeenCalledWith({ seconds: 7 });
    expect(store.puts).toHaveLength(0);
    expect(getActiveSharpSlotCount()).toBe(0);
  });
});

describe("upload failure and rollback (T8)", () => {
  it("removes uploaded keys when a later put fails", async () => {
    const store = new MemoryStore();
    const put = store.put.bind(store);
    const contentTypes: string[] = [];
    store.put = async (input) => {
      contentTypes.push(input.contentType);
      if (input.key === KEYS.display) throw new Error("r2 down");
      await put(input);
    };
    await expect(run(await smallJpeg(), store)).rejects.toMatchObject({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      retryable: true,
      details: { reason: "media_upload_failed" },
    });
    expect(contentTypes).toEqual(["image/webp", "image/webp", "image/webp"]);
    expect(store.deletes).toEqual([KEYS.thumb, KEYS.detail]);
    expect(store.objects.size).toBe(0);
  });

  it("bounds a stalled put and deletes it if it lands later", async () => {
    const store = new MemoryStore();
    const put = store.put.bind(store);
    let land!: () => void;
    store.put = async (input) => {
      if (input.key === KEYS.detail) await new Promise<void>((resolve) => (land = resolve));
      await put(input);
    };
    await expect(
      processAndUploadCocktailPhoto(COCKTAIL, PHOTO, stream(await smallJpeg()), {
        blobStore: store,
        uploadTimeoutMs: 50,
      }),
    ).rejects.toMatchObject({
      status: 503,
      retryable: true,
      details: { reason: "media_upload_timeout" },
    });
    expect(store.deletes).toEqual([KEYS.thumb]);

    land();
    await vi.waitFor(() => expect(store.deletes).toEqual([KEYS.thumb, KEYS.detail]));
    expect(store.objects.size).toBe(0);
  });

  it("reports a storage error as such when the deadline passes during rollback", async () => {
    const store = new MemoryStore();
    store.put = async (input) => {
      if (input.key === KEYS.detail) throw new Error("r2 down");
    };
    store.delete = () => new Promise((resolve) => setTimeout(resolve, 40));
    await expect(
      processAndUploadCocktailPhoto(COCKTAIL, PHOTO, stream(await smallJpeg()), {
        blobStore: store,
        uploadTimeoutMs: 20,
      }),
    ).rejects.toMatchObject({ details: { reason: "media_upload_failed" } });
  });

  it("applies the 30s default across all three puts, even if deletes stall too", async () => {
    const jpeg = await smallJpeg();
    const store = new MemoryStore();
    let puts = 0;
    store.put = async () => {
      puts += 1;
      await new Promise((resolve) => setTimeout(resolve, 20_000));
    };
    store.delete = () => new Promise<void>(() => {});
    vi.useFakeTimers();
    let outcome: unknown;
    void run(jpeg, store).catch((error: unknown) => (outcome = error));

    // sharp runs on real threads, so wait for the first put before moving the clock.
    await vi.waitFor(() => expect(puts).toBe(1));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(puts).toBe(2);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1 + 5_000);
    expect(outcome).toMatchObject({ status: 503, details: { reason: "media_upload_timeout" } });
  });

  const SECRET_MESSAGE = `PUT https://bucket.r2.example.invalid/${KEYS.detail} secret=hunter2`;
  const warnings = () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    return () => warn.mock.calls.map(([line]) => JSON.parse(line as string));
  };

  it.each([
    ["a validated code", "ECONNRESET", "ECONNRESET"],
    ["an unsafe code", SECRET_MESSAGE, null],
  ])("logs the cause of a failed upload with %s, and nothing from the provider", async (_name, code, logged) => {
    const logs = warnings();
    const store = new MemoryStore();
    store.put = async () => {
      throw Object.assign(new Error(SECRET_MESSAGE), { name: "StorageError", code });
    };
    await expect(
      processAndUploadCocktailPhoto(COCKTAIL, PHOTO, stream(await smallJpeg()), {
        blobStore: store,
        requestId: "req_upload",
      }),
    ).rejects.toMatchObject({ details: { reason: "media_upload_failed" } });
    expect(logs()).toEqual([
      { level: "warn", event: "media_upload_failed", requestId: "req_upload", error: "StorageError", code: logged },
    ]);
  });

  it("logs a fixed descriptor for an upload timeout", async () => {
    const logs = warnings();
    const store = new MemoryStore();
    store.put = () => new Promise<void>(() => {});
    await expect(
      processAndUploadCocktailPhoto(COCKTAIL, PHOTO, stream(await smallJpeg()), {
        blobStore: store,
        uploadTimeoutMs: 20,
        requestId: "req_slow",
      }),
    ).rejects.toMatchObject({ details: { reason: "media_upload_timeout" } });
    expect(logs()).toEqual([
      {
        level: "warn",
        event: "media_upload_timeout",
        requestId: "req_slow",
        error: "UploadTimeout",
        code: "MEDIA_UPLOAD_TIMEOUT",
      },
    ]);
  });

  it("deletes every key best-effort and never throws", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new MemoryStore();
    const del = store.delete.bind(store);
    store.delete = async (key) => {
      if (key === KEYS.thumb) throw new Error("nope");
      await del(key);
    };
    await expect(
      rollbackUploadedPhotoKeys(Object.values(KEYS), { blobStore: store }),
    ).resolves.toBeUndefined();
    expect(store.deletes).toEqual([KEYS.detail, KEYS.display]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(KEYS.thumb));
  });
});
