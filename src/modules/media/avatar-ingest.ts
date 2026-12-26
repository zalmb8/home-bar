import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { addAbortSignal, type Readable } from "node:stream";

import sharp, { type Metadata } from "sharp";

import { ServiceUnavailableError } from "@/lib/http/errors";
import { assertValidMediaKey, getMediaBlobStore, type MediaBlobStore } from "@/lib/media/blob-store";

import { countJpegScans, MAX_JPEG_SCANS } from "./jpeg-scans";
import { isSharpTimeout, withSharpSlot } from "./semaphore";

export type HttpsTransport = (
  pinnedIp: string,
  servername: string,
  url: URL,
  signal: AbortSignal,
) => Promise<{ status: number; headers: Record<string, string | undefined>; body: Readable }>;

export interface AvatarIngestOptions {
  blobStore?: MediaBlobStore;
  existingAvatarHash16?: string | null;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: 4 | 6 }>>;
  httpsTransport?: HttpsTransport;
  requestId?: string;
}

const MAX_URL_LENGTH = 2048;
const ALLOWED_HOST = /^lh[3-6]\.googleusercontent\.com$/i;
const CONNECT_TIMEOUT_MS = 2000;
const TOTAL_TIMEOUT_MS = 5000;
const STORE_PUT_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 2_097_152;
const MAX_REDIRECTS = 1;
/** Each in-flight ingestion may hold MAX_BODY_BYTES while it waits for a sharp slot. */
export const MAX_CONCURRENT_AVATAR_DOWNLOADS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_EDGE_PX = 4096;
const AVATAR_EDGE_PX = 128;
const MAX_AVATAR_BYTES = 25_600;
/** Per sharp pipeline; libvips counts whole seconds. */
const SHARP_TIMEOUT_SECONDS = 10;
const QUALITY_LADDER = [80, 72, 65, 55];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Carries only a fixed reason code, so it is always safe to log. */
class AvatarIngestError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "AvatarIngestError";
  }
}

let inFlightIngestions = 0;

const blocked = new BlockList();
// BlockList also applies these IPv4 rules to IPv4-mapped IPv6 (::ffff:0:0/96), dotted or hex.
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fe80::", 10],
  ["fc00::", 7],
  ["ff00::", 8],
  ["64:ff9b::", 96],
  ["2002::", 16],
  ["100::", 64],
  ["2001::", 23], // IETF protocol assignments, including Teredo (which embeds IPv4)
  ["2001:db8::", 32],
  ["3fff::", 20], // documentation
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

// Everything routable is global unicast (or IPv4-mapped, judged by the IPv4 rules above);
// the rest of the IPv6 space is reserved.
const routableV6 = new BlockList();
routableV6.addSubnet("2000::", 3, "ipv6");
routableV6.addSubnet("::ffff:0:0", 96, "ipv6");

/** Fails closed: anything that is not a plain public IP address is blocked. */
export function isBlockedIpAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, "ipv4");
  if (family !== 6 || ip.includes("%")) return true;
  return !routableV6.check(ip, "ipv6") || blocked.check(ip, "ipv6");
}

export function validateGoogleAvatarUrl(rawUrl: string): URL {
  if (!rawUrl || rawUrl.length > MAX_URL_LENGTH) throw new AvatarIngestError("url_length");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AvatarIngestError("url_unparseable");
  }
  if (url.protocol !== "https:") throw new AvatarIngestError("url_scheme");
  if (url.port !== "" && url.port !== "443") throw new AvatarIngestError("url_port");
  if (url.username !== "" || url.password !== "") throw new AvatarIngestError("url_userinfo");
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0) throw new AvatarIngestError("url_ip_literal");
  if (!ALLOWED_HOST.test(url.hostname)) throw new AvatarIngestError("url_host_not_allowed");
  return url;
}

/** Connects to `pinnedIp` only, verifying TLS against `servername`; never follows redirects. */
const defaultHttpsTransport: HttpsTransport = (pinnedIp, servername, url, signal) =>
  new Promise((resolve, reject) => {
    const family = isIP(pinnedIp);
    const request = https.request(url, {
      method: "GET",
      // A fresh socket each time, so a pooled connection can never bypass the pinned address.
      agent: false,
      servername,
      signal,
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [{ address: pinnedIp, family }]);
        else callback(null, pinnedIp, family);
      },
      headers: { accept: "image/jpeg, image/png, image/webp", "accept-encoding": "identity" },
    });
    const connectTimer = setTimeout(
      () => request.destroy(new AvatarIngestError("connect_timeout")),
      CONNECT_TIMEOUT_MS,
    );
    request.once("socket", (socket) => socket.once("secureConnect", () => clearTimeout(connectTimer)));
    request.once("response", (response) => {
      clearTimeout(connectTimer);
      resolve({
        status: response.statusCode ?? 0,
        headers: { location: response.headers.location },
        body: response,
      });
    });
    // Stays attached: a socket can still fail after the response has been handed over.
    request.on("error", (error) => {
      clearTimeout(connectTimer);
      reject(error);
    });
    request.end();
  });

/** Gives up on `work` when the signal aborts, even if `work` itself ignores the signal. */
function abortable<T>(work: Promise<T>, signal: AbortSignal, discard?: (late: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) discard?.(value);
        else resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error as Error);
      },
    );
  });
}

async function resolvePublicAddresses(
  hostname: string,
  dnsLookup: NonNullable<AvatarIngestOptions["dnsLookup"]>,
  signal: AbortSignal,
): Promise<string[]> {
  const addresses = await abortable(dnsLookup(hostname), signal);
  if (addresses.length === 0) throw new AvatarIngestError("dns_no_addresses");
  // One bad record rejects the whole host, as a defence against DNS rebinding.
  if (addresses.some(({ address }) => isBlockedIpAddress(address))) {
    throw new AvatarIngestError("dns_blocked_address");
  }
  return addresses.map(({ address }) => address);
}

/**
 * Tries each validated address in DNS order until one answers, all within `signal`'s budget.
 * Only a transport failure moves on: any HTTP response, whatever its status, is final.
 */
async function requestFirstReachable(
  pinnedIps: string[],
  url: URL,
  transport: HttpsTransport,
  signal: AbortSignal,
): ReturnType<HttpsTransport> {
  let lastError: unknown;
  for (const pinnedIp of pinnedIps) {
    signal.throwIfAborted();
    try {
      return await abortable(
        transport(pinnedIp, url.hostname, url, signal),
        signal,
        (late) => late.body.on("error", () => {}).destroy(),
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function readCapped(body: Readable, signal: AbortSignal): Promise<Buffer> {
  addAbortSignal(signal, body);
  const chunks: Buffer[] = [];
  let total = 0;
  // Leaving the loop by throwing destroys the stream.
  for await (const chunk of body) {
    const buffer = Buffer.from(chunk as Uint8Array | string);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) throw new AvatarIngestError("body_too_large");
    chunks.push(buffer);
  }
  if (total === 0) throw new AvatarIngestError("body_empty");
  return Buffer.concat(chunks, total);
}

async function download(
  pictureUrl: string,
  opts: AvatarIngestOptions,
  signal: AbortSignal,
): Promise<Buffer> {
  const dnsLookup =
    opts.dnsLookup ??
    (async (hostname: string) =>
      (await lookup(hostname, { all: true })) as Array<{ address: string; family: 4 | 6 }>);
  const transport = opts.httpsTransport ?? defaultHttpsTransport;

  let url = validateGoogleAvatarUrl(pictureUrl);
  for (let hop = 0; ; hop += 1) {
    const pinnedIps = await resolvePublicAddresses(url.hostname, dnsLookup, signal);
    const { status, headers, body } = await requestFirstReachable(pinnedIps, url, transport, signal);
    // A body that is discarded unread must not crash the process if it later errors.
    body.on("error", () => {});
    try {
      if (status === 200) return await abortable(readCapped(body, signal), signal);
      if (!REDIRECT_STATUSES.has(status) || !headers.location) {
        throw new AvatarIngestError("http_status");
      }
      if (hop >= MAX_REDIRECTS) throw new AvatarIngestError("too_many_redirects");
      url = validateGoogleAvatarUrl(new URL(headers.location, url).href);
    } finally {
      body.destroy();
    }
  }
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

/** Decides the format from the bytes alone; Content-Type is never consulted. */
function sniffFormat(buf: Buffer): "jpeg" | "png" | "webp" {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE) && !isAnimatedPng(buf)) return "png";
  if (
    buf.length >= 12 &&
    buf.toString("latin1", 0, 4) === "RIFF" &&
    buf.toString("latin1", 8, 12) === "WEBP" &&
    !isAnimatedWebp(buf)
  ) {
    return "webp";
  }
  throw new AvatarIngestError("unsupported_format");
}

/** Call inside a sharp slot. The output is encoded from raw pixels, so it carries no metadata. */
async function renderAvatar(input: Buffer, format: string): Promise<Buffer> {
  const options = { limitInputPixels: MAX_EDGE_PX * MAX_EDGE_PX, failOn: "error" } as const;
  const meta: Metadata = await sharp(input, options).metadata();
  const { width, height } = meta;
  if (meta.format !== format || (meta.pages ?? 1) !== 1) {
    throw new AvatarIngestError("unsupported_format");
  }
  if (!width || !height || width > MAX_EDGE_PX || height > MAX_EDGE_PX) {
    throw new AvatarIngestError("image_dimensions");
  }
  const image = sharp(input, options);
  // Without this, 16-bit input keeps its wide-gamut values when the profile is dropped.
  if (meta.depth !== "uchar") image.pipelineColourspace("srgb");
  const pixels = await image
    .rotate()
    .toColorspace("srgb")
    .resize(AVATAR_EDGE_PX, AVATAR_EDGE_PX, { fit: "cover", position: "centre" })
    .raw()
    .timeout({ seconds: SHARP_TIMEOUT_SECONDS })
    .toBuffer({ resolveWithObject: true });
  const { channels } = pixels.info;
  for (const quality of QUALITY_LADDER) {
    const output = await sharp(pixels.data, {
      raw: { width: AVATAR_EDGE_PX, height: AVATAR_EDGE_PX, channels },
    })
      .webp({ quality })
      .timeout({ seconds: SHARP_TIMEOUT_SECONDS })
      .toBuffer();
    if (output.length <= MAX_AVATAR_BYTES) return output;
  }
  throw new AvatarIngestError("avatar_over_budget");
}

const logSafe = (value: string | undefined) =>
  value === undefined ? "-" : /^[\w.-]{1,128}$/.test(value) ? value : "invalid";

/** Bounds the upload so a stalled store cannot hold up sign-in. */
async function putWithDeadline(
  blobStore: MediaBlobStore,
  input: Parameters<MediaBlobStore["put"]>[0],
): Promise<void> {
  const put = blobStore.put(input);
  // An abandoned put may still reject. One that succeeds late is left in place: the key is
  // content-addressed, so another sign-in may reference it, and the orphan sweeper covers the rest.
  put.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      put,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AvatarIngestError("store_timeout")), STORE_PUT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Copies a Google `picture` URL into media storage and returns its content hash. It never
 * throws and never touches the database, so sign-in cannot be aborted by it. The caller
 * records the hash and queues the superseded key.
 */
export async function ingestGoogleAvatar(
  userId: string,
  pictureUrl: string,
  opts: AvatarIngestOptions = {},
): Promise<{ avatarHash16: string | null }> {
  let stage = "input";
  let holdsSlot = false;
  try {
    // Rejects a user ID that cannot form a media key before any network traffic.
    assertValidMediaKey(`avatars/${userId}/${"0".repeat(16)}.webp`);

    // Refuses instead of queueing, so a burst of sign-ins is never held up by avatars.
    if (inFlightIngestions >= MAX_CONCURRENT_AVATAR_DOWNLOADS) {
      throw new AvatarIngestError("too_many_downloads");
    }
    inFlightIngestions += 1;
    holdsSlot = true;

    stage = "fetch";
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new AvatarIngestError("total_timeout")),
      TOTAL_TIMEOUT_MS,
    );
    let input: Buffer;
    try {
      input = await download(pictureUrl, opts, controller.signal);
    } catch (error) {
      // Stream and request aborts surface as a generic AbortError; report why instead.
      throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      clearTimeout(timer);
    }

    stage = "image";
    const format = sniffFormat(input);
    if (format === "jpeg" && countJpegScans(input, MAX_JPEG_SCANS) > MAX_JPEG_SCANS) {
      throw new AvatarIngestError("excessive_jpeg_scans");
    }
    // The slot covers only the sharp work, never the fetch or the upload.
    const output = await withSharpSlot(() => renderAvatar(input, format));
    const avatarHash16 = createHash("sha256").update(output).digest("hex").slice(0, 16);

    stage = "store";
    if (opts.existingAvatarHash16 !== avatarHash16) {
      await putWithDeadline(opts.blobStore ?? getMediaBlobStore(), {
        key: `avatars/${userId}/${avatarHash16}.webp`,
        body: output,
        contentType: "image/webp",
      });
    }
    return { avatarHash16 };
  } catch (error) {
    // Error messages are never logged: they can quote the URL and its query string.
    const reason =
      error instanceof AvatarIngestError
        ? error.reason
        : error instanceof ServiceUnavailableError
          ? "image_pipeline_busy"
          : isSharpTimeout(error)
            ? "image_processing_timeout"
            : `${stage}_failed`;
    console.warn(
      `[media] avatar ingest failed requestId=${logSafe(opts.requestId)} reason=${reason}`,
    );
    return { avatarHash16: null };
  } finally {
    if (holdsSlot) inFlightIngestions -= 1;
  }
}
