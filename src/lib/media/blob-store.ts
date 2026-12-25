import { randomUUID } from "node:crypto";
import { constants as fsConstants, createWriteStream, type Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import { getEnv } from "@/env";

export interface MediaBlobPutInput {
  key: string;
  body: Buffer | Uint8Array | Readable;
  contentType: string;
}

export interface MediaBlobGetResult {
  stream: Readable;
  contentLength: number | null;
  contentType: string | null;
}

export interface MediaBlobListItem {
  key: string;
  lastModified: Date;
  sizeBytes: number;
}

export interface MediaBlobStore {
  put(input: MediaBlobPutInput): Promise<void>;
  /** Aborting `signal` cancels the read and rejects; no stream is left open. */
  getStream(key: string, opts?: { signal?: AbortSignal }): Promise<MediaBlobGetResult | null>;
  /** Aborting `signal` cancels the delete and rejects. */
  delete(key: string, opts?: { signal?: AbortSignal }): Promise<void>;
  /** Aborting `signal` cancels a pending list request and ends the iteration with a rejection. */
  listPrefix(prefix: string, opts?: { signal?: AbortSignal }): AsyncIterable<MediaBlobListItem>;
}

export class InvalidMediaKeyError extends Error {
  // The rejected value is left out: it is untrusted and may end up in logs.
  constructor(message = "invalid media key") {
    super(message);
    this.name = "InvalidMediaKeyError";
  }
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const COCKTAIL_PHOTO_KEY = new RegExp(`^cocktails/${UUID}/${UUID}/(thumb|detail|display)\\.webp$`);
const AVATAR_KEY = new RegExp(`^avatars/${UUID}/[0-9a-f]{16}\\.webp$`);
// No "." in the character class, so ".." can never appear.
const PREFIX = /^(cocktails|avatars)\/[a-z0-9/_-]*$/;

export function assertValidMediaKey(key: string): void {
  if (typeof key !== "string" || !(COCKTAIL_PHOTO_KEY.test(key) || AVATAR_KEY.test(key))) {
    throw new InvalidMediaKeyError();
  }
}

export function assertValidMediaPrefix(prefix: string): void {
  if (prefix === "") return;
  if (typeof prefix !== "string" || !PREFIX.test(prefix) || prefix.includes("//")) {
    throw new InvalidMediaKeyError("invalid media prefix");
  }
}

// Matches the largest accepted upload (CTR-007); stored derivatives are far smaller.
const MAX_STREAM_PUT_BYTES = 10 * 1024 * 1024;

const R2_REQUEST_HANDLER = {
  connectionTimeout: 3_000,
  // Until response headers arrive. Without the flag the SDK only logs a warning.
  requestTimeout: 15_000,
  throwOnRequestTimeout: true,
  // Socket inactivity, which also covers a response body that stalls mid-stream.
  socketTimeout: 30_000,
};

export interface R2MediaBlobStoreConfig {
  bucket: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  /** Replaces the client built from the fields above; for tests. */
  client?: S3Client;
}

function isMissingObject(error: unknown): boolean {
  const { name, $metadata } = (error ?? {}) as { name?: string; $metadata?: { httpStatusCode?: number } };
  // A missing bucket is also a 404, but it is a misconfiguration, not an absent object.
  if (name === "NoSuchBucket") return false;
  return name === "NoSuchKey" || $metadata?.httpStatusCode === 404;
}

/** Validates the key and source before anything is written; a rejected stream is destroyed, not leaked. */
function assertWritable(key: string, body: MediaBlobPutInput["body"]): void {
  // A source can fail before anything reads it; without a listener that crashes the process.
  if (body instanceof Readable) body.on("error", () => {});
  try {
    assertValidMediaKey(key);
    // Reading a spent stream yields nothing, which would store an empty object.
    if (body instanceof Readable && (body.readableEnded || body.destroyed)) {
      throw new Error("media body stream is already consumed or destroyed");
    }
  } catch (error) {
    if (body instanceof Readable) body.destroy();
    throw error;
  }
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop by throwing destroys the stream.
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk as Uint8Array | string);
    size += buffer.length;
    if (size > MAX_STREAM_PUT_BYTES) {
      throw new RangeError(`media body exceeds ${MAX_STREAM_PUT_BYTES} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

export class R2MediaBlobStore implements MediaBlobStore {
  private readonly bucket: string;
  private readonly client: S3Client;

  constructor(config: R2MediaBlobStoreConfig) {
    this.bucket = config.bucket;
    this.client =
      config.client ??
      new S3Client({
        region: config.region ?? "auto",
        endpoint: config.endpoint,
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
        requestHandler: R2_REQUEST_HANDLER,
        // Cloudflare's recommendation: R2 does not implement all of the SDK's default checksums.
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      });
  }

  async put({ key, body, contentType }: MediaBlobPutInput): Promise<void> {
    assertWritable(key, body);
    const bytes = body instanceof Readable ? await collect(body) : body;
    // No ACL: the bucket is private and objects are only served through the app.
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: contentType }),
    );
  }

  async getStream(key: string, opts?: { signal?: AbortSignal }): Promise<MediaBlobGetResult | null> {
    assertValidMediaKey(key);
    try {
      const output = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: opts?.signal,
      });
      const body: unknown = output.Body;
      let stream: Readable;
      if (body instanceof Readable) {
        stream = body;
      } else if (body instanceof ReadableStream) {
        stream = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
      } else {
        throw new Error("media object response has no readable body");
      }
      // The answer may have arrived just as the caller gave up.
      if (opts?.signal?.aborted) {
        stream.destroy();
        throw opts.signal.reason;
      }
      return {
        stream,
        contentLength: output.ContentLength ?? null,
        contentType: output.ContentType ?? null,
      };
    } catch (error) {
      if (isMissingObject(error)) return null;
      throw error;
    }
  }

  async delete(key: string, opts?: { signal?: AbortSignal }): Promise<void> {
    assertValidMediaKey(key);
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: opts?.signal,
      });
    } catch (error) {
      // Stricter than isMissingObject: a bare 404 may be a wrong endpoint, and nothing was deleted.
      if ((error as { name?: string } | null)?.name !== "NoSuchKey") throw error;
    }
  }

  async *listPrefix(prefix: string, opts?: { signal?: AbortSignal }): AsyncGenerator<MediaBlobListItem> {
    assertValidMediaPrefix(prefix);
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
        { abortSignal: opts?.signal },
      );
      for (const object of page.Contents ?? []) {
        opts?.signal?.throwIfAborted();
        // The sweeper ages objects by lastModified, so never invent one.
        if (object.Key === undefined || object.LastModified === undefined) continue;
        yield { key: object.Key, lastModified: object.LastModified, sizeBytes: object.Size ?? 0 };
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
}

export interface LocalFsMediaBlobStoreConfig {
  localMediaDir: string;
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export class LocalFsMediaBlobStore implements MediaBlobStore {
  private readonly rootDir: string;

  constructor(config: LocalFsMediaBlobStoreConfig) {
    this.rootDir = path.resolve(config.localMediaDir);
  }

  /** Resolves below rootDir and refuses any existing symlink on the way (rootDir itself may be one). */
  private async resolveSafePath(relative: string): Promise<string> {
    const target = path.resolve(this.rootDir, relative);
    if (!target.startsWith(this.rootDir + path.sep)) throw new InvalidMediaKeyError();
    let current = this.rootDir;
    for (const segment of path.relative(this.rootDir, target).split(path.sep)) {
      current = path.join(current, segment);
      try {
        if ((await fs.lstat(current)).isSymbolicLink()) throw new InvalidMediaKeyError();
      } catch (error) {
        if (isMissingPath(error)) break;
        throw error;
      }
    }
    return target;
  }

  async put({ key, body }: MediaBlobPutInput): Promise<void> {
    assertWritable(key, body);
    let temporary: string | undefined;
    try {
      const target = await this.resolveSafePath(key);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      temporary = path.join(path.dirname(target), `.tmp-${randomUUID()}`);
      if (body instanceof Readable) {
        await pipeline(body, createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
      } else {
        await fs.writeFile(temporary, body, { flag: "wx", mode: 0o600 });
      }
      await fs.rename(temporary, target);
    } catch (error) {
      if (body instanceof Readable) body.destroy();
      if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  async getStream(key: string, opts?: { signal?: AbortSignal }): Promise<MediaBlobGetResult | null> {
    assertValidMediaKey(key);
    opts?.signal?.throwIfAborted();
    const target = await this.resolveSafePath(key);
    // Opened before stat so a concurrent delete cannot fail the stream after it is returned.
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (error) {
      if (isMissingPath(error)) return null;
      throw error;
    }
    try {
      const stat = await handle.stat();
      opts?.signal?.throwIfAborted();
      return { stream: handle.createReadStream(), contentLength: stat.size, contentType: "image/webp" };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async delete(key: string, opts?: { signal?: AbortSignal }): Promise<void> {
    assertValidMediaKey(key);
    const target = await this.resolveSafePath(key);
    // The last point at which a local delete can be abandoned.
    opts?.signal?.throwIfAborted();
    await fs.rm(target, { force: true });
  }

  async *listPrefix(prefix: string, opts?: { signal?: AbortSignal }): AsyncGenerator<MediaBlobListItem> {
    assertValidMediaPrefix(prefix);
    opts?.signal?.throwIfAborted();
    // Only the directory named by the prefix needs walking; the rest of the prefix filters names.
    const base = prefix.slice(0, prefix.lastIndexOf("/") + 1);
    const start = base ? await this.resolveSafePath(base) : this.rootDir;
    for await (const item of this.walk(start, base, prefix)) {
      opts?.signal?.throwIfAborted();
      yield item;
    }
  }

  private async *walk(directory: string, base: string, prefix: string): AsyncGenerator<MediaBlobListItem> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isMissingPath(error)) return;
      throw error;
    }
    // Symlinks are neither files nor directories here, so they are never followed.
    for (const entry of entries) {
      const key = base + entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        const childKey = `${key}/`;
        if (childKey.startsWith(prefix) || prefix.startsWith(childKey)) {
          yield* this.walk(full, childKey, prefix);
        }
      } else if (entry.isFile() && !entry.name.startsWith(".tmp-") && key.startsWith(prefix)) {
        try {
          const stat = await fs.stat(full);
          yield { key, lastModified: stat.mtime, sizeBytes: stat.size };
        } catch (error) {
          if (!isMissingPath(error)) throw error;
        }
      }
    }
  }
}

export type MediaBlobStoreConfig =
  | ({ mode: "r2" } & R2MediaBlobStoreConfig)
  | ({ mode: "local" } & LocalFsMediaBlobStoreConfig);

export function createMediaBlobStore(config: MediaBlobStoreConfig): MediaBlobStore {
  return config.mode === "r2" ? new R2MediaBlobStore(config) : new LocalFsMediaBlobStore(config);
}

let cached: MediaBlobStore | undefined;

export function getMediaBlobStore(): MediaBlobStore {
  if (cached) return cached;
  const env = getEnv();
  // parseEnv() guarantees the variables of the selected mode are present.
  cached = createMediaBlobStore(
    env.MEDIA_STORE_MODE === "r2"
      ? {
          mode: "r2",
          bucket: env.S3_BUCKET!,
          endpoint: env.S3_ENDPOINT!,
          accessKeyId: env.S3_ACCESS_KEY_ID!,
          secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
          region: env.S3_REGION,
        }
      : { mode: "local", localMediaDir: env.LOCAL_MEDIA_DIR! },
  );
  return cached;
}

export function resetMediaBlobStoreForTest(): void {
  cached = undefined;
}
