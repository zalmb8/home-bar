import { createCipheriv, randomBytes } from "node:crypto";
import { Readable } from "node:stream";

import sharp from "sharp";
import { describe, expect, it } from "vitest";

import type { MediaBlobPutInput, MediaBlobStore } from "@/lib/media/blob-store";
import { buildCocktailPhotoKeys, processAndUploadCocktailPhoto } from "@/modules/media/photo-pipeline";
import { MAX_CONCURRENT_TRANSFORMS } from "@/modules/media/semaphore";

// Split from photo-pipeline.test.ts so that these CPU-heavy cases run in their own worker.

const COCKTAIL = "019b31a4-7b20-7c10-9c42-1a2b3c4d5e6f";
const PHOTO = "019b31b0-9911-7e20-b123-abcdef012345";
const KEYS = buildCocktailPhotoKeys(COCKTAIL, PHOTO);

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

const noise = (width: number, height: number) =>
  sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } });

// The tests run concurrently, but no more uploads at once than there are slots: a queued one would
// fail at the 3 s queue timeout on a slow runner.
const lanes = Array.from({ length: MAX_CONCURRENT_TRANSFORMS }, () => Promise.resolve<unknown>(undefined));
let nextLane = 0;
function upload(buf: Buffer, blobStore: MediaBlobStore) {
  const lane = nextLane++ % lanes.length;
  const job = lanes[lane]!.then(() => run(buf, blobStore));
  lanes[lane] = job.catch(() => {});
  return job;
}

/** Noise that is the same on every run, so the quality step it lands on cannot vary. */
const seededNoise = (width: number, height: number) =>
  sharp(createCipheriv("aes-128-ctr", Buffer.alloc(16, 1), Buffer.alloc(16)).update(Buffer.alloc(width * height * 3)), {
    raw: { width, height, channels: 3 },
  });

const stored = (store: MemoryStore, name: keyof typeof KEYS) => store.objects.get(KEYS[name])!;

/** Display encodes of `photo`, highest quality first, stopping at the first that fits. */
async function referenceLadder(photo: Buffer) {
  const { data, info } = await sharp(photo)
    .rotate()
    .resize({ width: 2048, height: 2048, fit: "inside" })
    .toColorspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ladder: Buffer[] = [];
  for (const quality of [82, 78, 74, 70]) {
    ladder.push(await sharp(data, { raw: info }).webp({ quality }).toBuffer());
    if (ladder.at(-1)!.length <= 614_400) break;
  }
  return ladder;
}

describe("adaptive quality (T6)", () => {
  it.concurrent("steps down to meet each byte cap", async () => {
    // Wider than 2048 px, so display is resized. Blurred, flattened noise:
    // over the display cap at qualities 82 and 78, under it at 74.
    const photo = await seededNoise(2400, 1800).blur(1).linear(0.6, 51.2).jpeg({ quality: 90 }).toBuffer();
    const store = new MemoryStore();
    // The reference ladder is encoded while the pipeline runs, to use a second core.
    const [{ variants }, ladder] = await Promise.all([upload(photo, store), referenceLadder(photo)]);
    expect(variants.thumb.byteSize).toBeLessThanOrEqual(153_600);
    expect(variants.detail.byteSize).toBeLessThanOrEqual(307_200);
    expect(variants.display.byteSize).toBeLessThanOrEqual(614_400);

    const fitting = ladder.findIndex((out) => out.length <= 614_400);
    expect(fitting).toBeGreaterThan(0);
    const display = stored(store, "display");
    expect(display.equals(ladder[fitting]!)).toBe(true);
    expect(display.length).toBeLessThan(ladder[0]!.length);
  }, 60_000);

  it.concurrent.each([
    ["thumb", 640, 65, 153_600],
    ["detail", 1200, 72, 307_200],
    ["display", 2048, 70, 614_400],
  ] as const)("keeps the %s floor quality output when noise cannot fit", async (name, edge, quality, maxBytes) => {
    const store = new MemoryStore();
    // JPEG, so that 2048x2048 of noise stays under the input cap.
    const jpeg = await noise(edge, edge).jpeg().toBuffer();
    const reference = async () => {
      const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
      return sharp(data, { raw: info }).webp({ quality }).toBuffer();
    };
    const [{ variants }, floor] = await Promise.all([upload(jpeg, store), reference()]);
    expect(floor.length).toBeGreaterThan(maxBytes);
    expect(variants[name].byteSize).toBe(floor.length);
    expect(stored(store, name).equals(floor)).toBe(true);
  }, 60_000);
});
