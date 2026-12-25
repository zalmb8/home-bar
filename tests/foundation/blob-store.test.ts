// VER-001 T11 and T12.
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  InvalidMediaKeyError,
  LocalFsMediaBlobStore,
  R2MediaBlobStore,
  type MediaBlobListItem,
} from "@/lib/media/blob-store";

const UUID_A = "0198f000-0000-7000-8000-000000000001";
const UUID_B = "0198f000-0000-7000-8000-000000000002";
const COCKTAIL_KEY = `cocktails/${UUID_A}/${UUID_B}/thumb.webp`;
const AVATAR_KEY = `avatars/${UUID_A}/0123456789abcdef.webp`;
const contentType = "image/webp";
const INVALID_KEYS = ["../x", "/etc/passwd", "../x.webp", "/etc/passwd.webp", `cocktails/${UUID_A}/../thumb.webp`, COCKTAIL_KEY.replace(".webp", ".png")];

async function read(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function list(items: AsyncIterable<MediaBlobListItem>): Promise<MediaBlobListItem[]> {
  const result: MediaBlobListItem[] = [];
  for await (const item of items) result.push(item);
  return result;
}

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ver001-blob-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("T11: LocalFsMediaBlobStore round-trip", () => {
  it("puts, reads, lists and idempotently deletes", async () => {
    const store = new LocalFsMediaBlobStore({ localMediaDir: path.join(root, "media") });
    const cocktail = Buffer.from("RIFF-cocktail-bytes\x00\x01\x02");
    const avatar = Buffer.from("RIFF-avatar");
    const before = Date.now();
    await store.put({ key: COCKTAIL_KEY, body: cocktail, contentType });
    await store.put({ key: AVATAR_KEY, body: Readable.from([avatar]), contentType });

    const found = await store.getStream(COCKTAIL_KEY);
    expect(found?.contentLength).toBe(cocktail.length);
    expect(found?.contentType).toBe(contentType);
    expect((await read(found!.stream)).equals(cocktail)).toBe(true);
    expect((await read((await store.getStream(AVATAR_KEY))!.stream)).equals(avatar)).toBe(true);

    const listed = await list(store.listPrefix("cocktails/"));
    expect(listed.map((item) => item.key)).toEqual([COCKTAIL_KEY]);
    expect(listed[0]!.sizeBytes).toBe(cocktail.length);
    expect(listed[0]!.lastModified.getTime()).toBeGreaterThan(before - 5_000);
    expect(listed[0]!.lastModified.getTime()).toBeLessThan(Date.now() + 5_000);

    for (const dir of ["media", "media/cocktails", `media/cocktails/${UUID_A}/${UUID_B}`]) {
      expect((await stat(path.join(root, dir))).mode & 0o777, dir).toBe(0o700);
    }
    // One written from a Buffer, one from a stream.
    for (const key of [COCKTAIL_KEY, AVATAR_KEY]) {
      expect((await stat(path.join(root, "media", key))).mode & 0o777, key).toBe(0o600);
    }

    await store.delete(COCKTAIL_KEY);
    expect(await store.getStream(COCKTAIL_KEY)).toBeNull();
    await expect(store.delete(COCKTAIL_KEY)).resolves.toBeUndefined();
  });

  it("yields nothing for a prefix with no objects", async () => {
    const store = new LocalFsMediaBlobStore({ localMediaDir: path.join(root, "empty") });
    expect(await list(store.listPrefix("cocktails/"))).toHaveLength(0);
  });

  it("refuses a symlinked directory on the way to a key, for every operation", async () => {
    const media = path.join(root, "linked");
    const outside = path.join(root, "outside");
    await mkdir(path.join(outside, UUID_B), { recursive: true });
    await writeFile(path.join(outside, UUID_B, "thumb.webp"), "secret");
    await mkdir(path.join(media, "cocktails"), { recursive: true });
    await symlink(outside, path.join(media, "cocktails", UUID_A));
    const store = new LocalFsMediaBlobStore({ localMediaDir: media });

    await expect(store.getStream(COCKTAIL_KEY)).rejects.toBeInstanceOf(InvalidMediaKeyError);
    await expect(store.put({ key: COCKTAIL_KEY, body: Buffer.from("x"), contentType })).rejects.toBeInstanceOf(
      InvalidMediaKeyError,
    );
    await expect(store.delete(COCKTAIL_KEY)).rejects.toBeInstanceOf(InvalidMediaKeyError);
    await expect(list(store.listPrefix(`cocktails/${UUID_A}/`))).rejects.toBeInstanceOf(InvalidMediaKeyError);
    // A walk from above skips the link rather than following it.
    expect(await list(store.listPrefix("cocktails/"))).toEqual([]);
    expect(await readdir(path.join(outside, UUID_B))).toEqual(["thumb.webp"]);
    expect((await stat(path.join(outside, UUID_B, "thumb.webp"))).size).toBe(6);
  });

  it("rejects a read or a list whose signal is already aborted (#67)", async () => {
    const store = new LocalFsMediaBlobStore({ localMediaDir: path.join(root, "aborted") });
    await store.put({ key: COCKTAIL_KEY, body: Buffer.from("x"), contentType });
    const signal = AbortSignal.abort();
    await expect(store.getStream(COCKTAIL_KEY, { signal })).rejects.toBe(signal.reason);
    await expect(list(store.listPrefix("cocktails/", { signal }))).rejects.toBe(signal.reason);
  });

  it("stops a listing that is aborted part-way (#67)", async () => {
    const store = new LocalFsMediaBlobStore({ localMediaDir: path.join(root, "part-way") });
    await store.put({ key: COCKTAIL_KEY, body: Buffer.from("x"), contentType });
    await store.put({ key: COCKTAIL_KEY.replace("thumb", "detail"), body: Buffer.from("x"), contentType });
    const controller = new AbortController();
    const items = store.listPrefix("cocktails/", { signal: controller.signal })[Symbol.asyncIterator]();
    expect((await items.next()).done).toBe(false);
    controller.abort();
    await expect(items.next()).rejects.toBe(controller.signal.reason);
  });

  it("rejects an already consumed Readable instead of storing an empty object", async () => {
    const store = new LocalFsMediaBlobStore({ localMediaDir: path.join(root, "consumed") });
    const body = Readable.from([Buffer.from("x")]);
    await read(body);
    await expect(store.put({ key: COCKTAIL_KEY, body, contentType })).rejects.toThrow(/consumed/);
    expect(await store.getStream(COCKTAIL_KEY)).toBeNull();
  });
});

describe("T12: key safety and mocked R2 behavior", () => {
  const send = vi.fn();
  const r2 = new R2MediaBlobStore({
    bucket: "bucket",
    endpoint: "https://r2.example.test",
    accessKeyId: "id",
    secretAccessKey: "secret",
    client: { send } as unknown as S3Client,
  });

  it.each(INVALID_KEYS)("rejects %s in both adapters and destroys the source stream", async (key) => {
    send.mockReset();
    for (const store of [new LocalFsMediaBlobStore({ localMediaDir: root }), r2]) {
      const body = Readable.from([Buffer.from("x")]);
      await expect(store.put({ key, body, contentType })).rejects.toBeInstanceOf(InvalidMediaKeyError);
      expect(body.destroyed).toBe(true);
      await expect(store.getStream(key)).rejects.toBeInstanceOf(InvalidMediaKeyError);
      await expect(store.delete(key)).rejects.toBeInstanceOf(InvalidMediaKeyError);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a traversing list prefix in both adapters", async () => {
    send.mockReset();
    for (const store of [new LocalFsMediaBlobStore({ localMediaDir: root }), r2]) {
      await expect(list(store.listPrefix("../"))).rejects.toBeInstanceOf(InvalidMediaKeyError);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("puts without any ACL", async () => {
    send.mockReset().mockResolvedValue({});
    await r2.put({ key: COCKTAIL_KEY, body: Buffer.from("x"), contentType });
    const command = send.mock.calls[0]![0] as PutObjectCommand;
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toMatchObject({ Bucket: "bucket", Key: COCKTAIL_KEY, ContentType: contentType });
    expect(command.input).not.toHaveProperty("ACL");
  });

  const s3Error = (name: string) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 404 } });

  it("treats NoSuchKey as absent on get and as success on delete", async () => {
    send.mockReset().mockRejectedValue(s3Error("NoSuchKey"));
    expect(await r2.getStream(COCKTAIL_KEY)).toBeNull();
    await expect(r2.delete(COCKTAIL_KEY)).resolves.toBeUndefined();
    expect(send.mock.calls[0]![0]).toBeInstanceOf(GetObjectCommand);
    expect(send.mock.calls[1]![0]).toBeInstanceOf(DeleteObjectCommand);
  });

  it("rethrows NoSuchBucket", async () => {
    send.mockReset().mockRejectedValue(s3Error("NoSuchBucket"));
    await expect(r2.getStream(COCKTAIL_KEY)).rejects.toThrow("NoSuchBucket");
    await expect(r2.delete(COCKTAIL_KEY)).rejects.toThrow("NoSuchBucket");
  });

  it.each(["NotFound", "Error"])("rejects a delete that fails with a bare 404 named %s", async (name) => {
    send.mockReset().mockRejectedValue(s3Error(name));
    await expect(r2.delete(COCKTAIL_KEY)).rejects.toThrow(name);
  });

  it("follows NextContinuationToken across two pages", async () => {
    const lastModified = new Date("2026-01-01T00:00:00Z");
    const second = COCKTAIL_KEY.replace("thumb", "detail");
    send
      .mockReset()
      .mockResolvedValueOnce({
        Contents: [{ Key: COCKTAIL_KEY, LastModified: lastModified, Size: 1 }],
        IsTruncated: true,
        NextContinuationToken: "page-2",
      })
      .mockResolvedValueOnce({ Contents: [{ Key: second, LastModified: lastModified, Size: 2 }], IsTruncated: false });
    expect(await list(r2.listPrefix("cocktails/"))).toEqual([
      { key: COCKTAIL_KEY, lastModified, sizeBytes: 1 },
      { key: second, lastModified, sizeBytes: 2 },
    ]);
    const commands = send.mock.calls.map(([command]) => command as ListObjectsV2Command);
    expect(commands.map((command) => command.input.ContinuationToken)).toEqual([undefined, "page-2"]);
    expect(commands.every((command) => command instanceof ListObjectsV2Command)).toBe(true);
  });
});

describe("R2 listing aborted between two objects (#67)", () => {
  it("rejects instead of ending as if the listing were complete", async () => {
    const lastModified = new Date("2026-01-01T00:00:00Z");
    const send = vi.fn(async () => ({
      Contents: [COCKTAIL_KEY, AVATAR_KEY].map((Key) => ({ Key, LastModified: lastModified, Size: 1 })),
      IsTruncated: false,
    }));
    const r2 = new R2MediaBlobStore({
      bucket: "b",
      endpoint: "unused",
      accessKeyId: "a",
      secretAccessKey: "s",
      client: { send } as unknown as S3Client,
    });
    const controller = new AbortController();
    const items = r2.listPrefix("", { signal: controller.signal })[Symbol.asyncIterator]();
    expect((await items.next()).done).toBe(false);
    controller.abort();
    await expect(items.next()).rejects.toBe(controller.signal.reason);
  });
});

describe("R2 cancellation against a storage server that stalls (#67)", () => {
  /** A real S3 client, so what is asserted is that the HTTP request itself is torn down. */
  async function stalled(respond: (res: import("node:http").ServerResponse) => void = () => {}) {
    let arrived!: () => void;
    let closed!: () => void;
    const requested = new Promise<void>((resolve) => (arrived = resolve));
    const dropped = new Promise<void>((resolve) => (closed = resolve));
    const server = createServer((_req, res) => {
      res.on("close", closed);
      respond(res);
      arrived();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new S3Client({
      region: "auto",
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "a", secretAccessKey: "s" },
    });
    const store = new R2MediaBlobStore({ bucket: "b", endpoint: "unused", accessKeyId: "a", secretAccessKey: "s", client });
    const stop = () => {
      client.destroy();
      server.closeAllConnections();
      server.close();
    };
    return { store, requested, dropped, stop };
  }

  it.each([
    ["getStream", (store: R2MediaBlobStore, signal: AbortSignal) => store.getStream(COCKTAIL_KEY, { signal })],
    ["listPrefix", (store: R2MediaBlobStore, signal: AbortSignal) => list(store.listPrefix("cocktails/", { signal }))],
  ])("cancels a pending %s request", async (_name, call) => {
    const { store, requested, dropped, stop } = await stalled();
    try {
      const controller = new AbortController();
      const outcome = expect(call(store, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
      await requested;
      controller.abort();
      await outcome;
      await dropped;
    } finally {
      stop();
    }
  });

  it("releases the connection when a read is aborted while its body is still arriving", async () => {
    const { store, dropped, stop } = await stalled((res) => {
      res.writeHead(200, { "content-length": "10", "content-type": contentType });
      res.write("abc");
    });
    try {
      const controller = new AbortController();
      const found = await store.getStream(COCKTAIL_KEY, { signal: controller.signal });
      const outcome = expect(read(found!.stream)).rejects.toThrow();
      controller.abort();
      await outcome;
      await dropped;
    } finally {
      stop();
    }
  });
});
