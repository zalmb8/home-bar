import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import https from "node:https";
import { PassThrough, Readable } from "node:stream";

import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MediaBlobPutInput, MediaBlobStore } from "@/lib/media/blob-store";
import {
  type AvatarIngestOptions,
  type HttpsTransport,
  ingestGoogleAvatar,
  isBlockedIpAddress,
  MAX_CONCURRENT_AVATAR_DOWNLOADS,
  validateGoogleAvatarUrl,
} from "@/modules/media/avatar-ingest";
import { logSafeMediaKey } from "@/modules/media/log-safe-key";
import { getActiveSharpSlotCount, QUEUE_TIMEOUT_MS, withSharpSlot } from "@/modules/media/semaphore";
import { progressiveJpeg, withDecoys, withScans } from "./jpeg-fixtures";

const USER = "019b3001-0000-7000-8000-000000000002";
const URL_OK = "https://lh3.googleusercontent.com/a/test";
const PUBLIC_IP = "142.250.72.1";
const MAX_BODY = 2_097_152;
const NONE = { avatarHash16: null };

class MemoryStore implements MediaBlobStore {
  puts: MediaBlobPutInput[] = [];
  async put(input: MediaBlobPutInput): Promise<void> {
    this.puts.push(input);
  }
  async delete(): Promise<void> {}
  async getStream(): Promise<null> {
    return null;
  }
  async *listPrefix(): AsyncGenerator<never> {}
}

const dnsTo = (...ips: string[]) =>
  vi.fn(async () => ips.map((address) => ({ address, family: (address.includes(":") ? 6 : 4) as 4 | 6 })));

type Reply = { status?: number; location?: string; body?: Buffer | Readable };

function transportOf(...replies: Reply[]) {
  let call = 0;
  return vi.fn<HttpsTransport>(async () => {
    const { status = 200, location, body = Buffer.alloc(0) } = replies[call++] ?? replies.at(-1)!;
    return {
      status,
      headers: { location },
      body: Buffer.isBuffer(body) ? Readable.from(body.length ? [body] : []) : body,
    };
  });
}

function setup(replies: Reply[], extra: AvatarIngestOptions = {}) {
  const store = new MemoryStore();
  const transport = transportOf(...replies);
  const dnsLookup = dnsTo(PUBLIC_IP);
  const opts = { blobStore: store, httpsTransport: transport, dnsLookup, ...extra };
  return { store, transport, dnsLookup, opts };
}

const canvas = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: 180, g: 40, b: 60 } } });
const png = (width = 256, height = 200) => canvas(width, height).png().toBuffer();

const warn = vi.fn();
beforeEach(() => {
  warn.mockReset();
  vi.spyOn(console, "warn").mockImplementation(warn);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const logged = () => warn.mock.calls.flat().join("\n");

async function expectFailure(replies: Reply[], reason: string, extra: AvatarIngestOptions = {}) {
  const { store, transport, opts } = setup(replies, extra);
  await expect(ingestGoogleAvatar(USER, URL_OK, opts)).resolves.toEqual(NONE);
  expect(store.puts).toHaveLength(0);
  expect(getActiveSharpSlotCount()).toBe(0);
  expect(logged()).toContain(`reason=${reason}`);
  return transport;
}

describe("successful ingestion (T9)", () => {
  it.each(["jpeg", "png", "webp"] as const)("stores a stripped 128x128 sRGB WebP from %s", async (format) => {
    const source = await canvas(300, 200)
      .withExif({ IFD0: { Copyright: "secret-owner" } })
      .withIccProfile("p3")
      [format]()
      .toBuffer();
    const { store, transport, opts } = setup([{ body: source }]);

    const { avatarHash16 } = await ingestGoogleAvatar(USER, URL_OK, opts);

    expect(avatarHash16).toMatch(/^[0-9a-f]{16}$/);
    expect(store.puts).toHaveLength(1);
    const put = store.puts[0]!;
    expect(put).toMatchObject({ key: `avatars/${USER}/${avatarHash16}.webp`, contentType: "image/webp" });
    const out = put.body as Buffer;
    expect(out.length).toBeLessThanOrEqual(25_600);
    expect(createHash("sha256").update(out).digest("hex").slice(0, 16)).toBe(avatarHash16);
    const meta = await sharp(out).metadata();
    expect(meta).toMatchObject({ format: "webp", width: 128, height: 128, space: "srgb", hasProfile: false });
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(out.includes("secret-owner")).toBe(false);
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      PUBLIC_IP,
      "lh3.googleusercontent.com",
      new URL(URL_OK),
      expect.any(AbortSignal),
    );
  });

  it("skips the upload when the hash matches the stored one", async () => {
    const source = await png();
    const first = setup([{ body: source }]);
    const { avatarHash16 } = await ingestGoogleAvatar(USER, URL_OK, first.opts);
    const second = setup([{ body: source }], { existingAvatarHash16: avatarHash16 });

    await expect(ingestGoogleAvatar(USER, URL_OK, second.opts)).resolves.toEqual({ avatarHash16 });
    expect(second.store.puts).toHaveLength(0);
  });

  it("upscales a small source to exactly 128x128", async () => {
    const { store, opts } = setup([{ body: await png(40, 30) }]);
    await ingestGoogleAvatar(USER, URL_OK, opts);
    await expect(sharp(store.puts[0]!.body as Buffer).metadata()).resolves.toMatchObject({
      width: 128,
      height: 128,
    });
  });

  it("converts 16-bit Display P3 to sRGB", async () => {
    const source = await canvas(64, 64).toColourspace("rgb16").withIccProfile("p3").png().toBuffer();
    expect(await sharp(source).metadata()).toMatchObject({ depth: "ushort", hasProfile: true });
    const { store, opts } = setup([{ body: source }]);
    await ingestGoogleAvatar(USER, URL_OK, opts);
    const [r, g, b] = await sharp(store.puts[0]!.body as Buffer).raw().toBuffer();
    expect(Math.abs(r! - 180)).toBeLessThanOrEqual(4);
    expect(Math.abs(g! - 40)).toBeLessThanOrEqual(4);
    expect(Math.abs(b! - 60)).toBeLessThanOrEqual(4);
  });

  it("steps the quality down until the output fits the byte budget", async () => {
    let seed = 1;
    const random = () => (seed = (seed * 48271) % 2147483647) & 255;
    const pixels = Buffer.alloc(128 * 128 * 4);
    for (let i = 0; i < pixels.length; i += 1) {
      pixels[i] = i % 4 === 3 && Math.floor(i / (128 * 4)) >= 112 ? 255 : random();
    }
    const raw = { width: 128, height: 128, channels: 4 as const };
    const atFirstQuality = await sharp(pixels, { raw }).webp({ quality: 80 }).toBuffer();
    expect(atFirstQuality.length).toBeGreaterThan(25_600);

    const { store, opts } = setup([{ body: await sharp(pixels, { raw }).png().toBuffer() }]);
    await ingestGoogleAvatar(USER, URL_OK, opts);

    const out = store.puts[0]!.body as Buffer;
    expect(out.length).toBeLessThanOrEqual(25_600);
    expect(out.equals(atFirstQuality)).toBe(false);
  });

  const solid = (width: number, height: number, background: string) =>
    sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();

  async function ingestPixels(body: Buffer) {
    const { store, opts } = setup([{ body }]);
    await ingestGoogleAvatar(USER, URL_OK, opts);
    const data = await sharp(store.puts[0]!.body as Buffer).removeAlpha().raw().toBuffer();
    /** The strongest channel at (x, y): 0 red, 1 green, 2 blue. */
    return (x: number, y: number) => {
      const rgb = [...data.subarray((y * 128 + x) * 3, (y * 128 + x) * 3 + 3)];
      return rgb.indexOf(Math.max(...rgb));
    };
  }

  it("applies EXIF orientation before encoding", async () => {
    const source = await sharp(await solid(256, 256, "#ff0000"))
      .composite([{ input: await solid(128, 256, "#0000ff"), left: 128, top: 0 }])
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const channelAt = await ingestPixels(source);
    // Stored left/right halves display as top/bottom.
    expect([channelAt(10, 10), channelAt(117, 10)]).toEqual([0, 0]);
    expect([channelAt(10, 117), channelAt(117, 117)]).toEqual([2, 2]);
  });

  it("crops a wide source to its centre", async () => {
    const source = await sharp(await solid(384, 128, "#ff0000"))
      .composite([
        { input: await solid(128, 128, "#00ff00"), left: 128, top: 0 },
        { input: await solid(128, 128, "#0000ff"), left: 256, top: 0 },
      ])
      .png()
      .toBuffer();
    const channelAt = await ingestPixels(source);
    expect([channelAt(2, 64), channelAt(125, 64)]).toEqual([1, 1]);
  });

  it("has no database access", () => {
    const source = readFileSync(new URL("../../src/modules/media/avatar-ingest.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/@\/db|drizzle|from "pg"|DbExecutor|DbTransaction/);
  });
});

describe("URL rejections (T10)", () => {
  it.each([
    "",
    "not a url",
    "http://lh3.googleusercontent.com/x",
    "data:image/png;base64,AAAA",
    "https://lh3.googleusercontent.com:8443/x",
    "https://lh3.googleusercontent.com:80/x",
    "https://user@lh3.googleusercontent.com/x",
    "https://user:pass@lh3.googleusercontent.com/x",
    "https://lh2.googleusercontent.com/x",
    "https://lh7.googleusercontent.com/x",
    "https://googleusercontent.com/x",
    "https://evil.lh3.googleusercontent.com/x",
    "https://lh3.googleusercontent.com.evil.test/x",
    "https://lh3.googleusercontent.com./x",
    "https://169.254.169.254/latest",
    "https://2130706433/x",
    "https://[::1]/x",
    "https://[::ffff:127.0.0.1]/x",
    `https://lh3.googleusercontent.com/${"a".repeat(2048)}`,
  ])("never connects for %j", async (url) => {
    const { store, transport, dnsLookup, opts } = setup([{ body: await png() }]);
    expect(() => validateGoogleAvatarUrl(url)).toThrow();
    await expect(ingestGoogleAvatar(USER, url, opts)).resolves.toEqual(NONE);
    expect(transport).not.toHaveBeenCalled();
    expect(dnsLookup).not.toHaveBeenCalled();
    expect(store.puts).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    "https://lh3.googleusercontent.com/a",
    "https://lh4.googleusercontent.com:443/a",
    "https://LH5.GoogleUserContent.com/a",
    "https://lh6.googleusercontent.com/a=s96-c",
  ])("accepts %s", (url) => {
    expect(validateGoogleAvatarUrl(url).protocol).toBe("https:");
  });

  it.each(["../x", "not-a-uuid", ""])("fails safely for user ID %j", async (userId) => {
    const { transport, opts } = setup([{ body: await png() }]);
    await expect(ingestGoogleAvatar(userId, URL_OK, opts)).resolves.toEqual(NONE);
    expect(transport).not.toHaveBeenCalled();
  });

  it("never logs the URL, query string or error message", async () => {
    const { opts } = setup([{ body: await png() }], {
      requestId: "req_1",
      httpsTransport: async (_ip, _name, url) => {
        throw new Error(`failed for ${url.href}`);
      },
    });
    await ingestGoogleAvatar(USER, `${URL_OK}?token=hunter2`, opts);
    expect(logged()).toBe("[media] avatar ingest failed requestId=req_1 reason=fetch_failed");
    expect(logged()).not.toContain(USER);
  });
});

describe("address blocking (T11)", () => {
  it.each([
    "0.0.0.0", "0.255.255.255", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255",
    "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1",
    "198.51.100.1", "203.0.113.1", "192.168.1.1", "198.18.0.1", "198.19.255.255", "224.0.0.1",
    "239.255.255.255", "240.0.0.1", "255.255.255.255",
    "::", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1",
    "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:c0a8:101", "fe80::1", "febf::1", "fc00::1", "fd12:3456::1",
    "ff02::1", "64:ff9b::a00:1", "64:ff9b::8.8.8.8", "64:ff9b:1::1", "2002:0a00:0001::1", "100::1",
    "2001:db8::1", "2001:0:4136:e378::1", "2001:2::1", "2001:10::1", "2001:20::1", "3fff::1", "::127.0.0.1", "fec0::1", "fe80::1%en0",
    "", "localhost", "999.1.1.1",
  ])("blocks %j", (ip) => {
    expect(isBlockedIpAddress(ip)).toBe(true);
  });

  it.each([
    "8.8.8.8", PUBLIC_IP, "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1",
    "192.0.1.1", "198.17.255.255", "198.20.0.1", "223.255.255.255",
    "2607:f8b0:4005:80a::2001", "2a00:1450:4001:80b::2001", "::ffff:8.8.8.8",
  ])("allows %s", (ip) => {
    expect(isBlockedIpAddress(ip)).toBe(false);
  });

  it.each([
    "127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "fc00::1",
    "::ffff:127.0.0.1", "64:ff9b::a00:1", "2002:0a00:0001::1",
  ])("never connects when DNS returns %s", async (ip) => {
    const transport = await expectFailure([{ body: await png() }], "dns_blocked_address", {
      dnsLookup: dnsTo(ip),
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects the host when any one record is private", async () => {
    const transport = await expectFailure([{ body: await png() }], "dns_blocked_address", {
      dnsLookup: dnsTo(PUBLIC_IP, "10.0.0.1"),
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects an empty DNS answer and a DNS error", async () => {
    await expectFailure([{}], "dns_no_addresses", { dnsLookup: dnsTo() });
    await expectFailure([{}], "fetch_failed", {
      dnsLookup: async () => {
        throw new Error("ENOTFOUND");
      },
    });
  });
});

describe("redirects (T12)", () => {
  const NEXT = "https://lh5.googleusercontent.com/b";

  it.each([301, 302, 303, 307, 308])("follows one %i after re-validating", async (status) => {
    const { transport, dnsLookup, opts } = setup([{ status, location: NEXT }, { body: await png() }]);
    const result = await ingestGoogleAvatar(USER, URL_OK, opts);
    expect(result.avatarHash16).toMatch(/^[0-9a-f]{16}$/);
    expect(dnsLookup.mock.calls).toEqual([["lh3.googleusercontent.com"], ["lh5.googleusercontent.com"]]);
    expect(transport.mock.calls[1]?.slice(0, 3)).toEqual([PUBLIC_IP, "lh5.googleusercontent.com", new URL(NEXT)]);
  });

  it("resolves a relative Location against the current URL", async () => {
    const { transport, opts } = setup([{ status: 302, location: "/c" }, { body: await png() }]);
    await ingestGoogleAvatar(USER, URL_OK, opts);
    expect(transport.mock.calls[1]?.[2].href).toBe("https://lh3.googleusercontent.com/c");
  });

  it.each([
    ["https://evil.test/a", "url_host_not_allowed"],
    ["http://lh3.googleusercontent.com/a", "url_scheme"],
    ["https://127.0.0.1/a", "url_ip_literal"],
    ["//internal.local/a", "url_host_not_allowed"],
  ])("aborts a redirect to %s", async (location, reason) => {
    const transport = await expectFailure([{ status: 302, location }], reason);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("aborts when the redirect target resolves to a private address", async () => {
    const dnsLookup = dnsTo(PUBLIC_IP);
    dnsLookup.mockResolvedValueOnce([{ address: PUBLIC_IP, family: 4 }]);
    dnsLookup.mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }]);
    const transport = await expectFailure([{ status: 302, location: NEXT }], "dns_blocked_address", { dnsLookup });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("aborts on a second redirect", async () => {
    const transport = await expectFailure([{ status: 302, location: NEXT }], "too_many_redirects");
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe("limits and failures (T13)", () => {
  it.each([204, 302, 404, 500])("rejects status %i without a Location", async (status) => {
    await expectFailure([{ status, body: await png() }], "http_status");
  });

  it("rejects an empty body", async () => {
    await expectFailure([{ body: Buffer.alloc(0) }], "body_empty");
  });

  it("destroys the stream at 2 MB + 1 byte", async () => {
    const body = Readable.from([Buffer.alloc(MAX_BODY), Buffer.alloc(1), Buffer.alloc(1)]);
    await expectFailure([{ body }], "body_too_large");
    expect(body.destroyed).toBe(true);
  });

  it("lets exactly 2 MB through to the format check", async () => {
    await expectFailure([{ body: Buffer.alloc(MAX_BODY) }], "unsupported_format");
  });

  const riffAnimated = Buffer.from("RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\x02\0\0\0\0\0\0\0\0\0", "latin1");
  it.each([
    ["SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')],
    ["HTML", Buffer.from("<!doctype html>")],
    ["GIF", Buffer.from("GIF89a\x01\0\x01\0\0\0\0;", "latin1")],
    ["HEIC", Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic", "latin1")],
    ["animated WebP", riffAnimated],
  ])("rejects %s", async (_name, body) => {
    await expectFailure([{ body }], "unsupported_format");
  });

  it("rejects APNG", async () => {
    const still = await png(8, 8);
    const actl = Buffer.alloc(20);
    actl.writeUInt32BE(8);
    actl.write("acTL", 4, "latin1");
    const body = Buffer.concat([still.subarray(0, 33), actl, still.subarray(33)]);
    await expectFailure([{ body }], "unsupported_format");
  });

  it("rejects a truncated image", async () => {
    const jpeg = await canvas(200, 200).jpeg().toBuffer();
    await expectFailure([{ body: jpeg.subarray(0, jpeg.length / 2) }], "image_failed");
  });

  it.each([
    [5000, 5000, "image_failed"], // over the pixel limit, so sharp refuses the header
    [4097, 10, "image_dimensions"],
  ])("rejects %i x %i", async (width, height, reason) => {
    await expectFailure([{ body: await png(width, height) }], reason);
  });

  it("accepts exactly 4096 x 4096", async () => {
    const { store, opts } = setup([{ body: await png(4096, 4096) }]);
    const result = await ingestGoogleAvatar(USER, URL_OK, opts);
    expect(result.avatarHash16).toMatch(/^[0-9a-f]{16}$/);
    expect(store.puts).toHaveLength(1);
  });

  it.each(["never settles", "rejects late"])("gives up after 5 s when the upload %s", async (mode) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let fail!: (error: Error) => void;
    const blobStore = new MemoryStore();
    let called!: () => void;
    const putCalled = new Promise<void>((resolve) => (called = resolve));
    vi.spyOn(blobStore, "put").mockImplementation(() => {
      called();
      return new Promise<void>((_, reject) => (fail = reject));
    });
    const remove = vi.spyOn(blobStore, "delete");
    const { opts } = setup([{ body: await png() }], { blobStore });
    let settled = false;
    const result = ingestGoogleAvatar(USER, URL_OK, opts).finally(() => (settled = true));
    await putCalled;
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(NONE);
    expect(logged()).toContain("reason=store_timeout");
    if (mode === "rejects late") fail(new Error("late R2 failure"));
    expect(remove).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns null when the upload fails", async () => {
    const blobStore = new MemoryStore();
    vi.spyOn(blobStore, "put").mockRejectedValue(new Error("R2 503"));
    const { opts } = setup([{ body: await png() }], { blobStore });
    await expect(ingestGoogleAvatar(USER, URL_OK, opts)).resolves.toEqual(NONE);
    expect(logged()).toContain("reason=store_failed");
  });

  it("does not hold a sharp slot during the fetch or the upload", async () => {
    const active: number[] = [];
    const source = await png();
    const { opts } = setup([{}], {
      httpsTransport: async () => {
        active.push(getActiveSharpSlotCount());
        return { status: 200, headers: {}, body: Readable.from([source]) };
      },
    });
    vi.spyOn(opts.blobStore, "put").mockImplementation(async () => {
      active.push(getActiveSharpSlotCount());
    });
    await ingestGoogleAvatar(USER, URL_OK, opts);
    expect(active).toEqual([0, 0]);
  });

  it("returns null when both sharp slots stay busy past 3 s", async () => {
    const body = await png();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let free!: () => void;
    const gate = new Promise<void>((resolve) => (free = resolve));
    const held = [withSharpSlot(() => gate), withSharpSlot(() => gate)];
    const { store, opts } = setup([{ body }]);
    try {
      const timers = vi.spyOn(globalThis, "setTimeout");
      const result = ingestGoogleAvatar(USER, URL_OK, opts);
      // The fetch is mocked and needs no I/O, so one real turn of the event loop reaches the queue.
      await new Promise(setImmediate);
      const lastDelay = timers.mock.calls.at(-1)?.[1];
      timers.mockRestore();
      expect(lastDelay).toBe(3000);
      await vi.advanceTimersByTimeAsync(QUEUE_TIMEOUT_MS);
      await expect(result).resolves.toEqual(NONE);
    } finally {
      free();
      await Promise.all(held);
    }
    expect(store.puts).toHaveLength(0);
    expect(logged()).toContain("reason=image_pipeline_busy");
    expect(getActiveSharpSlotCount()).toBe(0);
  });

  it.each(["dns", "headers", "body"])("gives up after 5 s when the %s stalls", async (stall) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const body = new PassThrough();
    const never = () => new Promise<never>(() => {});
    const { store, opts } = setup(
      [{ body }],
      stall === "dns" ? { dnsLookup: never } : stall === "headers" ? { httpsTransport: never } : {},
    );
    let settled = false;
    const result = ingestGoogleAvatar(USER, URL_OK, opts).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(NONE);
    expect(logged()).toContain("reason=total_timeout");
    expect(store.puts).toHaveLength(0);
    if (stall === "body") expect(body.destroyed).toBe(true);
  });
});

describe("processing deadline (#23)", () => {
  it("degrades a sharp timeout to null and frees the slot", async () => {
    const sharpProto = Object.getPrototypeOf(sharp()) as sharp.Sharp;
    const input = await sharp({ create: { width: 64, height: 64, channels: 3, background: "red" } })
      .png()
      .toBuffer();
    vi.spyOn(sharpProto, "toBuffer").mockImplementation((() =>
      Promise.reject(new Error("timeout: 10% complete"))) as never);
    const deadline = vi.spyOn(sharpProto, "timeout");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = { put: vi.fn() };

    const result = await ingestGoogleAvatar(
      "019b31a4-7b20-7c10-9c42-1a2b3c4d5e6f",
      "https://lh3.googleusercontent.com/a/photo",
      {
        blobStore: store as never,
        dnsLookup: async () => [{ address: "142.250.72.1", family: 4 }],
        httpsTransport: async () => ({ status: 200, headers: {}, body: Readable.from([input]) }),
      },
    );

    expect(result).toEqual({ avatarHash16: null });
    expect(deadline).toHaveBeenCalledWith({ seconds: 10 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("reason=image_processing_timeout"));
    expect(store.put).not.toHaveBeenCalled();
    expect(getActiveSharpSlotCount()).toBe(0);
  });
});

describe("JPEG scan limit (RES-1)", () => {
  const ingest = (body: Buffer) =>
    ingestGoogleAvatar(
      "019b31a4-7b20-7c10-9c42-1a2b3c4d5e6f",
      "https://lh3.googleusercontent.com/a/photo",
      {
        blobStore: { put: async () => {} } as never,
        dnsLookup: async () => [{ address: "142.250.72.1", family: 4 }],
        httpsTransport: async () => ({ status: 200, headers: {}, body: Readable.from([body]) }),
      },
    );

  it("accepts a progressive JPEG with SOS bytes in metadata and after EOI", async () => {
    const result = await ingest(withDecoys(await progressiveJpeg()));
    expect(result.avatarHash16).toMatch(/^[0-9a-f]{16}$/);
  });

  it("returns null for too many scans without waiting for a busy pipeline", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let done!: () => void;
    const held = withSharpSlot(() => new Promise<void>((resolve) => (done = resolve)), {
      exclusive: true,
    });
    expect(await ingest(withScans(await progressiveJpeg(), 101))).toEqual({ avatarHash16: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("reason=excessive_jpeg_scans"));
    done();
    await held;
    expect(getActiveSharpSlotCount()).toBe(0);
  });
});

describe("default HTTPS transport", () => {
  function fakeRequest() {
    const request = Object.assign(new EventEmitter(), {
      end: vi.fn(),
      destroy: vi.fn((error: Error) => void request.emit("error", error)),
    });
    const spy = vi.spyOn(https, "request").mockReturnValue(request as never);
    return { request, spy };
  }

  const start = (blobStore = new MemoryStore()) =>
    ingestGoogleAvatar(USER, URL_OK, { blobStore, dnsLookup: dnsTo(PUBLIC_IP) });

  it("pins the validated IP and sends the hostname for SNI", async () => {
    const { request, spy } = fakeRequest();
    const result = start();
    await vi.waitFor(() => expect(request.end).toHaveBeenCalled());
    const [url, options] = spy.mock.calls[0] as unknown as [URL, https.RequestOptions];
    expect(url.href).toBe(URL_OK);
    expect(options).toMatchObject({ servername: "lh3.googleusercontent.com", agent: false });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.rejectUnauthorized).toBeUndefined();
    const pinned = vi.fn();
    options.lookup!("lh3.googleusercontent.com", {}, pinned);
    expect(pinned).toHaveBeenLastCalledWith(null, PUBLIC_IP, 4);
    options.lookup!("lh3.googleusercontent.com", { all: true }, pinned);
    expect(pinned).toHaveBeenLastCalledWith(null, [{ address: PUBLIC_IP, family: 4 }]);

    request.emit("response", Object.assign(Readable.from([]), { statusCode: 302, headers: {} }));
    await expect(result).resolves.toEqual(NONE);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("destroys the request when TLS is not established within 2 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { request } = fakeRequest();
    const store = new MemoryStore();
    const result = start(store);
    await vi.advanceTimersByTimeAsync(0);
    const socket = new EventEmitter();
    request.emit("socket", socket);
    socket.emit("connect"); // TCP alone does not stop the timer
    await vi.advanceTimersByTimeAsync(1999);
    expect(request.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(request.destroy).toHaveBeenCalledTimes(1);
    await expect(result).resolves.toEqual(NONE);
    expect(logged()).toContain("reason=connect_timeout");
    expect(store.puts).toHaveLength(0);
  });

  it("stops the connect timer once TLS is established", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { request } = fakeRequest();
    const result = start();
    await vi.advanceTimersByTimeAsync(0);
    const socket = new EventEmitter();
    request.emit("socket", socket);
    socket.emit("secureConnect");
    await vi.advanceTimersByTimeAsync(3000);
    expect(request.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(result).resolves.toEqual(NONE);
    expect(logged()).toContain("reason=total_timeout");
  });
});

describe("multi-address fallback (#32)", () => {
  const V6 = "2607:f8b0:4005:80a::2001";
  const connectError = (code: string) => Object.assign(new Error(code), { code });

  it.each(["ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED"])("moves to the next address on %s", async (code) => {
    const source = await png();
    const { transport, opts } = setup([{ body: source }], { dnsLookup: dnsTo(V6, PUBLIC_IP) });
    transport.mockRejectedValueOnce(connectError(code));

    const result = await ingestGoogleAvatar(USER, URL_OK, opts);

    expect(result.avatarHash16).toMatch(/^[0-9a-f]{16}$/);
    expect(transport.mock.calls.map(([ip]) => ip)).toEqual([V6, PUBLIC_IP]);
    expect(transport.mock.calls[1]?.[3]).toBe(transport.mock.calls[0]?.[3]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("fails once every address has failed", async () => {
    const { transport, opts } = setup([{}], { dnsLookup: dnsTo(V6, PUBLIC_IP) });
    transport.mockRejectedValue(connectError("ENETUNREACH"));
    await expect(ingestGoogleAvatar(USER, URL_OK, opts)).resolves.toEqual(NONE);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(logged()).toContain("reason=fetch_failed");
  });

  it("still rejects the whole host when a later address is private", async () => {
    const transport = await expectFailure([{}], "dns_blocked_address", { dnsLookup: dnsTo(V6, "::1") });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([404, 500])("treats status %i as final", async (status) => {
    const transport = await expectFailure([{ status }], "http_status", { dnsLookup: dnsTo(V6, PUBLIC_IP) });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("does not try another address when the body fails", async () => {
    const body = new PassThrough();
    body.destroy(connectError("ECONNRESET"));
    const transport = await expectFailure([{ body }], "fetch_failed", { dnsLookup: dnsTo(V6, PUBLIC_IP) });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("shares one 5 s budget across attempts and stops when it runs out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const transport = vi.fn<HttpsTransport>(
      () => new Promise((_, reject) => setTimeout(() => reject(connectError("ETIMEDOUT")), 2000)),
    );
    const { opts } = setup([{}], { httpsTransport: transport, dnsLookup: dnsTo(V6, V6, PUBLIC_IP, PUBLIC_IP) });
    let settled = false;
    const result = ingestGoogleAvatar(USER, URL_OK, opts).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(NONE);
    expect(logged()).toContain("reason=total_timeout");
    await vi.advanceTimersByTimeAsync(5000);
    expect(transport).toHaveBeenCalledTimes(3);
  });
});

describe("concurrent download cap (#33)", () => {
  /** Fills every slot with a download that stays open until it is answered or failed. */
  function fillSlots() {
    const open: Array<{ respond: () => void; fail: () => void }> = [];
    const transport = vi.fn<HttpsTransport>(
      () =>
        new Promise((resolve, reject) =>
          open.push({
            respond: () => resolve({ status: 404, headers: {}, body: Readable.from([]) }),
            fail: () => reject(new Error("socket hang up")),
          }),
        ),
    );
    const held = Array.from({ length: MAX_CONCURRENT_AVATAR_DOWNLOADS }, () =>
      ingestGoogleAvatar(USER, URL_OK, setup([{}], { httpsTransport: transport }).opts),
    );
    return { open, transport, held };
  }

  it.each(["respond", "fail"] as const)("refuses the extra call, then recovers after a download %ss", async (end) => {
    expect(MAX_CONCURRENT_AVATAR_DOWNLOADS).toBe(4);
    const source = await png();
    const { open, held } = fillSlots();
    try {
      await vi.waitFor(() => expect(open).toHaveLength(MAX_CONCURRENT_AVATAR_DOWNLOADS));

      const extra = setup([{ body: source }], { requestId: "req_busy" });
      await expect(ingestGoogleAvatar(USER, URL_OK, extra.opts)).resolves.toEqual(NONE);
      expect(extra.dnsLookup).not.toHaveBeenCalled();
      expect(extra.transport).not.toHaveBeenCalled();
      expect(logged()).toBe("[media] avatar ingest failed requestId=req_busy reason=too_many_downloads");

      open[0]![end]();
      await held[0];
      const next = setup([{ body: source }]);
      const result = await ingestGoogleAvatar(USER, URL_OK, next.opts);
      expect(result.avatarHash16).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      open.forEach((download) => download.fail());
      await Promise.all(held);
    }
  });

  it("keeps the slot while the download waits for a sharp slot", async () => {
    let free!: () => void;
    const gate = new Promise<void>((resolve) => (free = resolve));
    const busy = withSharpSlot(() => gate, { exclusive: true });
    const source = await png();
    const waiting = Array.from({ length: MAX_CONCURRENT_AVATAR_DOWNLOADS }, () => setup([{ body: source }]));
    const held = waiting.map(({ opts }) => ingestGoogleAvatar(USER, URL_OK, opts));
    try {
      await new Promise(setImmediate);
      const extra = setup([{ body: source }]);
      await expect(ingestGoogleAvatar(USER, URL_OK, extra.opts)).resolves.toEqual(NONE);
      expect(extra.transport).not.toHaveBeenCalled();
    } finally {
      free();
      await busy;
      await Promise.all(held);
    }
  });
});

const PHOTO = `cocktails/${USER}/${USER}/thumb.webp`;

describe("logSafeMediaKey (#190)", () => {
  it("keeps cocktail photo keys and null", () => {
    expect(logSafeMediaKey(PHOTO)).toBe(PHOTO);
    expect(logSafeMediaKey(null)).toBeNull();
  });

  it("redacts an undefined key instead of throwing", () => {
    expect(logSafeMediaKey(undefined as never)).toBe("[redacted]");
  });

  it("redacts the user ID from an avatar key", () => {
    expect(logSafeMediaKey(`avatars/${USER}/0123456789abcdef.webp`)).toBe("avatars/[redacted]/0123456789abcdef.webp");
  });

  it.each([`avatars/${USER}`, `avatars/${USER}.webp`, `avatars/x/${USER}.webp`, `avatars/${USER}/${USER}`])(
    "drops everything after the prefix of a malformed avatar key %j",
    (key) => {
      expect(logSafeMediaKey(key)).toBe("avatars/[redacted]");
    },
  );

  it.each([USER, `other/${USER}`, `cocktails/${USER}`])("redacts an unrecognised key %j entirely", (key) => {
    expect(logSafeMediaKey(key)).toBe("[redacted]");
  });
});
