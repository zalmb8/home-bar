import { badRequest, payloadTooLarge, unsupportedMediaType } from "./errors";

export const DEFAULT_MAX_JSON_BODY_BYTES = 262_144;

const JSON_MEDIA_TYPE = /^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i;

/** Stops reading at the cap, whatever Content-Length claims or omits. */
async function readBounded(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length")) > maxBytes) throw payloadTooLarge();
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => {});
      throw payloadTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Reads a JSON request body: 415 for a non-JSON Content-Type, 413 past `maxBytes`, 400 for
 * malformed or empty JSON. `body` is unvalidated; parse it with a Zod schema. `rawBytes` is what
 * arrived, for `Idempotency-Key` request fingerprints.
 */
export async function readJsonBodyWithRaw(
  request: Request,
  { maxBytes = DEFAULT_MAX_JSON_BODY_BYTES }: { maxBytes?: number } = {},
): Promise<{ body: unknown; rawBytes: Buffer }> {
  if (!JSON_MEDIA_TYPE.test(request.headers.get("content-type")?.trim() ?? "")) throw unsupportedMediaType();
  const rawBytes = Buffer.from(await readBounded(request, maxBytes));
  try {
    // Fatal, so invalid UTF-8 is refused rather than replaced with U+FFFD.
    return { body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes)) as unknown, rawBytes };
  } catch {
    throw badRequest("The request body is not valid JSON.", { reason: "invalid_json" });
  }
}

/** `readJsonBodyWithRaw` for callers that need only the parsed value. */
export async function readJsonBody(request: Request, options: { maxBytes?: number } = {}): Promise<unknown> {
  return (await readJsonBodyWithRaw(request, options)).body;
}
